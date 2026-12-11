import { errorCode } from './machine.js';
import { cancelled } from './model.js';
import type { Change, Effect } from './model.js';

/** 记录派发与返回状态，目标是否就绪由后续核验决定 */
export type Receipt =
  | { readonly kind: 'not-sent'; readonly failure: string }
  | { readonly kind: 'returned'; readonly failure: string | null }
  | { readonly kind: 'unknown'; readonly failure: string };

/** 向核验函数提供执行历史；confirmed 表示曾核验完成，可能没有写入 */
export type Attempt = { readonly confirmed: boolean } & (
  { readonly phase: 'pending'; readonly receipt?: undefined } | { readonly phase: 'settled'; readonly receipt: Receipt }
);
/** 表达当前事实已完成、可派发或阻止执行 */
export type Check =
  | { readonly state: 'complete'; readonly effects?: readonly Effect[] }
  | { readonly state: 'ready' }
  | { readonly state: 'blocked'; readonly problem: string };
/** 交付写调用的回执与已知效果，随后仍需事实核验 */
interface Outcome {
  readonly receipt: Receipt;
  readonly effects?: readonly Effect[];
}
interface Execution {
  readonly signal?: AbortSignal;
  /** 在当前写入资格内调用效果函数 */
  perform<T>(action: () => Promise<T>): Promise<T>;
  /** 在独立读取作用域核验，避免调用方取消抹去已发生的事实 */
  verify<T>(read: () => Promise<T>): Promise<T>;
  started(): void;
  report(effect: Effect): void;
}
/** 执行单元的核验结果；problems 为阻止完成的问题码 */
export interface WorkResult {
  readonly complete: boolean;
  readonly effects: readonly Effect[];
  readonly problems: readonly string[];
}
/** 持有一组变更说明及本次执行结果 */
export interface Work {
  readonly changes: readonly Change[];
  /** 返回当前核验状态，不触发读取或写入 */
  result(): WorkResult;
  /**
   * 执行本项并通过调度器核验已发生效果
   *
   * @param execution - 写入资格、独立读取与进度通知能力
   * @param allowed - 前置条件是否满足；为 false 时记录依赖未就绪
   * @returns 本次执行结束，不代表所有步骤成功；通过 result 读取结果
   * @throws Error - 取消检查触发时以 cancelled 拒绝；未捕获的子项、核验或通知失败原样传播
   * @remarks 写入回调未进入时的拒绝记为未派发，进入后的异常默认记为未知回执
   * 回执未知时仍按实际事实核验
   */
  run(execution: Execution, allowed?: boolean): Promise<void>;
  /** 重新核验此前完成的步骤；发现漂移时更新结果，不重新派发写入 */
  verify(): Promise<void>;
}

/**
 * 根据现有回执选择取证失败的原因
 *
 * @remarks 普通未知回执不覆盖核验超时，带 cancelled 的回执仍保留取消原因
 */
export function verificationProblem(receipt: Receipt | undefined, problem: string): string {
  if (problem === 'verification-timeout' && receipt?.kind === 'unknown' && receipt.failure !== 'cancelled')
    return problem;
  return receipt?.failure ?? problem;
}

/** 将核验异常转成诊断；超时时按实际回执判断优先级 */
export function diagnoseVerificationException(receipt: Receipt | undefined, error: unknown): string {
  const problem = errorCode(error);
  return problem === 'verification-timeout' ? verificationProblem(receipt, problem) : problem;
}

/**
 * 构造先观察、至多派发一次、再核验的执行步骤
 *
 * @param changes - 准备时可展示的变更说明
 * @param check - 只读核验函数；接收执行历史并返回当前事实
 * @param apply - 可选写入函数；接收取消信号及独立核验能力，返回回执
 * @returns 延迟执行并保存核验结果的步骤
 * @remarks 冻结目标的单次写入用 transition，只核验用 confirmation
 * 本函数也是二者的执行引擎，业务模块仅在一项操作产生渐进效果或需要运行期相位状态时直接调用
 * 无写入函数时首次检查也进入独立的核验作用域
 * 写入回调中的异常默认记为未知回执，仍可通过事实核验确认完成
 * 成功退出码不单独证明完成
 * 目标漂移后不自动重发
 */
export function step(
  changes: readonly Change[],
  check: (attempt: Attempt) => Promise<Check>,
  apply?: (signal: AbortSignal | undefined, verify: Execution['verify']) => Promise<Outcome>,
): Work {
  let attempt: Attempt | { readonly phase: 'running' } = { phase: 'pending', confirmed: false };
  let complete = false;
  let effects: readonly Effect[] = [];
  let problem: string | undefined;
  const assess = async (current: Attempt): Promise<Check> => {
    try {
      return await check(current);
    } catch (error) {
      return { state: 'blocked', problem: diagnoseVerificationException(current.receipt, error) };
    }
  };
  const accept = (result: Check, current: Attempt) => {
    complete = result.state === 'complete';
    problem = result.state === 'blocked' ? result.problem : undefined;
    if (result.state === 'complete') {
      if (!current.confirmed) attempt = { ...current, confirmed: true };
      effects = result.effects ?? effects;
    }
  };
  return {
    changes,
    result: () => ({ complete, effects, problems: problem ? [problem] : [] }),
    async run(execution, allowed = true) {
      cancelled(execution.signal);
      const current = attempt;
      if (current.phase === 'running') return;
      if (!allowed) {
        problem = 'dependency-not-ready';
        return;
      }
      const before = apply ? await assess(current) : await execution.verify(() => assess(current));
      if (attempt !== current) return;
      accept(before, current);
      if (before.state !== 'ready') {
        for (const effect of effects) execution.report(effect);
        return;
      }
      if (!apply || current.phase === 'settled') {
        problem = 'operation-unconfirmed';
        return;
      }
      execution.started();
      cancelled(execution.signal);
      attempt = { phase: 'running' };
      let entered = false;
      let outcome: Outcome;
      try {
        outcome = await execution.perform(() => {
          entered = true;
          return apply(execution.signal, read => execution.verify(read));
        });
      } catch (error) {
        outcome = { receipt: { kind: entered ? 'unknown' : 'not-sent', failure: errorCode(error) } };
      }
      const settled: Attempt = { phase: 'settled', confirmed: current.confirmed, receipt: outcome.receipt };
      let after: Check;
      try {
        effects = outcome.effects ?? [];
        for (const effect of effects) execution.report(effect);
        after = await execution.verify(() => assess(settled));
      } finally {
        attempt = settled;
      }
      const reported = effects;
      accept(after, settled);
      if (after.state === 'ready') problem = outcome.receipt.failure ?? 'operation-unconfirmed';
      for (const effect of effects)
        if (
          !reported.some(
            previous =>
              previous.code === effect.code && previous.state === effect.state && previous.detail === effect.detail,
          )
        )
          execution.report(effect);
    },
    async verify() {
      const current = attempt;
      if (!complete || current.phase === 'running') return;
      const result = await assess(current);
      if (attempt !== current) return;
      accept(result, current);
      if (result.state === 'ready') problem = 'target-changed';
    },
  };
}

/**
 * 按次序执行独立子项，结果中记录的失败不阻断其他项
 *
 * @param children - 本次执行的子项，空数组表示无变更
 * @returns 汇总全部子项状态与效果的工作项
 * @remarks 子项 run 的拒绝会中止后续项；已发生的效果不回滚
 */
export const work = (children: readonly Work[]): Work => combine(children, false);
/**
 * 按前置依赖执行子项，前项未就绪时阻止后继写入
 *
 * @param children - 按依赖先后排列的子项
 * @returns 保留已发生效果并汇总依赖问题的工作项
 */
export const sequence = (children: readonly Work[]): Work => combine(children, true);

/** 汇总子步骤；顺序流程在每个后继步骤前重新核验前置项 */
function combine(children: readonly Work[], sequential: boolean): Work {
  return {
    changes: children.flatMap(child => child.changes),
    result: () => {
      const results = children.map(child => child.result());
      const problems = results.flatMap(result => result.problems);
      return {
        complete: results.every(result => result.complete),
        effects: results.flatMap(result => result.effects),
        problems: problems.some(problem => problem !== 'dependency-not-ready')
          ? problems.filter(problem => problem !== 'dependency-not-ready')
          : problems,
      };
    },
    async run(execution, allowed = true) {
      let ready = allowed;
      let previous: Work | undefined;
      for (const child of children) {
        if (sequential && previous) {
          const predecessor = previous;
          await execution.verify(() => predecessor.verify());
          ready &&= predecessor.result().complete;
        }
        await child.run(execution, ready);
        previous = child;
      }
    },
    async verify() {
      for (const child of children) await child.verify();
    },
  };
}
