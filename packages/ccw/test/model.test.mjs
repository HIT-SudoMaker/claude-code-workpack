import assert from 'node:assert/strict';
import { test } from 'node:test';

import { commandReceipt, json, success } from '../dist/model.js';

test('命令被取消终止：回执记为 cancelled，不沿用命令专属的失败码', () => {
  const cancelled = { code: null, stdout: '', failed: true, reason: 'cancelled' };
  assert.deepEqual(commandReceipt(cancelled, 'npm-install-failed'), { kind: 'unknown', failure: 'cancelled' });
  assert.deepEqual(commandReceipt({ code: null, stdout: '', failed: true }, 'npm-install-failed'), {
    kind: 'unknown',
    failure: 'npm-install-failed',
  });
});

test('命令被取消终止：success 以 cancelled 拒绝', () => {
  assert.throws(() => success({ code: null, stdout: '', failed: true, reason: 'cancelled' }, 'skill-remove-failed'), {
    message: 'cancelled',
  });
  assert.throws(() => success({ code: null, stdout: '', failed: true }, 'skill-remove-failed'), {
    message: 'skill-remove-failed',
  });
});

test('读取缺失配置：回退空对象', async () => {
  const machine = { read: async () => null };
  assert.deepEqual(await json(machine, 'settings.json'), {});
});

test('读取损坏配置：抛稳定码', async () => {
  const machine = { read: async () => '{ broken' };
  await assert.rejects(json(machine, 'settings.json'), error => {
    assert.equal(error.message, 'invalid-settings');
    assert.ok(error.cause instanceof SyntaxError);
    return true;
  });
});

test('读取非对象配置：抛稳定码', async () => {
  const machine = { read: async () => '"text"' };
  await assert.rejects(json(machine, 'settings.json'), { message: 'invalid-settings' });
});

test('读取失败：原样传播读取异常', async () => {
  const failure = new Error('read-failed');
  const machine = {
    read: async () => {
      throw failure;
    },
  };
  await assert.rejects(json(machine, 'settings.json'), error => error === failure);
});
