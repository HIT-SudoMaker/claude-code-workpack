import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settleItem, settleRun } from '../dist/settle.js';

// 预期状态按 docs/specs/operation-state-machine.md 的状态表手推，不取自实现
//   done      已核验完成
//   partial   已确认部分完成或保留效果，其余未完成
//   failed    执行或核验失败
//   skipped   前置依赖未满足
//   cancelled 因取消停止执行
const doneEffect = { state: 'done', code: 'program-ready' };
const keptEffect = { state: 'kept', code: 'program-kept' };
const failedEffect = { state: 'failed', code: 'release-checksum-mismatch' };
const failedEffectOf = code => ({ state: 'failed', code });
const skippedEffectOf = code => ({ state: 'skipped', code });
const facts = overrides => ({
  id: 'claude',
  title: 'Claude Code',
  problem: null,
  outcome: { complete: false, effects: [], problems: [] },
  execution: { state: 'returned' },
  verificationFailure: undefined,
  cancelled: false,
  ...overrides,
});
const outcome = overrides => ({ complete: false, effects: [], problems: [], ...overrides });

for (const [title, overrides, state, effects] of [
  ['核验完成且没有问题', { outcome: outcome({ complete: true, effects: [doneEffect] }) }, 'done', [doneEffect]],
  [
    '计划带有问题：即使执行单元核验完成也不算完成',
    { problem: 'newer-version-preserved', outcome: outcome({ complete: true }) },
    'failed',
    [failedEffectOf('newer-version-preserved')],
  ],
  [
    '执行单元抛出失败：即使核验完成也不算完成',
    { execution: { state: 'threw', problem: 'effect-not-authorized' }, outcome: outcome({ complete: true }) },
    'failed',
    [failedEffectOf('effect-not-authorized')],
  ],
  [
    '批末复核抛出异常：仍保留先前确认的效果',
    { verificationFailure: 'verification-timeout', outcome: outcome({ complete: true, effects: [doneEffect] }) },
    'partial',
    [doneEffect, failedEffectOf('verification-timeout')],
  ],
  [
    '执行和批末复核均异常：按阶段保留原因，相同原因只列一次',
    {
      execution: { state: 'threw', problem: 'operation-failed' },
      verificationFailure: 'verification-timeout',
      outcome: outcome({ effects: [doneEffect], problems: ['verification-timeout'] }),
    },
    'partial',
    [doneEffect, failedEffectOf('operation-failed'), failedEffectOf('verification-timeout')],
  ],
  [
    '未完成且没有效果：核验发现的问题记为失败',
    { outcome: outcome({ problems: ['program-changed'] }) },
    'failed',
    [failedEffectOf('program-changed')],
  ],
  [
    '已确认部分效果：partial',
    { outcome: outcome({ effects: [doneEffect], problems: ['settings-unconfirmed'] }) },
    'partial',
    [doneEffect, failedEffectOf('settings-unconfirmed')],
  ],
  ['保留了既有内容且没有其他问题：partial', { outcome: outcome({ effects: [keptEffect] }) }, 'partial', [keptEffect]],
  [
    '写入阶段已报告失败效果：同码不重复追加',
    { outcome: outcome({ effects: [failedEffect], problems: ['release-checksum-mismatch'] }) },
    'failed',
    [failedEffect],
  ],
  [
    '前置依赖未满足：skipped',
    { outcome: outcome({ problems: ['dependency-not-ready'] }) },
    'skipped',
    [skippedEffectOf('dependency-not-ready')],
  ],
  [
    '取消打断了尚未结束的项且没有其他问题：cancelled',
    { execution: { state: 'pending' }, cancelled: true },
    'cancelled',
    [skippedEffectOf('cancelled')],
  ],
  [
    '取消之前已发现问题：失败优先于取消',
    {
      execution: { state: 'threw', problem: 'cancelled' },
      cancelled: true,
      outcome: outcome({ problems: ['program-changed'] }),
    },
    'failed',
    [failedEffectOf('program-changed'), skippedEffectOf('cancelled')],
  ],
  [
    '该项正常结束后整批才被取消：不改记为取消',
    { cancelled: true, outcome: outcome({ problems: ['npm-install-failed'] }) },
    'failed',
    [failedEffectOf('npm-install-failed')],
  ],
  [
    '未装 Claude 是前置依赖未满足：skipped，提示文案不变',
    { problem: 'claude-not-installed' },
    'skipped',
    [skippedEffectOf('claude-not-installed')],
  ],
  [
    '计划带有问题的项不因取消改记',
    { problem: 'claude-not-installed', execution: { state: 'pending' }, cancelled: true },
    'skipped',
    [skippedEffectOf('claude-not-installed')],
  ],
  ['没有执行单元且没有问题：failed 且没有效果', { outcome: undefined }, 'failed', []],
  [
    '效果顺序：已有效果在前，问题码按抛出、核验、取消的顺序追加',
    {
      execution: { state: 'threw', problem: 'p2' },
      cancelled: true,
      outcome: outcome({ effects: [keptEffect], problems: ['p3', 'dependency-not-ready'] }),
    },
    'partial',
    [
      keptEffect,
      failedEffectOf('p2'),
      failedEffectOf('p3'),
      skippedEffectOf('dependency-not-ready'),
      skippedEffectOf('cancelled'),
    ],
  ],
  [
    '效果顺序：计划问题排在抛出与核验之前',
    { problem: 'p1', execution: { state: 'threw', problem: 'p2' }, outcome: outcome({ problems: ['p3'] }) },
    'failed',
    [failedEffectOf('p1'), failedEffectOf('p2'), failedEffectOf('p3')],
  ],
])
  test('单项状态：' + title, () => {
    const result = settleItem(facts(overrides));
    assert.deepEqual(result, { id: 'claude', title: 'Claude Code', state, effects });
  });

const item = (id, state) => ({ id, title: id, state, effects: [] });

for (const [title, items, cancelled, state] of [
  ['全部完成', [item('a', 'done'), item('b', 'done')], false, 'done'],
  ['末项完成后才取消', [item('a', 'done')], true, 'done'],
  ['有未完成项且被取消：取消优先', [item('a', 'done'), item('b', 'failed')], true, 'cancelled'],
  ['有完成或部分完成的项：partial', [item('a', 'done'), item('b', 'failed')], false, 'partial'],
  ['保留效果的项计入 partial', [item('a', 'partial'), item('b', 'skipped')], false, 'partial'],
  ['没有任何完成或部分完成：failed', [item('a', 'failed'), item('b', 'skipped')], false, 'failed'],
  ['空批次', [], false, 'done'],
])
  test('整批状态：' + title, () => {
    assert.equal(settleRun(items, cancelled), state);
  });
