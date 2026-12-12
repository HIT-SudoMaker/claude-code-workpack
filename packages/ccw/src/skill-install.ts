import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SKILL_ENTRY, skillSourceFor } from './management-catalog.js';
import type { SkillSuite } from './management-catalog.js';
import { isObject, isGitRevision, errorCode } from './machine.js';
import type { FileEntry, SkillSourceRequest, SkillSourceSnapshot, TreeFile } from './machine.js';
import { json, object, success, normalizePath, unchanged, cancelled, isReadStop } from './model.js';
import type { Change, Context, Prepared, Effect, SkillSelection } from './model.js';
import {
  readSkillSources,
  ownsSkill,
  checkSkillSource,
  skillFilesStamp,
  writeSkillSources,
  verifySkillRoots,
} from './skill-files.js';
import { step, diagnoseVerificationException } from './work.js';
import type { Receipt, Work } from './work.js';
import { jsonFingerprint } from './frozen-json.js';

const ASSET_ROOT = fileURLToPath(new URL('../assets/', import.meta.url));
const MAX_SKILL_DIRECTORY_LENGTH = 255;

interface SkillSource {
  readonly repository: string;
  readonly revision: string;
  readonly address: string;
  readonly folder?: string;
  readonly stamp?: string | null;
}

type SkillMember = ReturnType<typeof normalizeMembers>[number];
type RefreshSelection = { readonly member: string } | { readonly suite: SkillSuite; readonly choice?: SkillSelection };

/** 划分主组与其他可选成员 */
function groupMembers(available: readonly SkillMember[], group: string) {
  const mainGroup = normalizeGroup(group);
  const main = available.filter(member => normalizeGroup(member.group) === mainGroup);
  if (!main.length) throw new Error('skill-group-missing');
  const other = available.filter(member => !member.group || normalizeGroup(member.group) === 'general');
  return { main, other };
}

/** 校验并筛选安装成员 */
function selectMembers(available: readonly SkillMember[], selection: RefreshSelection): readonly SkillMember[] {
  if ('member' in selection) return available.filter(member => member.directory === selection.member);
  const { suite, choice } = selection;
  if (suite.group !== undefined) {
    const { main, other } = groupMembers(available, suite.group);
    if (!choice) return main;
    const requested = new Set(choice.other);
    const extra = other.filter(member => requested.has(member.directory));
    if (requested.size !== choice.other.length || extra.length !== requested.size)
      throw new Error('skill-selection-invalid');
    return [...(choice.main ? main : []), ...extra];
  }
  return Object.keys(suite.members).map(name => {
    const match = available.find(member => member.directory === name && member.name === name);
    if (!match) throw new SkillProblem('skill-required-missing', name);
    return match;
  });
}

/** 读取指定提交的技能分组 */
export async function groupedSkillSource(ctx: Context, suite: SkillSuite) {
  if (!suite.group) throw new Error('unknown-selection');
  const source = await remoteSource(ctx, suite.repository, suite.folder);
  const { available } = await discoverSkills(ctx, source);
  const { main, other } = groupMembers(available, suite.group);
  return {
    revision: source.revision,
    main: main.map(item => item.directory),
    other: other.map(item => item.directory),
  };
}

/** 发现技能并固定暂存来源 */
async function discoverSkills(ctx: Context, source: SkillSource) {
  const readSource = ctx.machine.skillSource;
  if (!readSource) throw new Error('skill-source-unavailable');
  const request: SkillSourceRequest = {
    address: source.address,
    ...(source.stamp === undefined ? { revision: source.revision, folder: source.folder ?? '' } : {}),
  };
  const available = normalizeMembers(await readSource(request));
  const snapshot = (members: readonly SkillMember[]) => new Map(members.map(member => [member.directory, member]));
  return {
    available,
    load: async (selected: readonly string[], signal?: AbortSignal) => {
      const candidate = await readSource({ ...request, selected }, signal ? { signal } : undefined);
      unchanged(snapshot(normalizeMembers(candidate)), snapshot(available));
      return candidate.payloads;
    },
  };
}

/** 创建技能安装器 */
export function createSkillInstaller(ctx: Context) {
  return {
    /** 准备安装单个技能 */
    async member(name: string) {
      validateSkillName(name);
      const records = await readSkillSources(ctx);
      const record = records[path.join(ctx.claudeRoot, 'skills', name)];
      const origin = skillSourceFor(name, isObject(record) ? record.repository : undefined);
      if (!origin) throw new Error('not-in-update-catalog');
      if (origin.kind === 'bundled') {
        const address = path.dirname(path.join(ASSET_ROOT, origin.asset));
        return prepareSkillRefresh(ctx, { ...origin, address, stamp: await ctx.machine.treeStamp(address) }, records, {
          member: name,
        });
      }
      if (!origin.canInstallSeparately) throw new Error('skill-suite-required');
      return prepareSkillRefresh(ctx, await remoteSource(ctx, origin.repository, origin.folder), records, {
        member: name,
      });
    },
    /** 准备安装套件或选定分组 */
    async suite(suite: SkillSuite, choice?: SkillSelection) {
      if (
        choice !== undefined &&
        (!suite.group ||
          !choice ||
          typeof choice.main !== 'boolean' ||
          !Array.isArray(choice.other) ||
          typeof choice.revision !== 'string' ||
          !isGitRevision(choice.revision))
      )
        throw new Error('skill-selection-invalid');
      const records = await readSkillSources(ctx);
      const source = await remoteSource(ctx, suite.repository, suite.folder);
      if (choice && choice.revision !== source.revision) throw new Error('skill-list-changed');
      return prepareSkillRefresh(ctx, source, records, { suite, ...(choice ? { choice } : {}) });
    },
  };
}

/** 准备技能更新并复用暂存文件 */
async function prepareSkillRefresh(
  ctx: Context,
  source: SkillSource,
  records: Readonly<Record<string, unknown>>,
  selection: RefreshSelection,
): Promise<Prepared> {
  const { available, load } = await discoverSkills(ctx, source);
  const members = selectMembers(available, selection);
  if (!members.length) throw new Error('skill-selection-invalid');
  if (members.some(member => member.hasDuplicates)) throw new Error('skill-name-conflict');
  if (members.some(skill => skill.name.startsWith('-') || skill.name === '*'))
    throw new Error('skill-cli-output-invalid');
  const installNames = new Map(members.map(skill => [skill.directory, skill.name]));
  let staged: ReturnType<typeof load> | undefined;
  const stage = (signal?: AbortSignal) => (staged ??= load([...installNames.values()], signal));

  const { planned, verifyBefore, verifyRoot } = await freezeTargets(ctx, source, records, installNames);
  // 判断预览是否需要候选文件
  const needsCandidate = (target: RefreshTarget) =>
    target.canOnlyConfirm ||
    (target.link?.stamp !== undefined &&
      target.record !== undefined &&
      !ownsSkill(target.record, source.repository, target.link.stamp));
  const stageCandidates = async (signal?: AbortSignal) => {
    const payloads = await stage(signal);
    const selected = planned.map(target => {
      try {
        const files = payloads.get(target.name);
        if (!files) throw new Error('skill-payload-missing');
        const stamp = skillFilesStamp(files);
        return { target, files, record: { repository: source.repository, revision: source.revision, stamp } };
      } catch (error) {
        throw new SkillProblem(errorCode(error), target.name);
      }
    });
    if (payloads.size !== selected.length) throw new Error('skill-payload-missing');
    return selected;
  };
  const frozen = planned.some(needsCandidate) ? await stageCandidates() : undefined;
  for (const { target, record } of frozen ?? [])
    if (needsCandidate(target) && record.stamp !== (target.link?.stamp ?? target.before))
      throw new SkillProblem('local-edits-preserved', target.name);
  const operation = prepareStagedRefresh(ctx, {
    changes: previewRefresh(source.repository, selection, planned),
    verifyRoot,
    verifyBefore,
    async stage(signal) {
      const selected = await stageCandidates(signal);
      if (frozen)
        unchanged(
          selected.map(item => item.record),
          frozen.map(item => item.record),
        );
      return selected;
    },
  });
  return {
    ...operation,
    action: planned.some(target => target.before !== null) ? 'update' : 'install',
    skillDirectories: planned.map(target => target.directory),
  };
}

/** 固定技能入口、来源和锁记录 */
async function freezeTargets(
  ctx: Context,
  source: SkillSource,
  records: Readonly<Record<string, unknown>>,
  installNames: ReadonlyMap<string, string>,
) {
  const root = path.join(ctx.claudeRoot, 'skills');
  const readEntryKinds = async () => new Map((await ctx.machine.entries(root)).map(entry => [entry.name, entry.kind]));
  const sharedLockFile = path.join(ctx.home, '.agents/.skill-lock.json');
  const ccwLockFile = path.join(ctx.storage, 'skills/.skill-lock.json');
  // 仅记录选中成员的锁信息
  const readLocks = async () => {
    const selectedLock = async (file: string) => {
      const skills = object((await json(ctx.machine, file)).skills);
      return Object.fromEntries(Object.entries(skills).filter(([name]) => installNames.has(installedName(name))));
    };
    return Promise.all([selectedLock(sharedLockFile), selectedLock(ccwLockFile)]);
  };
  const locks = await readLocks();
  const entries = await readEntryKinds();
  const backupRoot = await skillBackupRoot(ctx, root);
  const planned: RefreshTarget[] = [];
  for (const name of installNames.keys()) {
    try {
      validateSkillName(name);
      const directory = path.join(root, name);
      const record = records[directory];
      const origin = skillSourceFor(name, source.repository);
      if (origin && origin.repository !== source.repository) throw new Error('integration-source-conflict');
      checkSkillSource(record, source.repository);
      const before = await ctx.machine.treeStamp(directory);
      const kind = entries.get(name);
      const target = { name, directory, record, before, kind };
      if (before === null && kind === undefined) {
        planned.push(target);
        continue;
      }
      if (before === null || (kind !== 'directory' && kind !== 'link')) throw new Error('local-edits-preserved');
      const isOwned = ownsSkill(record, source.repository, before);
      if (kind === 'directory' && !isOwned) {
        // 仅允许补登记
        planned.push({ ...target, canOnlyConfirm: true });
        continue;
      }
      const backupName = ('.ccw-skill-backup-' + randomUUID() + '-' + name).slice(0, MAX_SKILL_DIRECTORY_LENGTH);
      const backup = path.join(backupRoot, backupName);
      if (kind === 'link') {
        const link = await inspectSkillLink(ctx, name, directory, isOwned, locks[0], source.repository);
        planned.push({ ...target, backup, link });
      } else planned.push({ ...target, backup });
    } catch (error) {
      throw new SkillProblem(errorCode(error), name);
    }
  }

  const verifyRoot = () => verifySkillRoots(ctx, backupRoot);
  const verifyBefore = async (targets: readonly RefreshTarget[] = planned) => {
    await verifyRoot();
    if (targets.some(target => target.backup))
      unchanged(await ctx.machine.volumeId(backupRoot), await ctx.machine.volumeId(root));
    if (source.stamp !== undefined) unchanged(await ctx.machine.treeStamp(source.address), source.stamp);
    unchanged(await readLocks(), locks);
    const current = await readSkillSources(ctx);
    const currentEntries = await readEntryKinds();
    for (const target of targets) {
      unchanged(currentEntries.get(target.name), target.kind);
      unchanged(jsonFingerprint(current[target.directory]), jsonFingerprint(target.record));
      if (target.backup) unchanged(await ctx.machine.treeStamp(target.backup), null);
      if (target.link) {
        unchanged(await ctx.machine.realpath(target.directory), target.link.actual);
        if (target.link.stamp !== undefined)
          unchanged(await sharedSkillStamp(ctx, target.link.actual), target.link.stamp);
      }
      unchanged(await ctx.machine.treeStamp(target.directory), target.before);
    }
  };
  return { planned, verifyRoot, verifyBefore };
}

/** 生成技能更新预览 */
function previewRefresh(repository: string, selection: RefreshSelection, planned: readonly RefreshTarget[]) {
  const changes: Change[] = [];
  const isGrouped = 'suite' in selection && Boolean(selection.suite.group);
  if (isGrouped) {
    const other = selection.choice?.other.length ?? 0;
    const main = planned.length - other;
    const counts = [main ? '主组 ' + main + ' 个' : '', other ? '其他 ' + other + ' 个' : ''];
    changes.push({ code: 'skills-group-refresh', detail: counts.filter(Boolean).join(' · ') });
  }
  const code = 'suite' in selection && !isGrouped ? 'skills-refresh' : 'skill-source';
  changes.push({ code, detail: repository });
  changes.push(...planned.flatMap(previewTarget));
  return changes;
}

/** 技能错误码与成员目录名 */
export class SkillProblem extends Error {
  constructor(
    readonly code: string,
    readonly member: string,
  ) {
    super(code);
  }
}

/** 技能入口与共享目标快照 */
interface RefreshTarget {
  readonly name: string;
  readonly directory: string;
  readonly record: unknown;
  readonly before: string | null;
  readonly kind: FileEntry['kind'] | undefined;
  readonly link?: { readonly actual: string; readonly stamp?: string };
  readonly canOnlyConfirm?: boolean;
  readonly backup?: string;
}

/** 核验链接指向和来源 */
async function inspectSkillLink(
  ctx: Context,
  name: string,
  directory: string,
  isOwned: boolean,
  sharedLock: Readonly<Record<string, unknown>>,
  repository: string,
) {
  const actual = await ctx.machine.realpath(directory);
  if (actual === null) throw new Error('local-edits-preserved');
  if (isOwned) return { actual };
  const expected = path.join(ctx.home, '.agents', 'skills', name);
  const matches = Object.entries(sharedLock).filter(([key]) => installedName(key) === name);
  const lock = matches[0]?.[1];
  if (
    normalizePath(ctx.platform, actual) !== normalizePath(ctx.platform, expected) ||
    matches.length !== 1 ||
    !isObject(lock) ||
    lock.sourceType !== 'github' ||
    lock.source !== repository.replace('https://github.com/', '')
  )
    throw new Error('local-edits-preserved');
  return { actual, stamp: await sharedSkillStamp(ctx, actual) };
}

/** 逐层核验共享目录并拒绝内部链接 */
async function sharedSkillStamp(ctx: Context, directory: string) {
  const inspect = async (parent: string) => {
    const real = await ctx.machine.realpath(parent);
    if (real === null || normalizePath(ctx.platform, real) !== normalizePath(ctx.platform, parent))
      throw new Error('local-edits-preserved');
    const entries = await ctx.machine.entries(parent);
    if (parent === directory && !entries.some(entry => entry.name === SKILL_ENTRY && entry.kind === 'file'))
      throw new Error('local-edits-preserved');
    for (const entry of entries) {
      if (entry.kind === 'link') throw new Error('local-edits-preserved');
      if (entry.kind === 'directory') await inspect(path.join(parent, entry.name));
    }
  };
  await inspect(directory);
  if (!(await ctx.machine.read(path.join(directory, SKILL_ENTRY)))?.trim()) throw new Error('local-edits-preserved');
  const stamp = await ctx.machine.treeStamp(directory);
  if (stamp === null) throw new Error('local-edits-preserved');
  return stamp;
}

/** 选择同卷备份目录 */
async function skillBackupRoot(ctx: Context, root: string) {
  const [volume, storageVolume] = await Promise.all([ctx.machine.volumeId(root), ctx.machine.volumeId(ctx.storage)]);
  if (volume === storageVolume) return ctx.storage;
  if (volume === (await ctx.machine.volumeId(ctx.claudeRoot))) return ctx.claudeRoot;
  return path.join(root, '.ccw-replaced');
}

/** 生成单个入口的替换和恢复预览 */
function previewTarget(target: RefreshTarget): readonly Change[] {
  const detail = target.name;
  if (target.canOnlyConfirm) return [{ code: 'skill-preview-confirm', detail }];
  if (!target.backup) return [{ code: 'skill-preview-install', detail }];
  return [
    { code: target.link ? 'skill-preview-copy' : 'skill-preview-replace', detail },
    { code: 'skill-recovery-location', detail: target.backup },
  ];
}

interface Candidate {
  readonly target: RefreshTarget;
  readonly files: readonly TreeFile[];
  readonly record: { readonly repository: string; readonly revision: string; readonly stamp: string };
}

interface StagedRefresh {
  readonly changes: readonly Change[];
  readonly verifyBefore: (targets?: readonly RefreshTarget[]) => Promise<void>;
  readonly verifyRoot: () => Promise<void>;
  readonly stage: (signal?: AbortSignal) => Promise<readonly Candidate[]>;
}

/** 核验整套文件和登记后清理备份 */
function prepareStagedRefresh(ctx: Context, refresh: StagedRefresh): Work {
  const { changes, verifyBefore, verifyRoot, stage } = refresh;
  const published: Candidate[] = [];
  let isRegistered = false;
  const matchesEntry = async (location: string, stamp: string, kind: FileEntry['kind'] | undefined) => {
    if ((await ctx.machine.treeStamp(location)) !== stamp) return false;
    const entry = (await ctx.machine.entries(path.dirname(location))).find(
      entry => entry.name === path.basename(location),
    );
    return entry?.kind === kind;
  };
  const hasBackup = async ({ backup, before, kind }: RefreshTarget) =>
    backup !== undefined && before !== null && matchesEntry(backup, before, kind);
  const verifyInstalled = async (items: readonly Candidate[] = published) => {
    await verifyRoot();
    for (const { target, record } of items) {
      if (!(await matchesEntry(target.directory, record.stamp, 'directory'))) throw new Error('target-changed');
    }
  };
  const pendingRecords = async (items: readonly Candidate[] = published) => {
    const records = await readSkillSources(ctx);
    return items.filter(({ target, record }) => jsonFingerprint(records[target.directory]) !== jsonFingerprint(record));
  };
  return step(
    changes,
    async attempt => {
      if (attempt.phase === 'pending') {
        await verifyBefore();
        return { state: 'ready' };
      }
      if (attempt.receipt.failure) return { state: 'blocked', problem: attempt.receipt.failure };
      await verifyInstalled();
      if (isRegistered && (await pendingRecords()).length) return { state: 'blocked', problem: 'target-changed' };
      return { state: 'complete' };
    },
    async (signal, verify) => {
      const effects: Effect[] = [];
      // 跟踪待清理的备份
      const recovery = new Set<Candidate>();
      const reportPending = (pending: readonly Candidate[]) => {
        if (pending.length)
          effects.push({
            state: 'kept',
            code: 'source-metadata-unavailable',
            detail: pending.map(({ target }) => target.name).join('、'),
          });
      };

      async function publish(candidate: Candidate) {
        const { target, files, record } = candidate;
        cancelled(signal);
        await verifyBefore([target]);
        if (target.canOnlyConfirm) {
          unchanged(record.stamp, target.before);
          effects.push({ state: 'kept', code: 'skill-current', detail: target.name });
          published.push(candidate);
          return;
        }
        if (target.before !== null && !target.backup) throw new Error('local-edits-preserved');
        unchanged(skillFilesStamp(files), record.stamp);
        if (target.backup) recovery.add(candidate);
        let receipt: Receipt;
        try {
          await ctx.effects.replaceTree(target.directory, files, target.before, target.backup);
          receipt = { kind: 'returned', failure: null };
        } catch (error) {
          receipt = { kind: 'unknown', failure: errorCode(error) };
        }
        const isInstalled = await verify(async () => {
          await verifyRoot();
          return (
            (!target.backup || (await hasBackup(target))) && matchesEntry(target.directory, record.stamp, 'directory')
          );
        }).catch(error => {
          const problem = diagnoseVerificationException(receipt, error);
          throw new SkillProblem(receipt.failure === 'cancelled' ? 'cancelled' : problem, target.name);
        });
        if (!isInstalled) throw new SkillProblem(receipt.failure ?? 'skill-install-unconfirmed', target.name);
        effects.push({ state: 'done', code: 'skill-installed', detail: target.name });
        published.push(candidate);
        if (receipt.failure === 'cancelled') throw new Error('cancelled');
      }

      async function registerPublished() {
        const updates = published.map(({ target, record }) => ({
          directory: target.directory,
          expectedDigest: jsonFingerprint(target.record),
          source: record,
        }));
        if (updates.some(update => update.expectedDigest !== jsonFingerprint(update.source))) {
          try {
            await writeSkillSources(ctx, updates);
          } catch (error) {
            // 传递取消和超时错误
            if (isReadStop(errorCode(error))) throw error;
          }
        }
        const pending = await verify(pendingRecords).catch(error => {
          if (isReadStop(errorCode(error))) throw error;
          return published;
        });
        isRegistered = !pending.length;
        reportPending(pending);
      }

      // 删除前复核入口、登记和备份
      async function removeBackups() {
        await verify(async () => {
          await verifyInstalled();
          for (const { target } of recovery) if (!(await hasBackup(target))) throw new Error('target-changed');
        });
        for (const candidate of recovery) {
          const { backup, before } = candidate.target;
          if (!backup || before === null) continue;
          cancelled(signal);
          await verify(async () => {
            await verifyInstalled([candidate]);
            if ((await pendingRecords([candidate])).length || !(await hasBackup(candidate.target)))
              throw new Error('target-changed');
          });
          await ctx.effects.removeTree(backup, before);
          await verify(async () => unchanged(await ctx.machine.treeStamp(backup), null));
          recovery.delete(candidate);
        }
      }

      async function reportBackups() {
        for (const { target } of recovery) {
          if (!target.backup) continue;
          // 复核旧副本的保留状态
          const isPreserved = await verify(() => hasBackup(target)).catch(() => undefined);
          if (isPreserved === undefined)
            effects.push({ state: 'kept', code: 'skill-recovery-unconfirmed', detail: target.backup });
          else if (isPreserved)
            effects.push({
              state: 'kept',
              code: target.link ? 'skill-link-preserved-at' : 'preserved-at',
              detail: target.backup,
            });
        }
      }

      let failure: string | null = null;
      try {
        const candidates = await stage(signal);
        await verifyBefore();
        for (const candidate of candidates) await publish(candidate);
        cancelled(signal);
        await verify(verifyInstalled);
        await registerPublished();
        cancelled(signal);
        if (isRegistered) await removeBackups();
      } catch (error) {
        failure = signal?.aborted ? 'cancelled' : errorCode(error);
        if (published.length && !isRegistered && !effects.some(effect => effect.code === 'source-metadata-unavailable'))
          reportPending(await verify(pendingRecords).catch(() => published));
      }
      await reportBackups();
      return { receipt: failure === null ? { kind: 'returned', failure } : { kind: 'unknown', failure }, effects };
    },
  );
}

/** 规范化来源成员 */
function normalizeMembers(snapshot: SkillSourceSnapshot) {
  const directories = new Set<string>();
  return snapshot.members.map(member => {
    const directory = installedName(member.name);
    validateSkillName(directory);
    if (directories.has(directory)) throw new Error('skill-name-conflict');
    directories.add(directory);
    return {
      name: member.name,
      directory,
      group: member.group,
      sourcePath: member.path,
      hasDuplicates: member.hasDuplicates,
    };
  });
}

/** 规范化分组名称 */
function normalizeGroup(group: string | undefined) {
  return group?.toLowerCase().replace(/\s+/g, '-');
}

/** 按上游规则生成技能目录名 */
function installedName(name: string) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9._]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, MAX_SKILL_DIRECTORY_LENGTH) || 'unnamed-skill'
  );
}

/** 固定远程 HEAD 对应的提交 */
async function remoteSource(ctx: Context, repository: string, folder: string): Promise<SkillSource> {
  const revision = success(await ctx.machine.execute('git', ['ls-remote', repository, 'HEAD'])).split(/\s+/)[0];
  if (!revision || !isGitRevision(revision)) throw new Error('source-unavailable');
  const root = `${repository}/tree/${revision}`;
  return { repository, revision, address: folder ? root + '/' + folder : root, folder };
}

/** 校验技能目录名 */
function validateSkillName(name: string) {
  if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') throw new Error('invalid-target');
}
