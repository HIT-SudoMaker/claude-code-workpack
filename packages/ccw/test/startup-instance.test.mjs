import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTemporaryDirectory } from './test-environment.mjs';

const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const STARTUP_TIMEOUT_MS = 5_000;
const SCENARIO_TIMEOUT_MS = 15_000;

/** 以隔离用户和管道输入启动 CLI */
function startCli(testContext, home, args = [], options = {}) {
  const script = `
    import os from 'node:os';
    import net from 'node:net';
    import { syncBuiltinESMExports } from 'node:module';
    const user = os.userInfo();
    const {tcpPort, shouldDenyTcp, probePort, listenError, account = 'primary'} = ${JSON.stringify(options)};
    os.userInfo = () => ({...user, username: user.username + '-ccw-startup-${process.pid}-' + account});
    if (tcpPort || shouldDenyTcp || listenError || probePort) {
      const listen = net.Server.prototype.listen;
      net.Server.prototype.listen = function(options, ...rest) {
        if (listenError || (shouldDenyTcp && !options.path)) {
          const error = Object.assign(new Error('secret private-path'), {code: listenError ?? 'EACCES'});
          queueMicrotask(() => this.emit('error', error));
          return this;
        }
        return listen.call(this, options.path === undefined ? {...options, port: tcpPort} : options, ...rest);
      };
      const connect = net.createConnection;
      net.createConnection = options => {
        if (probePort) return connect({host: '127.0.0.1', port: probePort});
        if (shouldDenyTcp && !options.path) throw new Error('unexpected-tcp-probe');
        return connect(options.path === undefined ? {...options, port: tcpPort} : options);
      };
      syncBuiltinESMExports();
    }
    Object.defineProperty(process.stdin, 'isTTY', {value: true});
    Object.defineProperties(process.stdout, {
      isTTY: {value: true}, columns: {value: 120}, rows: {value: 30},
    });
    process.stdin.setRawMode = enabled => {
      process.stdin.isRaw = enabled;
      process.stderr.write('RAW_MODE=' + enabled + '\\n');
      return process.stdin;
    };
    process.argv = [process.execPath, ${JSON.stringify(main)}, ...${JSON.stringify(args)}];
    await import(${JSON.stringify(new URL('../dist/main.js', import.meta.url).href)});
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: path.dirname(main),
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      CCLINE_HOME: path.join(home, '.claude/ccline'),
      LOCALAPPDATA: path.join(home, 'AppData'),
      PATH: '',
    },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr += chunk;
  });
  const closed = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  testContext.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return closed;
    const timer = setTimeout(() => child.kill('SIGKILL'), STARTUP_TIMEOUT_MS);
    child.stdin.write('\u001b');
    await closed.finally(() => clearTimeout(timer));
  });
  return {
    child,
    closed,
    ready: async () => {
      if (stdout.includes('退出程序')) return;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => finish(new Error(`CLI did not become ready: ${stdout}\n${stderr}`)),
          STARTUP_TIMEOUT_MS,
        );
        const check = () => {
          if (stdout.includes('退出程序')) finish();
        };
        const exited = () => finish(new Error(`CLI exited before ready: ${stdout}\n${stderr}`));
        /** 清除等待计时器和监听器 */
        function finish(error) {
          clearTimeout(timer);
          child.stdout.off('data', check);
          child.off('close', exited);
          if (error) reject(error);
          else resolve();
        }
        child.stdout.on('data', check);
        child.on('close', exited);
      });
    },
  };
}

// 验证只读入口和锁释放
test('已有实例运行时帮助和版本仍不接触用户环境', { timeout: SCENARIO_TIMEOUT_MS }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const first = startCli(testContext, root);
  await first.ready();
  for (const mode of ['--help', '--version']) {
    const result = await startCli(testContext, root, [mode]).closed;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.ok(result.stdout.length > 0);
    assert.deepEqual(fs.readdirSync(root), []);
  }
});

test('正常关闭 CLI 后当前用户可以重新启动', { timeout: SCENARIO_TIMEOUT_MS }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const first = startCli(testContext, root);
  await first.ready();
  first.child.stdin.write('\u001b');
  const result = await first.closed;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /RAW_MODE=false/);
  await startCli(testContext, root).ready();
});

test('强制终止 CLI 后当前用户可以接管启动', { timeout: SCENARIO_TIMEOUT_MS }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const first = startCli(testContext, root);
  await first.ready();
  first.child.kill('SIGKILL');
  assert.equal((await first.closed).signal, 'SIGKILL');
  await startCli(testContext, root).ready();
});

// 验证并发实例和端口冲突
test('崩溃后多个进程同时接管时仅一个进入菜单', { timeout: SCENARIO_TIMEOUT_MS }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const first = startCli(testContext, root);
  await first.ready();
  first.child.kill('SIGKILL');
  await first.closed;
  const contenders = Array.from({ length: 4 }, () => startCli(testContext, root, ['--details']));
  const results = await Promise.all(
    contenders.map(async cli => {
      try {
        await cli.ready();
        return 'menu';
      } catch (error) {
        if (cli.child.exitCode === null) throw error;
        const result = await cli.closed;
        assert.equal(result.code, 1);
        assert.match(result.stderr, /代码：instance-already-running/);
        assert.doesNotMatch(result.stderr, /RAW_MODE/);
        return 'blocked';
      }
    }),
  );
  assert.equal(results.filter(result => result === 'menu').length, 1);
  const check = await startCli(testContext, root, ['--inspect', '--details']).closed;
  assert.match(check.stderr, /代码：instance-already-running/);
});

test('不同系统用户可同时打开菜单', { timeout: SCENARIO_TIMEOUT_MS }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  await startCli(testContext, root).ready();
  await startCli(testContext, root, [], { account: 'other' }).ready();
});

test('同一用户的第二个 CLI 在初始化终端或配置前拒绝启动', { timeout: SCENARIO_TIMEOUT_MS }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const first = startCli(testContext, root);
  await first.ready();
  const second = startCli(testContext, root);
  const result = await Promise.race([
    second.closed,
    second.ready().then(() => ({ code: null, stdout: 'interactive terminal opened', stderr: '' })),
  ]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'CCW 启动失败：CCW 已在运行，请切换到已有窗口或退出后重试。\n');
  assert.deepEqual(fs.readdirSync(root), []);
});

test('更换用户目录与 Claude 配置根不能绕过实例限制', { timeout: SCENARIO_TIMEOUT_MS }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const first = startCli(testContext, root);
  await first.ready();
  const otherHome = path.join(root, 'other');
  fs.mkdirSync(otherHome);
  const result = await startCli(testContext, otherHome, ['--inspect', '--details']).closed;
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^CCW 启动失败：CCW 已在运行，/);
  assert.match(result.stderr, /代码：instance-already-running/);
  assert.doesNotMatch(result.stderr, /RAW_MODE/);
  assert.deepEqual(fs.readdirSync(otherHome), []);
});

/** 启动返回无关响应的本地服务 */
async function startUnrelatedService(testContext) {
  const unrelated = createServer(socket => socket.end('unrelated service\n'));
  testContext.after(() => unrelated.close());
  await new Promise(resolve => unrelated.listen({ host: '127.0.0.1', port: 0 }, resolve));
  const address = unrelated.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

test('原 TCP 端口被其他程序占用时仍能打开菜单', { timeout: SCENARIO_TIMEOUT_MS }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const tcpPort = await startUnrelatedService(testContext);
  await startCli(testContext, root, ['--details'], { tcpPort }).ready();
  assert.deepEqual(fs.readdirSync(root), []);
});

test('系统拒绝 TCP 监听时仍能启动并互斥', { timeout: SCENARIO_TIMEOUT_MS }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  await startCli(testContext, root, [], { shouldDenyTcp: true }).ready();
  const result = await startCli(testContext, root, ['--inspect', '--details'], { shouldDenyTcp: true }).closed;
  assert.match(result.stderr, /代码：instance-already-running/);
});

test('端点响应无法识别时保留现有锁且不误报已有实例', { timeout: SCENARIO_TIMEOUT_MS }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  await startCli(testContext, root).ready();
  const probePort = await startUnrelatedService(testContext);
  const result = await startCli(testContext, root, ['--details'], { probePort }).closed;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /代码：instance-lock-unavailable/);
  assert.doesNotMatch(result.stderr, /已在运行|RAW_MODE|unrelated service/);
  const check = await startCli(testContext, root, ['--inspect', '--details']).closed;
  assert.match(check.stderr, /代码：instance-already-running/);
});

test('创建单实例锁失败时按需显示脱敏的系统错误', { timeout: SCENARIO_TIMEOUT_MS }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const run = (listenError, args) => startCli(testContext, root, args, { listenError }).closed;
  const ordinary = await run('EACCES', []);
  assert.equal(ordinary.code, 1);
  assert.match(ordinary.stderr, /没有权限创建单实例锁.*ccw --details/);
  assert.doesNotMatch(ordinary.stderr, /EACCES|RAW_MODE|secret|private-path/);
  const explicit = await run('EACCES', ['--inspect', '--details']);
  assert.equal(explicit.code, 1);
  assert.equal(explicit.stdout, '');
  assert.match(explicit.stderr, /代码：instance-lock-unavailable/);
  assert.match(explicit.stderr, /系统错误：EACCES/);
  assert.match(explicit.stderr, /锁定方式：(Windows 命名管道|Linux 抽象套接字|macOS 本地套接字)/);
  assert.doesNotMatch(explicit.stderr, /RAW_MODE|secret|private-path|已在运行/);
  const unknown = await run('SECRET_TOKEN', ['--details']);
  assert.match(unknown.stderr, /无法创建单实例锁/);
  assert.doesNotMatch(unknown.stderr, /SECRET_TOKEN|secret|private-path|系统错误：/);
  assert.deepEqual(fs.readdirSync(root), []);
});
