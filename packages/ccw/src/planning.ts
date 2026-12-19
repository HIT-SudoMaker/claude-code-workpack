import { randomUUID } from 'node:crypto';
import { mapReads } from './concurrent-reads.js';
import { freezeClaudeCommand } from './claude-program.js';
import { knownTitle } from './management-catalog.js';
import { createCcline } from './ccline.js';
import { createClaudeDomain } from './claude.js';
import { createCleanupPlanner } from './cleanup.js';
import { createPluginsDomain } from './plugins.js';
import { createCommandsDomain, createRestoreDomain } from './local-entries.js';
import { createMcpDomain } from './mcp.js';
import { createSettingsDomain } from './settings.js';
import { combineSuiteMembers, createSkillsDomain } from './skills.js';
import { SkillProblem } from './skill-install.js';
import { createOfficecli } from './officecli.js';
import { errorCode } from './machine.js';
import { createPreparationScope } from './read-machine.js';
import type { PreparationScope } from './read-machine.js';
import { cancelled, kindOf, normalizePath, restOf } from './model.js';
import type {
  ClaudeCommand,
  Context,
  Domain,
  PlanItem,
  PreparationProgress,
  Prepared,
  Request,
  Selection,
} from './model.js';
import type { Work } from './work.js';

const PREPARATION_CONCURRENCY = 2;

type PrepareInScope = <T>(scope: PreparationScope, prepare: () => Promise<T>) => Promise<T>;

/** 计划项预览与可选执行步骤 */
type PlanEntry<T extends Work> =
  | { readonly preview: PlanItem & { readonly problem: null }; readonly work: T }
  | { readonly preview: PlanItem & { readonly problem: string }; readonly work?: undefined };

/** 按确认顺序排列的执行计划 */
export type ApprovedPlan = {
  readonly id: string;
  readonly items: readonly PlanEntry<Work>[];
};

/** 工具域的默认操作覆盖项 */
type ContentActions = {
  readonly install?: 'configure';
  readonly uninstall?: 'uninstall';
};

/** 登记工具域、检查顺序和默认操作 */
export const CONTENT_DOMAINS: readonly (readonly [
  keys: readonly string[],
  label: string,
  factory: (ctx: Context) => Domain,
  actions?: ContentActions,
])[] = [
  [['claude'], 'claude', createClaudeDomain, { uninstall: 'uninstall' }],
  [['settings'], 'settings', createSettingsDomain, { install: 'configure' }],
  [['plugin'], 'plugins', createPluginsDomain],
  [['mcp'], 'mcp', createMcpDomain],
  [['skill', 'skill-set'], 'skills', createSkillsDomain],
  [['command'], 'commands', createCommandsDomain],
  [['officecli'], 'officecli', createOfficecli, { uninstall: 'uninstall' }],
  [['ccline'], 'ccline', createCcline, { uninstall: 'uninstall' }],
  [['restore'], 'restore', createRestoreDomain],
];

/** 解析计划操作 */
function selectionAction(task: Request['task'], isExactKey: boolean, actions?: ContentActions): Selection['action'] {
  if (task === 'clean') return 'clean';
  if (task === 'restore') return 'restore';
  if (task === 'uninstall') return actions?.uninstall ?? 'detach';
  return isExactKey ? (actions?.install ?? 'install') : 'install';
}

/** 校验请求并合并选齐的安装套件 */
function snapshotRequest(input: Request): Request {
  const snapshot = structuredClone(input);
  const { selected, task } = snapshot;
  if (new Set(selected.map(pick => pick.id)).size !== selected.length) throw new Error('duplicate-selection');
  if (!['install', 'uninstall', 'clean', 'restore'].includes(task)) throw new Error('action-unavailable');
  if (
    'removeData' in snapshot ||
    selected.some(
      pick =>
        'action' in pick ||
        (kindOf(pick.id) === 'data') !== (task === 'clean') ||
        (kindOf(pick.id) === 'restore') !== (task === 'restore'),
    )
  )
    throw new Error('action-unavailable');
  if (selected.some(pick => 'skillSelection' in pick)) throw new Error('skill-selection-invalid');
  return { task, selected: task === 'install' ? combineSuiteMembers(selected) : selected };
}

/** 按依赖顺序准备预览，移除时将 Claude 排到最后 */
export function createPlanner(ctx: Context, prepareInScope: PrepareInScope) {
  return async (
    input: Request,
    signal: AbortSignal | undefined,
    emit: (event: PreparationProgress) => void,
  ): Promise<ApprovedPlan> => {
    cancelled(signal);
    const request = snapshotRequest(input);
    const reads = createPreparationScope(request, signal);
    const { claude, others, domains } = routeSelections(ctx, request);
    const prepareCleanup = request.task === 'clean' ? createCleanupPlanner(ctx, others) : undefined;
    let plannedClaude: ClaudeCommand | undefined;
    let existingCommand: Promise<ClaudeCommand> | undefined;
    async function commandFor() {
      if (!claude.length) return (existingCommand ??= freezeClaudeCommand(ctx));
      if (!plannedClaude) throw new Error('dependency-not-ready');
      return plannedClaude;
    }

    function prepareWork(selection: Selection) {
      if (prepareCleanup) return prepareCleanup(selection);
      const entry = domains.get(kindOf(selection.id));
      if (!entry) throw new Error('unknown-selection');
      return entry.domain.prepare(selection, commandFor);
    }

    function prepareItem(selection: Selection): Promise<PlanEntry<Prepared>> {
      cancelled(signal);
      const { id, action } = selection;
      const title = planDisplayTitle(selection);
      const scope = {
        ...reads,
        report: stage => emit({ id, title, stage }),
      } satisfies PreparationScope;
      return prepareInScope(scope, async () => {
        scope.report('inspect');
        try {
          const work = await prepareWork(selection);
          return {
            preview: {
              id,
              title: work.title ?? title,
              action: work.action ?? action,
              changes: work.changes,
              problem: null,
            },
            work,
          };
        } catch (error) {
          const label = error instanceof SkillProblem ? title + ' · ' + error.member : title;
          return { preview: { id, title: label, action, changes: [], problem: errorCode(error) } };
        } finally {
          cancelled(signal);
        }
      });
    }

    const dependencies = await mapReads(claude, prepareItem, PREPARATION_CONCURRENCY);
    if (dependencies.length === 1) plannedClaude = dependencies[0]?.work?.claude;
    const remaining = await mapReads(others, prepareItem, PREPARATION_CONCURRENCY);
    const ordered = request.task === 'uninstall' ? remaining.concat(dependencies) : dependencies.concat(remaining);
    cancelled(signal);
    return { id: randomUUID(), items: resolveEntryConflicts(ctx.platform, request.task, ordered) };
  };
}

/** 仅为选中的工具创建实例，套件和成员共用同一实例 */
function routeSelections(ctx: Context, { task, selected }: Request) {
  const domains = new Map<string, { domain: Domain; actions: ContentActions | undefined }>();
  const claude: Selection[] = [];
  const others: Selection[] = [];
  for (const { id, fields } of selected) {
    const kind = kindOf(id);
    if (task !== 'clean' && !domains.has(kind)) {
      const registration = CONTENT_DOMAINS.find(([keys]) => keys.includes(kind));
      if (registration) {
        const [keys, , factory, actions] = registration;
        const entry = { domain: factory(ctx), actions };
        for (const key of keys) domains.set(key, entry);
      }
    }
    const action = selectionAction(task, id === kind, domains.get(kind)?.actions);
    const target = kind === 'claude' ? claude : others;
    target.push({ id, action, ...(fields ? { fields } : {}) });
  }
  return { claude, others, domains };
}

/** 合并套件覆盖的移出项并阻止重叠写入 */
function resolveEntryConflicts(
  platform: Context['platform'],
  task: Request['task'],
  ordered: readonly PlanEntry<Prepared>[],
): ApprovedPlan['items'] {
  if (ordered.length < 2 || task === 'clean') return ordered;
  const directoryClaims = new Map<string, Set<string>>();
  for (const {
    preview: { id },
    work,
  } of ordered) {
    if (kindOf(id) === 'skill') continue;
    for (const directory of work?.entryPaths ?? []) {
      const key = normalizePath(platform, directory);
      const owners = directoryClaims.get(key) ?? new Set<string>();
      owners.add(id);
      directoryClaims.set(key, owners);
    }
  }
  if (!directoryClaims.size) return ordered;
  const conflicts = new Set(
    [...directoryClaims.values()].filter(owners => owners.size > 1).flatMap(owners => [...owners]),
  );
  return ordered.flatMap<PlanEntry<Work>>(entry => {
    const { id } = entry.preview;
    const isSkillMember = kindOf(id) === 'skill';
    const coveringItems = isSkillMember
      ? (entry.work?.entryPaths ?? []).flatMap(directory => [
          ...(directoryClaims.get(normalizePath(platform, directory)) ?? []),
        ])
      : [];
    if (!conflicts.has(id) && !coveringItems.length) return [entry];
    const isCoveredByFinalItem = coveringItems.some(owner => !conflicts.has(owner));
    return task === 'uninstall' && isCoveredByFinalItem
      ? []
      : [{ preview: { ...entry.preview, changes: [], problem: 'overlapping-selection' } }];
  });
}

/** 按对象标识生成计划标题 */
function planDisplayTitle({ id, action }: Selection): string {
  if (id === 'settings' && action === 'configure') return '用户设置';
  const kind = kindOf(id);
  const key = restOf(id) ?? '';
  if (kind === 'restore') return '副本 ' + key.slice(0, 8);
  if (kind === 'plugin' || kind === 'skill' || kind === 'mcp' || kind === 'command') return knownTitle(id, key || id);
  if (kind === 'claude' || kind === 'officecli') return knownTitle(kind);
  return knownTitle(id);
}
