import { errorCode } from './machine.js';
import { cancelled } from './model.js';
import type { Change, Effect } from './model.js';
import { step, verificationProblem } from './work.js';
import type { Attempt, Check, Receipt, Work } from './work.js';

/** 操作效果与详情 */
export interface EffectWord {
  readonly code: string;
  readonly detail?: string;
}

/** 状态转换条件与操作 */
interface TransitionBase<O> {
  readonly changes: readonly Change[];
  /** 读取当前状态 */
  readonly observe: (receipt: Exclude<Receipt, { kind: 'not-sent' }> | undefined) => Promise<O>;
  /** 判断目标是否已满足 */
  readonly satisfied?: (observation: O) => boolean;
  /** 核对状态快照 */
  readonly intact: (observation: O) => boolean;
  /** 复核写入条件 */
  readonly preflight?: () => Promise<void>;
  /** 执行一次写入 */
  readonly write: () => Promise<Receipt | void>;
  /** 状态变化与核验失败的问题码 */
  readonly codes: { readonly drift: string; readonly unconfirmed: string; readonly reverted?: string };
  /** 写入完成和无需写入时的效果 */
  readonly effects: { readonly done?: EffectWord; readonly kept?: EffectWord };
}

/** 附带独立证据的状态转换 */
interface CapturedTransition<O, P> extends TransitionBase<O> {
  /** 采集写入后的证据 */
  readonly captureProof: () => Promise<P>;
  /** 取证失败的默认错误码 */
  readonly captureFailed?: string;
  /** 结合状态与证据核验结果 */
  readonly done: (observation: O, proof: P, hasSuccessReceipt: boolean) => boolean;
  /** 判定目标未达成的原因 */
  readonly diagnose?: (observation: O, proof: P) => string;
}

/** 直接核验的状态转换 */
interface DirectTransition<O> extends TransitionBase<O> {
  readonly captureProof?: undefined;
  /** 按实际状态核验结果 */
  readonly done: (observation: O, hasSuccessReceipt: boolean) => boolean;
  /** 判定目标未达成的原因 */
  readonly diagnose?: (observation: O) => string;
}

/** 创建单次写入的状态转换 */
export function transition<O>(spec: DirectTransition<O>): Work;
/** 创建带独立取证的状态转换 */
export function transition<O, P>(spec: CapturedTransition<O, P>): Work;
export function transition<O, P>(spec: DirectTransition<O> | CapturedTransition<O, P>): Work {
  if (spec.captureProof === undefined) {
    const { done, diagnose } = spec;
    return build(
      spec,
      { proof: undefined },
      ({ observation, hasSuccessReceipt }) => done(observation, hasSuccessReceipt),
      diagnose && (({ observation }) => diagnose(observation)),
    );
  }
  const { diagnose } = spec;
  return build(
    spec,
    { capture: spec.captureProof, failure: spec.captureFailed ?? spec.codes.unconfirmed },
    ({ observation, proof, hasSuccessReceipt }) => spec.done(observation, proof, hasSuccessReceipt),
    diagnose && (({ observation, proof }) => diagnose(observation, proof)),
  );
}

/** 创建只读核验步骤 */
export function confirmation(changes: readonly Change[], check: () => Promise<readonly Effect[] | void>): Work {
  return step(changes, async () => {
    const effects = await check();
    return effects?.length ? { state: 'complete', effects: [...effects] } : { state: 'complete' };
  });
}

/** 写入后的状态、证据和回执 */
interface Judgement<O, P> {
  readonly observation: O;
  readonly proof: P;
  readonly hasSuccessReceipt: boolean;
}

/** 构建状态转换步骤 */
function build<O, P>(
  spec: TransitionBase<O>,
  evidence: { readonly proof: P } | { readonly capture: () => Promise<P>; readonly failure: string },
  done: (judgement: Judgement<O, P>) => boolean,
  diagnose: ((judgement: Judgement<O, P>) => string) | undefined,
): Work {
  const doneEffect = effectOf('done', spec.effects.done);
  const keptEffect = effectOf('kept', spec.effects.kept);
  // 区分空证据和取证失败
  let captured: { readonly proof: P } | { readonly problem: string } =
    'proof' in evidence ? evidence : { problem: evidence.failure };
  const assess = async (attempt: Attempt): Promise<Check> => {
    const receipt = attempt.receipt;
    if (receipt?.kind === 'not-sent') return { state: 'blocked', problem: receipt.failure };
    let observation: O;
    try {
      observation = await spec.observe(receipt);
    } catch (error) {
      if (!receipt || !('problem' in captured) || captured.problem !== 'verification-timeout') throw error;
      return { state: 'blocked', problem: verificationProblem(receipt, captured.problem) };
    }
    if (receipt === undefined) {
      if (spec.satisfied?.(observation)) return complete(keptEffect);
      if (!spec.intact(observation)) return { state: 'blocked', problem: spec.codes.drift };
      if (attempt.confirmed) return { state: 'blocked', problem: spec.codes.reverted ?? spec.codes.drift };
      return { state: 'ready' };
    }
    if ('problem' in captured) return { state: 'blocked', problem: verificationProblem(receipt, captured.problem) };
    const hasSuccessReceipt = receipt.kind === 'returned' && receipt.failure === null;
    const judgement = { observation, proof: captured.proof, hasSuccessReceipt };
    if (done(judgement)) return complete(doneEffect);
    return {
      state: 'blocked',
      problem:
        receipt.failure ??
        (diagnose ? diagnose(judgement) : spec.intact(observation) ? spec.codes.unconfirmed : spec.codes.drift),
    };
  };
  return step(spec.changes, assess, async (signal, verify) => {
    try {
      if (spec.preflight) await spec.preflight();
      cancelled(signal);
    } catch (error) {
      return { receipt: { kind: 'not-sent', failure: errorCode(error) } };
    }
    let receipt: Receipt;
    try {
      receipt = (await spec.write()) ?? { kind: 'returned', failure: null };
    } catch (error) {
      receipt = { kind: 'unknown', failure: errorCode(error) };
    }
    if (receipt.kind === 'not-sent') return { receipt };
    if ('capture' in evidence) {
      try {
        captured = { proof: await verify(evidence.capture) };
      } catch (error) {
        const problem = errorCode(error);
        captured = { problem: problem === 'verification-timeout' ? problem : evidence.failure };
      }
    }
    return { receipt };
  });
}

/** 完成核验并记录效果 */
function complete(effect: Effect | undefined): Check {
  return effect === undefined ? { state: 'complete' } : { state: 'complete', effects: [effect] };
}

/** 标记操作效果状态 */
function effectOf(state: Effect['state'], word: EffectWord | undefined): Effect | undefined {
  return word === undefined ? undefined : { state, ...word };
}
