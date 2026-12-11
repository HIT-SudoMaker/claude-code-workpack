import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createTestEnvironment, ok } from './test-environment.mjs';

import { CONTENT_DOMAINS } from '../dist/planning.js';
import { step } from '../dist/work.js';
import { createReadMachine } from '../dist/read-machine.js';
import { createEffectMachine, createEffectScope } from '../dist/effect-machine.js';

/** 记录实际到达底层的观察命令，供派发资格断言 */
function commandFixture() {
  const calls = [];
  const record = async args => {
    calls.push(args);
    return { code: 0, stdout: '{}', failed: false };
  };
  const reading = createReadMachine(
    {
      npm: record,
      execute: (file, args) => record([file, ...args]),
      source: async () => [{ path: 'SKILL.md', data: Buffer.from('skill') }],
    },
    () => undefined,
  );
  return { reading, calls };
}

/** 截留底层读取并记录最后一个参数，测试可控制释放时机 */
function pendingCall(result) {
  const gate = Promise.withResolvers();
  let argument;
  return {
    async invoke(...args) {
      argument = args.at(-1);
      await gate.promise;
      return result;
    },
    get argument() {
      return argument;
    },
    release: gate.resolve,
    fail: gate.reject,
  };
}

// 查询与共享读取
test('读取能力：实际查询与暂存来源仍可用', async () => {
  const { reading, calls } = commandFixture();
  await reading.npm(['view', '@officecli/officecli@latest', 'version', '--json']);
  await reading.npm(['config', 'get', 'registry']);
  await reading.npm(['config', 'get', '@officecli:registry']);
  await reading.execute('git', ['ls-remote', 'https://github.com/example/skills', 'HEAD']);
  assert.equal(
    (await reading.source('https://github.com/example/skills', 'a'.repeat(40), 'skills'))[0].path,
    'SKILL.md',
  );
  assert.equal(calls.length, 4);
});

test('共享读取复用查询并隔离返回值与底层失败', async () => {
  const release = Promise.withResolvers();
  let entriesCalls = 0;
  let readCalls = 0;
  const reading = createReadMachine(
    {
      entries: async () => {
        entriesCalls++;
        await release.promise;
        return [{ name: 'file', kind: 'file', sizeBytes: 1n }];
      },
      read: async () => {
        readCalls++;
        throw new Error('read-failed');
      },
    },
    () => undefined,
    { shouldShareReads: true },
  );
  const first = reading.entries('target');
  const second = reading.entries('target');
  assert.equal(entriesCalls, 1);
  release.resolve();
  const [left, right] = await Promise.all([first, second]);
  left[0].name = 'changed';
  assert.equal(right[0].name, 'file');
  assert.equal((await reading.entries('target'))[0].name, 'file');
  assert.equal(entriesCalls, 1);
  await assert.rejects(reading.read('target'), /read-failed/);
  await assert.rejects(reading.read('target'), /read-failed/);
  assert.equal(readCalls, 1);
});

// 读写能力与作用域边界
test('读取能力：不暴露受管写方法', () => {
  const machine = {
    read: async () => null,
    initialize: async () => true,
    editJson: async () => {},
    removeFile: async () => {},
    removeEmptyDirectory: async () => {},
    removeTree: async () => {},
    replaceFile: async () => {},
    replaceTree: async () => {},
    ensureUserPath: async () => {},
  };
  const reading = createReadMachine(machine, () => undefined);
  for (const method of [
    'initialize',
    'editJson',
    'removeFile',
    'removeEmptyDirectory',
    'removeTree',
    'replaceFile',
    'replaceTree',
    'ensureUserPath',
  ])
    assert.equal(method in reading, false, method);
});

test('效果能力：每次派发复核执行资格，捕获方法不能带走许可', async () => {
  let allowed = false;
  const writes = [];
  const effects = createEffectMachine(
    {
      removeTree: async (...args) => writes.push(args),
    },
    () => allowed,
  );
  const captured = effects.removeTree;
  await assert.rejects(async () => captured('target', 'stamp'), /effect-not-authorized/);
  assert.deepEqual(writes, []);
  allowed = true;
  await captured('target', 'stamp');
  assert.deepEqual(writes, [['target', 'stamp', undefined]]);
  allowed = false;
  await assert.rejects(async () => captured('target', 'stamp'), /effect-not-authorized/);
  assert.equal(writes.length, 1);
});

test('读取能力：变更命令与未知命令在派发前拒绝', async () => {
  const { reading, calls } = commandFixture();
  await assert.rejects(reading.npm(['install', '-g', 'anything']), /read-command-not-allowed/);
  for (const args of [
    ['config', 'list'],
    ['config', 'get', '//registry.example.test/:_authToken'],
    ['config', 'get', 'registry', '_authToken'],
    ['config', 'set', 'registry', 'https://registry.example.test'],
  ])
    await assert.rejects(reading.npm(args), /read-command-not-allowed/);
  await assert.rejects(
    reading.execute('powershell.exe', ['-Command', 'Remove-Item anything']),
    /read-command-not-allowed/,
  );
  await assert.rejects(reading.execute('git', ['checkout', 'HEAD']), /read-command-not-allowed/);
  await assert.rejects(reading.execute('claude', ['plugin', 'uninstall', '--help']), /read-command-not-allowed/);
  await assert.rejects(reading.execute('rm', ['tool', 'list']), /read-command-not-allowed/);
  await assert.rejects(reading.execute('unrecognized-script', ['--version']), /read-command-not-allowed/);
  await assert.rejects(
    reading.execute(process.execPath, ['arbitrary-script.js', '--help']),
    /read-command-not-allowed/,
  );
  assert.deepEqual(calls, []);
});

test('效果作用域：旧调用链与无作用域任务不能借用新 apply 的许可', async () => {
  const writes = [];
  const scope = createEffectScope({ removeTree: async file => writes.push(file) });
  const releaseFirst = Promise.withResolvers();
  let firstScopeTask;
  await scope.run(async () => {
    firstScopeTask = releaseFirst.promise.then(async () => {
      await assert.rejects(async () => scope.machine.removeTree('old', 'stamp'), /effect-not-authorized/);
    });
    await scope.machine.removeTree('first', 'stamp');
  });
  const releaseSecond = Promise.withResolvers();
  const secondScopeStarted = Promise.withResolvers();
  const running = scope.run(async () => {
    secondScopeStarted.resolve();
    await releaseSecond.promise;
    await scope.machine.removeTree('second', 'stamp');
  });
  await secondScopeStarted.promise;
  await assert.rejects(
    scope.run(async () => scope.machine.removeTree('concurrent', 'stamp')),
    /operation-in-progress/,
  );
  await assert.rejects(async () => scope.machine.removeTree('unscoped', 'stamp'), /effect-not-authorized/);
  releaseFirst.resolve();
  await firstScopeTask;
  releaseSecond.resolve();
  await running;
  assert.deepEqual(writes, ['first', 'second']);
});

// 失败、时限与取消
test('效果作用域：失败后撤销许可并允许下一次运行', async () => {
  const writes = [];
  const scope = createEffectScope({ removeTree: async file => writes.push(file) });
  await assert.rejects(
    scope.run(async () => {
      await scope.machine.removeTree('first', 'stamp');
      throw new Error('write-failed');
    }),
    /write-failed/,
  );
  await assert.rejects(async () => scope.machine.removeTree('unscoped', 'stamp'), /effect-not-authorized/);
  await scope.run(async () => scope.machine.removeTree('second', 'stamp'));
  assert.deepEqual(writes, ['first', 'second']);
});

test('命令使用派发时的剩余预算，到期后拒绝迟到结果和后续派发', async testContext => {
  let now = 250;
  let calls = 0;
  testContext.mock.method(performance, 'now', () => now);
  const call = pendingCall([]);
  const reading = createReadMachine(
    {
      processes: options => {
        calls++;
        return call.invoke(options);
      },
    },
    () => ({
      deadlineMs: 1_000,
      report: () => {
        now += 100;
      },
    }),
  );
  const pending = reading.processes({ timeoutMs: 2_000 });
  assert.equal(call.argument.timeoutMs, 650);
  now = 1_000;
  call.release();
  await assert.rejects(pending, /inspection-timeout/);
  await assert.rejects(reading.processes(), /inspection-timeout/);
  assert.equal(calls, 1);
});

test('核验期限：本机摘要到期停止等待，并中止仍在运行的读取', async () => {
  const call = pendingCall('late-stamp');
  const reading = createReadMachine({ treeStamp: call.invoke }, () => ({
    deadlineMs: performance.now() + 20,
    timeoutCode: 'verification-timeout',
  }));
  try {
    await assert.rejects(reading.treeStamp('target'), /verification-timeout/);
    assert.equal(call.argument.aborted, true);
  } finally {
    call.release();
  }
});

for (const deadline of ['有期限', '无期限'])
  test(`取消本机读取：无需等待底层交付结果 · ${deadline}`, { timeout: 1_000 }, async () => {
    const caller = new AbortController();
    const call = pendingCall('late');
    const reading = createReadMachine({ read: call.invoke }, () => ({
      signal: caller.signal,
      ...(deadline === '有期限' ? { deadlineMs: performance.now() + 30_000 } : {}),
    }));
    const outcome = assert.rejects(reading.read('target'), { message: 'cancelled' });
    caller.abort();
    try {
      const settled = await Promise.race([outcome.then(() => true), setImmediate(false)]);
      assert.equal(settled, true, '发出取消后底层读取仍未释放');
    } finally {
      call.fail(new Error('late-read-failure'));
    }
    await setImmediate();
  });

test('核验期限：嵌套作用域到期后不派发本机读取，也不交付缓存', async testContext => {
  let now = 0;
  let calls = 0;
  testContext.mock.method(performance, 'now', () => now);
  const reading = createReadMachine(
    {
      read: async () => {
        calls++;
        return 'cached';
      },
    },
    () => ({ deadlineMs: 2_000, commandTimeoutMs: 1_000, timeoutCode: 'verification-timeout' }),
    { shouldShareReads: true },
  );
  assert.equal(await reading.read('target'), 'cached');
  await reading.share(async () => {
    now = 1_000;
    await assert.rejects(reading.read('target'), /verification-timeout/);
    await assert.rejects(reading.read('another'), /verification-timeout/);
  });
  assert.equal(await reading.read('target'), 'cached');
  assert.equal(calls, 1);
});

for (const [method, args] of [
  ['npm', [['root', '-g']]],
  ['fetchBytes', ['https://example.test/asset']],
])
  test('命令读取：取消在派发前和返回前生效：' + method, async () => {
    const caller = new AbortController();
    caller.abort();
    let calls = 0;
    let reports = 0;
    const reading = createReadMachine({ [method]: async () => calls++ }, () => ({ report: () => reports++ }));
    await assert.rejects(reading[method](...args, { signal: caller.signal }), /cancelled/);
    assert.equal(calls, 0);
    assert.equal(reports, 0);

    for (const from of ['caller', 'scope']) {
      const caller = new AbortController();
      const scope = new AbortController();
      const call = pendingCall();
      const reading = createReadMachine({ [method]: call.invoke }, () => ({ signal: scope.signal }));
      const pending = reading[method](...args, { signal: caller.signal });
      const rejected = assert.rejects(pending, /cancelled/);
      (from === 'caller' ? caller : scope).abort();
      assert.equal(call.argument.signal.aborted, true);
      call.release();
      await rejected;
    }

    const options = { timeoutMs: 1234, signal: new AbortController().signal };
    let received;
    const unscoped = createReadMachine(
      {
        [method]: async (...args) => {
          received = args.at(-1);
        },
      },
      () => undefined,
    );
    await unscoped[method](...args, options);
    assert.equal(received, options);
  });

test('本机摘要同时尊重调用方与作用域的取消', async () => {
  const active = new AbortController();
  const cancelled = new AbortController();
  cancelled.abort();
  let calls = 0;
  const reading = createReadMachine(
    {
      fingerprint: async () => {
        calls++;
        return null;
      },
    },
    () => ({ signal: active.signal }),
  );
  await assert.rejects(reading.fingerprint('target', cancelled.signal), /cancelled/);
  assert.equal(calls, 0);
  for (const from of ['caller', 'scope']) {
    const caller = new AbortController();
    const scope = new AbortController();
    const call = pendingCall(null);
    const pendingRead = createReadMachine({ fingerprint: call.invoke }, () => ({ signal: scope.signal }));
    const pending = pendingRead.fingerprint('target', caller.signal);
    const rejected = assert.rejects(pending, /cancelled/);
    (from === 'caller' ? caller : scope).abort();
    const propagated = call.argument.aborted;
    call.release();
    await rejected;
    assert.equal(propagated, true);
    assert.equal((from === 'caller' ? scope : caller).signal.aborted, false);
  }
});

test('共享读取取消后不交付已有的缓存结果', async () => {
  const caller = new AbortController();
  let calls = 0;
  const reading = createReadMachine(
    {
      read: async () => {
        calls++;
        return 'cached text';
      },
    },
    () => ({ signal: caller.signal }),
    { shouldShareReads: true },
  );
  assert.equal(await reading.read('target'), 'cached text');
  const cached = reading.read('target');
  caller.abort();
  await assert.rejects(cached, /cancelled/);
  await assert.rejects(reading.read('target'), /cancelled/);
  assert.equal(calls, 1);
});

test('效果作用域取消后拒绝同一操作中的后续写入', async () => {
  const writes = [];
  const scope = createEffectScope({ removeTree: async file => writes.push(file) });
  const abort = new AbortController();
  await scope.run(async () => {
    await scope.machine.removeTree('first', 'stamp');
    abort.abort();
    await assert.rejects(async () => scope.machine.removeTree('second', 'stamp'), /cancelled/);
  }, abort.signal);
  assert.deepEqual(writes, ['first']);
});

// 核验作用域：读取可以继续，写入没有资格
const VERIFICATION_SCOPE = { denyWrites: true };
const scopedEffects = writes => {
  const readScope = new AsyncLocalStorage();
  const scope = createEffectScope(
    { removeTree: async file => writes.push(file) },
    () => readScope.getStore()?.denyWrites === true,
  );
  return { readScope, scope };
};

test('核验作用域：带禁止写入标记的读取作用域内，写入以 effect-not-authorized 拒绝', async () => {
  const writes = [];
  const { readScope, scope } = scopedEffects(writes);
  await scope.run(async () => {
    await scope.machine.removeTree('before', 'stamp');
    await readScope.run(VERIFICATION_SCOPE, async () => {
      await assert.rejects(async () => scope.machine.removeTree('during', 'stamp'), /effect-not-authorized/);
    });
    await scope.machine.removeTree('after', 'stamp');
  });
  assert.deepEqual(writes, ['before', 'after']);
});

test('核验作用域：取消先于禁止写入条件', async () => {
  const writes = [];
  const { readScope, scope } = scopedEffects(writes);
  const abort = new AbortController();
  await scope.run(async () => {
    abort.abort();
    await readScope.run(VERIFICATION_SCOPE, async () => {
      await assert.rejects(async () => scope.machine.removeTree('cancelled', 'stamp'), /cancelled/);
    });
  }, abort.signal);
  assert.deepEqual(writes, []);
});

test('核验作用域：没有附加条件的作用域不因读取作用域拒绝写入', async () => {
  const writes = [];
  const readScope = new AsyncLocalStorage();
  const scope = createEffectScope({ removeTree: async file => writes.push(file) });
  await scope.run(async () => {
    await readScope.run(VERIFICATION_SCOPE, async () => scope.machine.removeTree('allowed', 'stamp'));
  });
  assert.deepEqual(writes, ['allowed']);
});

test('apply 在派发期间临时禁止核验写入，返回后恢复写入资格', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const writes = [];
  const denied = [];
  const domain = ctx => ({
    prepare: () =>
      step(
        [],
        async ({ phase }) => ({ state: phase === 'settled' ? 'complete' : 'ready' }),
        async (_signal, verify) => {
          try {
            await verify(() => ctx.effects.initialize('during', ''));
          } catch (error) {
            denied.push(error.message);
          }
          await ctx.effects.initialize('after', '');
          return { receipt: { kind: 'returned', failure: null } };
        },
      ),
  });
  const registration = [['verification-probe'], 'verification-probe', domain];
  CONTENT_DOMAINS.push(registration);
  testContext.after(() => CONTENT_DOMAINS.splice(CONTENT_DOMAINS.indexOf(registration), 1));
  const ccw = workspace.ccw({
    ...workspace.machine(),
    initialize: async file => {
      writes.push(file);
      return true;
    },
  });
  const plan = await ccw.plan({ task: 'install', selected: [{ id: 'verification-probe' }] });
  assert.equal((await ccw.apply(plan.id)).state, 'done');
  assert.deepEqual(denied, ['effect-not-authorized']);
  assert.deepEqual(writes, ['after']);
});

for (const [label, scope, expectedBudgets] of [
  ['默认观察', undefined, [5_000, 4_750]],
  ['单项核验', { deadlineMs: 30_000, commandTimeoutMs: 30_000 }, [30_000, 29_750]],
  ['父作用域先到期', { deadlineMs: 1_000 }, [1_000, 750]],
]) {
  test(`两次版本探测共享剩余预算 · ${label}`, async testContext => {
    const budgets = [];
    let now = 0;
    testContext.mock.method(performance, 'now', () => now);
    const reading = createReadMachine(
      {
        execute: async (_file, _args, options) => {
          budgets.push(options.timeoutMs);
          now += 250;
          return ok();
        },
      },
      () => scope,
    );
    await reading.share(async () => {
      await reading.execute('officecli', ['--version']);
      await reading.execute('officecli', ['--help']);
    });
    assert.deepEqual(budgets, expectedBudgets);
  });
}

test('Skills 发现能力只允许固定版本的 list，部署必须经效果能力', async () => {
  const { reading } = commandFixture();
  const prefix = [
    'exec',
    '--yes',
    '--package=skills@3.4.5',
    '--',
    'skills',
    'a',
    'https://github.com/example/skills/tree/' + 'a'.repeat(40) + '/skills',
  ];
  await assert.doesNotReject(reading.npm([...prefix, '--list']));
  await assert.rejects(reading.npm([...prefix, '--yes', '--copy']), /read-command-not-allowed/);
  await assert.rejects(
    reading.npm([...prefix.slice(0, 2), '--package=skills@latest', ...prefix.slice(3), '--list']),
    /read-command-not-allowed/,
  );
  await assert.rejects(
    reading.npm([...prefix.slice(0, 2), '--package=other@3.4.5', ...prefix.slice(3), '--list']),
    /read-command-not-allowed/,
  );
});
