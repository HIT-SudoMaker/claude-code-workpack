import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { errorCode } from './machine.js';
import type { FileEntry } from './machine.js';
import { restOf, unchanged } from './model.js';
import type { Change, Context, Domain, Item } from './model.js';
import { transition } from './transition.js';

/**
 * 准备将入口原样移至预览中的停用目录
 *
 * @param ctx - 提供配置路径及受限读写能力
 * @param entryPath - 要移出的文件、目录或链接路径
 * @param before - 所选入口的树摘要，移动前须再次匹配
 * @param options - 在派发前核对入口类型并执行来源守卫，任一检查失败即保留原入口
 * @returns 延迟执行的单次转换；完成后报告实际保留位置
 * @throws 无法读取文件系统设备号时在准备阶段拒绝
 * @remarks 链接按链接本身核验和移动，准备阶段不创建备份目录
 * 取消发生在派发前时不移动；移动已经发生时不回滚，由执行核心继续核验
 */
export async function disableEntry(
  ctx: Context,
  entryPath: string,
  before: string,
  options: { readonly kind?: FileEntry['kind']; readonly guard?: () => Promise<void> } = {},
) {
  const parent = path.dirname(entryPath);
  let backupRoot = path.join(ctx.storage, 'disabled');
  const [sourceVolume, backupVolume] = await Promise.all([
    ctx.machine.volumeId(parent),
    ctx.machine.volumeId(backupRoot),
  ]);
  if (sourceVolume !== backupVolume) {
    // 优先放在 Claude 的发现目录之外，独立挂载的子目录就近停用
    backupRoot = path.join(ctx.claudeRoot, '.ccw-disabled');
    if ((await ctx.machine.volumeId(backupRoot)) !== sourceVolume) backupRoot = path.join(parent, '.ccw-disabled');
  }
  const destination = path.join(backupRoot, randomUUID(), path.basename(entryPath));
  const check = async () => {
    if (options.kind)
      unchanged((await findChildEntry(ctx, path.dirname(entryPath), path.basename(entryPath)))?.kind, options.kind);
    await options.guard?.();
  };
  return transition({
    changes: [
      { code: 'entry-disable', detail: entryPath },
      { code: 'preserved-at', detail: destination },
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
    write: () => ctx.effects.removeTree(entryPath, before, destination),
  });
}

const isCommand = (entry: FileEntry) => entry.kind === 'link' || (entry.kind === 'file' && entry.name.endsWith('.md'));
const findChildEntry = async (ctx: Context, parent: string, name: string) =>
  (await ctx.machine.entries(parent)).find(candidate => candidate.name === name);

/** 按 Claude 的相对路径发现用户命令，保留命名空间，链接是遍历终点 */
export function createCommandsDomain(ctx: Context): Domain {
  const root = path.join(ctx.claudeRoot, 'commands');
  return {
    async inspect() {
      const items: Item[] = [];
      const problems: Change[] = [];
      /** 逐层查找命令，一个子目录失败时记录问题并继续其余目录 */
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
        if ((await findChildEntry(ctx, parent, part))?.kind !== 'directory') throw new Error('no-connection');
        parent = path.join(parent, part);
      }
      const entry = await findChildEntry(ctx, parent, name);
      if (!entry || !isCommand(entry)) throw new Error('no-connection');
      const location = path.join(parent, name);
      const stamp = await ctx.machine.treeStamp(location);
      if (stamp === null) throw new Error('no-connection');
      return disableEntry(ctx, location, stamp, { kind: entry.kind });
    },
  };
}
