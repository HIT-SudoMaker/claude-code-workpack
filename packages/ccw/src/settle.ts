import type { Effect, ItemResult, RunResult } from './model.js';
import type { WorkResult } from './work.js';

/** 单项执行状态 */
export type ItemExecution =
  | { readonly state: 'pending' }
  | { readonly state: 'returned' }
  | { readonly state: 'threw'; readonly problem: string };

/** 单项结果判定依据 */
interface ItemFacts {
  readonly id: string;
  readonly title: string;
  /** 计划阶段的问题码 */
  readonly problem: string | null;
  /** 执行步骤核验结果 */
  readonly outcome: WorkResult | undefined;
  readonly execution: ItemExecution;
  /** 批末复核错误码 */
  readonly verificationFailure: string | undefined;
  /** 标记批次取消 */
  readonly cancelled: boolean;
}

/** 跳过操作的原因码 */
const SKIPPED_CAUSES: ReadonlySet<string> = new Set(['cancelled', 'dependency-not-ready', 'claude-not-installed']);

/** 汇总单项结果与效果 */
export function settleItem(facts: ItemFacts): ItemResult {
  const { problem, outcome, execution, verificationFailure, cancelled } = facts;
  const executionFailure =
    execution.state === 'threw' && execution.problem !== 'cancelled' ? execution.problem : undefined;
  const isComplete =
    outcome?.complete === true && !problem && executionFailure === undefined && verificationFailure === undefined;
  const effects: Effect[] = [...(outcome?.effects ?? [])];
  const causes = new Set<string>();
  if (problem) causes.add(problem);
  if (executionFailure !== undefined) causes.add(executionFailure);
  for (const code of outcome?.problems ?? []) causes.add(code);
  if (verificationFailure !== undefined) causes.add(verificationFailure);
  if (!isComplete && cancelled && execution.state !== 'returned' && !problem) causes.add('cancelled');
  for (const code of causes)
    if (!effects.some(effect => effect.code === code))
      effects.push({ state: SKIPPED_CAUSES.has(code) ? 'skipped' : 'failed', code });
  const state = resolveItemState(isComplete, effects, causes);
  return { id: facts.id, title: facts.title, state, effects };
}

/** 按优先级判定单项状态 */
function resolveItemState(
  isComplete: boolean,
  effects: readonly Effect[],
  causes: ReadonlySet<string>,
): ItemResult['state'] {
  if (isComplete) return 'done';
  if (effects.some(effect => effect.state === 'done' || effect.state === 'kept')) return 'partial';
  if (effects.some(effect => effect.state === 'failed')) return 'failed';
  if (causes.has('cancelled')) return 'cancelled';
  if ([...causes].some(code => SKIPPED_CAUSES.has(code))) return 'skipped';
  return 'failed';
}

/** 汇总批次状态 */
export function settleRun(items: readonly ItemResult[], cancelled: boolean): RunResult['state'] {
  if (items.every(item => item.state === 'done')) return 'done';
  if (cancelled) return 'cancelled';
  return items.some(item => item.state === 'done' || item.state === 'partial') ? 'partial' : 'failed';
}
