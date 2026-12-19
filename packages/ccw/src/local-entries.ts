import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { errorCode, isObject } from './machine.js';
import { mapReads } from './concurrent-reads.js';
import type { FileEntry } from './machine.js';
import { restOf, unchanged, verifySkillSeparation } from './model.js';
import type { Change, Context, Domain, Item } from './model.js';
import { confirmation, transition } from './transition.js';
import { sequence } from './work.js';

const disabledRoot = (ctx: Context) => path.join(ctx.storage, 'disabled');
const receiptFile = (ctx: Context, key: string) => path.join(disabledRoot(ctx), 'restore-' + key + '.json');

/** 按同卷规则计算保留位置 */
async function preservedPath(ctx: Context, entryPath: string, key: string) {
  const parent = path.dirname(entryPath);
  let backupRoot = disabledRoot(ctx);
  const [sourceVolume, backupVolume] = await Promise.all([
    ctx.machine.volumeId(parent),
    ctx.machine.volumeId(backupRoot),
  ]);
  if (sourceVolume !== backupVolume) {
    // 选择同卷停用目录
    backupRoot = path.join(ctx.claudeRoot, '.ccw-disabled');
    if ((await ctx.machine.volumeId(backupRoot)) !== sourceVolume) backupRoot = path.join(parent, '.ccw-disabled');
  }
  return path.join(backupRoot, key, path.basename(entryPath));
}

/** 准备将入口移至停用目录 */
export async function disableEntry(
  ctx: Context,
  entryPath: string,
  before: string,
  options: { readonly kind?: FileEntry['kind']; readonly guard?: () => Promise<void> } = {},
) {
  const key = randomUUID();
  const destination = await preservedPath(ctx, entryPath, key);
  const receiptPath = receiptFile(ctx, key);
  const kind = options.kind ?? (await ctx.machine.readEntryKind(entryPath));
  const record = {
    root: ctx.claudeRoot,
    relative: path.relative(ctx.claudeRoot, entryPath),
    kind,
    stamp: before,
  };
  const check = async () => {
    unchanged(await ctx.machine.readEntryKind(entryPath, 'exact-name'), kind);
    await options.guard?.();
  };
  let receiptText: string | undefined;
  const move = transition({
    changes: [
      { code: 'entry-disable', detail: entryPath },
      { code: 'preserved-at', detail: destination },
      { code: 'restore-record', detail: receiptPath },
      { code: 'keep-link-target' },
    ],
    observe: async receipt => {
      const stamp = await ctx.machine.treeStamp(entryPath);
      const preserved = await ctx.machine.treeStamp(destination);
      if (!receipt) await check();
      return { stamp, preserved };
    },
    satisfied: ({ stamp, preserved }) => stamp === null && preserved === before,
    intact: ({ stamp, preserved }) => stamp === before && preserved === null,
    done: ({ stamp, preserved }) => stamp === null && preserved === before,
    codes: { drift: 'target-changed', unconfirmed: 'operation-unconfirmed' },
    effects: { done: { code: 'entry-disabled', detail: destination } },
    preflight: check,
    async write() {
      receiptText = JSON.stringify({ ...record, movedAt: new Date().toISOString() });
      if (!(await ctx.effects.initialize(receiptPath, receiptText))) throw new Error('backup-exists');
      if ((await ctx.machine.read(receiptPath)) !== receiptText) throw new Error('restore-record-unconfirmed');
      await check();
      await ctx.effects.removeTree(entryPath, before, destination);
    },
  });
  const verifyRecord = confirmation([], async () => {
    if ((await ctx.machine.read(receiptPath)) !== receiptText) throw new Error('restore-record-lost');
  });
  return sequence([move, verifyRecord]);
}

const RESTORE_RECEIPT_PATTERN = /^restore-([\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12})\.json$/;

/** 校验当前配置根下的恢复记录 */
async function readReceipt(ctx: Context, key: string) {
  const file = receiptFile(ctx, key);
  const text = await ctx.machine.read(file);
  if (!text) return;
  const record: unknown = JSON.parse(text);
  if (!isObject(record) || record.root !== ctx.claudeRoot) return;
  const { relative, stamp, kind } = record;
  if (typeof relative !== 'string' || typeof stamp !== 'string' || !/^[a-f0-9]{64}$/.test(stamp)) return;
  const parts = relative.split(path.sep);
  if (
    parts.some(
      part =>
        !part ||
        part.startsWith('.') ||
        part.includes('/') ||
        part.includes('\0') ||
        (ctx.platform === 'win32' && part.includes(':')),
    )
  )
    return;
  if (parts[0] === 'skills') {
    if (parts.length !== 2 || (kind !== 'directory' && kind !== 'link')) return;
    verifySkillSeparation(ctx);
  } else if (
    parts[0] !== 'commands' ||
    parts.length < 2 ||
    (kind !== 'link' && !(kind === 'file' && relative.endsWith('.md')))
  )
    return;
  const target = path.join(ctx.claudeRoot, relative);
  const backup = await preservedPath(ctx, target, key);
  const title = relative + ' · ' + key.slice(0, 8);
  const date = typeof record.movedAt === 'string' ? Date.parse(record.movedAt) : NaN;
  const movedAt = Number.isFinite(date) ? new Date(date).toLocaleString('zh-CN', { hour12: false }) : undefined;
  return { file, text, title, target, backup, stamp, kind, movedAt };
}

/** 核对保留副本并恢复到空闲的原位置 */
export function createRestoreDomain(ctx: Context): Domain {
  return {
    async inspect(scope) {
      if (scope === 'install') return { items: [], problems: [] };
      const files = await ctx.machine.entries(disabledRoot(ctx));
      const problems: Change[] = [];
      const rows = await mapReads(files, async (entry): Promise<Item | undefined> => {
        const key = entry.kind === 'file' && RESTORE_RECEIPT_PATTERN.exec(entry.name)?.[1];
        if (!key) return;
        try {
          const record = await readReceipt(ctx, key);
          if (!record) return;
          if (!(await ctx.machine.readEntryKind(record.backup))) {
            problems.push({ code: 'restore-record-stale', detail: record.title });
            return;
          }
          return {
            id: 'restore:' + key,
            kind: 'restore',
            title: record.title,
            location: record.backup,
            facts: record.movedAt ? [{ code: 'restore-date', detail: record.movedAt }] : [],
            canRestore: true,
          };
        } catch (error) {
          problems.push({ code: errorCode(error), detail: entry.name });
        }
      });
      return { items: rows.filter(row => row !== undefined), problems };
    },
    async prepare({ id, action }) {
      const key = restOf(id);
      if (action !== 'restore' || !key || !RESTORE_RECEIPT_PATTERN.test('restore-' + key + '.json'))
        throw new Error('invalid-target');
      const record = await readReceipt(ctx, key);
      if (!record) throw new Error('restore-changed');
      const { file, text, target, backup, kind, stamp } = record;
      const check = async () => {
        if (await ctx.machine.readEntryKind(target)) throw new Error('restore-occupied');
        if (
          (await ctx.machine.readEntryKind(backup, 'exact-name')) !== kind ||
          (await ctx.machine.treeStamp(backup)) !== stamp
        )
          throw new Error('restore-changed');
        unchanged(await ctx.machine.read(file), text);
      };
      await check();
      const move = transition({
        changes: [
          { code: 'restore-from', detail: backup },
          { code: 'restore-to', detail: target },
        ],
        observe: async () => ({
          current: await ctx.machine.readEntryKind(target),
          saved: await ctx.machine.readEntryKind(backup),
          stamp: await ctx.machine.treeStamp(target),
        }),
        intact: state => !state.current && state.saved === kind,
        done: state => !state.saved && state.current === kind && state.stamp === stamp,
        codes: { drift: 'target-changed', unconfirmed: 'operation-unconfirmed' },
        effects: { done: { code: 'entry-restored', detail: target } },
        preflight: check,
        write: () => ctx.effects.removeTree(backup, stamp, target),
      });
      const consumeRecord = transition({
        changes: [{ code: 'restore-record', detail: file }],
        observe: () => ctx.machine.read(file),
        intact: current => current === text,
        satisfied: current => current === null,
        done: current => current === null,
        codes: { drift: 'restore-changed', unconfirmed: 'restore-record-stale' },
        effects: {},
        write: () => ctx.effects.removeFile(file, createHash('sha256').update(text).digest('hex')),
      });
      return { ...sequence([move, consumeRecord]), title: record.title, entryPaths: [target] };
    },
  };
}

const isCommand = (entry: FileEntry) => entry.kind === 'link' || (entry.kind === 'file' && entry.name.endsWith('.md'));

/** 按原始文件名索引本次移出预览的目录 */
export function createEntryLookup(ctx: Context) {
  const directories = new Map<string, Promise<ReadonlyMap<string, FileEntry>>>();
  return async (parent: string, name: string) => {
    let entries = directories.get(parent);
    if (!entries) {
      entries = ctx.machine.entries(parent).then(children => new Map(children.map(child => [child.name, child])));
      directories.set(parent, entries);
    }
    return (await entries).get(name);
  };
}

/** 按相对路径发现用户命令 */
export function createCommandsDomain(ctx: Context): Domain {
  const root = path.join(ctx.claudeRoot, 'commands');
  const findChildEntry = createEntryLookup(ctx);
  return {
    async inspect(scope) {
      if (scope === 'install') return { items: [], problems: [] };
      const items: Item[] = [];
      const problems: Change[] = [];
      /** 递归查找命令并记录目录错误 */
      async function collectCommands(parent: string) {
        let entries;
        try {
          entries = await ctx.machine.entries(parent);
        } catch (error) {
          problems.push({ code: errorCode(error), detail: parent });
          return;
        }
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue;
          const location = path.join(parent, entry.name);
          if (entry.kind === 'directory') await collectCommands(location);
          else if (isCommand(entry)) {
            const name = path.relative(root, location).split(path.sep).join('/');
            items.push({
              id: 'command:' + name,
              title: name,
              location,
              kind: 'command',
              canUninstall: true,
              facts: [{ code: entry.kind === 'link' ? 'entry-link' : 'entry-exists' }],
            });
          }
        }
      }
      await collectCommands(root);
      return { items, problems };
    },
    async prepare(selection) {
      if (selection.action !== 'detach') throw new Error('action-unavailable');
      const parts = restOf(selection.id)?.split('/');
      if (
        !parts?.length ||
        parts.some(
          part =>
            !part || part.startsWith('.') || (ctx.platform === 'win32' && (part.includes('\\') || part.includes(':'))),
        )
      )
        throw new Error('invalid-target');
      let parent = root;
      const name = parts.pop();
      if (!name) throw new Error('invalid-target');
      for (const part of parts) {
        if ((await findChildEntry(parent, part))?.kind !== 'directory') throw new Error('no-connection');
        parent = path.join(parent, part);
      }
      const entry = await findChildEntry(parent, name);
      if (!entry || !isCommand(entry)) throw new Error('no-connection');
      const location = path.join(parent, name);
      const stamp = await ctx.machine.treeStamp(location);
      if (stamp === null) throw new Error('no-connection');
      return disableEntry(ctx, location, stamp, { kind: entry.kind });
    },
  };
}
