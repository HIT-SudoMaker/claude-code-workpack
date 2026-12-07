import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confirmation, transition } from '../dist/transition.js';

// 内存闭包矩阵：Module 独占派发、回执、漂移与效果归属的分支，不经过文件系统
const DRIFT = 'program-changed';
const UNCONFIRMED = 'operation-unconfirmed';
const CAPTURE_FAILED = 'program-installation-unconfirmed';

function harness() {
  const log = { started: 0, reported: [], writes: 0, captures: 0, phases: [] };
  const execution = signal => ({
    ...(signal ? { signal } : {}),
    perform: action => action(),
    verify: read => read(),
    started: () => {
      log.started++;
    },
    report: effect => log.reported.push(effect),
  });
  return { log, execution };
}

/** 按调用顺序给出观察结果；用尽后重复最后一项 */
function world({ observations, write, captureProof, codes, effects, satisfied, omitKeptEffect }) {
  const { log, execution } = harness();
  let index = 0;
  const observe = async phase => {
    log.phases.push(phase);
    return observations[Math.min(index++, observations.length - 1)];
  };
  const spec = {
    changes: [{ code: 'specimen' }],
    observe,
    ...(satisfied ? { satisfied: observation => observation === 'target' } : {}),
    intact: observation => observation === 'before',
    done: captureProof
      ? (observation, proof) => observation === 'target' && proof !== 'spoiled'
      : observation => observation === 'target',
    ...(captureProof ? { captureProof: async () => (log.captures++, captureProof()) } : {}),
    ...(captureProof ? { captureFailed: CAPTURE_FAILED } : {}),
    codes: { drift: DRIFT, unconfirmed: UNCONFIRMED, ...(codes ?? {}) },
    effects: {
      done: { code: 'installed' },
      ...(omitKeptEffect ? {} : { kept: { code: 'already' } }),
      ...(effects ?? {}),
    },
    write: async () => {
      log.writes++;
      return write ? write() : { kind: 'returned', failure: null };
    },
  };
  return { work: transition(spec), log, execution };
}

const run = async (scenario, signal) => {
  await scenario.work.run(scenario.execution(signal));
  return { ...scenario.work.result(), log: scenario.log };
};
/** 执行并读取步骤结果；run 本身不返回结果 */
const runWork = async (work, execution) => {
  await work.run(execution);
  return work.result();
};

// 未派发：已满足与漂移
test('已满足：不派发，以 kept 效果完成', async () => {
  const scenario = world({ observations: ['target'], satisfied: true });
  const { complete, effects, problems, log } = await run(scenario);
  assert.deepEqual(
    { complete, effects, problems },
    { complete: true, effects: [{ state: 'kept', code: 'already' }], problems: [] },
  );
  assert.equal(log.started, 0);
  assert.equal(log.writes, 0);
  assert.deepEqual(log.reported, [{ state: 'kept', code: 'already' }]);
});

test('已满足且没有 kept 词汇：不产生效果', async () => {
  const scenario = world({ observations: ['target'], satisfied: true, omitKeptEffect: true });
  const { complete, effects, problems } = await run(scenario);
  assert.deepEqual({ complete, effects, problems }, { complete: true, effects: [], problems: [] });
});

test('冻结事实已变：不派发，记为漂移', async () => {
  const scenario = world({ observations: ['foreign'] });
  const { complete, effects, problems, log } = await run(scenario);
  assert.deepEqual({ complete, effects, problems }, { complete: false, effects: [], problems: [DRIFT] });
  assert.equal(log.started, 0);
  assert.equal(log.writes, 0);
});

test('未声明已满足：即使目标已就位，只要冻结事实已变就记为漂移', async () => {
  const scenario = world({ observations: ['target'] });
  const { complete, problems, log } = await run(scenario);
  assert.deepEqual({ complete, problems }, { complete: false, problems: [DRIFT] });
  assert.equal(log.writes, 0);
});

// 派发后：事实、回执与漂移
test('派发后事实达标：以 done 效果完成，进度只报一次', async () => {
  const scenario = world({ observations: ['before', 'target'] });
  const { complete, effects, problems, log } = await run(scenario);
  assert.deepEqual(
    { complete, effects, problems },
    { complete: true, effects: [{ state: 'done', code: 'installed' }], problems: [] },
  );
  assert.equal(log.started, 1);
  assert.equal(log.writes, 1);
  assert.deepEqual(log.reported, [{ state: 'done', code: 'installed' }]);
  assert.deepEqual(
    log.phases.map(phase => phase.dispatched),
    [false, true],
  );
});

test('派发后事实未变且回执干净：记为未确认', async () => {
  const scenario = world({ observations: ['before', 'before'] });
  const { complete, problems } = await run(scenario);
  assert.deepEqual({ complete, problems }, { complete: false, problems: [UNCONFIRMED] });
});

test('派发后事实变成第三种值：记为漂移', async () => {
  const scenario = world({ observations: ['before', 'foreign'] });
  const { problems } = await run(scenario);
  assert.deepEqual(problems, [DRIFT]);
});

test('回执报告失败：问题码取回执，即使事实已变', async () => {
  const scenario = world({
    observations: ['before', 'foreign'],
    write: () => ({ kind: 'returned', failure: 'npm-install-failed' }),
  });
  const { problems } = await run(scenario);
  assert.deepEqual(problems, ['npm-install-failed']);
});

for (const [observed, receiptFailure, expectedProblem] of [
  ['target', null, null],
  ['target', 'login-failed', 'login-failed'],
  ['before', null, 'login-unconfirmed'],
]) {
  test(`登录需要目标事实与成功回执 · ${observed} · ${receiptFailure ?? '成功'}`, async () => {
    const work = transition({
      changes: [],
      observe: async phase => (phase.dispatched ? observed : 'before'),
      intact: observation => observation === 'before',
      done: (observation, clean) => observation === 'target' && clean,
      codes: { drift: DRIFT, unconfirmed: 'login-unconfirmed' },
      effects: { done: { code: 'logged-in' } },
      write: async () => ({ kind: 'returned', failure: receiptFailure }),
    });
    assert.deepEqual(
      await runWork(work, harness().execution()),
      expectedProblem === null
        ? { complete: true, effects: [{ state: 'done', code: 'logged-in' }], problems: [] }
        : { complete: false, effects: [], problems: [expectedProblem] },
    );
  });
}

test('写入抛错记为未知回执，仍按事实确认完成', async () => {
  const scenario = world({
    observations: ['before', 'target'],
    write: () => Promise.reject(new Error('lost-receipt')),
  });
  const { complete, effects, problems } = await run(scenario);
  assert.deepEqual(
    { complete, effects, problems },
    { complete: true, effects: [{ state: 'done', code: 'installed' }], problems: [] },
  );
});

test('写入抛错且事实未达标：问题码取抛出的码', async () => {
  const scenario = world({
    observations: ['before', 'before'],
    write: () => Promise.reject(new Error('lost-receipt')),
  });
  const { problems } = await run(scenario);
  assert.deepEqual(problems, ['lost-receipt']);
});

// 捕获证明
test('写入后的捕获正常返回 undefined，仍可确认目标事实', async () => {
  const scenario = world({ observations: ['before', 'target'], captureProof: () => undefined });
  const { complete, log } = await run(scenario);
  assert.equal(complete, true);
  assert.equal(log.captures, 1);
});

test('写入抛错后仍捕获；证明损坏时不能完成', async () => {
  const scenario = world({
    observations: ['before', 'target'],
    write: () => Promise.reject(new Error('lost-receipt')),
    captureProof: () => 'spoiled',
  });
  const { complete, problems, log } = await run(scenario);
  assert.deepEqual({ complete, problems }, { complete: false, problems: ['lost-receipt'] });
  assert.equal(log.captures, 1);
});

test('写入抛错后仍捕获；证明与事实一致则完成，丢失的回执不阻止确认', async () => {
  const scenario = world({
    observations: ['before', 'target'],
    write: () => Promise.reject(new Error('lost-receipt')),
    captureProof: () => 'stamp',
  });
  const { complete } = await run(scenario);
  assert.equal(complete, true);
});

for (const [captureProblem, receiptFailure, expectedProblem] of [
  ['fingerprint-unavailable', null, CAPTURE_FAILED],
  ['verification-timeout', null, 'verification-timeout'],
  ['verification-timeout', 'npm-install-failed', 'npm-install-failed'],
]) {
  test(`捕获失败的问题码 · ${captureProblem} · ${receiptFailure ?? '成功'}`, async () => {
    const scenario = world({
      observations: ['before', 'target'],
      write: () => ({ kind: 'returned', failure: receiptFailure }),
      captureProof: () => Promise.reject(new Error(captureProblem)),
    });
    const { complete, effects, problems, log } = await run(scenario);
    assert.deepEqual({ complete, effects, problems }, { complete: false, effects: [], problems: [expectedProblem] });
    assert.equal(log.writes, 1);
    assert.equal(log.captures, 1);
  });
}

// 回退与复核
test('已确认后目标回退：复核记为漂移码，不重新派发', async () => {
  const scenario = world({
    observations: ['target', 'before'],
    satisfied: true,
    codes: { reverted: 'target-changed' },
  });
  assert.equal((await run(scenario)).complete, true);
  await scenario.work.verify();
  assert.deepEqual(scenario.work.result().problems, ['target-changed']);
  assert.equal(scenario.log.writes, 0);
});

test('已确认后目标回退：没有单独的回退码时沿用漂移码', async () => {
  const scenario = world({ observations: ['target', 'before'], satisfied: true });
  await run(scenario);
  await scenario.work.verify();
  assert.deepEqual(scenario.work.result().problems, [DRIFT]);
});

test('已派发并确认后复核仍达标：保持完成', async () => {
  const scenario = world({ observations: ['before', 'target'] });
  assert.equal((await run(scenario)).complete, true);
  await scenario.work.verify();
  assert.equal(scenario.work.result().complete, true);
});

test('已派发并确认后目标回退：复核记为漂移', async () => {
  const scenario = world({ observations: ['before', 'target', 'foreign'] });
  await run(scenario);
  await scenario.work.verify();
  assert.deepEqual(scenario.work.result().problems, [DRIFT]);
});

test('派发前检查抛出的问题码原样成为阻止原因', async () => {
  const work = transition({
    changes: [],
    observe: async () => {
      throw new Error('invalid-settings');
    },
    intact: () => true,
    done: () => true,
    codes: { drift: DRIFT, unconfirmed: UNCONFIRMED },
    effects: {},
    write: async () => {},
  });
  const { complete, problems } = await runWork(work, harness().execution());
  assert.deepEqual({ complete, problems }, { complete: false, problems: ['invalid-settings'] });
});

// 只核验的步骤
test('确认步骤：核验通过即完成并报告效果，不派发', async () => {
  const { log, execution } = harness();
  const work = confirmation([{ code: 'check' }], async () => [{ state: 'done', code: 'program-ready' }]);
  const result = await runWork(work, execution());
  assert.deepEqual(result, { complete: true, effects: [{ state: 'done', code: 'program-ready' }], problems: [] });
  assert.equal(log.started, 0);
  assert.deepEqual(log.reported, [{ state: 'done', code: 'program-ready' }]);
});

test('确认步骤：核验抛出的问题码成为阻止原因', async () => {
  const work = confirmation([], async () => {
    throw new Error('binary-version-mismatch');
  });
  const { complete, problems } = await runWork(work, harness().execution());
  assert.deepEqual({ complete, problems }, { complete: false, problems: ['binary-version-mismatch'] });
});

test('确认步骤：没有效果时完成且不报告', async () => {
  const { log, execution } = harness();
  const result = await runWork(
    confirmation([], async () => {}),
    execution(),
  );
  assert.deepEqual(result, { complete: true, effects: [], problems: [] });
  assert.deepEqual(log.reported, []);
});
