import { errorCode } from './machine.js';
import { cancelled } from './model.js';
import type { Change, Effect } from './model.js';
import { step } from './work.js';
import type { Attempt, Check, Receipt, Work } from './work.js';

/** 观察时的执行相位 */
export interface Phase {
  /** 是否已派发写入 */
  readonly dispatched: boolean;
  /** 派发后的回执，区分明确失败和没有收到回执 */
  readonly receipt: Receipt | undefined;
}

/** 效果词汇；done 或 kept 由 Module 按是否派发赋予 */
export interface EffectWord {
  readonly code: string;
  readonly detail?: string;
}

/** 转换的共有声明：观察、冻结事实、写入与词汇 */
export interface TransitionBase<O> {
  readonly changes: readonly Change[];
  /** 读取当前事实；派发前、派发后与每次复核各调用一次 */
  readonly observe: (phase: Phase) => Promise<O>;
  /** 仅在派发前评估的前置依赖；拒绝即阻止，不派发 */
  readonly require?: () => Promise<void>;
  /** 未写入即已满足；为 true 时不派发并以 kept 效果完成 */
  readonly satisfied?: (observation: O) => boolean;
  /** 冻结事实未变，可以派发 */
  readonly intact: (observation: O) => boolean;
  /** 紧贴写入重新确认资格，拒绝时不派发也不捕获证明 */
  readonly preflight?: () => Promise<void>;
  /** 唯一写入；抛错记为未知回执，仍按事实核验；返回 void 视为正常返回 */
  readonly write: () => Promise<Receipt | void>;
  /** 漂移、未确认与免写确认后回退的问题码；回退未提供时沿用漂移 */
  readonly codes: { readonly drift: string; readonly unconfirmed: string; readonly reverted?: string };
  /** 派发后完成与未派发即满足时的效果词汇；未提供的词汇不产生效果 */
  readonly effects: { readonly done?: EffectWord; readonly kept?: EffectWord };
}

/** 派发后捕获证明的转换；证明在写入结算后于禁止写入的作用域内取得 */
export interface CapturedTransition<O, P> extends TransitionBase<O> {
  /** 捕获证明；write 抛错时仍执行，抛错则证明缺失 */
  readonly settle: () => Promise<P>;
  /** 证明缺失时的问题码；未提供时沿用 unconfirmed */
  readonly captureFailed?: string;
  /** 派发后按事实与证明判定完成；回执是否干净只能否决，不能单独产生完成 */
  readonly done: (observation: O, proof: P, clean: boolean) => boolean;
  /** 派发后未完成且回执干净时的问题码；默认事实未变取 unconfirmed，已变取 drift */
  readonly diagnose?: (observation: O, proof: P) => string;
}

/** 不捕获证明的转换 */
export interface DirectTransition<O> extends TransitionBase<O> {
  readonly settle?: undefined;
  /** 派发后按事实判定完成；回执是否干净只能否决，不能单独产生完成 */
  readonly done: (observation: O, clean: boolean) => boolean;
  /** 派发后未完成且回执干净时的问题码；默认事实未变取 unconfirmed，已变取 drift */
  readonly diagnose?: (observation: O) => string;
}

/**
 * 构造冻结目标的单次转换：先观察、至多派发一次、再按事实核验
 *
 * @param spec - 观察、判定与写入的声明
 * @returns 可执行的步骤；派发守卫、回执与漂移的分支、效果归属由 Module 独占
 * @remarks 未派发时依次判断已满足与冻结事实；已确认的转换不重新派发
 * 派发后先看证明是否缺失，再按事实判定，回执的问题码优先于诊断
 */
export function transition<O>(spec: DirectTransition<O>): Work;
export function transition<O, P>(spec: CapturedTransition<O, P>): Work;
export function transition<O, P>(spec: DirectTransition<O> | CapturedTransition<O, P>): Work {
  if (spec.settle === undefined) {
    const { done, diagnose } = spec;
    return build(
      spec,
      (): Promise<undefined> => Promise.resolve(undefined),
      '',
      ({ observation, clean }) => done(observation, clean),
      diagnose && (({ observation }) => diagnose(observation)),
    );
  }
  const { diagnose } = spec;
  return build(
    spec,
    spec.settle,
    spec.captureFailed ?? spec.codes.unconfirmed,
    ({ observation, proof, clean }) => spec.done(observation, proof, clean),
    diagnose && (({ observation, proof }) => diagnose(observation, proof)),
  );
}

/**
 * 构造只核验、不写入的步骤
 *
 * @param changes - 预览说明
 * @param check - 每次检查重新核验；抛出的问题码成为阻止原因
 * @returns 核验通过即完成的步骤，返回的效果原样报告
 */
export function confirmation(changes: readonly Change[], check: () => Promise<readonly Effect[] | void>): Work {
  return step(changes, async () => {
    const effects = await check();
    return effects?.length ? { state: 'complete', effects: [...effects] } : { state: 'complete' };
  });
}

/** 派发后判定所依据的事实、证明与回执 */
interface Judgement<O, P> {
  readonly observation: O;
  readonly proof: P;
  readonly clean: boolean;
}

/** 将两种证明声明归一为一个执行步骤 */
function build<O, P>(
  spec: TransitionBase<O>,
  settle: () => Promise<P>,
  captureFailed: string,
  done: (judgement: Judgement<O, P>) => boolean,
  diagnose: ((judgement: Judgement<O, P>) => string) | undefined,
): Work {
  const doneEffect = effectOf('done', spec.effects.done);
  const keptEffect = effectOf('kept', spec.effects.kept);
  let dispatched = false;
  let captured: { readonly proof: P } | undefined;
  const assess = async (attempt: Attempt): Promise<Check> => {
    const phase: Phase = { dispatched, receipt: attempt.receipt };
    if (attempt.dispatched && !dispatched)
      return { state: 'blocked', problem: attempt.receipt?.failure ?? spec.codes.unconfirmed };
    if (!phase.dispatched) await spec.require?.();
    const observation = await spec.observe(phase);
    if (!phase.dispatched) {
      if (spec.satisfied?.(observation)) return complete(keptEffect);
      if (!spec.intact(observation)) return { state: 'blocked', problem: spec.codes.drift };
      if (attempt.confirmed) return { state: 'blocked', problem: spec.codes.reverted ?? spec.codes.drift };
      return { state: 'ready' };
    }
    if (captured === undefined) return { state: 'blocked', problem: attempt.receipt?.failure ?? captureFailed };
    if (captured === undefined) return { state: 'blocked', problem: attempt.receipt?.failure ?? captureFailed };
    const clean = phase.receipt?.kind === 'returned' && phase.receipt.failure === null;
    const judgement = { observation, proof: captured.proof, clean };
    if (done(judgement)) return complete(doneEffect);
    return {
      state: 'blocked',
      problem:
        attempt.receipt?.failure ??
        (diagnose ? diagnose(judgement) : spec.intact(observation) ? spec.codes.unconfirmed : spec.codes.drift),
    };
  };
  return step(spec.changes, assess, async (signal, verify) => {
    if (spec.preflight) await spec.preflight();
    cancelled(signal);
    dispatched = true;
    let receipt: Receipt;
    try {
      receipt = (await spec.write()) ?? { kind: 'returned', failure: null };
    } catch (error) {
      receipt = { kind: 'unknown', failure: errorCode(error) };
    }
    try {
      captured = { proof: await verify(settle) };
    } catch {
      // 捕获失败保留证明缺失，不能用空值伪装已确认的结果
      captured = undefined;
    }
    return { receipt };
  });
}

function complete(effect: Effect | undefined): Check {
  return effect === undefined ? { state: 'complete' } : { state: 'complete', effects: [effect] };
}

function effectOf(state: Effect['state'], word: EffectWord | undefined): Effect | undefined {
  return word === undefined ? undefined : { state, ...word };
}
