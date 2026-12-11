import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { SKILL_ENTRY, skillSourceFor, skillsCliArgs } from './management-catalog.js';
import type { SkillSuite } from './management-catalog.js';
import { isVersion, resolveNpmView } from './npm-registry.js';
import type { NpmResolution } from './npm-registry.js';
import { isObject, isGitRevision, errorCode } from './machine.js';
import type {
  CommandResult,
  FileEntry,
  Machine,
  SkillSourceRequest,
  SkillSourceSnapshot,
  TreeFile,
} from './machine.js';
import { json, object, success, normalizePath, unchanged, commandReceipt, cancelled, isReadStop } from './model.js';
import type { Change, Context, Prepared, Effect } from './model.js';
import { readSkillSources, ownsSkill, checkSkillSource, skillFilesStamp, writeSkillSources } from './skill-files.js';
import { step, diagnoseVerificationException } from './work.js';
import type { Receipt, Work } from './work.js';
import { jsonFingerprint } from './frozen-json.js';

const ASSET_ROOT = fileURLToPath(new URL('../assets/', import.meta.url));
const MAX_SKILL_DIRECTORY_LENGTH = 255;

type SkillSelection = { readonly group: string } | { readonly member: string };
type SkillAcquisition =
  { readonly cli: NpmResolution<string> } | { readonly readSource: NonNullable<Machine['skillSource']> };

/**
 * 准备单个技能或套件的安装
 *
 * @param ctx - 提供技能目录、来源存储及受限读写能力
 * @returns 按单个成员或套件准备延迟执行工作的安装器
 * @remarks 准备阶段冻结来源、成员和目标，确认后才写入受管目录
 * 结构化路径在发布前核验候选文件树，CLI 路径在同一计划内共用一次版本查询
 * 取消停止后续写入，已发生的文件变化仍须核验
 */
export function createSkillInstaller(ctx: Context) {
  let cliResolution: Promise<NpmResolution<string> | null> | undefined;
  /** 按平台选择来源读取方式，CLI 版本及来源在同一计划中复用 */
  async function prepare(source: SkillSource, records: Readonly<Record<string, unknown>>, selection?: SkillSelection) {
    if (ctx.platform === 'win32' && ctx.machine.skillSource)
      return prepareSkillRefresh(ctx, { readSource: ctx.machine.skillSource }, source, records, selection);
    cliResolution ??= resolveNpmView(ctx.machine, 'skills@latest', 'version', value =>
      isVersion(value) ? value : null,
    );
    const cli = await cliResolution;
    if (!cli) throw new Error('source-version-unavailable');
    return prepareSkillRefresh(ctx, { cli }, source, records, selection);
  }
  return {
    /**
     * 准备一个随包或已知套件成员
     *
     * @param name - Claude 技能目录名
     * @throws Error - 名称无效、来源未知、列表缺少成员、读取取消或来源不可用时拒绝
     */
    async member(name: string) {
      validateSkillName(name);
      const directory = path.join(ctx.claudeRoot, 'skills', name);
      const records = await readSkillSources(ctx);
      const record = records[directory];
      const origin = skillSourceFor(name, isObject(record) ? record.repository : undefined);
      if (!origin) throw new Error('not-in-update-catalog');
      if (origin.kind === 'bundled') {
        const source = path.dirname(path.join(ASSET_ROOT, origin.asset));
        return prepare({ ...origin, source, stamp: await ctx.machine.treeStamp(source) }, records, {
          member: name,
        });
      }
      return prepare(await remoteSource(ctx, origin.repository, origin.folder), records, { member: name });
    },
    /**
     * 按套件声明准备指定组或整仓成员
     *
     * @param suite - 已登记的仓库、发现目录和可选分组
     * @throws Error - 来源不可用、读取取消或缺少可选成员时拒绝
     */
    async suite(suite: SkillSuite) {
      const records = await readSkillSources(ctx);
      const source = await remoteSource(ctx, suite.repository, suite.folder);
      return prepare(source, records, suite.group === undefined ? undefined : { group: suite.group });
    },
  };
}

interface SkillSource {
  readonly repository: string;
  readonly revision: string;
  readonly source: string;
  readonly folder?: string;
  readonly stamp?: string | null;
}

/** 预览冻结的目标，供写前复核和结果核验 */
interface RefreshTarget {
  readonly name: string;
  readonly directory: string;
  /** 上游发现的成员名，缺失时只清理旧成员 */
  readonly installName: string | undefined;
  readonly record: unknown;
  readonly before: string | null;
  readonly kind: FileEntry['kind'] | undefined;
  readonly isRegisteredSharedLink: boolean;
  /** 归属尚未确认时只允许核对相同内容并登记来源 */
  readonly mayOnlyConfirm?: boolean;
  readonly backup?: string;
}

/** 冻结刷新范围与来源证据，供结构化和 CLI 路径共用 */
async function prepareSkillRefresh(
  ctx: Context,
  acquisition: SkillAcquisition,
  source: SkillSource,
  records: Readonly<Record<string, unknown>>,
  selection?: SkillSelection,
): Promise<Prepared> {
  const root = path.join(ctx.claudeRoot, 'skills');
  const readEntryKinds = async () => new Map((await ctx.machine.entries(root)).map(entry => [entry.name, entry.kind]));
  await verifySkillRoots(ctx, root);
  const request: SkillSourceRequest = {
    address: source.source,
    ...(source.stamp === undefined ? { revision: source.revision, folder: source.folder ?? '' } : {}),
  };
  const usesStaging = 'readSource' in acquisition;
  const prefix = usesStaging ? [] : skillsCliArgs(acquisition.cli.value);
  const env = {
    CLAUDE_CONFIG_DIR: ctx.claudeRoot,
    XDG_STATE_HOME: ctx.storage,
    NO_COLOR: '1',
    FORCE_COLOR: undefined,
    npm_config_registry: usesStaging ? undefined : acquisition.cli.registry,
  };
  const available = usesStaging
    ? stagedMembers(await acquisition.readSource(request))
    : listedSkills(
        success(await ctx.machine.npm([...prefix, 'a', source.source, '--list'], { env }), 'skill-source-unavailable'),
      );
  const group = selection && 'group' in selection ? selection.group : undefined;
  const members = selection
    ? available.filter(skill =>
        'group' in selection
          ? normalizeGroup(skill.group) === normalizeGroup(selection.group)
          : skill.directory === selection.member,
      )
    : available;
  if (!members.length) throw new Error('skill-payload-missing');
  if (members.some(member => 'hasDuplicates' in member && member.hasDuplicates)) throw new Error('skill-name-conflict');
  if ((selection || usesStaging) && members.some(skill => skill.name.startsWith('-') || skill.name === '*'))
    throw new Error('skill-cli-output-invalid');
  const installNames = new Map(members.map(skill => [skill.directory, skill.name]));
  const sharedLockFile = path.join(ctx.home, '.agents/.skill-lock.json');
  const ccwLockFile = path.join(ctx.storage, 'skills/.skill-lock.json');
  const readLock = async (file: string) => object((await json(ctx.machine, file)).skills);
  const [sharedLock, ccwLock] = await Promise.all([readLock(sharedLockFile), readLock(ccwLockFile)]);
  const locks = [
    { file: sharedLockFile, skills: sharedLock },
    { file: ccwLockFile, skills: ccwLock },
  ];
  const repositoryName = source.repository.replace('https://github.com/', '');
  const isRepositoryLock = (record: unknown): record is Record<string, unknown> =>
    isObject(record) && record.sourceType === 'github' && record.source === repositoryName;
  const namesForRepository = (skills: Readonly<Record<string, unknown>>) =>
    Object.entries(skills)
      .filter(([, record]) => isRepositoryLock(record))
      .map(([name]) => installedName(name));
  const sharedSkillNames = new Set(namesForRepository(sharedLock));
  // 共享锁的同名登记须与链接的实际目标一起核对
  const pointsToSharedSkill = async (name: string, directory: string) => {
    const actual = await ctx.machine.realpath(directory);
    const expected = path.join(ctx.home, '.agents', 'skills', name);
    return actual !== null && normalizePath(ctx.platform, actual) === normalizePath(ctx.platform, expected);
  };
  const entries = await readEntryKinds();
  const backupRoot = usesStaging ? await skillBackupRoot(ctx, root) : undefined;
  // 只有整仓刷新才清理本次列表以外的旧成员，旧来源记录不含分组
  const oldNames = selection
    ? []
    : [
        ...sharedSkillNames,
        ...namesForRepository(ccwLock),
        ...Object.entries(records)
          .filter(
            ([directory, record]) =>
              path.dirname(directory) === root && isObject(record) && record.repository === source.repository,
          )
          .map(([directory]) => path.basename(directory)),
      ];
  const planned = await Promise.all(
    [...new Set([...installNames.keys(), ...oldNames])].map(async (name): Promise<RefreshTarget> => {
      validateSkillName(name);
      const directory = path.join(root, name);
      const record = records[directory];
      const before = await ctx.machine.treeStamp(directory);
      const kind = entries.get(name);
      const origin = skillSourceFor(name, source.repository);
      if (origin && origin.repository !== source.repository) throw new Error('integration-source-conflict');
      checkSkillSource(record, source.repository);
      const isRegisteredSharedLink =
        record === undefined &&
        kind === 'link' &&
        sharedSkillNames.has(name) &&
        (await pointsToSharedSkill(name, directory));
      let mayOnlyConfirm = false;
      if (before !== null) {
        const owned = (kind === 'directory' || kind === 'link') && ownsSkill(record, source.repository, before);
        const empty =
          record === undefined && kind === 'directory' && (await ctx.machine.entries(directory)).length === 0;
        if (!owned && !isRegisteredSharedLink && !empty) {
          mayOnlyConfirm = usesStaging && kind === 'directory' && installNames.has(name);
          if (!mayOnlyConfirm) throw new Error('local-edits-preserved');
        }
      }
      return {
        name,
        directory,
        installName: installNames.get(name),
        record,
        before,
        kind,
        isRegisteredSharedLink,
        ...(mayOnlyConfirm ? { mayOnlyConfirm } : {}),
        ...(backupRoot && before !== null && !mayOnlyConfirm
          ? { backup: path.join(backupRoot, '.ccw-skill-backup-' + randomUUID()) }
          : {}),
      };
    }),
  );
  const targets = new Map(planned.map(target => [target.name, target]));
  // 缺项表示未核实；null 表示已清空；字符串表示已核实安装后的目录摘要
  const outcomes = new Map<RefreshTarget, string | null>();
  const markCleared = (target: RefreshTarget, effects: Effect[]) => {
    if (target.before !== null && !outcomes.has(target))
      effects.push({ state: 'done', code: 'skill-removed', detail: target.name });
    outcomes.set(target, null);
  };
  // 共享锁会被同批其他来源更新，只冻结当前来源及目标名称
  const lockScope = (skills: Readonly<Record<string, unknown>>) =>
    Object.fromEntries(
      Object.entries(skills).filter(
        ([name, record]) => targets.has(installedName(name)) || (!selection && isRepositoryLock(record)),
      ),
    );
  const verifyTarget = async (
    target: RefreshTarget,
    current: Readonly<Record<string, unknown>>,
    currentEntries: ReadonlyMap<string, FileEntry['kind']>,
  ) => {
    unchanged(currentEntries.get(target.name), target.kind);
    unchanged(await ctx.machine.treeStamp(target.directory), target.before);
    unchanged(jsonFingerprint(current[target.directory]), jsonFingerprint(target.record));
    if (target.isRegisteredSharedLink) unchanged(await pointsToSharedSkill(target.name, target.directory), true);
  };
  const verifyBefore = async () => {
    await verifySkillRoots(ctx, root);
    const current = await readSkillSources(ctx);
    if (source.stamp !== undefined) unchanged(await ctx.machine.treeStamp(source.source), source.stamp);
    for (const lock of locks) unchanged(lockScope(await readLock(lock.file)), lockScope(lock.skills));
    const currentEntries = await readEntryKinds();
    for (const target of planned) await verifyTarget(target, current, currentEntries);
  };
  const changes = [
    {
      code: group !== undefined ? 'skills-group-refresh' : selection ? 'skill-source' : 'skills-refresh',
      detail: group === undefined ? source.repository : `${group} · ${source.repository}`,
    },
    ...planned.flatMap(previewTarget),
  ];
  const planResult = (operation: Work): Prepared => ({
    ...operation,
    action: planned.some(target => target.before !== null) ? 'update' : 'install',
    skillDirectories: planned
      .filter(target => target.installName !== undefined || target.before !== null || target.record !== undefined)
      .map(target => target.directory),
  });
  if (usesStaging) {
    const readSource = acquisition.readSource;
    return planResult(
      prepareStagedRefresh(ctx, {
        changes,
        planned,
        source,
        verifyBefore,
        async verifyTarget(target) {
          await verifySkillRoots(ctx, root);
          await verifyTarget(target, await readSkillSources(ctx), await readEntryKinds());
        },
        verifyRoot: () => verifySkillRoots(ctx, root),
        async stage(signal) {
          const candidate = await readSource(
            { ...request, selected: members.map(member => member.name) },
            signal ? { signal } : undefined,
          );
          unchanged(
            new Map(stagedMembers(candidate).map(member => [member.directory, member])),
            new Map(available.map(member => [member.directory, member])),
          );
          return candidate.payloads;
        },
      }),
    );
  }
  let refreshFailure: string | undefined;
  const operation = step(
    changes,
    async attempt => {
      if (attempt.phase === 'pending') {
        await verifyBefore();
        return { state: 'ready' };
      }
      const failure = refreshFailure ?? attempt.receipt.failure;
      await verifySkillRoots(ctx, root);
      for (const target of planned) {
        const expected = outcomes.get(target) ?? null;
        if ((await ctx.machine.treeStamp(target.directory)) !== expected)
          return { state: 'blocked', problem: failure ?? 'skill-install-unconfirmed' };
      }
      if (planned.some(target => target.installName !== undefined && typeof outcomes.get(target) !== 'string'))
        return { state: 'blocked', problem: failure ?? 'skill-install-unconfirmed' };
      if (failure) return { state: 'blocked', problem: failure };
      return { state: 'complete' };
    },
    async (signal, verify) => {
      const effects: Effect[] = [];
      /** 登记已核实的部分效果，再交回原回执 */
      const finishRefresh = async (receipt: Receipt) => {
        if ([...outcomes].some(([target, stamp]) => stamp !== null || target.record !== undefined)) {
          try {
            await writeSkillSources(
              ctx,
              [...outcomes].map(([target, stamp]) => ({
                directory: target.directory,
                expectedDigest: jsonFingerprint(target.record),
                source:
                  stamp === null ? undefined : { repository: source.repository, revision: source.revision, stamp },
              })),
            );
          } catch {
            effects.push({ state: 'kept', code: 'source-metadata-unavailable' });
          }
        }
        return { receipt, effects };
      };
      let receipt: Receipt | undefined;
      try {
        await verifyBefore();
        const existing = planned.filter(target => target.before !== null);
        if (existing.length) {
          const privateHome = path.join(ctx.storage, 'skills-cli');
          const removal = await dispatchSkillsCommand(
            () =>
              ctx.effects.npm(
                [
                  ...prefix,
                  'remove',
                  ...existing.map(target => target.name),
                  '--global',
                  '--agent',
                  'claude-code',
                  '--yes',
                ],
                {
                  env: { ...env, HOME: privateHome, USERPROFILE: privateHome },
                  ...(signal ? { signal } : {}),
                },
              ),
            'skill-remove-failed',
          );
          receipt = removal.receipt;
          await verify(async () => {
            await verifySkillRoots(ctx, root);
            for (const target of existing)
              if ((await ctx.machine.treeStamp(target.directory)) === null) markCleared(target, effects);
          });
          if (receipt.failure !== null) return finishRefresh(receipt);
          receipt = undefined;
        }
        await verifySkillRoots(ctx, root);
        for (const target of planned) {
          let current = await ctx.machine.treeStamp(target.directory);
          if (
            current !== null &&
            current === target.before &&
            (await ctx.machine.entries(target.directory)).length === 0
          ) {
            await verifySkillRoots(ctx, root);
            await ctx.effects.removeTree(target.directory, current);
            current = null;
          }
          if (current !== null) throw new Error('skill-remove-failed');
          markCleared(target, effects);
        }
        const lockBeforeAdd = await readLock(ccwLockFile);
        await verifySkillRoots(ctx, root);
        for (const target of planned)
          if (target.installName !== undefined) unchanged(await ctx.machine.treeStamp(target.directory), null);
        await verifySkillRoots(ctx, root);
        cancelled(signal);
        const { receipt: installReceipt, output } = await dispatchSkillsCommand(
          () =>
            ctx.effects.npm(
              [
                ...prefix,
                'a',
                source.source,
                '--skill',
                ...(selection
                  ? planned.flatMap(({ installName }) => (installName === undefined ? [] : [installName]))
                  : ['*']),
                '--agent',
                'claude-code',
                '--global',
                '--yes',
                '--copy',
                '--json',
              ],
              { env, ...(signal ? { signal } : {}) },
            ),
          'skill-command-failed',
        );
        receipt = installReceipt;
        await verify(async () => {
          await verifySkillRoots(ctx, root);
          const present = await readEntryKinds();
          const markInstalled = (target: RefreshTarget, stamp: string) => {
            if (typeof outcomes.get(target) === 'string') return;
            outcomes.set(target, stamp);
            effects.push({ state: 'done', code: 'skill-installed', detail: target.name });
          };
          for (const entry of output === undefined ? [] : cliEntries(output, installReceipt.failure === null)) {
            const member = await verifyInstalledMember(ctx, entry, targets, present);
            if (member) markInstalled(member.target, member.stamp);
          }
          if (installReceipt.kind === 'unknown') {
            const changedLock = await readLock(ccwLockFile).catch(error => {
              if (isReadStop(errorCode(error))) throw error;
              return {};
            });
            const verifiedNames = new Set(
              Object.entries(changedLock)
                .filter(
                  ([name, record]) =>
                    isRepositoryLock(record) &&
                    jsonFingerprint(record) !== jsonFingerprint(lockBeforeAdd[name]) &&
                    (record.sourceUrl === source.source ||
                      record.ref === source.revision ||
                      record.commit === source.revision),
                )
                .map(([name]) => installedName(name)),
            );
            for (const target of planned) {
              const { name, directory, installName } = target;
              const kind = present.get(name);
              if (installName === undefined || typeof outcomes.get(target) === 'string' || kind === undefined) continue;
              const stamp = await readInstalledSkillStamp(ctx, directory, kind);
              if (stamp !== null && (verifiedNames.has(name) || stamp === source.stamp)) {
                markInstalled(target, stamp);
              } else {
                effects.push({ state: 'kept', code: 'preserved-at', detail: directory });
                if (installReceipt.failure !== 'cancelled')
                  effects.push({ state: 'kept', code: 'skill-source-unconfirmed', detail: name });
              }
            }
          }
        });
      } catch (error) {
        refreshFailure = receipt?.failure === 'cancelled' ? 'cancelled' : diagnoseVerificationException(receipt, error);
      }
      return finishRefresh(receipt ?? { kind: 'unknown', failure: refreshFailure ?? 'skill-install-unconfirmed' });
    },
  );
  return planResult(operation);
}

/** 保留 CLI 的实际回执和可核验输出；底层拒绝时回执未知 */
async function dispatchSkillsCommand(
  dispatch: () => Promise<CommandResult>,
  failure: string,
): Promise<{ readonly receipt: Receipt; readonly output?: string }> {
  try {
    const result = await dispatch();
    return { receipt: commandReceipt(result, failure), output: result.stdout };
  } catch (error) {
    return { receipt: { kind: 'unknown', failure: errorCode(error) } };
  }
}

/** 优先在技能发现目录之外保留原件，同卷路径允许用移动保留旧入口 */
async function skillBackupRoot(ctx: Context, root: string) {
  const [volume, storageVolume] = await Promise.all([ctx.machine.volumeId(root), ctx.machine.volumeId(ctx.storage)]);
  if (volume === storageVolume) return ctx.storage;
  if (volume === (await ctx.machine.volumeId(ctx.claudeRoot))) return ctx.claudeRoot;
  return path.join(root, '.ccw-replaced');
}

/** 从目标生成用户可见的动作，缺失的旧成员只需要更新来源记录 */
function previewTarget(target: RefreshTarget): readonly Change[] {
  const detail = target.name;
  if (target.mayOnlyConfirm) return [{ code: 'skill-preview-confirm', detail }];
  const backup = target.backup ? [{ code: 'skill-recovery-location', detail: target.backup }] : [];
  if (target.installName === undefined)
    return target.before === null ? [] : [{ code: 'skill-preview-remove', detail }, ...backup];
  return [{ code: target.before === null ? 'skill-preview-install' : 'skill-preview-replace', detail }, ...backup];
}

interface StagedRefresh {
  readonly changes: readonly Change[];
  readonly planned: readonly RefreshTarget[];
  readonly source: SkillSource;
  readonly verifyBefore: () => Promise<void>;
  readonly verifyRoot: () => Promise<void>;
  readonly verifyTarget: (target: RefreshTarget) => Promise<void>;
  readonly stage: (signal?: AbortSignal) => Promise<ReadonlyMap<string, readonly TreeFile[]>>;
}

/** 候选全部核验后才开始写入，逐目标结算已完成的效果与恢复位置 */
function prepareStagedRefresh(ctx: Context, refresh: StagedRefresh): Work {
  const { changes, planned, source, verifyBefore, verifyRoot, verifyTarget, stage } = refresh;
  const outcome = new Map<RefreshTarget, string | null>();
  const installs = planned.filter(target => target.installName !== undefined);
  const obsolete = planned.filter(target => target.installName === undefined);
  const matches = async (location: string, stamp: string | null, kind: FileEntry['kind'] | undefined) => {
    if ((await ctx.machine.treeStamp(location)) !== stamp) return false;
    if (stamp === null) return true;
    const entry = (await ctx.machine.entries(path.dirname(location))).find(
      entry => entry.name === path.basename(location),
    );
    return entry?.kind === kind;
  };
  return step(
    changes,
    async attempt => {
      if (attempt.phase === 'pending') {
        await verifyBefore();
        return { state: 'ready' };
      }
      if (attempt.receipt.failure) return { state: 'blocked', problem: attempt.receipt.failure };
      await verifyRoot();
      if (outcome.size !== planned.length) return { state: 'blocked', problem: 'skill-install-unconfirmed' };
      for (const [target, stamp] of outcome) {
        if (!(await matches(target.directory, stamp, 'directory')))
          return { state: 'blocked', problem: 'target-changed' };
      }
      return { state: 'complete' };
    },
    async (signal, verify) => {
      const effects: Effect[] = [];
      const failed = (failure: string) => ({ receipt: { kind: 'unknown' as const, failure }, effects });
      const reportBackup = (target: RefreshTarget) => {
        if (target.backup) effects.push({ state: 'kept', code: 'preserved-at', detail: target.backup });
      };
      try {
        const payloads = await stage(signal);
        if (payloads.size !== installs.length) throw new Error('skill-payload-missing');
        const candidates = new Map(
          installs.map(target => {
            const files = payloads.get(target.name);
            if (!files) throw new Error('skill-payload-missing');
            const stamp = skillFilesStamp(files);
            if (target.mayOnlyConfirm && target.before !== stamp) throw new Error('local-edits-preserved');
            return [target, { files, stamp }] as const;
          }),
        );
        await verifyBefore();
        for (const target of [...installs, ...obsolete]) {
          cancelled(signal);
          await verifyTarget(target);
          const candidate = candidates.get(target);
          const stamp = candidate?.stamp ?? null;
          const backup = target.backup;
          const alreadyCurrent = candidate !== undefined && target.kind === 'directory' && target.before === stamp;
          if (!alreadyCurrent && (candidate || target.before !== null)) {
            let receipt: Receipt;
            try {
              if (candidate)
                await ctx.effects.replaceTree(target.directory, candidate.files, target.before, target.backup);
              else if (target.before !== null)
                await ctx.effects.removeTree(target.directory, target.before, target.backup);
              receipt = { kind: 'returned', failure: null };
            } catch (error) {
              receipt = { kind: 'unknown', failure: errorCode(error) };
            }
            let retained = false;
            let confirmed = false;
            let verificationFailure: string | undefined;
            try {
              confirmed = await verify(async () => {
                await verifyRoot();
                retained = backup !== undefined && (await matches(backup, target.before, target.kind));
                return (await matches(target.directory, stamp, 'directory')) && (!backup || retained);
              });
            } catch (error) {
              verificationFailure = diagnoseVerificationException(receipt, error);
            }
            if (!confirmed) {
              if (retained) reportBackup(target);
              return failed(verificationFailure ?? receipt.failure ?? 'skill-install-unconfirmed');
            }
            effects.push({
              state: 'done',
              code: candidate ? 'skill-installed' : 'skill-removed',
              detail: target.name,
            });
          }
          if (alreadyCurrent) effects.push({ state: 'kept', code: 'skill-current', detail: target.name });
          outcome.set(target, stamp);
          const record = candidate
            ? { repository: source.repository, revision: source.revision, stamp: candidate.stamp }
            : undefined;
          let recorded = true;
          if (jsonFingerprint(target.record) !== jsonFingerprint(record)) {
            try {
              await writeSkillSources(ctx, [
                { directory: target.directory, expectedDigest: jsonFingerprint(target.record), source: record },
              ]);
            } catch {
              recorded = false;
              if (!effects.some(effect => effect.code === 'source-metadata-unavailable'))
                effects.push({ state: 'kept', code: 'source-metadata-unavailable' });
            }
          }
          if (backup && target.before !== null && !alreadyCurrent) {
            if (!recorded) reportBackup(target);
            else {
              try {
                if (!(await matches(backup, target.before, target.kind))) throw new Error('target-changed');
                await ctx.effects.removeTree(backup, target.before);
              } catch {
                if (await verify(() => matches(backup, target.before, target.kind))) reportBackup(target);
              }
            }
          }
          cancelled(signal);
        }
        return { receipt: { kind: 'returned', failure: null }, effects };
      } catch (error) {
        return failed(errorCode(error));
      }
    },
  );
}

/** 核对写入根目录及尚未创建时的最近现有祖先 */
async function verifySkillRoots(ctx: Context, root: string) {
  for (const directory of [root, path.join(ctx.storage, 'skills'), path.join(ctx.storage, 'skills-cli')]) {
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

/** 核实回执的安装范围、所选目录和磁盘内容，只为成功安装的成员返回摘要 */
async function verifyInstalledMember(
  ctx: Context,
  entry: unknown,
  targets: ReadonlyMap<string, RefreshTarget>,
  present: ReadonlyMap<string, FileEntry['kind']>,
) {
  if (!isObject(entry) || entry.status !== 'installed') return undefined;
  if (typeof entry.name !== 'string') throw new Error('skill-cli-output-invalid');
  const target = targets.get(installedName(entry.name));
  if (
    target?.installName === undefined ||
    entry.scope !== 'global' ||
    entry.mode !== 'copy' ||
    !Array.isArray(entry.agents) ||
    entry.agents.length !== 1 ||
    entry.agents[0] !== 'Claude Code' ||
    typeof entry.path !== 'string' ||
    normalizePath(ctx.platform, entry.path) !== normalizePath(ctx.platform, target.directory)
  )
    throw new Error('skill-cli-output-invalid');
  const stamp = await readInstalledSkillStamp(ctx, target.directory, present.get(target.name));
  if (stamp === null) throw new Error('skill-payload-missing');
  return { target, stamp };
}

/** 只核验实际文件入口，外部指向的 SKILL.md 不作为已安装内容 */
async function readInstalledSkillStamp(ctx: Context, directory: string, kind: FileEntry['kind'] | undefined) {
  if (kind !== 'directory') return null;
  const entry = (await ctx.machine.entries(directory)).find(file => file.name === SKILL_ENTRY);
  if (entry?.kind !== 'file') return null;
  const text = await ctx.machine.read(path.join(directory, SKILL_ENTRY));
  return text?.trim() ? ctx.machine.treeStamp(directory) : null;
}

/**
 * 解析技能 CLI 输出的成员数组
 *
 * @param stdout - 命令标准输出
 * @param commandSucceeded - 命令是否成功返回
 * @returns 成员数组；命令已失败且输出不可解析时为空数组，沿用命令报告的问题码
 * @throws Error - 命令成功但输出不是 JSON 数组时抛出 skill-cli-output-invalid
 */
function cliEntries(stdout: string, commandSucceeded: boolean): readonly unknown[] {
  let entries: unknown;
  try {
    entries = JSON.parse(stdout);
  } catch {
    entries = undefined;
  }
  if (Array.isArray(entries)) return entries;
  if (commandSucceeded) throw new Error('skill-cli-output-invalid');
  return [];
}

/** 从 CLI 列表读取分组、显示名与安装目录，拒绝无法识别的输出和重名目录 */
function listedSkills(output: string) {
  const plain = stripVTControlCharacters(output);
  const listed = plain.split('Available Skills')[1];
  const end = 'Use --skill <name> to install specific skills';
  if (!listed?.includes(end)) throw new Error('skill-cli-output-invalid');
  const section = listed.slice(0, listed.indexOf(end));
  const skills = [];
  const directories = new Set<string>();
  let group: string | undefined;
  for (const line of section.split(/\r?\n/)) {
    // CLI 将组名输出为无前缀标题，成员和说明分别缩进四格和六格
    if (/^[^\s│|]/.test(line)) group = line.trimEnd();
    const match = /^[│|] {4}(\S.*)$/.exec(line);
    const name = match?.[1]?.trimEnd();
    if (!name) continue;
    const directory = installedName(name);
    validateSkillName(directory);
    if (directories.has(directory)) throw new Error('skill-name-conflict');
    directories.add(directory);
    skills.push({ name, directory, group });
  }
  return skills;
}
/** 保留结构化来源路径与分组，用于确认前后比较 */
function stagedMembers(snapshot: SkillSourceSnapshot) {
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

/** 将 CLI 分组名称归一为可比较的键 */
function normalizeGroup(group: string | undefined) {
  return group?.toLowerCase().replace(/\s+/g, '-');
}

/** 按上游规则统一发现结果、安装回执和旧锁的目录键 */
function installedName(name: string) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9._]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, MAX_SKILL_DIRECTORY_LENGTH) || 'unnamed-skill'
  );
}

/** 将远端 HEAD 固定为提交地址，拒绝无法核实的修订号 */
async function remoteSource(ctx: Context, repository: string, folder: string): Promise<SkillSource> {
  const revision = success(await ctx.machine.execute('git', ['ls-remote', repository, 'HEAD'])).split(/\s+/)[0];
  if (!revision || !isGitRevision(revision)) throw new Error('source-unavailable');
  const root = `${repository}/tree/${revision}`;
  return { repository, revision, source: folder ? root + '/' + folder : root, folder };
}

/** 限制生成的技能目录名为单个安全路径段 */
function validateSkillName(name: string) {
  if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') throw new Error('invalid-target');
}
