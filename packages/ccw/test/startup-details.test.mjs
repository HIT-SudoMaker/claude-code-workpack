import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { startupFailure } from '../dist/render.js';
import { createTestEnvironment } from './test-environment.mjs';

const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
// 隔离启动测试用户
const userFixture = `data:text/javascript,${encodeURIComponent(`
  import os from 'node:os';
  const user = os.userInfo();
  os.userInfo = () => ({ ...user, username: user.username + '-ccw-details-${process.pid}' });
`)}`;
const run = (args, env = {}) =>
  spawnSync(process.execPath, ['--import', userFixture, main, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
    env: { ...process.env, ...env },
  });

const invalidRoot = { CLAUDE_CONFIG_DIR: path.parse(process.cwd()).root };

test('帮助和版本接受前置或后置的 --details，并跳过配置检查', () => {
  const help = run(['--help', '--details'], invalidRoot);
  const release = run(['--details', '--version'], invalidRoot);
  for (const result of [help, release]) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.doesNotMatch(result.stdout, /代码：/);
  }
  assert.match(help.stdout, /--details：显示诊断代码与检查明细/);
  assert.equal(release.stdout, `${version}\n`);
});

function startupError(args, env) {
  const result = run(args, env);
  assert.equal(result.status, 1, args.join(' '));
  assert.equal(result.stdout, '');
  return result.stderr;
}

test('不支持 start 时提示直接打开菜单，按需显示诊断码', () => {
  const ordinary = startupError(['start']);
  assert.match(ordinary, /不支持 start 子命令，请直接运行 ccw 打开菜单/);
  assert.match(ordinary, /ccw --help/);
  assert.doesNotMatch(ordinary, /代码：/);
  assert.equal(startupError(['--details', 'start']), ordinary + '代码：unsupported-start\n');
});

test('拒绝未知参数、互斥或重复模式，错误输出不回显输入', () => {
  const failure = 'CCW 启动失败：参数无效\n';
  for (const args of [
    ['--details=value'],
    ['--help', '--version'],
    ['--inspect', '--inspect'],
    ['--version', 'secret-argument'],
  ])
    assert.equal(startupError(args), failure, args.join(' '));
  for (const args of [
    ['--help', '--details', '--bad=secret-argument'],
    ['--details', '--details'],
  ])
    assert.equal(startupError(args), failure + '代码：unknown-argument\n', args.join(' '));
});

for (const [args, message, code, env] of [
  [[], '需要交互终端', 'interactive-terminal-required'],
  [['--inspect'], '配置目录无效', 'invalid-config-root', invalidRoot],
])
  test(`启动失败按需显示诊断码 · ${code}`, () => {
    const text = `CCW 启动失败：${message}\n`;
    assert.equal(startupError(args, env), text);
    assert.equal(startupError([...args, '--details'], env), text + `代码：${code}\n`);
  });

test('检查模式读取自定义配置目录，配置损坏时仍显示其他项目并返回非零状态', async testContext => {
  const workspace = await createTestEnvironment(testContext, { layout: 'root' });
  await workspace.write(workspace.settingsFile, 'private-value{');
  await workspace.write(path.join(workspace.claudeRoot, 'commands/fixture.md'), 'demo');
  const result = run(['--inspect', '--details'], {
    HOME: workspace.home,
    USERPROFILE: workspace.home,
    LOCALAPPDATA: workspace.home,
    PATH: '',
    CLAUDE_CONFIG_DIR: '  ' + workspace.claudeRoot + '  ',
    CCLINE_HOME: workspace.cclineRoot,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /fixture\.md/);
  assert.match(result.stdout, /invalid-settings/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-value/);
});

test('隐藏异常的原始内容', () => {
  assert.equal(startupFailure('unmapped-startup', false), 'CCW 启动失败：原因未知');
  assert.equal(
    startupFailure('secret\nAuthorization: private-value', true),
    'CCW 启动失败：原因未知\n代码：operation-failed',
  );
});
