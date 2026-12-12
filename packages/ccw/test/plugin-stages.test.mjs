import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createRunPresentation, describePlan, describeRun } from '../dist/render.js';
import { createTestEnvironment, fail, npmConfig, ok } from './test-environment.mjs';

const github = 'github@claude-plugins-official';
const serena = 'serena@claude-plugins-official';

/** 模拟插件市场、安装和核验状态 */
async function pluginScenario(testContext, execute, { onIdentityCheck, onRead } = {}) {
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
  const setEnabled = (name, enabled) =>
    fs.writeFileSync(workspace.settingsFile, JSON.stringify({ enabledPlugins: { [name]: enabled } }));
  const install = (name, enabled = true) => {
    const installPath = path.join(root, 'cache', name);
    fs.mkdirSync(installPath, { recursive: true });
    fs.writeFileSync(recordsFile, JSON.stringify({ plugins: { [name]: [{ scope: 'user', installPath }] } }));
    setEnabled(name, enabled);
    return installPath;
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
    async read(file) {
      onRead?.(file);
      return machine.read(file);
    },
    async fingerprint(file, signal) {
      if (file === binary) onIdentityCheck?.();
      return machine.fingerprint(file, signal);
    },
  });
  const plan = (...names) => ccw.plan({ task: 'install', selected: names.map(name => ({ id: 'plugin:' + name })) });
  return { ccw, plan, commands, addMarket, install, setEnabled, marketFile, settingsFile: workspace.settingsFile };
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

test('市场已添加且安装命令明确失败，安装记录核验超时仍保留失败原因', async testContext => {
  let now = 0;
  let installDispatched = false;
  let verificationReached = false;
  const scenario = await pluginScenario(
    testContext,
    (verb, fixture) => {
      if (verb === 'marketplace') {
        fixture.addMarket();
        return ok();
      }
      assert.equal(verb, 'install');
      installDispatched = true;
      return fail();
    },
    {
      onRead(file) {
        if (installDispatched && path.basename(file) === 'installed_plugins.json') {
          verificationReached = true;
          now += 31_000;
        }
      },
    },
  );
  const plan = await scenario.plan(github);
  assert.equal(plan.items[0].problem, null);
  testContext.mock.method(performance, 'now', () => now);
  const result = await scenario.ccw.apply(plan.id);
  assert.deepEqual(scenario.commands, ['marketplace', 'install']);
  assert.equal(verificationReached, true);
  assert.ok(fs.existsSync(scenario.marketFile));
  assert.equal(result.state, 'partial');
  assert.equal(result.items[0].state, 'partial');
  assert.deepEqual(result.items[0].effects, [
    { state: 'done', code: 'marketplace-added' },
    { state: 'failed', code: 'plugin-command-failed' },
  ]);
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
  test(verb + ' 已派发后取消，仍核实首次安装启用或更新保留停用', async testContext => {
    const abort = new AbortController();
    const scenario = await pluginScenario(testContext, (_command, fixture) => {
      if (verb === 'install') fixture.install(github);
      abort.abort();
      return ok();
    });
    scenario.addMarket();
    if (verb === 'update') scenario.install(github, false);
    const result = await scenario.ccw.apply((await scenario.plan(github)).id, abort.signal);
    assert.deepEqual(scenario.commands, [verb]);
    assert.equal(result.items[0].state, 'done');
  });

test('首次安装已登记但未启用时只确认安装效果', async testContext => {
  const scenario = await pluginScenario(testContext, (_verb, fixture) => {
    fixture.install(github, false);
    return ok();
  });
  scenario.addMarket();
  const result = await scenario.ccw.apply((await scenario.plan(github)).id);
  assert.deepEqual(scenario.commands, ['install']);
  assert.equal(result.state, 'partial');
  assert.deepEqual(
    result.items[0].effects.map(effect => effect.code),
    ['plugin-installed', 'plugin-not-ready'],
  );
});

const declarations = { enabled: true, disabled: false, unset: undefined };
for (const [from, initial] of Object.entries(declarations))
  for (const [to, current] of Object.entries(declarations))
    test(`更新插件 ${from} → ${to}，核对声明且不另发启停命令`, async testContext => {
      const scenario = await pluginScenario(testContext, () => {
        if (initial !== current) scenario.setEnabled(github, current);
        return ok();
      });
      scenario.addMarket();
      scenario.install(github);
      scenario.setEnabled(github, initial);
      const plan = await scenario.plan(github);
      const result = await scenario.ccw.apply(plan.id);
      assert.deepEqual(scenario.commands, ['update']);
      assert.equal(JSON.parse(fs.readFileSync(scenario.settingsFile, 'utf8')).enabledPlugins[github], current);
      assert.ok(plan.items[0].changes.some(change => change.code === 'plugin-preserve-' + from));
      const labels = { enabled: '启用', disabled: '停用', unset: '未声明' };
      const preview = describePlan(plan);
      const text = describeRun(createRunPresentation(plan).result(result));
      assert.ok(preview.includes(labels[from]), preview);
      assert.ok(text.includes(labels[from]) && text.includes(labels[to]), text);
      if (initial !== current) assert.match(text, /部分完成.*恢复/s);
      assert.doesNotMatch(preview + text, /原因未知/);
      assert.equal(result.state, initial === current ? 'done' : 'partial');
      assert.deepEqual(result.items[0].effects, [
        { state: 'done', code: 'plugin-updated', detail: github },
        initial === current
          ? { state: 'done', code: 'plugin-preserved-' + from, detail: github }
          : { state: 'failed', code: `plugin-activation-${from}-to-${to}` },
      ]);
    });

test('插件声明在派发前改变时不更新', async testContext => {
  const scenario = await pluginScenario(testContext, () => fail());
  scenario.addMarket();
  scenario.install(github, false);
  const plan = await scenario.plan(github);
  scenario.setEnabled(github, undefined);
  const result = await scenario.ccw.apply(plan.id);
  assert.deepEqual(scenario.commands, []);
  assert.deepEqual(result.items[0].effects, [{ state: 'failed', code: 'target-changed' }]);
});

test('更新已核实后声明发生变化，批末改记部分完成并保留现场', async testContext => {
  const scenario = await pluginScenario(testContext, () => ok());
  scenario.addMarket();
  scenario.install(github, false);
  const result = await scenario.ccw.apply((await scenario.plan(github)).id, undefined, event => {
    if (event.kind === 'checked' && event.result.state === 'done') scenario.setEnabled(github, true);
  });
  assert.deepEqual(scenario.commands, ['update']);
  assert.equal(JSON.parse(fs.readFileSync(scenario.settingsFile, 'utf8')).enabledPlugins[github], true);
  assert.equal(result.state, 'partial');
  assert.deepEqual(result.items[0].effects.at(-1), { state: 'failed', code: 'plugin-activation-disabled-to-enabled' });
});

test('非法声明在计划时阻止更新，更新后出现时保留已核实的更新效果', async testContext => {
  const scenario = await pluginScenario(testContext, () => {
    scenario.setEnabled(github, null);
    return ok();
  });
  scenario.addMarket();
  scenario.install(github, 'false');
  const inspected = (await scenario.ccw.inspect()).items.find(item => item.id === 'plugin:' + github);
  assert.equal(inspected.problem, 'invalid-plugin-activation');
  assert.ok(!inspected.facts.some(fact => fact.code === 'declared-disabled'));
  assert.equal((await scenario.plan(github)).items[0].problem, 'invalid-plugin-activation');
  scenario.setEnabled(github, false);
  const result = await scenario.ccw.apply((await scenario.plan(github)).id);
  assert.deepEqual(scenario.commands, ['update']);
  assert.equal(result.state, 'partial');
  assert.deepEqual(
    result.items[0].effects.map(effect => effect.code),
    ['plugin-updated', 'invalid-plugin-activation'],
  );
});

for (const failure of ['receipt-lost', 'plugin-command-failed', 'plugin-not-ready'])
  test(`更新插件缺少成功证据时不凭旧文件报告完成 ${failure}`, async testContext => {
    const scenario = await pluginScenario(testContext, () => {
      if (failure === 'receipt-lost') throw new Error(failure);
      if (failure === 'plugin-command-failed') return fail();
      fs.rmdirSync(installPath);
      return ok();
    });
    scenario.addMarket();
    const installPath = scenario.install(github, false);
    const result = await scenario.ccw.apply((await scenario.plan(github)).id);
    assert.deepEqual(scenario.commands, ['update']);
    assert.equal(result.state, 'failed');
    assert.deepEqual(result.items[0].effects, [{ state: 'failed', code: failure }]);
  });

test('Claude 身份核验期间插件被外部装好时保留现场', async testContext => {
  let applying = false;
  const scenario = await pluginScenario(testContext, () => fail(), {
    onIdentityCheck() {
      if (applying) scenario.install(github);
    },
  });
  scenario.addMarket();
  const plan = await scenario.plan(github);
  const result = await scenario.ccw.apply(plan.id, undefined, event => {
    if (event.kind === 'started') applying = true;
  });
  assert.deepEqual(scenario.commands, []);
  assert.deepEqual(result.items[0].effects, [{ state: 'failed', code: 'target-changed' }]);
});

for (const replacement of ['discovery', 'content'])
  test(`插件绑定预览时的 Claude：${replacement}`, async testContext => {
    const workspace = await createTestEnvironment(testContext, { seed: { settings: {}, state: {} } });
    const first = path.join(workspace.home, 'first/claude.exe');
    const second = path.join(workspace.home, 'second/claude.exe');
    await workspace.write(first, 'first executable');
    await workspace.write(second, 'second executable');
    await workspace.json(path.join(workspace.claudeRoot, 'plugins/known_marketplaces.json'), {
      'claude-plugins-official': { source: { repo: 'anthropics/claude-plugins-official' } },
    });
    let executable = first;
    const invoked = [];
    const plugin = 'github@claude-plugins-official';
    const ccw = workspace.ccw(
      workspace.machine({
        npm: async () => ok('{}'),
        locate: async name => (name === 'claude' ? [executable] : []),
        execute: async (binary, args) => {
          invoked.push(binary);
          assert.deepEqual(args, ['plugin', 'install', plugin, '--scope', 'user']);
          const installPath = path.join(workspace.claudeRoot, 'plugins/cache/github');
          await workspace.write(path.join(installPath, '.claude-plugin/plugin.json'), '{}');
          await workspace.json(path.join(workspace.claudeRoot, 'plugins/installed_plugins.json'), {
            plugins: { [plugin]: [{ scope: 'user', installPath }] },
          });
          await workspace.json(workspace.settingsFile, { enabledPlugins: { [plugin]: true } });
          return ok();
        },
      }),
    );
    const title = (await ccw.inspect()).items.find(item => item.id === 'plugin:' + plugin).title;
    const plan = await ccw.plan({ task: 'install', selected: [{ id: 'plugin:' + plugin }] });
    assert.equal(plan.items[0].problem, null);
    assert.equal(plan.items[0].title, title);
    if (replacement === 'discovery') executable = second;
    else await workspace.write(first, 'changed executable');
    const result = await ccw.apply(plan.id);
    assert.deepEqual(invoked, replacement === 'discovery' ? [first] : []);
    assert.equal(result.state, replacement === 'discovery' ? 'done' : 'failed');
  });

test('未装 Claude：依赖它的插件项记为跳过，不记为失败', async testContext => {
  const workspace = await createTestEnvironment(testContext, { seed: { settings: {}, state: {} } });
  const npmRoot = path.join(workspace.root, 'npm', 'node_modules');
  const ccw = workspace.ccw(
    workspace.machine({
      locate: async () => [],
      npm: async args => {
        if (args[0] === 'config') return npmConfig(args);
        if (args[0] === 'root') return ok(npmRoot);
        if (args[0] === 'ls') return ok(JSON.stringify({ dependencies: {} }));
        throw new Error('unexpected npm command: ' + args[0]);
      },
    }),
  );
  const plan = await ccw.plan({ task: 'install', selected: [{ id: 'plugin:github@claude-plugins-official' }] });
  assert.equal(plan.items[0].problem, 'claude-not-installed');
  const result = await ccw.apply(plan.id);
  assert.equal(result.items[0].state, 'skipped');
  assert.deepEqual(result.items[0].effects, [{ state: 'skipped', code: 'claude-not-installed' }]);
});
