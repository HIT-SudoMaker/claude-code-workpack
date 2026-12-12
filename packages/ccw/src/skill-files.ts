import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { step, sequence } from './work.js';
import type { Check } from './work.js';
import { confirmation, transition } from './transition.js';
import { treeFilesStamp, isObject, errorCode } from './machine.js';
import type { FileEntry, TreeFile } from './machine.js';
import { SKILL_ENTRY } from './management-catalog.js';
import { isReadStop, json, normalizePath, unchanged } from './model.js';
import type { Context, Prepared } from './model.js';
import { jsonFingerprint } from './frozen-json.js';
import { disableEntry } from './local-entries.js';

const REVISION_DISPLAY_LENGTH = 12;

/** 技能目录与来源快照 */
interface SkillTarget {
  readonly name: string;
  readonly directory: string;
  readonly stamp: string | null;
  readonly sourceRecord: unknown;
}

/** 待部署的技能版本、文件和摘要 */
interface SkillSource {
  readonly repository: string;
  readonly revision: string;
  readonly files: readonly TreeFile[];
  readonly stamp: string;
}

/** 核对技能、登记和备份目录 */
export async function verifySkillRoots(ctx: Context, backupRoot?: string) {
  const root = path.join(ctx.claudeRoot, 'skills');
  const shared = normalizePath(ctx.platform, path.join(ctx.home, '.agents', 'skills'));
  const target = normalizePath(ctx.platform, root);
  if (target === shared || target.startsWith(shared + path.sep) || shared.startsWith(target + path.sep))
    throw new Error('invalid-config-root');
  const roots = new Set([root, ctx.storage, path.join(ctx.storage, 'skills')]);
  if (backupRoot) roots.add(backupRoot);
  for (const directory of roots) {
    let parent = directory;
    while (true) {
      const real = await ctx.machine.realpath(parent);
      if (real !== null) {
        if (normalizePath(ctx.platform, real) !== normalizePath(ctx.platform, parent)) throw new Error('linked-parent');
        break;
      }
      const ancestor = path.dirname(parent);
      if (ancestor === parent) throw new Error('invalid-config-root');
      parent = ancestor;
    }
  }
}

/** 获取来源登记路径 */
const sourcesFile = (ctx: Context) => path.join(ctx.storage, 'sources.json');

/** 读取技能来源登记 */
export async function readSkillSources(ctx: Context): Promise<Readonly<Record<string, unknown>>> {
  try {
    return await json(ctx.machine, sourcesFile(ctx));
  } catch (error) {
    if (isReadStop(errorCode(error))) throw error;
    throw new Error('source-metadata-unavailable', { cause: error });
  }
}

const replacedDirectory = (ctx: Context) => path.join(ctx.storage, 'replaced');

/** 按仓库和目录摘要核验技能归属 */
export function ownsSkill(record: unknown, repository: string | undefined, stamp: string | null) {
  return repository !== undefined && stamp !== null && skillSourceMatches(record, repository) && record.stamp === stamp;
}

/** 核对已登记的来源仓库 */
export function checkSkillSource(record: unknown, repository: string) {
  if (record !== undefined && !skillSourceMatches(record, repository)) throw new Error('integration-source-conflict');
}

/** 复核并保留现有技能目录 */
export function currentSkill(ctx: Context, name: string, directory: string, before: string): Prepared {
  const installed = confirmation([{ code: 'skill-current', detail: name }], async () => {
    unchanged(await ctx.machine.treeStamp(directory), before);
    return [{ state: 'kept', code: 'skill-current', detail: name }];
  });
  return { ...installed, skillDirectories: [directory] };
}

/** 准备替换技能目录并登记来源 */
export function prepareSkillFiles(ctx: Context, target: SkillTarget, source: SkillSource): Prepared {
  const { name, directory, stamp: before } = target;
  const destination = before === null ? null : path.join(replacedDirectory(ctx), randomUUID() + '-' + name);
  const expectedStamp = source.stamp;
  const installed = transition({
    changes: [
      { code: 'skill-install', detail: name + ' · ' + source.revision.slice(0, REVISION_DISPLAY_LENGTH) },
      ...(destination ? [{ code: 'preserved-at', detail: destination }] : []),
    ],
    observe: async receipt => {
      const stamp = await ctx.machine.treeStamp(directory);
      const preserved = destination === null ? before : await ctx.machine.treeStamp(destination);
      if (!receipt) await unchangedSource(ctx, directory, target.sourceRecord);
      return { stamp, preserved };
    },
    intact: ({ stamp }) => stamp === before,
    satisfied: ({ stamp, preserved }) => stamp === expectedStamp && before !== expectedStamp && preserved === before,
    done: ({ stamp, preserved }, hasSuccessReceipt) =>
      stamp === expectedStamp && (before !== expectedStamp || hasSuccessReceipt) && preserved === before,
    diagnose: ({ stamp, preserved }) =>
      stamp !== before || (stamp === expectedStamp && preserved !== before)
        ? 'target-changed'
        : 'operation-unconfirmed',
    codes: { drift: 'target-changed', unconfirmed: 'operation-unconfirmed' },
    effects: { done: { code: 'skill-installed', detail: name } },
    preflight: async () => {
      unchanged(skillFilesStamp(source.files), expectedStamp);
      await unchangedSource(ctx, directory, target.sourceRecord);
    },
    write: () => ctx.effects.replaceTree(directory, source.files, before, destination ?? undefined),
  });
  const recorded = recordSource(ctx, target, source);
  return { ...sequence([installed, recorded]), skillDirectories: [directory] };
}

/** 为内容匹配的目录补记来源 */
export function repairSkillSource(ctx: Context, target: SkillTarget, source: SkillSource): Prepared {
  const recorded = recordSource(ctx, target, source);
  return { ...recorded, skillDirectories: [target.directory] };
}

/** 复核并移出技能，清除对应登记 */
export async function disableSkillEntry(
  ctx: Context,
  directory: string,
  before: string,
  sourceRecord: unknown,
  kind?: FileEntry['kind'],
): Promise<Prepared> {
  const disabled = await disableEntry(ctx, directory, before, {
    ...(kind ? { kind } : {}),
    guard: () => unchangedSource(ctx, directory, sourceRecord),
  });
  const removed = recordSource(ctx, { name: path.basename(directory), directory, stamp: before, sourceRecord });
  return {
    ...sequence([disabled, removed]),
    skillDirectories: [directory],
  };
}

/** 校验技能入口并计算文件树摘要 */
export function skillFilesStamp(files: readonly TreeFile[]): string {
  if (!files.some(file => file.path === SKILL_ENTRY && Buffer.from(file.data).toString('utf8').trim()))
    throw new Error('skill-payload-missing');
  return treeFilesStamp(files);
}

/** 来源登记快照与待写入记录 */
interface SkillSourceChange {
  readonly directory: string;
  readonly expectedDigest: string;
  readonly source: Pick<SkillSource, 'repository' | 'revision' | 'stamp'> | undefined;
}

/** 按冻结摘要批量更新技能来源 */
export async function writeSkillSources(ctx: Context, changes: readonly SkillSourceChange[]) {
  await ctx.effects.editJson(sourcesFile(ctx), current => {
    for (const { directory, expectedDigest, source } of changes) {
      unchanged(jsonFingerprint(current[directory]), expectedDigest);
      if (source) current[directory] = source;
      else delete current[directory];
    }
  });
}

/** 更新技能来源登记 */
function recordSource(ctx: Context, target: SkillTarget, source?: SkillSource) {
  let isMetadataUnavailable = false;
  const recordChange: SkillSourceChange = {
    directory: target.directory,
    expectedDigest: jsonFingerprint(target.sourceRecord),
    source: source ? { repository: source.repository, revision: source.revision, stamp: source.stamp } : undefined,
  };
  const unavailableEffects = [{ state: 'kept', code: 'source-metadata-unavailable' }] as const;
  const unavailable = (): Check => {
    isMetadataUnavailable = true;
    return { state: 'complete', effects: unavailableEffects };
  };
  return step(
    source ? [{ code: 'skill-source-repair', detail: target.name }] : [],
    async () => {
      if (recordChange.source)
        unchanged(await ctx.machine.treeStamp(recordChange.directory), recordChange.source.stamp);
      if (isMetadataUnavailable) return unavailable();
      let current: unknown;
      try {
        current = (await readSkillSources(ctx))[recordChange.directory];
      } catch {
        return unavailable();
      }
      if (jsonFingerprint(current) === jsonFingerprint(recordChange.source))
        return source
          ? { state: 'complete', effects: [{ state: 'kept', code: 'skill-source-recorded' }] }
          : { state: 'complete' };
      if (jsonFingerprint(current) !== recordChange.expectedDigest) return unavailable();
      return { state: 'ready' };
    },
    async () => {
      try {
        await writeSkillSources(ctx, [recordChange]);
      } catch {
        isMetadataUnavailable = true;
      }
      return {
        receipt: { kind: 'returned', failure: null },
        ...(isMetadataUnavailable && source ? { effects: unavailableEffects } : {}),
      };
    },
  );
}

/** 复核来源登记快照 */
async function unchangedSource(ctx: Context, directory: string, record: unknown) {
  unchanged(jsonFingerprint((await json(ctx.machine, sourcesFile(ctx)))[directory]), jsonFingerprint(record));
}

/** 匹配来源仓库 */
function skillSourceMatches(record: unknown, repository: string): record is Record<string, unknown> {
  return isObject(record) && record.repository === repository;
}
