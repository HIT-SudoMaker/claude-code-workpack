import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { createTestEnvironment, npmConfig, ok } from './test-environment.mjs';

for (const { title, task = 'install', cancelled = false, receipt = 'returned', capture = 'normal', problem } of [
  { title: 'npm 安装完成后取消：仍核验程序且不继续配置', cancelled: true },
  { title: 'npm 安装丢失回执：仍按版本和捕获的入口确认完成', receipt: 'lost' },
  { title: 'npm 卸载丢失回执：仍按版本和入口缺失确认完成', task: 'uninstall', receipt: 'lost' },
  {
    title: 'npm 首次入口捕获失败：后续读取成功仍不确认安装',
    capture: 'failed',
    problem: 'program-installation-unconfirmed',
  },
  { title: 'npm 捕获后入口变化：拒绝使用新身份完成安装', capture: 'changed', problem: 'program-changed' },
])
  test(title, async testContext => {
    const workspace = await createTestEnvironment(testContext);
    const abort = new AbortController();
    const root = path.join(workspace.home, 'npm/node_modules');
    const name = '@anthropic-ai/claude-code';
    const binary = path.join(root, name, 'cli.js');
    let version = task === 'uninstall' ? '2.1.318' : null;
    let dispatched = false;
    let fingerprintReads = 0;
    if (version !== null) {
      await workspace.json(path.join(root, name, 'package.json'), { name, version, bin: { claude: 'cli.js' } });
      await workspace.write(binary, 'installed binary');
    }
    const base = workspace.machine({
      processes: async () => [],
      npm: async args => {
        if (args[0] === 'root') return ok(root);
        if (args[0] === 'ls') return ok(JSON.stringify({ dependencies: version ? { [name]: { version } } : {} }));
        if (args[0] === 'config') return npmConfig(args);
        if (args[0] === 'view') return ok(JSON.stringify('2.1.318'));
        assert.equal(args[0], task);
        if (task === 'uninstall') {
          version = null;
          await fs.unlink(binary);
        } else {
          version = '2.1.318';
          await workspace.json(path.join(root, name, 'package.json'), { name, version, bin: { claude: 'cli.js' } });
          await workspace.write(binary, 'installed binary');
        }
        dispatched = true;
        if (cancelled) abort.abort();
        if (receipt === 'lost') throw new Error('lost-receipt');
        return ok();
      },
      execute: async () => ok('2.1.318 (Claude Code)'),
    });
    const machine = {
      ...base,
      npmIdentity: async () => ({ entry: 'fixed-npm', binary: 'fixed-node', stamp: 'fixed-stamp' }),
      async fingerprint(file, signal) {
        const stamp = await base.fingerprint(file, signal);
        if (dispatched && file === binary) {
          fingerprintReads++;
          if (fingerprintReads === 1) {
            if (capture === 'failed') throw new Error('fingerprint-unavailable');
            if (capture === 'changed') await workspace.write(binary, 'changed binary');
          }
        }
        return stamp;
      },
    };
    const ccw = workspace.ccw(machine);
    const plan = await ccw.plan({ task, selected: [{ id: 'claude' }] });
    assert.equal(plan.items[0].problem, null);
    const result = await ccw.apply(plan.id, abort.signal);
    assert.equal(
      await machine.read(binary),
      task === 'uninstall' ? null : capture === 'changed' ? 'changed binary' : 'installed binary',
    );
    assert.equal(result.state, problem ? 'failed' : cancelled ? 'cancelled' : 'done');
    assert.equal(result.items[0].state, problem ? 'failed' : cancelled ? 'partial' : 'done');
    if (problem) {
      assert.ok(result.items[0].effects.some(effect => effect.code === problem && effect.state === 'failed'));
      assert.ok(!result.items[0].effects.some(effect => effect.code === 'program-ready' && effect.state === 'done'));
      assert.equal(workspace.calls.filter(call => call.kind === 'execute').length, 0);
      assert.ok(fingerprintReads >= 2);
    } else {
      const code = task === 'uninstall' ? 'program-removed' : 'program-ready';
      assert.ok(result.items[0].effects.some(effect => effect.code === code && effect.state === 'done'));
      assert.ok(!result.items[0].effects.some(effect => effect.state === 'failed'));
    }
    if (cancelled || problem) assert.equal(await machine.read(workspace.settingsFile), null);
    assert.equal(workspace.calls.filter(call => call.kind === 'npm' && call.args[0] === task).length, 1);
  });
