import { step, sequence } from './work.js';
import type { Check } from './work.js';
import { confirmation, transition } from './transition.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { treeFilesStamp, isObject, errorCode } from './machine.js';
import type { FileEntry, TreeFile } from './machine.js';
import { SKILL_ENTRY } from './management-catalog.js';
import { isReadStop, json, unchanged } from './model.js';
import type { Context, Prepared } from './model.js';
import { jsonFingerprint } from './frozen-json.js';
import { disableEntry } from './local-entries.js';
const REVISION_DISPLAY_LENGTH = 12;
/** 准备时冻结的技能目录及来源记录，用于执行前比较 */
interface SkillTarget {
  readonly name: string;
  readonly directory: string;
  readonly stamp: string | null;
  readonly sourceRecord: unknown;
}
/** 待部署的固定来源版本与载荷，stamp 须对应 files 的完整树摘要 */
interface SkillSource {
  readonly repository: string;
  readonly revision: string;
  readonly files: readonly TreeFile[];
  readonly stamp: string;
}

/** 返回技能来源记录路径，不读取或创建文件 */
const sourcesFile = (ctx: Context) => path.join(ctx.storage, 'sources.json');
/**
 * 读取当前来源登记
 *
 * @returns 目录路径到来源记录的只读映射；文件缺失时为空对象
 * @throws Error - 保留取消与读作用域超时，其余格式或读取失败收敛为 source-metadata-unavailable
 */
export async function readSkillSources(ctx: Context): Promise<Readonly<Record<string, unknown>>> {
  try {
    return await json(ctx.machine, sourcesFile(ctx));
  } catch (error) {
    if (isReadStop(errorCode(error))) throw error;
    throw new Error('source-metadata-unavailable', { cause: error });
  }
}

const replacedDirectory = (ctx: Context) => path.join(ctx.storage, 'replaced');
/** 仅在仓库匹配且现存目录摘要等于记录摘要时确认受管归属 */
export function ownsSkill(record: unknown, repository: string | undefined, stamp: string | null) {
  return repository !== undefined && stamp !== null && skillSourceMatches(record, repository) && record.stamp === stamp;
}
/**
 * 校验已有来源记录与目标仓库一致，允许尚无记录
 *
 * @throws Error - 已有记录无法证明属于该仓库时抛出 integration-source-conflict
 */
export function checkSkillSource(record: unknown, repository: string) {
  if (record !== undefined && !skillSourceMatches(record, repository)) throw new Error('integration-source-conflict');
}

/**
 * 复核并保留已有技能目录
 *
 * @param before - 执行及最终核验时须匹配的目录摘要
 * @remarks 不写文件或查询更新，目录变化记为执行问题
 */
export function currentSkill(ctx: Context, name: string, directory: string, before: string): Prepared {
  const installed = confirmation([{ code: 'skill-current', detail: name }], async () => {
    unchanged(await ctx.machine.treeStamp(directory), before);
    return [{ state: 'kept', code: 'skill-current', detail: name }];
  });
  return { ...installed, skillDirectories: [directory] };
}
/**
 * 准备替换技能树、保留旧目录并登记来源
 *
 * @param target - 已获替换许可的目录、原摘要和来源记录
 * @param source - 含非空根级 SKILL.md 的文件树，派发前须匹配摘要
 * @returns 延迟流程及覆盖目录，准备时只生成保留路径
 * @remarks 执行时复核目标、来源记录和保留副本；登记失败仅报告元数据问题
 * 取消不回滚目录或副本
 */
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
    done: ({ stamp, preserved }, clean) =>
      stamp === expectedStamp && (before !== expectedStamp || clean) && preserved === before,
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
/**
 * 为内容匹配的目录补记来源，不替换文件
 *
 * @remarks 目录摘要不匹配时阻止补记
 * 登记漂移或读写失败时报告 source-metadata-unavailable
 */
export function repairSkillSource(ctx: Context, target: SkillTarget, source: SkillSource): Prepared {
  const recorded = recordSource(ctx, target, source);
  return { ...recorded, skillDirectories: [target.directory] };
}
/** 按预览的摘要、入口类型和来源登记复核并移出技能，移出成功后清理原登记 */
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
/**
 * 校验技能入口存在并计算完整载荷的树摘要
 *
 * @throws Error - 根目录缺少 SKILL.md 或入口只有空白时抛出 skill-payload-missing
 * 路径无效时沿用树摘要校验错误
 */
export function skillFilesStamp(files: readonly TreeFile[]): string {
  if (!files.some(file => file.path === SKILL_ENTRY && Buffer.from(file.data).toString('utf8').trim()))
    throw new Error('skill-payload-missing');
  return treeFilesStamp(files);
}
/** 技能来源登记的冻结摘要和拟提交的来源 */
interface SkillSourceChange {
  readonly directory: string;
  readonly expectedDigest: string;
  readonly source: Pick<SkillSource, 'repository' | 'revision' | 'stamp'> | undefined;
}

/**
 * 在一次 JSON 写入中按冻结摘要更新技能来源
 *
 * @param changes - 包含缺失记录的预期摘要；来源为 undefined 时删除对应登记
 * @throws Error - 任一来源记录漂移时以 target-changed 拒绝整笔更新，底层读写失败原样传播
 * @remarks 受写入作用域约束，取消后停止派发登记操作
 */
export async function writeSkillSources(ctx: Context, changes: readonly SkillSourceChange[]) {
  await ctx.effects.editJson(sourcesFile(ctx), current => {
    for (const { directory, expectedDigest, source } of changes) {
      unchanged(jsonFingerprint(current[directory]), expectedDigest);
      if (source) current[directory] = source;
      else delete current[directory];
    }
  });
}
/** 更新可恢复的来源元数据，失败时不撤销已核验的内容变更 */
function recordSource(ctx: Context, target: SkillTarget, source?: SkillSource) {
  let metadataUnavailable = false;
  const recordChange: SkillSourceChange = {
    directory: target.directory,
    expectedDigest: jsonFingerprint(target.sourceRecord),
    source: source ? { repository: source.repository, revision: source.revision, stamp: source.stamp } : undefined,
  };
  const unavailableEffects = [{ state: 'kept', code: 'source-metadata-unavailable' }] as const;
  const unavailable = (): Check => {
    metadataUnavailable = true;
    return { state: 'complete', effects: unavailableEffects };
  };
  return step(
    source ? [{ code: 'skill-source-repair', detail: target.name }] : [],
    async () => {
      if (recordChange.source)
        unchanged(await ctx.machine.treeStamp(recordChange.directory), recordChange.source.stamp);
      if (metadataUnavailable) return unavailable();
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
        metadataUnavailable = true;
      }
      return {
        receipt: { kind: 'returned', failure: null },
        ...(metadataUnavailable && source ? { effects: unavailableEffects } : {}),
      };
    },
  );
}
/** 对照冻结记录，拒绝覆盖预览后发生变化的来源登记 */
async function unchangedSource(ctx: Context, directory: string, record: unknown) {
  unchanged(jsonFingerprint((await json(ctx.machine, sourcesFile(ctx)))[directory]), jsonFingerprint(record));
}

/** 按仓库身份匹配登记，文件摘要由调用方另行核对 */
function skillSourceMatches(record: unknown, repository: string): record is Record<string, unknown> {
  return isObject(record) && record.repository === repository;
}
