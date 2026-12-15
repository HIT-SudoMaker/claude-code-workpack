import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createMachine } from '../dist/machine.js';
import { claudeRunning } from '../dist/claude-program.js';
import { createReadMachine } from '../dist/read-machine.js';

// 验证进程识别和查询
for (const [name, command, expected] of [
  ['claude.exe', 'claude --resume', true],
  ['node.exe', 'node C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js', true],
  ['node.exe', 'node /home/user/node_modules/@anthropic-ai/claude-code/cli.js', true],
  ['node.exe', 'node /home/user/node_modules/@openai/codex/bin/codex.js', false],
  ['node.exe', 'node unrelated.js', false],
])
  test(`识别 Claude 进程：${command}`, async () => {
    const machine = {
      ...createMachine(),
      async execute(_binary, _args, options) {
        assert.equal(options.timeoutMs, 5_000);
        return {
          code: 0,
          failed: false,
          stdout:
            process.platform === 'win32'
              ? JSON.stringify([{ Name: name, CommandLine: command }])
              : `${name.replace('.exe', '')} ${command}`,
        };
      },
    };
    const found = await machine.processes();
    assert.deepEqual(found, [
      process.platform === 'win32' ? { name, command } : { name: name.replace('.exe', ''), command },
    ]);
    assert.equal(await claudeRunning(machine), expected);
  });

test('识别 npm 启动的 Claude 进程', { timeout: 20_000 }, async testContext => {
  const machine = createMachine();
  if ((await machine.processes()) === null) {
    testContext.skip('宿主无法枚举进程');
    return;
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccw-process-'));
  let child;
  testContext.after(async () => {
    try {
      if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  const file = path.join(root, 'node_modules/@anthropic-ai/claude-code/cli.js');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, 'setInterval(() => {}, 1000); process.stdout.write("ready");');
  child = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(() => {
      throw new Error('测试进程在就绪前退出');
    }),
  ]);
  const marker = path.basename(root);
  const scoped = {
    async processes(options) {
      return (await machine.processes(options))?.filter(entry => entry.command.includes(marker)) ?? null;
    },
  };
  assert.equal(await claudeRunning(scoped), true);
});

// 验证查询信号与时限
test('Claude 运行检查：传递枚举取消选项', async () => {
  const controller = new AbortController();
  let options;
  assert.equal(
    await claudeRunning(
      {
        processes: async value => {
          options = value;
          return [];
        },
      },
      controller.signal,
    ),
    false,
  );
  assert.deepEqual(options, { signal: controller.signal });
});

for (const method of ['processes', 'userPathContains'])
  test(
    '系统查询：剩余预算与取消信号传给实际命令：' + method,
    {
      skip: method === 'userPathContains' && process.platform !== 'win32',
    },
    async () => {
      const directory = path.join(os.tmpdir(), 'ccw-path-probe');
      const caller = new AbortController();
      const scope = new AbortController();
      const deadlineMs = performance.now() + 1_000;
      const calls = [];
      const command = Promise.withResolvers();
      const machine = {
        ...createMachine({ HOME: os.tmpdir(), USERPROFILE: os.tmpdir(), PATH: '' }),
        async execute(file, args, options) {
          calls.push({ file, args, options });
          await command.promise;
          return { code: 0, failed: false, stdout: method === 'processes' ? '[]' : 'true' };
        },
      };
      const reading = createReadMachine(machine, () => ({ deadlineMs, signal: scope.signal }));
      const options = { timeoutMs: 2_000, signal: caller.signal };
      const pending =
        method === 'processes' ? reading.processes(options) : reading.userPathContains(directory, options);
      assert.equal(calls.length, 1);
      const call = calls[0];
      assert.equal(call.file, process.platform === 'win32' ? 'powershell.exe' : 'ps');
      assert.ok(call.options.timeoutMs > 0 && call.options.timeoutMs <= 1_000);
      assert.equal(call.options.signal.aborted, false);
      if (method === 'userPathContains') assert.deepEqual(call.options.env, { CCW_PATH_ENTRY: directory });
      const rejected = assert.rejects(pending, /cancelled/);
      caller.abort();
      assert.equal(call.options.signal.aborted, true);
      command.resolve();
      await rejected;
    },
  );

// 验证超时和取消后的进程回收
test('只读命令超时：结束子进程', { timeout: 3_000 }, async () => {
  const result = await createMachine().execute(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    timeoutMs: 100,
  });
  assert.equal(result.failed, true);
  assert.notEqual(result.code, 0);
  assert.equal(result.reason, undefined);
});

test('超时已触发终止：后续取消不覆盖原因', { timeout: 3_000 }, async testContext => {
  const controller = new AbortController();
  const schedule = globalThis.setTimeout;
  const timeoutMs = 123;
  testContext.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
    schedule(
      delay === timeoutMs
        ? () => {
            callback(...args);
            controller.abort();
          }
        : callback,
      delay,
      ...args,
    ),
  );
  const result = await createMachine().execute(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    timeoutMs,
    signal: controller.signal,
  });
  assert.equal(controller.signal.aborted, true);
  assert.equal(result.failed, true);
  assert.equal(result.reason, undefined);
});

test('交互命令超时：强制终止拒绝退出', () => {
  const childSource = `
    import { EventEmitter } from 'node:events';
    export function spawn(_file, _args, options) {
      if (options.stdio !== 'inherit') throw new Error('expected-interactive-command');
      const child = new EventEmitter(); child.pid = 42;
      child.kill = (signal = 'SIGTERM') => {
        globalThis.commandSignals.push(signal);
        if (signal === 'SIGKILL') queueMicrotask(() => child.emit('close', null));
        return true;
      };
      globalThis.commandChild = child;
      return child;
    }
  `;
  const script = `
    import { registerHooks } from 'node:module';
    const childModule = ${JSON.stringify(`data:text/javascript,${encodeURIComponent(childSource)}`)};
    registerHooks({ resolve(specifier, context, nextResolve) { return specifier === 'node:child_process' ? { url: childModule, shortCircuit: true } : nextResolve(specifier, context); } });
    Object.defineProperty(process, 'platform', { value: 'linux' });
    process.kill = () => { throw new Error('unexpected-process-group'); };
    globalThis.commandSignals = [];
    const { createMachine } = await import(${JSON.stringify(new URL('../dist/machine.js', import.meta.url).href)});
    const watchdog = setTimeout(() => globalThis.commandChild.emit('close', null), 700);
    try {
      const result = await createMachine({}).execute('interactive-tool', [], { isInteractive: true, timeoutMs: 10 });
      process.stdout.write(JSON.stringify({ result, signals: globalThis.commandSignals }));
    } finally { clearTimeout(watchdog); }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 3_000,
  });
  assert.equal(child.status, 0, child.stderr);
  const payload = JSON.parse(child.stdout);
  assert.equal(payload.result.failed, true);
  assert.deepEqual(payload.signals, ['SIGTERM', 'SIGKILL']);
});

test('取消只读命令：释放子进程', { timeout: 3_000 }, async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  try {
    const result = await createMachine().execute(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      signal: controller.signal,
    });
    assert.equal(result.failed, true);
    assert.notEqual(result.code, 0);
    assert.equal(result.reason, 'cancelled');
  } finally {
    clearTimeout(timer);
  }
});

test('取消信号先于派发触发：不启动子进程并标明取消', async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await createMachine().execute(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    signal: controller.signal,
  });
  assert.deepEqual(result, { code: null, stdout: '', failed: true, reason: 'cancelled' });
});

test('取消文件读取：以 cancelled 拒绝，不泄漏中止信号的内部错误码', async () => {
  const machine = createMachine();
  const controller = new AbortController();
  controller.abort();
  for (const reading of [
    () => machine.fingerprint(process.execPath, controller.signal),
    () => machine.treeStamp(os.tmpdir(), controller.signal),
  ])
    await assert.rejects(reading(), { name: 'Error', message: 'cancelled' });
});

test(
  'Windows 清理复用查询进程，下一次读取能识别新启动的 Claude',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async testContext => {
    const machine = createMachine();
    const session = new AbortController();
    testContext.after(() => session.abort());
    const query = () => machine.processes({ cleanupSession: session.signal });
    const before = await query();
    assert.ok(before);
    const marker = 'ccw-' + process.pid + '-process-check';
    const child = spawn(
      process.execPath,
      ['-e', "process.stdout.write('ok');setInterval(()=>{},1000)", marker + '/@anthropic-ai/claude-code/cli.js'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    testContext.after(() => {
      if (child.exitCode === null) child.kill();
    });
    await once(child.stdout, 'data');
    const after = await query();
    assert.ok(after);
    const filtered = after.filter(entry => entry.command.includes(marker));
    assert.ok(!before.some(entry => entry.command.includes(marker)));
    assert.equal(await claudeRunning({ processes: async () => filtered }), true);
    const stillActive = await query();
    assert.ok(stillActive.some(entry => entry.command.includes(marker)));
    const exited = once(child, 'exit');
    child.kill();
    await exited;
    const stopped = await query();
    assert.ok(!stopped.some(entry => entry.command.includes(marker)));
    session.abort();
    assert.equal(await query(), null);
  },
);
