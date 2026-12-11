import { AsyncLocalStorage } from 'node:async_hooks';

import { errorCode } from './machine.js';
import { cancelled, context } from './model.js';
import type {
  CcwOptions,
  Context,
  Domain,
  Inspection,
  ItemResult,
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
import { inspectClaudeData } from './cleanup.js';
import { CONTENT_DOMAINS, createPlanner } from './planning.js';
import type { ApprovedPlan } from './planning.js';

export type { Action, Inspection, Item, Pick, Plan, Request } from './model.js';

const INSPECTION_TIMEOUT_MS = 5_000;
const VERIFICATION_TIMEOUT_MS = 30_000;

/** 可用计划只存在于等待确认阶段 */
type PlanState = { readonly phase: 'idle' | 'busy' } | { readonly phase: 'prepared'; readonly plan: ApprovedPlan };

/** 可消费计划项在当前批次中的运行记录 */
type RunItem = ApprovedPlan['items'][number] & {
  execution: ItemExecution;
  verificationFailure?: string;
};

/** 检查、准备并执行当前用户的工具配置 */
export interface Ccw {
  /**
   * 汇总各工具域的安装与配置状态
   *
   * @param signal - 取消本次检查的信号
   * @param scope - contents 检查工具，data 仅清点可清理的 Claude 数据
   * @returns 状态与检查问题；单域失败不阻断其他域
   * @throws Error - 取消时以 cancelled 拒绝
   * @remarks 不消费现有计划，不写入受管目标；本机读取和外部探测共用五秒预算
   */
  inspect(signal?: AbortSignal, scope?: 'contents' | 'data'): Promise<Inspection>;
  /**
   * 根据选择准备一份可预览的内存计划
   *
   * @param request - 安装、移除或清理任务及所选对象；输入会先复制
   * @param signal - 取消资源准备的信号
   * @param progress - 准备进度接收器；抛错或拒绝后停止通知，不中断准备
   * @returns 不含凭据的计划副本；空选择记录为计划问题，单项准备失败记录在对应条目中
   * @throws Error - 并发操作、无效请求或取消时拒绝
   * @remarks 开始准备新请求时旧计划立即失效，准备失败或取消后需要重新提交请求
   * 准备阶段可查询来源和暂存资源，受管目标只读
   */
  plan(
    request: Request,
    signal?: AbortSignal,
    progress?: (event: PreparationProgress) => void | Promise<void>,
  ): Promise<Plan>;
  /**
   * 消费当前计划并逐项执行已确认的变更
   *
   * @param planId - 当前实例最近一次准备的计划标识
   * @param signal - 停止后续写入的信号，不取消已发生效果的核验
   * @param progress - 进度接收器；接收副本，失败后停止通知
   * @returns 逐项结果；失效计划、执行失败和取消通过结果表达
   * @remarks 接受计划后立即消费，已发生的效果会继续核验
   * 单项失败时继续处理独立项目，取消时停止后续写入
   */
  apply(planId: string, signal?: AbortSignal, progress?: (event: Progress) => void | Promise<void>): Promise<RunResult>;
}

/**
 * 创建独立持有计划和操作锁的 CCW 实例
 *
 * @throws Error - 用户目录或配置根不是有效的绝对非根路径
 * @remarks 创建时不安装工具，读写由实例方法触发
 */
export function createCcw({ machine, ...options }: CcwOptions): Ccw {
  const base = context(options);
  let planState: PlanState = { phase: 'idle' };
  const readScope = new AsyncLocalStorage<ReadScope>();
  const effectScope = createEffectScope(machine, () => readScope.getStore()?.denyWrites === true);
  const preparationContext: Context = {
    ...base,
    effects: effectScope.machine,
    machine: createReadMachine(machine, () => readScope.getStore()),
  };
  const plan = createPlanner(preparationContext, (scope, prepare) => readScope.run(scope, prepare));

  /** 为一次检查装配独立的共享读取缓存，收集各领域的结果 */
  async function inspect(signal?: AbortSignal, scope: 'contents' | 'data' = 'contents'): Promise<Inspection> {
    cancelled(signal);
    const deadlineMs = performance.now() + INSPECTION_TIMEOUT_MS;
    const reading: Context = {
      ...base,
      effects: createEffectMachine(machine, () => false),
      machine: createReadMachine(machine, () => ({ deadlineMs, ...(signal ? { signal } : {}) }), {
        shouldShareReads: true,
      }),
    };
    // 领域失败以检查问题返回，保留其他领域的结果
    const guard = async (name: string, domain: Domain): Promise<Inspection> => {
      try {
        return await domain.inspect();
      } catch (error) {
        return { items: [], problems: [{ code: errorCode(error), detail: name }] };
      }
    };
    const results =
      scope === 'data'
        ? [await inspectClaudeData(reading)]
        : await Promise.all(CONTENT_DOMAINS.map(([, label, factory]) => guard(label, factory(reading))));
    cancelled(signal);
    return { items: results.flatMap(result => result.items), problems: results.flatMap(result => result.problems) };
  }

  /** 消费已确认计划，逐项派发并在批末复核已经开始的项目 */
  async function apply(
    planId: string,
    signal?: AbortSignal,
    progress?: (event: Progress) => void | Promise<void>,
  ): Promise<RunResult> {
    if (planState.phase === 'busy') return failedRun('operation-in-progress');
    if (planState.phase !== 'prepared' || planState.plan.id !== planId) return failedRun('plan-unavailable');
    const current = planState.plan;
    planState = { phase: 'busy' };
    const notify = progressGuard(progress);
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
    const resultFor = ({ preview, work, execution, verificationFailure }: RunItem): ItemResult =>
      settleItem({
        id: preview.id,
        title: preview.title,
        problem: preview.problem,
        outcome: work?.result(),
        execution,
        verificationFailure,
        cancelled: wasCancelled,
      });
    try {
      for (const item of items) {
        const {
          preview: { id },
          work,
        } = item;
        if (work && signal?.aborted) {
          wasCancelled = true;
        } else if (work) {
          try {
            let started = false;
            await work.run({
              ...(signal ? { signal } : {}),
              perform: action => effectScope.run(action, signal),
              verify,
              started: () => {
                if (!started) notify({ kind: 'started', id });
                started = true;
              },
              report: effect => notify({ kind: 'effect', id, effect }),
            });
            item.execution = { state: 'returned' };
            wasCancelled = work.result().problems.includes('cancelled');
          } catch (error) {
            const problem = errorCode(error);
            item.execution = { state: 'threw', problem };
            wasCancelled = problem === 'cancelled';
          }
        }
        notify({ kind: 'checked', id, result: resultFor(item) });
        if (wasCancelled) break;
      }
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
      const result: RunResult = { state: settleRun(results, wasCancelled), items: results };
      return result;
    } catch (error) {
      return failedRun(errorCode(error));
    } finally {
      planState = { phase: 'idle' };
    }
  }

  return {
    inspect,
    async plan(input, signal, progress) {
      if (planState.phase === 'busy') throw new Error('operation-in-progress');
      planState = { phase: 'busy' };
      try {
        const current = await plan(input, signal, progressGuard(progress));
        const preview: Plan = {
          id: current.id,
          items: current.items.map(item => item.preview),
          problem: current.items.length ? null : 'empty-selection',
        };
        const snapshot = structuredClone(preview);
        planState = { phase: 'prepared', plan: current };
        return snapshot;
      } catch (error) {
        planState = { phase: 'idle' };
        throw error;
      }
    },
    apply: (id, signal, progress) =>
      readScope.run({ ...(signal ? { signal } : {}) }, () => apply(id, signal, progress)),
  };
}

const failedRun = (problem: string): RunResult => ({
  state: 'failed',
  items: [{ id: 'plan', title: '操作计划', state: 'failed', effects: [{ state: 'failed', code: problem }] }],
});

/** 复制公开进度并隔离接收器异常 */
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
