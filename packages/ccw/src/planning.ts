import { randomUUID } from 'node:crypto';
import { freezeClaudeCommand } from './claude-program.js';
import { knownTitle } from './management-catalog.js';
import { createCcline } from './ccline.js';
import { createClaudeDomain } from './claude.js';
import { prepareDataCleanup } from './cleanup.js';
import { createPluginsDomain } from './plugins.js';
import { createCommandsDomain } from './local-entries.js';
import { createMcpDomain } from './mcp.js';
import { createSettingsDomain } from './settings.js';
import { combineRequiredSkills, createSkillsDomain } from './skills.js';
import { SkillProblem } from './skill-install.js';
import { createOfficecli } from './officecli.js';
import { errorCode } from './machine.js';
import type { ReadScope } from './read-machine.js';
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

/** 准备阶段的取消信号和进度回调 */
type PrepareInScope = <T>(scope: Pick<ReadScope, 'signal' | 'report'>, prepare: () => Promise<T>) => Promise<T>;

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
];

/** 解析计划操作 */
function selectionAction(task: Request['task'], isExactKey: boolean, actions?: ContentActions): Selection['action'] {
  if (task === 'clean') return 'clean';
  if (task === 'uninstall') return actions?.uninstall ?? 'detach';
  return isExactKey ? (actions?.install ?? 'install') : 'install';
}

/** 创建计划生成器 */
export function createPlanner(ctx: Context, prepareInScope: PrepareInScope) {
  return async (
    input: Request,
    signal: AbortSignal | undefined,
    emit: (event: PreparationProgress) => void,
  ): Promise<ApprovedPlan> => {
    cancelled(signal);
    const snapshot = structuredClone(input);
    if (new Set(snapshot.selected.map(pick => pick.id)).size !== snapshot.selected.length)
      throw new Error('duplicate-selection');
    if (!['install', 'uninstall', 'clean'].includes(snapshot.task)) throw new Error('action-unavailable');
    if (snapshot.selected.some(pick => (kindOf(pick.id) === 'data') !== (snapshot.task === 'clean')))
      throw new Error('action-unavailable');
    if ('removeData' in snapshot || snapshot.selected.some(pick => 'action' in pick))
      throw new Error('action-unavailable');
    if (
      snapshot.selected.some(
        pick => pick.skillSelection !== undefined && (snapshot.task !== 'install' || kindOf(pick.id) !== 'skill-set'),
      )
    )
      throw new Error('skill-selection-invalid');
    // 在当前计划内复用工具域
    const prepareDomains = new Map(
      CONTENT_DOMAINS.flatMap(([keys, , factory, actions]) => {
        const entry = { domain: factory(ctx), actions };
        return keys.map(key => [key, entry] as const);
      }),
    );
    const selected = snapshot.task === 'install' ? combineRequiredSkills(snapshot.selected) : snapshot.selected;
    const request: Selection[] = selected.map(pick => {
      const key = kindOf(pick.id);
      return {
        id: pick.id,
        action: selectionAction(snapshot.task, pick.id === key, prepareDomains.get(key)?.actions),
        ...(pick.fields ? { fields: pick.fields } : {}),
        ...(pick.skillSelection !== undefined ? { skillSelection: pick.skillSelection } : {}),
      };
    });
    const claudeSelections = request.filter(selection => kindOf(selection.id) === 'claude');
    const otherSelections = request.filter(selection => kindOf(selection.id) !== 'claude');
    let plannedClaude: ClaudeCommand | undefined;
    let existingCommand: Promise<ClaudeCommand> | undefined;
    const commandFor = async (): Promise<ClaudeCommand> => {
      if (claudeSelections.length) {
        if (!plannedClaude) throw new Error('dependency-not-ready');
        return plannedClaude;
      }
      return (existingCommand ??= freezeClaudeCommand(ctx));
    };
    const prepareItem = async (selection: Selection): Promise<PlanEntry<Prepared>> => {
      cancelled(signal);
      const title = planDisplayTitle(selection.id);
      const scope = {
        ...(signal ? { signal } : {}),
        report: stage => emit({ id: selection.id, title, stage }),
      } satisfies Pick<ReadScope, 'signal' | 'report'>;
      return prepareInScope(scope, async () => {
        scope.report('inspect');
        try {
          let work: Prepared;
          if (snapshot.task === 'clean') work = await prepareDataCleanup(ctx, selection);
          else {
            const entry = prepareDomains.get(kindOf(selection.id));
            if (!entry) throw new Error('unknown-selection');
            work = await entry.domain.prepare(selection, commandFor);
          }
          return {
            preview: {
              id: selection.id,
              title,
              action: work.action ?? selection.action,
              changes: work.changes,
              problem: null,
            },
            work,
          };
        } catch (error) {
          return {
            preview: {
              id: selection.id,
              title: error instanceof SkillProblem ? title + ' · ' + error.member : title,
              action: selection.action,
              changes: [],
              problem: errorCode(error),
            },
          };
        } finally {
          cancelled(signal);
        }
      });
    };
    const prepareGroup = async (selections: readonly Selection[]): Promise<PlanEntry<Prepared>[]> => {
      const items: PlanEntry<Prepared>[] = [];
      let next = 0;
      const workers = await Promise.allSettled(
        Array.from({ length: Math.min(PREPARATION_CONCURRENCY, selections.length) }, async () => {
          while (next < selections.length) {
            const index = next++;
            const selection = selections[index];
            if (selection) items[index] = await prepareItem(selection);
          }
        }),
      );
      for (const result of workers) if (result.status === 'rejected') throw result.reason;
      return items;
    };
    const claudeItems = await prepareGroup(claudeSelections);
    if (claudeItems.length === 1) plannedClaude = claudeItems[0]?.work?.claude;
    const otherItems = await prepareGroup(otherSelections);
    const ordered = snapshot.task === 'uninstall' ? [...otherItems, ...claudeItems] : [...claudeItems, ...otherItems];
    const directoryClaims = new Map<string, Set<string>>();
    for (const {
      preview: { id },
      work,
    } of ordered) {
      if (kindOf(id) === 'skill') continue;
      for (const directory of work?.skillDirectories ?? []) {
        const key = normalizePath(ctx.platform, directory);
        const owners = directoryClaims.get(key) ?? new Set<string>();
        owners.add(id);
        directoryClaims.set(key, owners);
      }
    }
    const conflicts = new Set(
      [...directoryClaims.values()].filter(owners => owners.size > 1).flatMap(owners => [...owners]),
    );
    const items = ordered.flatMap<PlanEntry<Work>>(entry => {
      const { id } = entry.preview;
      const isSkillMember = kindOf(id) === 'skill';
      const coveringItems = isSkillMember
        ? (entry.work?.skillDirectories ?? []).flatMap(directory => [
            ...(directoryClaims.get(normalizePath(ctx.platform, directory)) ?? []),
          ])
        : [];
      if (!conflicts.has(id) && !coveringItems.length) return [entry];
      const isCoveredByFinalItem = coveringItems.some(owner => !conflicts.has(owner));
      return snapshot.task === 'uninstall' && isCoveredByFinalItem
        ? []
        : [{ preview: { ...entry.preview, changes: [], problem: 'overlapping-selection' } }];
    });
    cancelled(signal);
    return { id: randomUUID(), items };
  };
}

/** 按对象标识生成计划标题 */
function planDisplayTitle(id: string): string {
  const kind = kindOf(id);
  const key = restOf(id) ?? '';
  if (kind === 'plugin' || kind === 'skill' || kind === 'mcp' || kind === 'command') return knownTitle(id, key || id);
  if (kind === 'claude' || kind === 'officecli') return knownTitle(kind);
  return knownTitle(id);
}
