import { AsyncLocalStorage } from 'node:async_hooks';

import { errorCode } from './machine.js';
import { cancelled, context } from './model.js';
import type {
  CcwOptions,
  Context,
  Inspection,
  Plan,
  PreparationProgress,
  Progress,
  Request,
  RunResult,
} from './model.js';
import { createReadMachine } from './read-machine.js';
import type { ReadScope } from './read-machine.js';
import { createEffectMachine, createEffectScope } from './effect-machine.js';
import { settleItem, settleRun } from './settle.js';
import type { ItemExecution } from './settle.js';
import type { WorkResult } from './work.js';
import { inspectClaudeData } from './cleanup.js';
import { CONTENT_DOMAINS, createPlanner } from './planning.js';
import type { ApprovedPlan } from './planning.js';

export type { Action, Inspection, Item, Pick, Plan, Request } from './model.js';

type InspectionScope = 'contents' | 'install' | 'data';

const INSPECTION_TIMEOUT_MS = 5_000;
const VERIFICATION_TIMEOUT_MS = 30_000;

/** 计划生命周期 */
type PlanState = { readonly phase: 'idle' | 'busy' } | { readonly phase: 'prepared'; readonly plan: ApprovedPlan };

/** 计划项执行记录 */
type RunItem = ApprovedPlan['items'][number] & {
  execution: ItemExecution;
  verificationFailure?: string;
};

/** 管理工具配置 */
export interface Ccw {
  /** 检查工具状态 */
  inspect(signal?: AbortSignal, scope?: InspectionScope): Promise<Inspection>;
  /** 生成变更预览 */
  plan(
    request: Request,
    signal?: AbortSignal,
    progress?: (event: PreparationProgress) => void | Promise<void>,
  ): Promise<Plan>;
  /** 执行并复核已确认的计划 */
  apply(planId: string, signal?: AbortSignal, progress?: (event: Progress) => void | Promise<void>): Promise<RunResult>;
}

/** 创建 CCW 实例 */
export function createCcw({ machine, ...options }: CcwOptions): Ccw {
  const base = context(options);
  let planState: PlanState = { phase: 'idle' };
  const readScope = new AsyncLocalStorage<ReadScope>();
  let cleanupSession: AbortController | undefined;
  const effectScope = createEffectScope(machine, () => readScope.getStore()?.denyWrites === true);
  const preparationContext: Context = {
    ...base,
    effects: effectScope.machine,
    machine: createReadMachine(machine, () => readScope.getStore(), {
      getCleanupSession: () => cleanupSession?.signal,
    }),
  };
  const preparePlan = createPlanner(preparationContext, (scope, prepare) => readScope.run(scope, prepare));

  return {
    async inspect(signal, scope = 'contents') {
      cancelled(signal);
      const deadline = { deadlineMs: performance.now() + INSPECTION_TIMEOUT_MS, ...(signal ? { signal } : {}) };
      const reading: Context = {
        ...base,
        effects: createEffectMachine(machine, () => false),
        machine: createReadMachine(machine, () => deadline, { shouldShareReads: true }),
      };
      const inspection = scope === 'data' ? await inspectClaudeData(reading) : await inspectContents(reading, scope);
      cancelled(signal);
      return inspection;
    },
    async plan(input, signal, progress) {
      if (planState.phase === 'busy') throw new Error('operation-in-progress');
      planState = { phase: 'busy' };
      try {
        const current = await preparePlan(input, signal, progressGuard(progress));
        const preview = structuredClone({
          id: current.id,
          items: current.items.map(item => item.preview),
          problem: current.items.length ? null : 'empty-selection',
        });
        planState = { phase: 'prepared', plan: current };
        return preview;
      } catch (error) {
        planState = { phase: 'idle' };
        throw error;
      }
    },
    apply: (id, signal, progress) =>
      readScope.run(signal ? { signal } : {}, () => executePlan(id, signal, progressGuard(progress))),
  };

  /** 执行计划并复核已启动的项目 */
  async function executePlan(
    planId: string,
    signal: AbortSignal | undefined,
    notify: (event: Progress) => void,
  ): Promise<RunResult> {
    if (planState.phase === 'busy') return failedRun('operation-in-progress');
    if (planState.phase !== 'prepared' || planState.plan.id !== planId) return failedRun('plan-unavailable');
    const current = planState.plan;
    planState = { phase: 'busy' };
    if (current.items.some(item => item.preview.action === 'clean')) cleanupSession = new AbortController();
    const items = current.items.map<RunItem>(item => ({ ...item, execution: { state: 'pending' } }));
    let wasCancelled = false;
    const verify = <T>(read: () => Promise<T>): Promise<T> =>
      readScope.run(
        {
          deadlineMs: performance.now() + VERIFICATION_TIMEOUT_MS,
          commandTimeoutMs: VERIFICATION_TIMEOUT_MS,
          timeoutCode: 'verification-timeout',
          denyWrites: true,
        },
        read,
      );
    const resultFor = ({ preview, work, execution, verificationFailure }: RunItem, outcome = work?.result()) =>
      settleItem({
        id: preview.id,
        title: preview.title,
        problem: preview.problem,
        outcome,
        execution,
        verificationFailure,
        cancelled: wasCancelled,
      });
    try {
      for (const item of items) {
        const { work } = item;
        const { id } = item.preview;
        let outcome: WorkResult | undefined;
        if (work && signal?.aborted) {
          wasCancelled = true;
        } else if (work) {
          try {
            let hasStarted = false;
            await work.run({
              ...(signal ? { signal } : {}),
              perform: action => effectScope.run(action, signal),
              verify,
              started: () => {
                if (!hasStarted) notify({ kind: 'started', id });
                hasStarted = true;
              },
              report: effect => notify({ kind: 'effect', id, effect }),
            });
            item.execution = { state: 'returned' };
            outcome = work.result();
            wasCancelled = outcome.problems.includes('cancelled');
          } catch (error) {
            const problem = errorCode(error);
            item.execution = { state: 'threw', problem };
            wasCancelled = problem === 'cancelled';
          }
        }
        notify({ kind: 'checked', id, result: resultFor(item, outcome) });
        if (wasCancelled) break;
      }
      if (items.some(item => item.execution.state !== 'pending')) notify({ kind: 'verifying' });
      for (const item of items) {
        const { work } = item;
        if (!work || item.execution.state === 'pending') continue;
        try {
          await verify(() => work.verify());
        } catch (error) {
          item.verificationFailure = errorCode(error);
        }
      }
      const results = items.map(item => {
        const result = resultFor(item);
        notify({ kind: 'finished', id: item.preview.id, result });
        return result;
      });
      return { state: settleRun(results, wasCancelled), items: results };
    } catch (error) {
      return failedRun(errorCode(error));
    } finally {
      cleanupSession?.abort();
      cleanupSession = undefined;
      planState = { phase: 'idle' };
    }
  }
}

/** 汇总各工具的检查结果和读取失败原因 */
async function inspectContents(ctx: Context, scope: 'install' | 'contents'): Promise<Inspection> {
  const results = await Promise.all(
    CONTENT_DOMAINS.map(async ([, name, factory]): Promise<Inspection> => {
      try {
        return await factory(ctx).inspect(scope);
      } catch (error) {
        return { items: [], problems: [{ code: errorCode(error), detail: name }] };
      }
    }),
  );
  return { items: results.flatMap(result => result.items), problems: results.flatMap(result => result.problems) };
}

const failedRun = (problem: string): RunResult => ({
  state: 'failed',
  items: [{ id: 'plan', title: '操作计划', state: 'failed', effects: [{ state: 'failed', code: problem }] }],
});

/** 隔离进度回调异常 */
function progressGuard<P>(callback?: (event: P) => unknown) {
  let observer = callback;
  return (event: P) => {
    if (!observer) return;
    try {
      void Promise.resolve(observer(structuredClone(event))).catch(() => {
        observer = undefined;
      });
    } catch {
      observer = undefined;
    }
  };
}
