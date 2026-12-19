import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { assertReadyPlan, createTestEnvironment, fail, ok, npmConfig } from './test-environment.mjs';
import { compareVersions, resolveNpmView } from '../dist/npm-registry.js';
import { npmVersion } from '../dist/program-channels.js';

const npmOf = (scenario, command) => scenario.calls.filter(call => call.kind === 'npm' && call.target === command);
const registryOf = args => option(args, '--registry');
const scopedRegistryOf = (args, scope) => option(args, '--' + scope + ':registry');
/** 解析 npm 参数并规范化来源地址 */
function option(args, key) {
  const inline = args.find(arg => arg.startsWith(key + '='));
  const index = args.indexOf(key);
  return (
    (inline === undefined ? (index < 0 ? null : args[index + 1]) : inline.slice(key.length + 1))?.replace(/\/$/, '') ??
    null
  );
}
/** 模拟 npm 查询和全局安装状态 */
function npmPackage({ name, npmRoot, version = null, view, install }) {
  const state = { version };
  return {
    state,
    async npm(args) {
      if (args[0] === 'config') return npmConfig(args);
      if (args[0] === 'root') return ok(npmRoot);
      if (args[0] === 'ls')
        return ok(
          JSON.stringify({ dependencies: state.version === null ? {} : { [name]: { version: state.version } } }),
        );
      if (args[0] === 'view') return view(args);
      if (args[0] === 'install') {
        const version = args.at(-1).slice(args.at(-1).lastIndexOf('@') + 1);
        const result = await install(version);
        if (result.code === 0) state.version = version;
        return result;
      }
      throw new Error('Unexpected npm command: ' + args[0]);
    },
  };
}
/** 核对外部版本命令和参数 */
function versionProbe({ binary, node = false, output }) {
  return async (executable, args) => {
    assert.equal(executable, node ? process.execPath : binary);
    assert.deepEqual(args, node ? [binary, '--version'] : ['--version']);
    return ok(output());
  };
}

const OFFICIAL = 'https://registry.npmjs.org';
const MIRROR = 'https://registry.npmmirror.com';
const PACKAGE = '@cometix/ccline';

for (const [problem, returnsCancelled] of [
  ['cancelled', true],
  ['cancelled', false],
  ['inspection-timeout', false],
  ['verification-timeout', false],
])
  test(`npm 查询在${returnsCancelled ? '底层返回' : '读取抛出'} ${problem} 后停止，保留原因`, async () => {
    const queries = [];
    const machine = {
      async npm(args) {
        if (args[0] === 'config') return npmConfig(args);
        queries.push(registryOf(args));
        if (queries.length > 1) return ok('"2.0.1"');
        if (returnsCancelled) return { code: null, stdout: '', failed: true, reason: 'cancelled' };
        throw new Error(problem);
      },
    };
    await assert.rejects(
      resolveNpmView(machine, PACKAGE, 'version', value => (typeof value === 'string' ? value : null)),
      { message: problem },
    );
    assert.deepEqual(queries, [OFFICIAL]);
  });

test('npm 安装记录读取区分已取消和普通失败', async () => {
  const context = result => ({ machine: { npm: async () => result } });
  await assert.rejects(npmVersion(context({ code: null, stdout: '', failed: true, reason: 'cancelled' }), PACKAGE), {
    message: 'cancelled',
  });
  await assert.rejects(npmVersion(context({ code: null, stdout: '', failed: true }), PACKAGE), {
    message: 'npm-inspection-failed',
  });
});

test('读取 npm 配置被取消时不进入版本查询', async () => {
  const calls = [];
  const machine = {
    async npm(args) {
      calls.push(args[0]);
      return { code: null, stdout: '', failed: true, reason: 'cancelled' };
    },
  };
  await assert.rejects(
    resolveNpmView(machine, PACKAGE, 'version', () => null),
    { message: 'cancelled' },
  );
  assert.deepEqual(calls, ['config']);
});

test('配置源和镜像为同一地址时只查询一次', async () => {
  const queries = [];
  const machine = {
    async npm(args) {
      if (args[0] === 'config') return npmConfig(args, 'https://REGISTRY.npmmirror.com:443/');
      queries.push(registryOf(args));
      return fail();
    },
  };
  assert.equal(await resolveNpmView(machine, PACKAGE, 'version', () => null), null);
  assert.deepEqual(queries, ['https://REGISTRY.npmmirror.com:443']);
});

const viewResult = outcome =>
  outcome === 'ok'
    ? ok(JSON.stringify('2.0.1'))
    : outcome === 'unsupported'
      ? ok(JSON.stringify('3.0.0'))
      : outcome === 'invalid'
        ? ok(JSON.stringify('not-a-version'))
        : fail();

/** 模拟 CCometixLine 的来源和安装结果 */
async function createNpmScenario(
  testContext,
  { configuredView = 'ok', mirrorView = 'ok', install = 'ok', installed = false, installedVersion = '2.0.1' } = {},
) {
  const workspace = await createTestEnvironment(testContext, { seed: { settings: {}, state: {} } });
  const binary = path.join(workspace.cclineRoot, process.platform === 'win32' ? 'ccline.exe' : 'ccline');
  const npmRoot = path.join(workspace.root, 'npm', 'node_modules');
  if (installed) await workspace.write(binary, 'fixture binary');
  const world = npmPackage({
    name: PACKAGE,
    npmRoot,
    version: installed ? installedVersion : null,
    view: args => viewResult(registryOf(args) === MIRROR ? mirrorView : configuredView),
    install: async () => {
      if (install === 'fail') return fail();
      await workspace.write(binary, 'fixture binary');
      return ok();
    },
  });
  const machine = workspace.machine({
    processes: async () => [],
    npm: world.npm,
    execute: versionProbe({ binary, output: () => `ccline ${world.state.version ?? '2.0.1'}` }),
  });
  return { ...workspace, ccw: workspace.ccw(machine) };
}

// 验证安装、更新和卸载
test('安装 CCometixLine：复用镜像与查询期限', async testContext => {
  const scenario = await createNpmScenario(testContext, { configuredView: 'fail' });
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'ccline' }] });
  assert.equal(plan.items[0]?.problem, null, JSON.stringify(plan));
  const views = npmOf(scenario, 'view');
  assert.deepEqual(
    views.map(call => registryOf(call.args)),
    [OFFICIAL, MIRROR],
  );
  assert.ok(
    views.every(call => call.options?.timeoutMs === 5_000),
    JSON.stringify(views),
  );
  assert.equal(scopedRegistryOf(views[0].args, '@cometix'), OFFICIAL);
  assert.equal(
    scopedRegistryOf(views[1].args, '@cometix'),
    MIRROR,
    'scoped packages need an explicit scope override because npm scope config wins over --registry',
  );
  assert.ok(views.every(call => call.args.includes('--fetch-retries=0')));
  assert.ok(views.every(call => call.args.includes('--fetch-timeout=4000')));
  assert.equal(
    scenario.calls.some(call => call.kind === 'npm' && call.target === 'install'),
    false,
  );

  assert.equal((await scenario.ccw.apply(plan.id)).state, 'done');
  const installs = npmOf(scenario, 'install');
  assert.equal(installs.length, 1);
  assert.equal(registryOf(installs[0].args), MIRROR);
  assert.equal(scopedRegistryOf(installs[0].args, '@cometix'), MIRROR);
  assert.ok(installs[0].args.includes('--fetch-retries=1'));
  assert.ok(installs[0].args.includes('--fetch-timeout=30000'));
  const checks = npmOf(scenario, 'ls');
  assert.ok(checks.length > 0);
  assert.ok(checks.every(call => call.options?.timeoutMs > 0 && call.options.timeoutMs <= 30_000));
});

test('Claude npm 自动更新：固定 stable 版本', async testContext => {
  const workspace = await createTestEnvironment(testContext, { seed: { settings: {}, state: {} } });
  const npmRoot = path.join(workspace.root, 'npm', 'node_modules');
  const packageName = '@anthropic-ai/claude-code';
  const binary = path.join(npmRoot, packageName, 'cli.js');
  const stable = { version: '2.1.318' };
  const world = npmPackage({
    name: packageName,
    npmRoot,
    view: args => ok(JSON.stringify(args[1].endsWith('@stable') ? stable.version : '2.9.999')),
    install: async version => {
      await workspace.json(path.join(npmRoot, packageName, 'package.json'), {
        name: packageName,
        version,
        bin: { claude: 'cli.js' },
      });
      await workspace.write(binary, 'fixture binary');
      return ok();
    },
  });
  const machine = workspace.machine({
    processes: async () => [],
    npm: world.npm,
    execute: versionProbe({
      binary,
      node: true,
      output: () => `${world.state.version ?? '2.1.318'} (Claude Code)`,
    }),
  });
  const ccw = workspace.ccw(machine, { platform: 'win32' });

  const first = await ccw.plan({ task: 'install', selected: [{ id: 'claude' }] });
  assertReadyPlan(first, ['claude']);
  assert.equal((await ccw.apply(first.id)).state, 'done');
  const item = (await ccw.inspect()).items.find(item => item.kind === 'claude');
  world.state.version = '2.1.300';
  workspace.calls.length = 0;
  stable.version = '2.1.320';
  const plan = await ccw.plan({ task: 'install', selected: [{ id: item.id }] });
  assert.match(JSON.stringify(plan.items[0].changes), /2\.1\.320/);
  stable.version = '2.1.321';
  const result = await ccw.apply(plan.id);
  assert.equal(result.state, 'done');
  assert.equal(world.state.version, '2.1.320');
  assert.ok(
    workspace.calls.some(
      call =>
        call.kind === 'npm' && call.target === 'install' && call.args.at(-1) === '@anthropic-ai/claude-code@2.1.320',
    ),
  );
  assert.equal(
    workspace.calls.filter(call => call.kind === 'npm' && call.args.includes('@anthropic-ai/claude-code@stable'))
      .length,
    1,
  );
  assert.equal(
    workspace.calls.some(call => call.kind === 'npm' && call.args.includes('@anthropic-ai/claude-code@latest')),
    false,
  );
  const repeat = await ccw.plan({ task: 'install', selected: [{ id: item.id }] });
  assertReadyPlan(repeat, ['claude']);
  assert.equal((await ccw.apply(repeat.id)).state, 'done');
  assert.equal(world.state.version, '2.1.321');
});

test('卸载 CCometixLine：限时读取 npm 记录', async testContext => {
  const scenario = await createNpmScenario(testContext, { installed: true });
  const plan = await scenario.ccw.plan({ task: 'uninstall', selected: [{ id: 'ccline' }] });
  assert.equal(plan.items[0]?.problem, null, JSON.stringify(plan));
  const localReads = scenario.calls.filter(call => call.kind === 'npm' && ['ls', 'root'].includes(call.target));
  assert.ok(localReads.some(call => call.target === 'ls'));
  assert.ok(localReads.some(call => call.target === 'root'));
  assert.ok(
    localReads.every(call => call.options?.timeoutMs === 5_000),
    JSON.stringify(localReads),
  );
});

test('npm 读取时限由所在作用域决定：派发前为观察时限，最终核验时与版本探测共用核验预算', async testContext => {
  const scenario = await createNpmScenario(testContext);
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'ccline' }] });
  let dispatchAt = -1;
  let finalFrom = scenario.calls.length;
  const result = await scenario.ccw.apply(plan.id, undefined, event => {
    // 记录首次派发前的调用次数
    if (event.kind === 'started' && dispatchAt === -1) dispatchAt = scenario.calls.length;
    if (event.kind === 'checked') finalFrom = scenario.calls.length;
  });
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.ok(dispatchAt > 0, '应有派发');
  const isRead = call => call.kind === 'npm' && ['ls', 'root'].includes(call.target);
  const isProbe = call => call.kind === 'execute' && call.args.includes('--version');
  const observed = scenario.calls.slice(0, dispatchAt).filter(isRead);
  assert.ok(observed.length > 0, '派发前应有 npm 读取');
  for (const call of observed) assert.equal(call.options.timeoutMs, 5_000, JSON.stringify(call));
  const final = scenario.calls.slice(finalFrom);
  const reads = final.filter(isRead);
  const probes = final.filter(isProbe);
  assert.ok(reads.length > 0 && probes.length > 0, JSON.stringify(final));
  for (const call of [...reads, ...probes])
    assert.ok(call.options.timeoutMs > 5_000 && call.options.timeoutMs <= 30_000, JSON.stringify(call));
});

// 验证版本顺序和降级保护
test('版本排序按数字、预发布标识与正式版的优先级比较', () => {
  const versions = [
    '2.1.0',
    '2.1.1-1',
    '2.1.1-alpha.beta',
    '2.1.1-beta',
    '2.1.1-beta.2',
    '2.1.1-beta.11',
    '2.1.1-rc.1',
    '2.1.1',
    '9.0.0',
    '10.0.0',
  ];
  for (let i = 1; i < versions.length; i++) {
    assert.ok(compareVersions(versions[i - 1], versions[i]) < 0, versions[i]);
    assert.ok(compareVersions(versions[i], versions[i - 1]) > 0, versions[i]);
  }
  for (const [left, right] of [
    ['2.1.1-9007199254740993', '2.1.1-9007199254740992'],
    ['2.9007199254740993.0', '2.9007199254740992.0'],
  ])
    assert.ok(compareVersions(left, right) > 0, left);
});

test('版本比较忽略构建元数据', () => {
  for (const version of ['2.1.1', '2.1.1-rc.1']) {
    assert.equal(compareVersions(version, version), 0);
    assert.equal(compareVersions(version + '+build.5', version), 0);
    assert.equal(compareVersions(version + '+build.5', version + '+build.6'), 0);
  }
});

test('比较版本：不是版本号时拒绝，不返回 NaN', () => {
  for (const value of ['latest', '2.2', '2.1.1 beta', '02.1.1', '2.1.1-beta..x', '2.1.1-01', '2.1.1+build_', ''])
    assert.throws(() => compareVersions(value, '2.1.0'), /invalid-npm-result/);
});

test('已安装较新的预发布版本：保留而不降级到 latest', async testContext => {
  const scenario = await createNpmScenario(testContext, { installed: true, installedVersion: '2.0.2-beta+build.5' });
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'ccline' }] });
  assert.equal(plan.items[0]?.problem, 'newer-version-preserved', JSON.stringify(plan));
  assert.equal(npmOf(scenario, 'install').length, 0);
});

test('已安装较早的预发布版本：可更新到同号正式版本', async testContext => {
  const scenario = await createNpmScenario(testContext, { installed: true, installedVersion: '2.0.1-beta' });
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'ccline' }] });
  assert.equal(plan.items[0]?.problem, null, JSON.stringify(plan));
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'done');
});

// 验证注册表与镜像选择
for (const { title, options, views, problem = null, state = 'done', installs = [] } of [
  { title: '安装 CCometixLine：沿用有效配置源', views: [OFFICIAL], installs: [OFFICIAL] },
  {
    title: '配置源版本无效：查询镜像',
    options: { configuredView: 'invalid' },
    views: [OFFICIAL, MIRROR],
    installs: [MIRROR],
  },
  {
    title: '拒绝不兼容的 CCometixLine 主版本',
    options: { configuredView: 'unsupported' },
    views: [OFFICIAL],
    problem: 'unsupported-ccline-release',
    state: null,
  },
  {
    title: 'npm 来源均失败：阻止 CCometixLine 安装',
    options: { configuredView: 'fail', mirrorView: 'fail' },
    views: [OFFICIAL, MIRROR],
    problem: 'source-unavailable',
    state: 'failed',
  },
  {
    title: '镜像安装失败：禁止换源重装',
    options: { configuredView: 'fail', install: 'fail' },
    views: [OFFICIAL, MIRROR],
    state: 'not-done',
    installs: [MIRROR],
  },
])
  test(title, async testContext => {
    const scenario = await createNpmScenario(testContext, options);
    const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'ccline' }] });
    assert.equal(plan.items[0]?.problem, problem, JSON.stringify(plan));
    assert.deepEqual(
      npmOf(scenario, 'view').map(call => registryOf(call.args)),
      views,
    );
    assert.equal(npmOf(scenario, 'install').length, 0);
    if (state === null) return;
    const result = await scenario.ccw.apply(plan.id);
    if (state === 'not-done') assert.notEqual(result.state, 'done');
    else assert.equal(result.state, state);
    assert.deepEqual(
      npmOf(scenario, 'install').map(call => registryOf(call.args)),
      installs,
    );
  });
