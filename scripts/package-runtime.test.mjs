import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { packageRuntime } from './package-runtime.mjs';
import { compileConpty, runConpty } from '../packages/ccw/test/conpty.mjs';

const RUNTIME_SCENARIO_TIMEOUT_MS = 30_000;

const { name: packageName, version } = JSON.parse(
  fs.readFileSync(new URL('../packages/ccw/package.json', import.meta.url), 'utf8'),
);

test('工作区、发行包与锁文件版本一致', () => {
  const root = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(root.version, version);
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  assert.equal(lock.packages['packages/ccw'].version, version);
});

test('验证独立运行包', async testContext => {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccw-runtime-sandbox-')));
  testContext.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const runtime = path.join(sandbox, 'CCW 运行包');
  fs.renameSync(packageRuntime(sandbox), runtime);
  await testContext.test('移动后保留启动入口、生产依赖与许可证', () => {
    assert.equal(fs.lstatSync(path.join(runtime, 'node_modules', packageName), { throwIfNoEntry: false }), undefined);
    assert.equal(fs.existsSync(path.join(runtime, 'node_modules/.bin')), false);
    const root = JSON.parse(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8'));
    assert.deepEqual(root.scripts, { start: 'node packages/ccw/dist/main.js' });
    assert.equal(root.devDependencies, undefined);
    for (const name of ['typescript', 'eslint', 'prettier', '@types/react']) {
      assert.equal(fs.existsSync(path.join(runtime, 'node_modules', name)), false, name);
    }
    assert.deepEqual(fs.readdirSync(path.join(runtime, 'packages')), ['ccw']);
    assert.equal(
      fs.readFileSync(path.join(runtime, 'LICENSE'), 'utf8'),
      fs.readFileSync(new URL('../LICENSE', import.meta.url), 'utf8'),
    );
    const manifest = JSON.parse(fs.readFileSync(path.join(runtime, 'packages/ccw/package.json'), 'utf8'));
    assert.equal(manifest.private, true);
    for (const field of ['devDependencies', 'files', 'publishConfig', 'scripts'])
      assert.equal(manifest[field], undefined);
    assert.equal(
      execFileSync(process.execPath, [path.join(runtime, 'packages/ccw/dist/main.js'), '--version'], {
        cwd: sandbox,
        encoding: 'utf8',
        windowsHide: true,
      }).trim(),
      version,
    );
  });
  for (const [scenario, title] of [
    ['ccline', '安装 ccline'],
    ['settings', '保存配置并安装全部随包技能'],
    ['officecli', '安装与卸载 OfficeCLI'],
  ]) {
    await testContext.test(title, () => {
      const cwd = path.join(sandbox, scenario);
      fs.mkdirSync(cwd);
      execFileSync(
        process.execPath,
        [fileURLToPath(new URL('./runtime-fixture.mjs', import.meta.url)), runtime, scenario],
        { cwd, windowsHide: true, encoding: 'utf8', timeout: RUNTIME_SCENARIO_TIMEOUT_MS },
      );
    });
  }
  await testContext.test('显示真实终端', { skip: process.platform !== 'win32' }, () => {
    const terminalFixture = path.join(runtime, 'terminal-fixture.mjs');
    const compiledRoot = pathToFileURL(path.join(runtime, 'packages/ccw/dist') + path.sep).href;
    const source = fs.readFileSync(new URL('../packages/ccw/test/terminal-fixture.mjs', import.meta.url), 'utf8');
    fs.writeFileSync(terminalFixture, source.replaceAll('../dist/', compiledRoot));
    const conpty = compileConpty(sandbox);
    const terminalOutput = runConpty(conpty, terminalFixture, 'home', sandbox);
    assert.match(terminalOutput, /PASS: home/);
  });
});
