import type { Effect, ItemResult, RunResult } from './model.js';
import type { WorkResult } from './work.js';

/** 批次记录的单项执行状态；工作单元单独维护派发和复核事实 */
export type ItemExecution =
  | { readonly state: 'pending' }
  | { readonly state: 'returned' }
  | { readonly state: 'threw'; readonly problem: string };

/** 推导单项结果所需的全部事实；不含可变状态 */
interface ItemFacts {
  readonly id: string;
  readonly title: string;
  /** 计划阶段冻结的问题码；非 null 时该项不执行 */
  readonly problem: string | null;
  /** 执行单元的核验结果；计划没有提供执行单元时为 undefined */
  readonly outcome: WorkResult | undefined;
  readonly execution: ItemExecution;
  /** 批末复核未能返回时的问题码；工作单元记录的核验结果仍可用 */
  readonly verificationFailure: string | undefined;
  /** 整批因取消停止 */
  readonly cancelled: boolean;
}

/** 补入效果时记为跳过的原因码，未安装 Claude 属于前置依赖未满足 */
const SKIPPED_CAUSES: ReadonlySet<string> = new Set(['cancelled', 'dependency-not-ready', 'claude-not-installed']);

/**
 * 按产品合同的状态表推导单项结果
 *
 * @param facts - 该项的计划、执行与核验事实
 * @returns 最终状态与效果；按计划、执行异常、工作核验、批末复核异常、取消的顺序补入并去重
 * @remarks 优先级依次为已核验完成、存在已确认或保留的效果、存在失败效果、因取消停止、前置依赖未满足，其余为失败
 * 计划带有问题的项不因取消改记；执行单元正常结束后才发生的整批取消不改记该项
 */
export function settleItem(facts: ItemFacts): ItemResult {
  const { problem, outcome, execution, verificationFailure, cancelled } = facts;
  const executionFailure =
    execution.state === 'threw' && execution.problem !== 'cancelled' ? execution.problem : undefined;
  const done =
    outcome?.complete === true && !problem && executionFailure === undefined && verificationFailure === undefined;
  const effects: Effect[] = [...(outcome?.effects ?? [])];
  const causes = new Set<string>();
  if (problem) causes.add(problem);
  if (executionFailure !== undefined) causes.add(executionFailure);
  for (const code of outcome?.problems ?? []) causes.add(code);
  if (verificationFailure !== undefined) causes.add(verificationFailure);
  if (!done && cancelled && execution.state !== 'returned' && !problem) causes.add('cancelled');
  for (const code of causes)
    if (!effects.some(effect => effect.code === code))
      effects.push({ state: SKIPPED_CAUSES.has(code) ? 'skipped' : 'failed', code });
  const hasEffect = effects.some(effect => effect.state === 'done' || effect.state === 'kept');
  const failed = effects.some(effect => effect.state === 'failed');
  return {
    id: facts.id,
    title: facts.title,
    state: done
      ? 'done'
      : hasEffect
        ? 'partial'
        : failed
          ? 'failed'
          : causes.has('cancelled')
            ? 'cancelled'
            : [...causes].some(code => SKIPPED_CAUSES.has(code))
              ? 'skipped'
              : 'failed',
    effects,
  };
}

/**
 * 按产品合同的状态表汇总整批结果
 *
 * @param items - 各项的最终结果
 * @param cancelled - 整批是否因取消停止
 * @returns 全部完成为 done；否则取消优先；再按是否存在完成或部分完成的项决定 partial 或 failed
 */
export function settleRun(items: readonly ItemResult[], cancelled: boolean): RunResult['state'] {
  if (items.every(item => item.state === 'done')) return 'done';
  if (cancelled) return 'cancelled';
  return items.some(item => item.state === 'done' || item.state === 'partial') ? 'partial' : 'failed';
}
