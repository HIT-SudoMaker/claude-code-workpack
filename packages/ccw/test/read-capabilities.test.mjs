import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import { test } from 'node:test';
import { ok } from './test-environment.mjs';

import { createReadMachine } from '../dist/read-machine.js';
import { createEffectMachine, createEffectScope } from '../dist/effect-machine.js';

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
  const releaseOld = Promise.withResolvers();
  let oldTask;
  await scope.run(async () => {
    oldTask = releaseOld.promise.then(async () => {
      await assert.rejects(async () => scope.machine.removeTree('old', 'stamp'), /effect-not-authorized/);
    });
    await scope.machine.removeTree('first', 'stamp');
  });
  const releaseNew = Promise.withResolvers();
  const newStarted = Promise.withResolvers();
  const running = scope.run(async () => {
    newStarted.resolve();
    await releaseNew.promise;
    await scope.machine.removeTree('second', 'stamp');
  });
  await newStarted.promise;
  await assert.rejects(
    scope.run(async () => scope.machine.removeTree('concurrent', 'stamp')),
    /operation-in-progress/,
  );
  await assert.rejects(async () => scope.machine.removeTree('unscoped', 'stamp'), /effect-not-authorized/);
  releaseOld.resolve();
  await oldTask;
  releaseNew.resolve();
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

for (const [method, args] of [
  ['processes', []],
  ['userPathContains', ['target']],
]) {
  test('系统查询：共享时限耗尽后不派发：' + method, async () => {
    let calls = 0;
    const reading = createReadMachine({ [method]: async () => calls++ }, () => ({ deadlineMs: performance.now() - 1 }));
    await assert.rejects(reading[method](...args), /inspection-timeout/);
    assert.equal(calls, 0);
  });

  test('系统查询：使用剩余预算并拒绝迟到结果：' + method, async () => {
    const call = pendingCall();
    const scope = { deadlineMs: performance.now() + 1_000 };
    const reading = createReadMachine({ [method]: call.invoke }, () => scope);
    const pending = reading[method](...args, { timeoutMs: 2_000 });
    assert.ok(call.argument.timeoutMs > 0 && call.argument.timeoutMs <= 1_000);
    const rejected = assert.rejects(pending, /inspection-timeout/);
    scope.deadlineMs = performance.now() - 1;
    call.release();
    await rejected;
  });
}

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
  ['processes', []],
  ['userPathContains', ['target']],
  ['npm', [['root', '-g']]],
  ['execute', ['claude', ['--version']]],
  ['fetchText', ['https://example.test/metadata']],
  ['fetchBytes', ['https://example.test/asset']],
  ['source', ['https://github.com/example/skills', 'a'.repeat(40), 'skills']],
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

for (const method of ['fingerprint', 'treeStamp'])
  test('读取能力同时尊重调用方和作用域取消：' + method, async () => {
    const invoke = (reading, signal) => reading[method]('target', signal);
    const active = new AbortController();
    const cancelled = new AbortController();
    cancelled.abort();
    let calls = 0;
    const reading = createReadMachine(
      {
        [method]: async () => {
          calls++;
          return null;
        },
      },
      () => ({ signal: active.signal }),
    );
    await assert.rejects(invoke(reading, cancelled.signal), /cancelled/);
    assert.equal(calls, 0);
    for (const from of ['caller', 'scope']) {
      const caller = new AbortController();
      const scope = new AbortController();
      const call = pendingCall(null);
      const pendingRead = createReadMachine({ [method]: call.invoke }, () => ({ signal: scope.signal }));
      const pending = invoke(pendingRead, caller.signal);
      const rejected = assert.rejects(pending, /cancelled/);
      (from === 'caller' ? caller : scope).abort();
      const propagated = call.argument.aborted;
      call.release();
      await rejected;
      assert.equal(propagated, true);
      assert.equal((from === 'caller' ? scope : caller).signal.aborted, false);
    }
  });

for (const [method, expected] of [
  ['read', 'cached text'],
  ['entries', [{ name: 'file', kind: 'file', sizeBytes: 1n }]],
  ['realpath', '/resolved/target'],
  ['locate', ['/bin/target']],
])
  test('共享读取取消后不交付缓存：' + method, async () => {
    for (const timing of ['before', 'during']) {
      const abort = new AbortController();
      let calls = 0;
      const reading = createReadMachine(
        {
          [method]: async () => {
            calls++;
            return expected;
          },
        },
        () => ({ signal: abort.signal }),
        { shouldShareReads: true },
      );
      assert.deepEqual(await reading[method]('target'), expected);
      assert.deepEqual(await reading[method]('target'), expected);
      assert.equal(calls, 1);
      if (timing === 'before') abort.abort();
      const cached = reading[method]('target');
      const rejected = assert.rejects(cached, /cancelled/);
      if (timing === 'during') abort.abort();
      await rejected;
      assert.equal(calls, 1);
    }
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

test('核验作用域：apply 的核验读取带禁止写入标记，效果作用域读取该标记', async () => {
  const source = await fs.readFile(new URL('../src/ccw.ts', import.meta.url), 'utf8');
  const verify = source.slice(source.indexOf('const verify ='), source.indexOf('const resultFor ='));
  assert.match(verify, /denyWrites: true/);
  assert.match(
    source,
    /createEffectScope\(\s*machine,\s*\(\)\s*=>\s*readScope\.getStore\(\)\?\.denyWrites\s*===\s*true,?\s*\)/,
  );
});

// 共享预算：多笔读取共用当前作用域的一次命令预算
function probeFixture(scope) {
  const budgets = [];
  const reading = createReadMachine(
    {
      execute: async (file, args, options) => {
        budgets.push(options.timeoutMs);
        return { ...ok(), stdout: args[0] === '--version' ? '1.2.3' : 'officecli' };
      },
    },
    () => scope,
  );
  const pair = () =>
    reading.share(async () => {
      await reading.execute('officecli', ['--version']);
      await reading.execute('officecli', ['--help']);
    });
  return { budgets, pair };
}

test('共享预算：没有作用域期限时共用一次观察命令的时限', async () => {
  const { budgets, pair } = probeFixture(undefined);
  await pair();
  assert.equal(budgets.length, 2);
  assert.ok(
    budgets.every(budget => budget > 0 && budget <= 5_000),
    JSON.stringify(budgets),
  );
  assert.ok(budgets[1] <= budgets[0], JSON.stringify(budgets));
});

test('共享预算：核验作用域内继承作用域的命令预算，而不是观察时限', async () => {
  const { budgets, pair } = probeFixture({
    deadlineMs: performance.now() + 30_000,
    commandTimeoutMs: 30_000,
    timeoutCode: 'verification-timeout',
  });
  await pair();
  assert.equal(budgets.length, 2);
  assert.ok(
    budgets.every(budget => budget > 5_000 && budget <= 30_000),
    JSON.stringify(budgets),
  );
  assert.ok(budgets[1] <= budgets[0], JSON.stringify(budgets));
});

test('共享预算：不超过父作用域的剩余期限', async () => {
  const { budgets, pair } = probeFixture({ deadlineMs: performance.now() + 1_000 });
  await pair();
  assert.ok(
    budgets.every(budget => budget > 0 && budget <= 1_000),
    JSON.stringify(budgets),
  );
});

test('共享预算：创建子作用域期间耗时不延长父期限', async testContext => {
  let samples = 0;
  testContext.mock.method(performance, 'now', () => [0, 2, 11][Math.min(samples++, 2)]);
  const { pair } = probeFixture({ deadlineMs: 10, timeoutCode: 'verification-timeout' });
  await assert.rejects(pair, /verification-timeout/);
});

test('共享预算：离开共享作用域后恢复父作用域的预算', async () => {
  const budgets = [];
  const reading = createReadMachine(
    { execute: async (file, args, options) => (budgets.push(options.timeoutMs), ok()) },
    () => ({ deadlineMs: performance.now() + 30_000, commandTimeoutMs: 30_000, timeoutCode: 'verification-timeout' }),
  );
  await reading.share(() => reading.execute('officecli', ['--version']));
  await reading.execute('officecli', ['--version']);
  assert.ok(budgets[0] <= 30_000 && budgets[1] > 5_000, JSON.stringify(budgets));
});

test('共享预算：预算耗尽后以作用域的超时码拒绝', async () => {
  const reading = createReadMachine(
    {
      execute: async (file, args, options) =>
        new Promise(resolve => setTimeout(() => resolve(ok()), Math.max(5, options.timeoutMs))),
    },
    () => ({ commandTimeoutMs: 1, timeoutCode: 'verification-timeout' }),
  );
  await assert.rejects(
    reading.share(async () => {
      await reading.execute('officecli', ['--version']);
      await reading.execute('officecli', ['--help']);
    }),
    /verification-timeout/,
  );
});

test('Skills 发现能力只允许固定版本的 list，部署必须经效果能力', async () => {
  const { reading } = commandFixture();
  const prefix = [
    'exec',
    '--yes',
    '--package=skills@1.8.1',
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
});
