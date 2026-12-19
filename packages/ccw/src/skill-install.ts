import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mapReads } from './concurrent-reads.js';
import { SKILL_ENTRY, skillSourceFor } from './management-catalog.js';
import type { SkillSuite } from './management-catalog.js';
import { isObject, isGitRevision, errorCode } from './machine.js';
import type { FileEntry, SkillSourceSnapshot, TreeFile } from './machine.js';
import { json, object, success, normalizePath, unchanged, cancelled, isReadStop } from './model.js';
import type { Action, Change, Context, Prepared, Effect } from './model.js';
import {
  readSkillSources,
  ownsSkill,
  checkSkillSource,
  REVISION_DISPLAY_LENGTH,
  skillFilesStamp,
  writeSkillSources,
  verifySkillRoots,
} from './skill-files.js';
import { step, diagnoseVerificationException } from './work.js';
import type { Receipt, Work } from './work.js';
import { jsonFingerprint } from './frozen-json.js';

const ASSET_ROOT = fileURLToPath(new URL('../assets/', import.meta.url));
const MAX_SKILL_DIRECTORY_LENGTH = 255;

type SkillSource = {
  readonly repository: string;
  readonly address: string;
} & (
  | { readonly kind: 'bundled'; readonly name: string; readonly revision: string; readonly stamp: string | null }
  | { readonly kind: 'remote'; readonly revision?: string; readonly folder: string }
);

/** 准备安装随包技能或完整套件 */
export async function prepareSkillInstall(
  ctx: Context,
  target: string | SkillSuite,
  readPreviewSources: () => ReturnType<typeof readSkillSources>,
) {
  if (typeof target === 'string') validateSkillName(target);
  const records = await readPreviewSources();
  if (typeof target !== 'string') {
    const source = await resolveRemoteSource(ctx, target.repository, target.folder);
    return prepareSkillRefresh(ctx, source, records);
  }
  const record = records[path.join(ctx.claudeRoot, 'skills', target)];
  const origin = skillSourceFor(target, isObject(record) ? record.repository : undefined);
  if (!origin) throw new Error('not-in-update-catalog');
  if (origin.kind !== 'bundled') throw new Error('skill-suite-required');
  const address = path.dirname(path.join(ASSET_ROOT, origin.asset));
  const stamp = await ctx.machine.treeStamp(address);
  return prepareSkillRefresh(ctx, { ...origin, name: target, address, stamp }, records);
}

/** 准备技能更新并复用暂存文件 */
async function prepareSkillRefresh(
  ctx: Context,
  source: SkillSource,
  records: Readonly<Record<string, unknown>>,
): Promise<Prepared> {
  const readSource = ctx.machine.skillSource;
  if (!readSource) throw new Error('skill-source-unavailable');
  const snapshot = await readSource({
    address: source.address,
    ...(source.kind === 'remote' && source.revision ? { revision: source.revision, folder: source.folder } : {}),
  });
  const revision = source.revision ?? snapshot.revision;
  if (!revision || (source.kind === 'remote' && !isGitRevision(revision)))
    throw new Error('source-version-unavailable');
  const directories = collectSkillDirectories(snapshot);
  if (source.kind === 'bundled' && (directories.size !== 1 || !directories.has(source.name)))
    throw new Error('skill-selection-invalid');
  const { planned, verifyBefore, verifyRoot } = await freezeTargets(ctx, source, records, directories);
  const candidates = planned.map((target): Candidate => {
    try {
      const files = snapshot.payloads.get(target.name);
      if (!files) throw new Error('skill-payload-missing');
      const stamp = skillFilesStamp(files);
      const needsMatch =
        target.canOnlyConfirm ||
        (target.link?.stamp !== undefined &&
          target.record !== undefined &&
          !ownsSkill(target.record, source.repository, target.link.stamp));
      if (needsMatch && stamp !== (target.link?.stamp ?? target.before)) throw new Error('local-edits-preserved');
      const record = { repository: source.repository, revision, stamp };
      return { target, files, record, mode: candidateMode(target, record) };
    } catch (error) {
      throw new SkillProblem(errorCode(error), target.name);
    }
  });
  if (snapshot.payloads.size !== candidates.length) throw new Error('skill-payload-missing');
  const operation = prepareStagedRefresh(ctx, {
    changes: [
      { code: source.kind === 'bundled' ? 'skill-source' : 'skills-refresh', detail: source.repository },
      ...(source.kind === 'remote'
        ? [{ code: 'skill-revision', detail: revision.slice(0, REVISION_DISPLAY_LENGTH) }]
        : []),
      { code: 'skill-root', detail: path.join(ctx.claudeRoot, 'skills') },
      ...candidates.flatMap(previewTarget),
    ],
    verifyRoot,
    verifyBefore,
    candidates,
  });
  return {
    ...operation,
    action: refreshAction(candidates),
    entryPaths: planned.map(target => target.directory),
  };
}

/** 固定技能入口、来源和锁记录 */
async function freezeTargets(
  ctx: Context,
  source: SkillSource,
  records: Readonly<Record<string, unknown>>,
  installNames: ReadonlySet<string>,
) {
  const root = path.join(ctx.claudeRoot, 'skills');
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
  const backupRoot = await skillBackupRoot(ctx, root);
  const planned = await mapReads([...installNames], async (name): Promise<RefreshTarget> => {
    try {
      const directory = path.join(root, name);
      const record = records[directory];
      const origin = skillSourceFor(name, source.repository);
      if (origin && origin.repository !== source.repository) throw new Error('integration-source-conflict');
      checkSkillSource(record, source.repository);
      const before = await ctx.machine.treeStamp(directory);
      const kind = await ctx.machine.readEntryKind(directory);
      const target = { name, directory, record, before, kind };
      if (before === null && kind === undefined) return target;
      if (before === null || (kind !== 'directory' && kind !== 'link')) throw new Error('local-edits-preserved');
      const isOwned = ownsSkill(record, source.repository, before);
      if (kind === 'directory' && !isOwned) return { ...target, canOnlyConfirm: true };
      const backupName = ('.ccw-skill-backup-' + randomUUID() + '-' + name).slice(0, MAX_SKILL_DIRECTORY_LENGTH);
      const backup = path.join(backupRoot, backupName);
      if (kind === 'link') {
        const link = await inspectSkillLink(ctx, name, directory, isOwned, locks[0], source.repository);
        return { ...target, backup, link };
      }
      return { ...target, backup };
    } catch (error) {
      throw new SkillProblem(errorCode(error), name);
    }
  });

  const verifyRoot = () => verifySkillRoots(ctx, backupRoot);
  const verifyBefore = async (targets: readonly RefreshTarget[] = planned) => {
    await verifyRoot();
    if (targets.some(target => target.backup))
      unchanged(await ctx.machine.volumeId(backupRoot), await ctx.machine.volumeId(root));
    if (source.kind === 'bundled') unchanged(await ctx.machine.treeStamp(source.address), source.stamp);
    unchanged(await readLocks(), locks);
    const current = await readSkillSources(ctx);
    for (const target of targets) {
      unchanged(await ctx.machine.readEntryKind(target.directory), target.kind);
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
function previewTarget({ target, mode }: Candidate): readonly Change[] {
  const changes: Change[] = [{ code: `skill-preview-${mode}`, detail: target.name }];
  if ((mode === 'copy' || mode === 'replace') && target.backup)
    changes.push({ code: 'skill-recovery-location', detail: target.backup });
  return changes;
}

interface Candidate {
  readonly mode: 'current' | 'confirm' | 'install' | 'copy' | 'replace';
  readonly target: RefreshTarget;
  readonly files: readonly TreeFile[];
  readonly record: { readonly repository: string; readonly revision: string; readonly stamp: string };
}

/** 判定技能文件与登记的变更方式 */
function candidateMode(target: RefreshTarget, record: Candidate['record']): Candidate['mode'] {
  if (target.link) return 'copy';
  if (target.before === null) return 'install';
  if (target.before !== record.stamp) return 'replace';
  return jsonFingerprint(record) === jsonFingerprint(target.record) ? 'current' : 'confirm';
}

function keepsFiles({ mode }: Candidate) {
  return mode === 'current' || mode === 'confirm';
}

function refreshAction(candidates: readonly Candidate[]): Action {
  if (candidates.every(keepsFiles)) return candidates.some(({ mode }) => mode === 'confirm') ? 'register' : 'keep';
  return candidates.every(({ mode }) => mode === 'install') ? 'install' : 'update';
}

interface StagedRefresh {
  readonly changes: readonly Change[];
  readonly verifyBefore: (targets?: readonly RefreshTarget[]) => Promise<void>;
  readonly verifyRoot: () => Promise<void>;
  readonly candidates: readonly Candidate[];
}

/** 核验整套文件和登记后清理备份 */
function prepareStagedRefresh(ctx: Context, refresh: StagedRefresh): Work {
  const { changes, verifyBefore, verifyRoot, candidates } = refresh;
  const published: Candidate[] = [];
  let isRegistered = false;
  const matchesEntry = async (location: string, stamp: string, kind: FileEntry['kind'] | undefined) => {
    if ((await ctx.machine.treeStamp(location)) !== stamp) return false;
    return (await ctx.machine.readEntryKind(location)) === kind;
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
        if (keepsFiles(candidate)) {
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
        for (const { files, record } of candidates) unchanged(skillFilesStamp(files), record.stamp);
        for (const candidate of candidates) await publish(candidate);
        cancelled(signal);
        await verify(verifyInstalled);
        await registerPublished();
        cancelled(signal);
        if (isRegistered && recovery.size) await removeBackups();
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

/** 规范化目录并拒绝同名写入 */
function collectSkillDirectories(snapshot: SkillSourceSnapshot) {
  const directories = new Set<string>();
  for (const member of snapshot.members) {
    if (member.name.startsWith('-') || member.name === '*') throw new Error('skill-cli-output-invalid');
    const directory = installedName(member.name);
    validateSkillName(directory);
    if (member.hasDuplicates || directories.has(directory)) throw new Error('skill-name-conflict');
    directories.add(directory);
  }
  if (!directories.size) throw new Error('skill-selection-invalid');
  return directories;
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

/** 返回整仓地址或固定提交的子目录地址 */
async function resolveRemoteSource(ctx: Context, repository: string, folder: string): Promise<SkillSource> {
  if (!folder) return { kind: 'remote', repository, address: repository, folder };
  const revision = success(await ctx.machine.execute('git', ['ls-remote', repository, 'HEAD'])).split(/\s+/)[0];
  if (!revision || !isGitRevision(revision)) throw new Error('source-unavailable');
  return { kind: 'remote', repository, revision, address: `${repository}/tree/${revision}/${folder}`, folder };
}

/** 校验技能目录名 */
function validateSkillName(name: string) {
  if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') throw new Error('invalid-target');
}
