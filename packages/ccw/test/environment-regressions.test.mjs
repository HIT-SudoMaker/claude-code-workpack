import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { createMachine } from '../dist/machine.js';
import { resolveConfigPaths } from '../dist/model.js';
import { createTemporaryDirectory } from './test-environment.mjs';

// 验证命令和环境读取
test('读取命令输出：保留分块中文', async () => {
  const script =
    "const bytes=Buffer.from('中文路径');process.stdout.write(bytes.subarray(0,1));setTimeout(()=>process.stdout.write(bytes.subarray(1,5)),50);setTimeout(()=>process.stdout.write(bytes.subarray(5)),100);";
  const result = await createMachine().execute(process.execPath, ['-e', script]);
  assert.equal(result.code, 0);
  assert.equal(result.failed, false);
  assert.equal(result.stdout, '中文路径');
});

test('执行 Windows CMD：支持特殊目录', { skip: process.platform !== 'win32' }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const directory = path.join(root, 'space & percent% ! (folder)');
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'install.cmd'), '@echo off\r\necho version=%1\r\n');
  const result = await createMachine(process.env, root).execute(
    'cmd.exe',
    ['/d', '/v:off', '/s', '/c', '.\\install.cmd', '2.1.318'],
    { cwd: directory },
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), 'version=2.1.318');
});

test('执行 PowerShell：保留参数字面值', { skip: process.platform !== 'win32' }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const script = path.join(root, 'literal arguments.ps1');
  await fs.writeFile(script, 'ConvertTo-Json -InputObject @($args) -Compress');
  const args = ['space value', 'a&b', '$(throw "must not run")', 'semi;colon'];
  const result = await createMachine(process.env, root).execute(script, args);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), args);
});

test('定位程序时按系统规则匹配 PATH 大小写', async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const binary = path.join(root, process.platform === 'win32' ? 'officecli.exe' : 'officecli');
  await fs.writeFile(binary, 'fixture');
  for (const name of ['PATH', 'Path', 'path']) {
    const result = await createMachine({ [name]: root }, root).locate('officecli');
    assert.deepEqual(result, process.platform === 'win32' || name === 'PATH' ? [binary] : [], name);
  }
});

// 验证环境和配置更新
test('合并命令环境：遵守系统键规则', async () => {
  const machine = createMachine({ CCW_TEST_VALUE: 'base' });
  const result = await machine.execute(
    process.execPath,
    ['-e', 'process.stdout.write(JSON.stringify([process.env.CCW_TEST_VALUE,process.env.ccw_test_value]));'],
    { env: { ccw_test_value: 'override' } },
  );
  assert.equal(result.code, 0);
  assert.deepEqual(
    JSON.parse(result.stdout),
    process.platform === 'win32' ? ['override', 'override'] : ['base', 'override'],
  );
});

test('移除命令环境：覆盖已有键', async () => {
  const machine = createMachine({ CCW_TEST_VALUE: 'base' });
  const result = await machine.execute(
    process.execPath,
    ['-e', "process.stdout.write(process.env.CCW_TEST_VALUE??'absent');"],
    { env: { ccw_test_value: undefined } },
  );
  assert.equal(result.stdout, process.platform === 'win32' ? 'absent' : 'base');
});

test('空配置路径使用主目录，自定义路径去除空白并独立定位状态文件', () => {
  const home = path.resolve('fixture-home');
  const defaults = {
    claudeRoot: path.join(home, '.claude'),
    claudeState: path.join(home, '.claude.json'),
    cclineRoot: path.join(home, '.claude/ccline'),
  };
  for (const value of [undefined, '', '   '])
    assert.deepEqual(resolveConfigPaths(home, { CLAUDE_CONFIG_DIR: value }), defaults, JSON.stringify(value));
  assert.deepEqual(resolveConfigPaths(home, { CLAUDE_CONFIG_DIR: '  custom-config  ', CCLINE_HOME: ' bar ' }), {
    claudeRoot: path.resolve('custom-config'),
    claudeState: path.resolve('custom-config/.claude.json'),
    cclineRoot: path.resolve('bar'),
  });
  assert.equal(
    resolveConfigPaths(home, { CLAUDE_CONFIG_DIR: defaults.claudeRoot }).claudeState,
    path.join(defaults.claudeRoot, '.claude.json'),
  );
});

for (const shell of ['zsh', 'fish'])
  test(`保存 PATH：遵守 ${shell} 配置根`, async testContext => {
    const root = await createTemporaryDirectory(testContext);
    const redirected = path.join(root, 'configuration');
    const binaryRoot = path.join(root, 'bin');
    const script = `
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const { createMachine } = await import(${JSON.stringify(new URL('../dist/machine.js', import.meta.url).href)});
    const machine = createMachine({ HOME: ${JSON.stringify(root)}, SHELL: ${JSON.stringify(shell)}, ZDOTDIR: ${JSON.stringify(redirected)}, XDG_CONFIG_HOME: ${JSON.stringify(redirected)} }, ${JSON.stringify(root)});
    await machine.ensureUserPath(${JSON.stringify(binaryRoot)});
    await machine.ensureUserPath(${JSON.stringify(binaryRoot)});
  `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
    const profile = path.join(redirected, shell === 'zsh' ? '.zshrc' : 'fish/config.fish');
    const contents = await fs.readFile(profile, 'utf8');
    assert.equal(contents.trim().split('\n').length, 1);
    assert.ok(contents.includes(binaryRoot));
    await assert.rejects(fs.stat(path.join(root, shell === 'zsh' ? '.zshrc' : '.config/fish/config.fish')), {
      code: 'ENOENT',
    });
  });

// 验证外部变化与输出上限
test('本进程追加 PATH 不掩盖持久配置被移除', async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const binaryRoot = path.join(root, 'bin');
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const { createMachine } = await import(${JSON.stringify(new URL('../dist/machine.js', import.meta.url).href)});
    const machine = createMachine({ HOME: ${JSON.stringify(root)}, SHELL: 'bash', PATH: '' }, ${JSON.stringify(root)});
    await machine.ensureUserPath(${JSON.stringify(binaryRoot)});
    assert.equal(await machine.userPathContains(${JSON.stringify(binaryRoot)}), true);
    await fs.writeFile(${JSON.stringify(path.join(root, '.bashrc'))}, '# external edit');
    assert.equal(await machine.userPathContains(${JSON.stringify(binaryRoot)}), false);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr);
});

test('npm 身份与执行：返回独立快照并拒绝入口替换', async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const cli = path.join(root, 'npm-cli.js');
  await fs.writeFile(cli, "process.stdout.write('first');");
  const machine = createMachine({ npm_execpath: cli }, root);
  const identity = await machine.npmIdentity();
  const expected = { ...identity };
  identity.stamp = 'caller change';
  assert.deepEqual(await machine.npmIdentity(), expected);
  assert.equal((await machine.npm(['--version'])).stdout, 'first');
  await fs.writeFile(cli, "process.stdout.write('replaced');");
  await assert.rejects(machine.npmIdentity(), /^Error: npm-changed$/);
  await assert.rejects(machine.npm(['--version']), /^Error: npm-changed$/);
});

test('限制命令输出：按原始字节计数', async () => {
  const maximumOutputBytes = 1024 * 1024;
  const result = await createMachine().execute(process.execPath, [
    '-e',
    `process.stdout.write(Buffer.alloc(${maximumOutputBytes + 1}, 'a'));`,
  ]);
  assert.equal(result.failed, true);
  assert.ok(Buffer.byteLength(result.stdout) <= maximumOutputBytes);
});
