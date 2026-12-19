import path from 'node:path';
import { knownTitle } from './management-catalog.js';
import { requireClaudeStopped } from './claude-program.js';
import { errorCode } from './machine.js';
import type { FileEntry } from './machine.js';
import { mapReads } from './concurrent-reads.js';
import { cancelled, normalizePath, normalizePathCase, unchanged } from './model.js';
import type { Context, Effect, Inspection, Prepared, Selection } from './model.js';
import { step } from './work.js';

const CATEGORIES = ['cache', 'history', 'memory', 'backups', 'runtime'] as const;
type Category = (typeof CATEGORIES)[number];
type ProjectOwner = 'history' | 'memory';
const PROCESS_CHECK_INTERVAL_MS = 1000;
const PROCESS_CHECK_BATCH_SIZE = 64;
const SIZE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;
const BINARY_UNIT_BASE = 1024n;
const DIRECTORIES: Record<Category, readonly string[]> = {
  cache: ['cache', 'debug', 'image-cache', 'logs', 'paste-cache', 'statsig', 'usage-data'],
  history: ['file-history', 'shell-snapshots', 'sessions', 'projects'],
  memory: ['agent-memory', 'agent-memory-local', 'projects'],
  backups: ['backup', 'backups'],
  runtime: ['daemon/dispatch', 'daemon/pty-pids', 'jobs', 'session-env', 'tasks'],
};
const FILES: Record<Category, readonly string[]> = {
  cache: ['daemon.log', 'stats-cache.json'],
  history: ['history.jsonl'],
  memory: [],
  backups: [],
  runtime: ['daemon.lock', 'daemon.status.json'],
};

interface CleanupInventory {
  readonly files: string[];
  readonly directories: string[];
  readonly links: string[];
  totalSizeBytes: bigint;
}

function createEmptyInventory(): CleanupInventory {
  return { files: [], directories: [], links: [], totalSizeBytes: 0n };
}

/** 格式化字节数 */
function formatSizeBytes(sizeBytes: bigint) {
  let unitIndex = 0;
  let bytesPerUnit = 1n;
  while (sizeBytes >= bytesPerUnit * BINARY_UNIT_BASE && unitIndex < SIZE_UNITS.length - 1) {
    bytesPerUnit *= BINARY_UNIT_BASE;
    unitIndex++;
  }
  if (unitIndex === 0) return `${sizeBytes} B`;
  const sizeTenths = (sizeBytes * 10n + bytesPerUnit / 2n) / bytesPerUnit;
  return `${sizeTenths / 10n}.${sizeTenths % 10n} ${SIZE_UNITS[unitIndex]}`;
}

/** 按子目录优先顺序清点清理目标 */
async function collectCleanupInventory(
  ctx: Context,
  category: Category,
  projectOwner?: ProjectOwner,
  phase: 'preview' | 'current' = 'current',
): Promise<CleanupInventory> {
  const inventory = createEmptyInventory();
  const canonicalRoot = await ctx.machine.realpath(ctx.claudeRoot);
  if (
    canonicalRoot !== null &&
    normalizePath(ctx.platform, canonicalRoot) !== normalizePath(ctx.platform, ctx.claudeRoot)
  )
    throw new Error('linked-parent');
  const shouldAssumeOtherRemoved = phase === 'preview' && projectOwner === category;
  const entryKey = (name: string) => normalizePathCase(ctx.platform, name);
  const visitEntry = async (
    file: string,
    entry: FileEntry,
    level: 'projects' | 'project' | 'content' | 'other',
    output: CleanupInventory,
  ): Promise<boolean> => {
    const { kind, sizeBytes } = entry;
    const isContainer = level === 'project' || level === 'projects';
    const isInCategory = level === 'content' || (isContainer && category === 'history');
    if (kind === 'link') {
      if (isInCategory) output.links.push(file);
      return false;
    }
    if (kind === 'file') {
      if (isInCategory) {
        output.files.push(file);
        output.totalSizeBytes += sizeBytes;
      }
      return isInCategory || level === 'other' || shouldAssumeOtherRemoved;
    }
    // 由最后执行的类别清理共用目录
    let canRemoveDirectory = !isContainer || category === (projectOwner ?? 'history');
    const children = await ctx.machine.entries(file);
    if (level === 'projects') {
      const projects = await mapReads(children, async child => {
        const contents = createEmptyInventory();
        const canRemoveProject = await visitEntry(path.join(file, child.name), child, 'project', contents);
        return { contents, canRemoveProject };
      });
      for (const { contents, canRemoveProject } of projects) {
        if (!canRemoveProject) canRemoveDirectory = false;
        for (const target of contents.files) output.files.push(target);
        for (const target of contents.directories) output.directories.push(target);
        for (const target of contents.links) output.links.push(target);
        output.totalSizeBytes += contents.totalSizeBytes;
      }
    } else {
      for (const child of children) {
        const isOther = level === 'project' && (entryKey(child.name) === 'memory') !== (category === 'memory');
        if (isOther && !shouldAssumeOtherRemoved) {
          canRemoveDirectory = false;
          continue;
        }
        const nextLevel = isOther || level === 'other' ? 'other' : 'content';
        if (!(await visitEntry(path.join(file, child.name), child, nextLevel, output))) canRemoveDirectory = false;
      }
    }
    if (canRemoveDirectory && level !== 'other') output.directories.push(file);
    return canRemoveDirectory;
  };
  const rootEntries = await ctx.machine.entries(ctx.claudeRoot);
  const rootNames = new Set(rootEntries.map(entry => entryKey(entry.name)));
  const parents = new Map([[ctx.claudeRoot, rootEntries]]);
  for (const [kind, names] of [
    ['directory', DIRECTORIES[category]],
    ['file', FILES[category]],
  ] as const)
    for (const name of names) {
      const [first] = name.split('/');
      if (!first || !rootNames.has(entryKey(first))) continue;
      const file = path.join(ctx.claudeRoot, name);
      const canonicalPath = await ctx.machine.realpath(file);
      if (canonicalPath !== null && normalizePath(ctx.platform, canonicalPath) !== normalizePath(ctx.platform, file)) {
        inventory.links.push(file);
        continue;
      }
      const parent = path.dirname(file);
      let siblings = parents.get(parent);
      if (!siblings) {
        siblings = await ctx.machine.entries(parent);
        parents.set(parent, siblings);
      }
      const entry = siblings.find(entry => entry.name === path.basename(file));
      if (!entry) continue;
      if (entry.kind !== 'link' && entry.kind !== kind) throw new Error('cleanup-type-changed');
      await visitEntry(file, entry, name === 'projects' ? 'projects' : 'content', inventory);
    }
  return inventory;
}

/** 格式化清理明细 */
function formatCleanupSummary({ files, directories, totalSizeBytes }: CleanupInventory) {
  return `${files.length} 个文件 · ${directories.length} 个目录 · ${formatSizeBytes(totalSizeBytes)}`;
}

/** 检查可清理的 Claude 数据 */
export async function inspectClaudeData(ctx: Context): Promise<Inspection> {
  const items = await Promise.all(
    CATEGORIES.map(async category => {
      const item = {
        id: 'data:' + category,
        title: knownTitle('data:' + category),
        kind: 'data' as const,
        location: ctx.claudeRoot,
      };
      try {
        const inventory = await collectCleanupInventory(ctx, category);
        return {
          ...item,
          canClean: inventory.files.length > 0 || inventory.directories.length > 0,
          facts: [
            { code: 'data-size', detail: formatCleanupSummary(inventory) },
            ...(inventory.links.length ? [{ code: 'data-links-kept', detail: String(inventory.links.length) }] : []),
          ],
        };
      } catch (error) {
        return { ...item, canClean: false, facts: [], problem: errorCode(error) };
      }
    }),
  );
  return { items, problems: [] };
}

/** 按批次和时间间隔复查 Claude 进程 */
function createBatchCheck(ctx: Context, signal?: AbortSignal) {
  let remainingEntries = 0;
  let nextCheckMs = 0;
  return async () => {
    cancelled(signal);
    if (remainingEntries === 0 || performance.now() >= nextCheckMs) {
      await requireClaudeStopped(ctx, signal);
      remainingEntries = PROCESS_CHECK_BATCH_SIZE;
      nextCheckMs = performance.now() + PROCESS_CHECK_INTERVAL_MS;
    }
    remainingEntries--;
  };
}

/** 按清单顺序收集清理目标摘要 */
async function fingerprintFiles(ctx: Context, files: readonly string[], signal?: AbortSignal) {
  return mapReads(files, async file => {
    cancelled(signal);
    const stamp = await ctx.machine.fingerprint(file, signal);
    if (stamp === null) throw new Error('target-changed');
    return stamp;
  });
}

/** 创建共享进程检查的清理计划器 */
export function createCleanupPlanner(ctx: Context, selections: readonly Selection[]) {
  const historyIndex = selections.findIndex(item => item.id === 'data:history');
  const memoryIndex = selections.findIndex(item => item.id === 'data:memory');
  const projectOwner =
    historyIndex < 0 || memoryIndex < 0 ? undefined : historyIndex > memoryIndex ? 'history' : 'memory';
  let previewCheck: Promise<void> | undefined;
  const checkPreview = () => (previewCheck ??= requireClaudeStopped(ctx));
  return (selection: Selection) => prepareDataCleanup(ctx, selection, checkPreview, projectOwner);
}

/** 按类别准备清理计划 */
async function prepareDataCleanup(
  ctx: Context,
  selection: Selection,
  checkPreview: () => Promise<void>,
  projectOwner?: ProjectOwner,
): Promise<Prepared> {
  const category = CATEGORIES.find(value => selection.id === `data:${value}`);
  if (!category || selection.action !== 'clean') throw new Error('unknown-selection');
  const inventory = await collectCleanupInventory(ctx, category, projectOwner, 'preview');
  let directoriesToRemove = inventory.directories;
  await checkPreview();
  const fingerprints = await fingerprintFiles(ctx, inventory.files);
  return {
    ...step(
      [
        { code: 'data-delete', detail: formatCleanupSummary(inventory) },
        { code: 'data-root', detail: ctx.claudeRoot },
        { code: 'data-permanent' },
        { code: 'data-keep-configuration' },
        ...(inventory.links.length ? [{ code: 'data-links-kept', detail: String(inventory.links.length) }] : []),
      ],
      async attempt => {
        const current = await collectCleanupInventory(ctx, category, projectOwner);
        if (attempt.phase === 'pending') {
          unchanged(current.files, inventory.files);
          const directories = new Set(current.directories);
          const projects = path.join(ctx.claudeRoot, 'projects');
          // 保留前一类别仍在使用的项目目录
          directoriesToRemove = inventory.directories.filter(directory => {
            if (directories.has(directory)) return true;
            if (projectOwner === category && (directory === projects || path.dirname(directory) === projects))
              return false;
            throw new Error('target-changed');
          });
          return { state: 'ready' };
        }
        if (current.files.length || current.directories.length)
          return { state: 'blocked', problem: attempt.receipt.failure ?? 'cleanup-incomplete' };
        return { state: 'complete' };
      },
      async signal => {
        const effects: Effect[] = [];
        try {
          unchanged(await fingerprintFiles(ctx, inventory.files, signal), fingerprints);
          const checkBatch = createBatchCheck(ctx, signal);
          for (const [index, file] of inventory.files.entries()) {
            const fingerprint = fingerprints[index];
            if (!fingerprint) throw new Error('target-changed');
            await checkBatch();
            await ctx.effects.removeFile(file, fingerprint);
            effects.push({ state: 'done', code: 'data-file-removed', detail: file });
          }
          for (const directory of directoriesToRemove) {
            await checkBatch();
            await ctx.effects.removeEmptyDirectory(directory);
            effects.push({ state: 'done', code: 'data-directory-removed', detail: directory });
          }
          if (!effects.length) effects.push({ state: 'done', code: 'data-cleared' });
          if (inventory.links.length)
            effects.push({ state: 'kept', code: 'data-links-kept', detail: String(inventory.links.length) });
          return { receipt: { kind: 'returned' as const, failure: null }, effects };
        } catch (error) {
          return { receipt: { kind: 'unknown' as const, failure: errorCode(error) }, effects };
        }
      },
    ),
    action: 'clean',
  };
}
