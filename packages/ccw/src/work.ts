import { errorCode } from './machine.js';
import { cancelled } from './model.js';
import type { Change, Effect } from './model.js';

/** 写入回执 */
export type Receipt =
  | { readonly kind: 'not-sent'; readonly failure: string }
  | { readonly kind: 'returned'; readonly failure: string | null }
  | { readonly kind: 'unknown'; readonly failure: string };

/** 执行与核验记录 */
export type Attempt = { readonly confirmed: boolean } & (
  { readonly phase: 'pending'; readonly receipt?: undefined } | { readonly phase: 'settled'; readonly receipt: Receipt }
);
/** 步骤核验状态 */
export type Check =
  | { readonly state: 'complete'; readonly effects?: readonly Effect[] }
  | { readonly state: 'ready' }
  | { readonly state: 'blocked'; readonly problem: string };
/** 写入回执和已知效果 */
interface Outcome {
  readonly receipt: Receipt;
  readonly effects?: readonly Effect[];
}
interface Execution {
  readonly signal?: AbortSignal;
  /** 执行已授权的写入 */
  perform<T>(action: () => Promise<T>): Promise<T>;
  /** 在独立读取作用域核验结果 */
  verify<T>(read: () => Promise<T>): Promise<T>;
  started(): void;
  report(effect: Effect): void;
}
/** 步骤核验结果 */
export interface WorkResult {
  readonly complete: boolean;
  readonly effects: readonly Effect[];
  readonly problems: readonly string[];
}
/** 变更步骤与执行结果 */
export interface Work {
  readonly changes: readonly Change[];
  /** 读取当前核验结果 */
  result(): WorkResult;
  /** 执行步骤并核验效果 */
  run(execution: Execution, isAllowed?: boolean): Promise<void>;
  /** 复核已完成的步骤 */
  verify(): Promise<void>;
}

/** 按回执判定取证失败原因 */
export function verificationProblem(receipt: Receipt | undefined, problem: string): string {
  if (problem === 'verification-timeout' && receipt?.kind === 'unknown' && receipt.failure !== 'cancelled')
    return problem;
  return receipt?.failure ?? problem;
}

/** 解析核验异常 */
export function diagnoseVerificationException(receipt: Receipt | undefined, error: unknown): string {
  const problem = errorCode(error);
  return problem === 'verification-timeout' ? verificationProblem(receipt, problem) : problem;
}

/** 创建至多写入一次的核验步骤 */
export function step(
  changes: readonly Change[],
  check: (attempt: Attempt) => Promise<Check>,
  apply?: (signal: AbortSignal | undefined, verify: Execution['verify']) => Promise<Outcome>,
): Work {
  let attempt: Attempt | { readonly phase: 'running' } = { phase: 'pending', confirmed: false };
  let isComplete = false;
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
    isComplete = result.state === 'complete';
    problem = result.state === 'blocked' ? result.problem : undefined;
    if (result.state === 'complete') {
      if (!current.confirmed) attempt = { ...current, confirmed: true };
      effects = result.effects ?? effects;
    }
  };
  return {
    changes,
    result: () => ({ complete: isComplete, effects, problems: problem ? [problem] : [] }),
    async run(execution, isAllowed = true) {
      cancelled(execution.signal);
      const current = attempt;
      if (current.phase === 'running') return;
      if (!isAllowed) {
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
      let hasEnteredWrite = false;
      let outcome: Outcome;
      try {
        outcome = await execution.perform(() => {
          hasEnteredWrite = true;
          return apply(execution.signal, read => execution.verify(read));
        });
      } catch (error) {
        outcome = { receipt: { kind: hasEnteredWrite ? 'unknown' : 'not-sent', failure: errorCode(error) } };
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
      if (effects === reported) return;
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
      if (!isComplete || current.phase === 'running') return;
      const result = await assess(current);
      if (attempt !== current) return;
      accept(result, current);
      if (result.state === 'ready') problem = 'target-changed';
    },
  };
}

/** 依次执行独立步骤 */
export const work = (children: readonly Work[]): Work => combine(children, false);
/** 按依赖顺序执行步骤 */
export const sequence = (children: readonly Work[]): Work => combine(children, true);

/** 合并步骤并复核前置条件 */
function combine(children: readonly Work[], isSequential: boolean): Work {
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
    async run(execution, isAllowed = true) {
      let canRun = isAllowed;
      let previous: Work | undefined;
      for (const child of children) {
        if (isSequential && previous) {
          const predecessor = previous;
          await execution.verify(() => predecessor.verify());
          canRun &&= predecessor.result().complete;
        }
        await child.run(execution, canRun);
        previous = child;
      }
    },
    async verify() {
      for (const child of children) await child.verify();
    },
  };
}
