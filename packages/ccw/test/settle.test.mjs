import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settleItem, settleRun } from '../dist/settle.js';

const done = { state: 'done', code: 'program-ready' };
const kept = { state: 'kept', code: 'program-kept' };
const failed = code => ({ state: 'failed', code });
const skipped = code => ({ state: 'skipped', code });
const threw = problem => ({ state: 'threw', problem });
const pending = { state: 'pending' };

function checkItem({ complete = false, effects = [], problems = [], ...facts }, state, expected) {
  const identity = { id: 'claude', title: 'Claude Code' };
  const result = settleItem({
    ...identity,
    problem: null,
    execution: { state: 'returned' },
    cancelled: false,
    outcome: { complete, effects, problems },
    ...facts,
  });
  assert.deepEqual(result, { ...identity, state, effects: expected }, JSON.stringify(facts));
}

test('只有核验完成且各阶段无异常才算完成', () => {
  checkItem({ complete: true, effects: [done] }, 'done', [done]);
  checkItem({ complete: true, problem: 'newer-version-preserved' }, 'failed', [failed('newer-version-preserved')]);
  checkItem({ complete: true, execution: threw('effect-not-authorized') }, 'failed', [failed('effect-not-authorized')]);
  checkItem({ outcome: undefined }, 'failed', []);
});

test('复核失败时保留已确认的效果并按阶段去重', () => {
  const verificationFailure = 'verification-timeout';
  checkItem({ complete: true, effects: [done], verificationFailure }, 'partial', [done, failed(verificationFailure)]);
  checkItem(
    {
      execution: threw('operation-failed'),
      verificationFailure,
      effects: [done],
      problems: [verificationFailure],
    },
    'partial',
    [done, failed('operation-failed'), failed(verificationFailure)],
  );
  const reported = failed('release-checksum-mismatch');
  checkItem({ effects: [reported], problems: [reported.code] }, 'failed', [reported]);
});

test('未完成时区分失败、部分完成和依赖跳过', () => {
  checkItem({ problems: ['program-changed'] }, 'failed', [failed('program-changed')]);
  checkItem({ effects: [done], problems: ['settings-unconfirmed'] }, 'partial', [done, failed('settings-unconfirmed')]);
  checkItem({ effects: [kept] }, 'partial', [kept]);
  checkItem({ problems: ['dependency-not-ready'] }, 'skipped', [skipped('dependency-not-ready')]);
  checkItem({ problem: 'claude-not-installed' }, 'skipped', [skipped('claude-not-installed')]);
});

test('取消只标记未结束且没有计划问题的项目，已发生的失败优先', () => {
  checkItem({ execution: pending, cancelled: true }, 'cancelled', [skipped('cancelled')]);
  checkItem({ execution: threw('cancelled'), cancelled: true, problems: ['program-changed'] }, 'failed', [
    failed('program-changed'),
    skipped('cancelled'),
  ]);
  checkItem({ cancelled: true, problems: ['npm-install-failed'] }, 'failed', [failed('npm-install-failed')]);
  checkItem({ problem: 'claude-not-installed', execution: pending, cancelled: true }, 'skipped', [
    skipped('claude-not-installed'),
  ]);
});

test('保留原效果，按计划、执行、核验和取消的顺序追加问题', () => {
  checkItem({ problem: 'p1', execution: threw('p2'), problems: ['p3'] }, 'failed', [
    failed('p1'),
    failed('p2'),
    failed('p3'),
  ]);
  checkItem(
    { execution: threw('p2'), cancelled: true, effects: [kept], problems: ['p3', 'dependency-not-ready'] },
    'partial',
    [kept, failed('p2'), failed('p3'), skipped('dependency-not-ready'), skipped('cancelled')],
  );
});

test('整批状态区分完成、部分完成与失败，末项完成后取消不影响结果', () => {
  const run = (states, cancelled = false) =>
    settleRun(
      states.map(state => ({ state })),
      cancelled,
    );
  assert.equal(run([]), 'done');
  assert.equal(run(['done', 'done']), 'done');
  assert.equal(run(['done'], true), 'done');
  assert.equal(run(['done', 'failed'], true), 'cancelled');
  assert.equal(run(['done', 'failed']), 'partial');
  assert.equal(run(['partial', 'skipped']), 'partial');
  assert.equal(run(['failed', 'skipped']), 'failed');
});
