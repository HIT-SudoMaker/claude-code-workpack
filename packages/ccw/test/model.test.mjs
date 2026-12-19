import assert from 'node:assert/strict';
import { test } from 'node:test';

import { commandReceipt, json, success } from '../dist/model.js';

test('命令回执和结果校验区分取消与一般失败', () => {
  for (const reason of ['cancelled', undefined]) {
    const result = { code: null, stdout: '', failed: true, reason };
    const expected = reason ?? 'npm-install-failed';
    assert.deepEqual(commandReceipt(result, 'npm-install-failed'), { kind: 'unknown', failure: expected });
    assert.throws(() => success(result, 'npm-install-failed'), { message: expected });
  }
});

test('配置缺失时回退空对象，区分格式错误和读取失败', async () => {
  const parse = text => json({ read: async () => text }, 'settings.json');
  assert.deepEqual(await parse(null), {});
  await assert.rejects(
    parse('{ broken'),
    error => error.message === 'invalid-settings' && error.cause instanceof SyntaxError,
  );
  await assert.rejects(parse('"text"'), { message: 'invalid-settings' });
  const failure = new Error('read-failed');
  await assert.rejects(json({ read: () => Promise.reject(failure) }, 'settings.json'), error => error === failure);
});
