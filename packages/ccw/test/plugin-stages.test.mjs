import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createRunPresentation, describeRun } from '../dist/render.js';
import { createTestEnvironment, fail, ok } from './test-environment.mjs';

const github = 'github@claude-plugins-official';
const serena = 'serena@claude-plugins-official';

async function pluginScenario(testContext, execute, onIdentityCheck) {
  const workspace = await createTestEnvironment(testContext, { seed: { settings: {} } });
  const binary = path.join(workspace.home, 'bound', 'claude.exe');
  const root = path.join(workspace.claudeRoot, 'plugins');
  const marketFile = path.join(root, 'known_marketplaces.json');
  const recordsFile = path.join(root, 'installed_plugins.json');
  await workspace.write(binary, 'fixture');
  fs.mkdirSync(root, { recursive: true });
  const addMarket = () =>
    fs.writeFileSync(
      marketFile,
      JSON.stringify({ 'claude-plugins-official': { source: { repo: 'anthropics/claude-plugins-official' } } }),
    );
  const install = (name, enabled = true) => {
    const installPath = path.join(root, 'cache', name);
    fs.mkdirSync(installPath, { recursive: true });
    fs.writeFileSync(recordsFile, JSON.stringify({ plugins: { [name]: [{ scope: 'user', installPath }] } }));
    fs.writeFileSync(workspace.settingsFile, JSON.stringify({ enabledPlugins: { [name]: enabled } }));
  };
  const commands = [];
  const machine = workspace.machine({
    npm: async () => ok('{}'),
    locate: async name => (name === 'claude' ? [binary] : []),
    execute: async (file, args) => {
      assert.equal(file, binary);
      commands.push(args[1]);
      return execute(args[1], { install, addMarket });
    },
  });
  const ccw = workspace.ccw({
    ...machine,
    async fingerprint(file, signal) {
      if (file === binary) onIdentityCheck?.();
      return machine.fingerprint(file, signal);
    },
  });
  const plan = (...names) => ccw.plan({ task: 'install', selected: names.map(name => ({ id: 'plugin:' + name })) });
  return { ccw, plan, commands, addMarket, install, marketFile, settingsFile: workspace.settingsFile };
}

test('写前目标被外部装好时保留现场，不归为本次安装', async testContext => {
  const scenario = await pluginScenario(testContext, () => fail());
  scenario.addMarket();
  const plan = await scenario.plan(github);
  const result = await scenario.ccw.apply(plan.id, undefined, event => {
    if (event.kind === 'started') scenario.install(github);
  });
  assert.deepEqual(scenario.commands, []);
  assert.equal(result.state, 'failed');
  assert.deepEqual(result.items[0].effects, [{ state: 'failed', code: 'target-changed' }]);
});

test('市场只归属实际添加它的条目；后续安装失败与重试均保留原因', async testContext => {
  const scenario = await pluginScenario(testContext, (verb, fixture) => {
    if (verb !== 'marketplace') return fail();
    fixture.addMarket();
    return ok();
  });
  const plan = await scenario.plan(github, serena);
  const started = [];
  const result = await scenario.ccw.apply(plan.id, undefined, event => {
    if (event.kind === 'started') started.push(event.id);
  });
  assert.deepEqual(scenario.commands, ['marketplace', 'install', 'install']);
  assert.ok(fs.existsSync(scenario.marketFile));
  assert.equal(result.state, 'partial');
  assert.deepEqual(
    result.items.map(item => item.state),
    ['partial', 'failed'],
  );
  assert.deepEqual(
    started,
    plan.items.map(item => item.id),
  );
  assert.deepEqual(
    result.items[0].effects.map(effect => effect.code),
    ['marketplace-added', 'plugin-command-failed'],
  );
  assert.deepEqual(
    result.items[1].effects.map(effect => effect.code),
    ['plugin-command-failed'],
  );
  for (const details of [false, true]) {
    const text = describeRun(createRunPresentation(plan, 'install', details).result(result));
    assert.match(text, /部分完成/);
    assert.match(text, /已添加官方插件市场/);
    assert.match(text, /执行插件命令失败/);
  }
  const retry = await scenario.ccw.apply((await scenario.plan(github)).id);
  assert.equal(retry.state, 'failed');
  assert.deepEqual(scenario.commands, ['marketplace', 'install', 'install', 'install']);
});

test('命令提交后丢回执仍能从磁盘核实市场和安装，各派发一次', async testContext => {
  const scenario = await pluginScenario(testContext, (verb, fixture) => {
    if (verb === 'marketplace') fixture.addMarket();
    else fixture.install(github);
    throw new Error('receipt-lost');
  });
  const result = await scenario.ccw.apply((await scenario.plan(github)).id);
  assert.deepEqual(scenario.commands, ['marketplace', 'install']);
  assert.equal(result.state, 'done');
  assert.deepEqual(
    result.items[0].effects.map(effect => effect.code),
    ['marketplace-added', 'plugin-installed', 'plugin-ready'],
  );
});

test('添加市场后取消，核实市场且不再安装插件', async testContext => {
  const abort = new AbortController();
  const scenario = await pluginScenario(testContext, (_verb, fixture) => {
    fixture.addMarket();
    abort.abort();
    return ok();
  });
  const result = await scenario.ccw.apply((await scenario.plan(github)).id, abort.signal);
  assert.deepEqual(scenario.commands, ['marketplace']);
  assert.equal(result.state, 'cancelled');
  assert.equal(result.items[0].state, 'partial');
  assert.deepEqual(
    result.items[0].effects.map(effect => effect.code),
    ['marketplace-added', 'cancelled'],
  );
});

test('安装记录和文件已确认，启用设置不可读时保留安装效果', async testContext => {
  const scenario = await pluginScenario(testContext, (_command, fixture) => {
    fixture.install(github);
    fs.writeFileSync(scenario.settingsFile, '{');
    return ok();
  });
  scenario.addMarket();
  const result = await scenario.ccw.apply((await scenario.plan(github)).id);
  assert.deepEqual(scenario.commands, ['install']);
  assert.equal(result.items[0].state, 'partial');
  assert.deepEqual(
    result.items[0].effects.filter(effect => effect.state === 'done').map(effect => effect.code),
    ['plugin-installed'],
  );
});

for (const verb of ['install', 'update'])
  test(verb + ' 已写入安装与启用状态时取消，仍确认插件完成', async testContext => {
    const abort = new AbortController();
    const scenario = await pluginScenario(testContext, (_command, fixture) => {
      fixture.install(github);
      abort.abort();
      return ok();
    });
    scenario.addMarket();
    if (verb === 'update') scenario.install(github, false);
    const result = await scenario.ccw.apply((await scenario.plan(github)).id, abort.signal);
    assert.deepEqual(scenario.commands, [verb]);
    assert.equal(result.items[0].state, 'done');
  });

test('更新完成后启用失败保留更新，更新回执丢失则不能凭旧文件确认', async testContext => {
  for (const lost of [false, true]) {
    const scenario = await pluginScenario(testContext, verb => {
      if (verb === 'enable') return fail();
      if (lost) throw new Error('receipt-lost');
      return ok();
    });
    scenario.addMarket();
    scenario.install(github, false);
    const result = await scenario.ccw.apply((await scenario.plan(github)).id);
    assert.deepEqual(scenario.commands, lost ? ['update'] : ['update', 'enable']);
    assert.equal(result.items[0].state, lost ? 'failed' : 'partial');
    assert.deepEqual(
      result.items[0].effects.filter(effect => effect.state === 'done').map(effect => effect.code),
      lost ? [] : ['plugin-updated'],
    );
  }
});

test('Claude 身份核验期间插件被外部装好时保留现场', async testContext => {
  let applying = false;
  const scenario = await pluginScenario(
    testContext,
    () => fail(),
    () => {
      if (applying) scenario.install(github);
    },
  );
  scenario.addMarket();
  const plan = await scenario.plan(github);
  const result = await scenario.ccw.apply(plan.id, undefined, event => {
    if (event.kind === 'started') applying = true;
  });
  assert.deepEqual(scenario.commands, []);
  assert.deepEqual(result.items[0].effects, [{ state: 'failed', code: 'target-changed' }]);
});
