import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { mapReads } from '../dist/concurrent-reads.js';

test('并发读取在有空位时立即补位，结果按输入排列', async () => {
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers());
  const started = [];
  const result = mapReads(
    gates,
    gate => {
      started.push(gate);
      return gate.promise;
    },
    2,
  );
  assert.equal(started.length, 2);
  gates[1].resolve('second');
  await setImmediate();
  assert.deepEqual(started, gates.slice(0, 3));
  gates[2].resolve('third');
  gates[3].resolve('fourth');
  gates[0].resolve('first');
  assert.deepEqual(await result, ['first', 'second', 'third', 'fourth']);
});

test('读取失败后停止派发，等待在途读取并报告输入顺序中的首个错误', async () => {
  const first = Promise.withResolvers();
  const started = [];
  let hasSettled = false;
  const result = mapReads(
    [0, 1, 2],
    async index => {
      started.push(index);
      if (index === 0) return first.promise;
      throw new Error('second');
    },
    2,
  ).finally(() => {
    hasSettled = true;
  });
  const check = assert.rejects(result, { message: 'first' });
  await setImmediate();
  assert.equal(hasSettled, false);
  first.reject(new Error('first'));
  await check;
  assert.deepEqual(started, [0, 1]);
});

test('空列表不派发读取，非法并发数直接拒绝', async () => {
  assert.deepEqual(await mapReads([], assert.fail), []);
  for (const limit of [0, -1, 1.5, Infinity])
    await assert.rejects(mapReads(['file'], assert.fail, limit), /invalid-concurrency/);
});
