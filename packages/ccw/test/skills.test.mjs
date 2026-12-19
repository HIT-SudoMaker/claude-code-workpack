import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { assertReadyPlan, createTestEnvironment, exists, ok, releaseContract, revision } from './test-environment.mjs';
import { createSkillSourceFixture } from './skill-source-fixture.mjs';
import {
  createRunPresentation,
  describeInspection,
  describePlan,
  describeRun,
  skillInspectionAction,
} from '../dist/render.js';
import { createMachine } from '../dist/machine.js';
import { readSkillSources } from '../dist/skill-files.js';

test('读取技能来源保留取消和超时原因', async () => {
  for (const message of ['cancelled', 'inspection-timeout', 'verification-timeout']) {
    const machine = { read: () => Promise.reject(new Error(message)) };
    await assert.rejects(readSkillSources({ storage: 'unused', machine }), { message });
  }
});

/** 验证隔离目录中的技能安装 */
async function createSkillsScenario(testContext) {
  const workspace = await createTestEnvironment(testContext);
  const fixture = createSkillSourceFixture();
  const machine = workspace.machine({
    skillSource: fixture.skillSource,
    npm: async () => ok('{}'),
    execute: async (file, args) => {
      assert.equal(file, 'git');
      assert.equal(args[0], 'ls-remote');
      return ok(`${revision}\tHEAD\n`);
    },
  });
  const ccw = workspace.ccw(machine);
  const planSkill = id => ccw.plan({ task: 'install', selected: [{ id }] });
  const apply = async (selected, task = 'install') => {
    const plan = await ccw.plan({ task, selected: selected.map(id => ({ id })) });
    assertReadyPlan(plan, selected);
    return ccw.apply(plan.id);
  };
  return {
    ...workspace,
    ...fixture,
    planSkill,
    machine,
    ccw,
    apply,
    createCcw: workspace.ccw,
    records: path.join(workspace.home, '.ccw/sources.json'),
  };
}

for (const reason of ['cancelled', 'verification-timeout', 'EACCES']) {
  test(`移出技能后来源登记读取发生 ${reason}，保留移动结果和原因`, async testContext => {
    const scenario = await createSkillsScenario(testContext);
    assert.equal((await scenario.apply(['skill-set:ssre2'])).state, 'done');
    const { ccw, machine, records, claudeRoot } = scenario;
    const ids = ['skill:ssre2-design'];
    if (reason === 'cancelled') ids.push('skill:ssre2-review');
    const plan = await ccw.plan({ task: 'uninstall', selected: ids.map(id => ({ id })) });
    assertReadyPlan(plan, ids);

    // 中断移出入口或清除登记后的首次来源读取
    const write = testContext.mock.method(machine, reason === 'verification-timeout' ? 'editJson' : 'removeTree');
    const controller = new AbortController();
    const pending = Promise.withResolvers();
    const interrupt = testContext.mock.fn(async () => {
      if (reason !== 'cancelled') throw new Error(reason);
      controller.abort();
      return pending.promise;
    });
    const { read } = machine;
    testContext.mock.method(machine, 'read', file => {
      if (file === records && write.mock.callCount() > 0 && interrupt.mock.callCount() === 0) return interrupt();
      return read(file);
    });

    const progress = [];
    const result = await ccw.apply(plan.id, controller.signal, event => {
      if (event.id === ids[0] && event.result) progress.push(event.result);
    });
    pending.resolve(null);
    const item = result.items[0];
    assert.equal(interrupt.mock.callCount(), 1);
    assert.deepEqual(progress, [item, item]);
    assert.ok(item.effects.some(effect => effect.code === 'entry-disabled'));
    assert.equal(await exists(path.join(claudeRoot, 'skills/ssre2-design')), false);
    assert.equal(await exists(path.join(claudeRoot, 'skills/ssre2-review')), true);
    const report = describeRun(createRunPresentation(plan, 'uninstall').result(result));
    assert.match(report, /已移出，原内容保留在/);
    if (reason === 'EACCES') {
      assert.equal(item.state, 'done');
      assert.match(report, /无法读取或保存来源记录/);
    } else {
      assert.equal(item.state, 'partial');
      assert.equal(result.state, reason === 'cancelled' ? 'cancelled' : 'partial');
      assert.ok(item.effects.some(effect => effect.code === reason));
      assert.match(report, reason === 'cancelled' ? /停止后续操作/ : /核验超时/);
      assert.doesNotMatch(report, /无法读取或保存来源记录/);
    }
  });
}

test('兼容按名称选择 SSRE2 的请求，选齐已知成员才合并为一次套件安装', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const selected = ['ssre2-review', 'ssre2-design'].map(name => ({ id: 'skill:' + name }));
  for (const pick of selected) {
    const plan = await scenario.ccw.plan({ task: 'install', selected: [pick] });
    assert.equal(plan.items[0].problem, 'skill-suite-required');
    assert.equal((await scenario.ccw.apply(plan.id)).state, 'failed');
  }
  const plan = await scenario.ccw.plan({ task: 'install', selected });
  assert.deepEqual(
    plan.items.map(item => item.id),
    ['skill-set:ssre2'],
  );
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'done');
  assert.deepEqual(
    scenario.state.requests.map(request => request.address),
    ['https://github.com/HIT-SudoMaker/ssre2-skills/tree/' + revision + '/.agents/skills'],
  );
});

test('真实来源进程一次暂存本地目录的全部技能', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const address = path.join(workspace.root, 'source');
  for (const name of ['example-one', 'example-two'])
    await workspace.write(
      path.join(address, 'skills', name, 'SKILL.md'),
      '---\nname: ' + name + '\ndescription: local test\n---\nhello',
    );
  const machine = createMachine(process.env, workspace.root);
  const snapshot = await machine.skillSource({ address });
  assert.deepEqual([...snapshot.payloads.keys()].sort(), ['example-one', 'example-two']);
  for (const files of snapshot.payloads.values()) assert.ok(files.some(file => file.path === 'SKILL.md'));
});

test('Matt 预览直接暂存整仓，执行复用已确认的文件和提交', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.ccw.inspect();
  assert.deepEqual(scenario.state.requests, []);
  const plan = await scenario.planSkill('skill-set:mattpocock');
  assert.match(describePlan(plan), /3 个技能/);
  assert.deepEqual(scenario.state.requests, [{ address: 'https://github.com/mattpocock/skills' }]);
  scenario.state.failSource = true;
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'done');
  const root = path.join(scenario.claudeRoot, 'skills');
  assert.deepEqual((await fs.readdir(root)).sort(), ['code-review', 'setup-pre-commit', 'tdd']);
  assert.deepEqual(await fs.readFile(path.join(root, 'tdd/assets/icon.bin')), Buffer.from([0, 128, 255]));
  assert.equal(scenario.state.requests.length, 1);
  assert.ok(!scenario.calls.some(call => call.kind === 'execute'));
  assert.equal((await scenario.read(scenario.records))[path.join(root, 'tdd')].revision, revision);
  assert.ok(!scenario.calls.some(call => call.kind === 'npm' && call.args[0] === 'exec'));
});

test('Matt 暂存无法确定提交时不写入技能', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const ccw = scenario.createCcw({
    ...scenario.machine,
    skillSource: async request => ({ ...(await scenario.machine.skillSource(request)), revision: undefined }),
  });
  const plan = await ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  assert.equal(plan.items[0].problem, 'source-version-unavailable');
  assert.equal((await ccw.apply(plan.id)).state, 'failed');
  assert.equal(await exists(path.join(scenario.claudeRoot, 'skills')), false);
});

test('混选独立技能与套件时预览统计全部技能，排除受阻项', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const selected = ['skill:amirc-research', 'skill-set:mattpocock', 'skill:unknown'].map(id => ({ id }));
  const plan = await scenario.ccw.plan({ task: 'install', selected });
  assert.equal(plan.items[2].problem, 'not-in-update-catalog');
  for (const details of [false, true]) {
    const text = describePlan(plan, details);
    assert.match(text, /共 4 个技能（含 1 套）/);
    assert.match(text, /安装 +AMIRC\n/);
    assert.match(text, /安装 +Matt Pocock\n/);
    assert.match(text, /仅执行可用项目/);
    assert.doesNotMatch(text, /安装全部技能/);
  }
});

test('整套仅补登记时，预览明确保留本地文件', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  await scenario.json(scenario.records, {});
  const plan = await scenario.planSkill('skill-set:mattpocock');
  for (const details of [false, true]) {
    const text = describePlan(plan, details);
    assert.match(text, /补登记 +Matt Pocock/);
    assert.match(text, /保留.*文件/);
    assert.doesNotMatch(text, /安装全部技能|更新 +Matt Pocock/);
  }
});

test('SSRE2 区分登记、文件核验和本地改动，检查不访问来源', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const id = 'skill-set:ssre2';
  await scenario.apply([id]);
  const inspect = async () => describeInspection(await scenario.ccw.inspect());
  const okText = await inspect();
  assert.match(okText, /ssre2-review\s*：已核验 · 0123456789ab/);
  const directory = path.join(scenario.claudeRoot, 'skills', 'ssre2-review');
  await fs.unlink(path.join(directory, 'assets/icon.bin'));
  const changed = await inspect();
  assert.match(changed, /ssre2-review\s*：内容有变化/);
  assert.match(changed, /SSRE2\s*：.*内容有变化/);
  await scenario.json(scenario.records, {});
  const external = await inspect();
  assert.match(external, /SSRE2\s*：.*未登记/);
  assert.doesNotMatch(external, /SSRE2\s*：未安装/);
  assert.equal(scenario.state.requests.length, 1);
  const suite = (await scenario.ccw.inspect()).items.find(item => item.id === id);
  assert.equal(suite.canUninstall, false);
  const blocked = await scenario.planSkill(id);
  assert.equal(blocked.items[0].problem, 'local-edits-preserved');
  assert.match(describePlan(blocked), /核对本地修改.*移除程序.*单个技能/);
});

test('一次检查识别无效链接、空清单与缺失清单', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const records = {};
  const root = path.join(scenario.claudeRoot, 'skills');
  await fs.mkdir(root, { recursive: true });
  for (const name of ['broken', 'empty', 'missing']) {
    const entry = path.join(root, name);
    const shared = path.join(scenario.home, '.agents', 'skills', name);
    if (name !== 'broken') await fs.mkdir(shared, { recursive: true });
    if (name === 'empty') await scenario.write(path.join(shared, 'SKILL.md'), '  \n');
    await fs.symlink(shared, entry, process.platform === 'win32' ? 'junction' : 'dir');
    records[entry] = { repository: 'https://github.com/mattpocock/skills', revision, stamp: 'old' };
  }
  await scenario.json(scenario.records, records);
  const view = await scenario.ccw.inspect();
  for (const name of ['broken', 'empty', 'missing'])
    assert.equal(view.items.find(item => item.id === 'skill:' + name).problem, 'skill-entry-missing', name);
});

test('拒绝旧分组请求，避免静默扩大安装范围', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await assert.rejects(
    scenario.ccw.plan({
      task: 'install',
      selected: [{ id: 'skill-set:mattpocock', skillSelection: { revision, main: true, other: [] } }],
    }),
    { message: 'skill-selection-invalid' },
  );
  assert.deepEqual(scenario.state.requests, []);
});

test('SSRE2 按实际来源安装所有技能，不要求固定成员', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const id = 'skill-set:ssre2';
  const root = path.join(scenario.claudeRoot, 'skills');
  scenario.state.names.ssre2 = ['new-skill', 'ssre2-review'];
  scenario.state.generation = 'second';
  await scenario.write(path.join(root, 'manual/SKILL.md'), 'handwritten');
  await scenario.write(path.join(root, 'officecli/SKILL.md'), 'version-matched OfficeCLI');
  await scenario.apply([id]);
  assert.equal(await exists(path.join(root, 'new-skill')), true);
  assert.equal(await fs.readFile(path.join(root, 'manual/SKILL.md'), 'utf8'), 'handwritten');
  assert.equal(await fs.readFile(path.join(root, 'officecli/SKILL.md'), 'utf8'), 'version-matched OfficeCLI');
  for (const member of scenario.state.names.ssre2)
    assert.match(await fs.readFile(path.join(root, member, 'SKILL.md'), 'utf8'), /second/);
  const inspectSuite = async () => (await scenario.ccw.inspect()).items.find(item => item.id === id);
  assert.equal(skillInspectionAction(await inspectSuite()).label, '检查更新 · SSRE2');
  assert.equal((await scenario.planSkill(id)).items[0].action, 'keep');
  await fs.rename(path.join(root, 'new-skill'), path.join(root, '.moved'));
  assert.equal(skillInspectionAction(await inspectSuite()).label, '核对来源 · SSRE2');
});

test('套件状态与计划使用相同的登记归属，同名来源冲突仍可单项移出', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.names.mattpocock.push('ssre2-review');
  const collision = await scenario.planSkill('skill-set:mattpocock');
  assert.equal(collision.items[0].problem, 'integration-source-conflict');
  const directory = path.join(scenario.claudeRoot, 'skills', 'ssre2-review');
  await scenario.write(path.join(directory, 'SKILL.md'), 'existing skill');
  await scenario.json(scenario.records, {
    [directory]: {
      repository: 'https://github.com/mattpocock/skills',
      revision,
      stamp: await scenario.machine.treeStamp(directory),
    },
  });
  const { items } = await scenario.ccw.inspect();
  const member = items.find(item => item.id === 'skill:ssre2-review');
  assert.equal(member.skillSet, undefined);
  assert.equal(member.canUninstall, true);
  assert.equal(items.find(item => item.id === 'skill-set:mattpocock').canUninstall, false);
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: member.id }] });
  assert.equal(plan.items[0].problem, 'skill-suite-required');
  assert.equal((await scenario.apply([member.id], 'uninstall')).state, 'done');
});

test('套件状态按实际文件确认，删除后的旧来源记录不代表已安装', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const empty = await scenario.ccw.inspect();
  assert.match(describeInspection(empty), /Matt Pocock\s*：未安装/);
  await scenario.apply(['skill-set:mattpocock']);
  const installed = await scenario.ccw.inspect();
  assert.doesNotMatch(describeInspection(installed), /Matt Pocock\s*：/);
  assert.equal(installed.items.find(item => item.id === 'skill-set:mattpocock').canUninstall, true);
  await fs.rm(path.join(scenario.claudeRoot, 'skills'), { recursive: true });
  const removed = await scenario.ccw.inspect();
  const suite = removed.items.find(item => item.id === 'skill-set:mattpocock');
  assert.equal(suite.canUninstall, false);
  assert.deepEqual(suite.facts, [{ code: 'not-installed' }]);
  assert.match(describeInspection(removed), /Matt Pocock\s*：未安装/);
});

test('同批检查隔离缺失、空白和不可读的技能入口，保留其他成员和套件状态', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.names.mattpocock.push('unreadable');
  await scenario.apply(['skill-set:mattpocock', 'skill-set:ssre2']);
  const manifest = name => path.join(scenario.claudeRoot, 'skills', name, 'SKILL.md');
  await fs.unlink(manifest('tdd'));
  await scenario.write(manifest('setup-pre-commit'), '  \n');
  const ccw = scenario.createCcw({
    ...scenario.machine,
    read: async file => {
      if (file === manifest('unreadable')) throw Object.assign(new Error('fixture'), { code: 'EACCES' });
      return scenario.machine.read(file);
    },
  });
  const view = await ccw.inspect();
  const find = id => view.items.find(item => item.id === id);
  for (const name of ['tdd', 'setup-pre-commit', 'unreadable']) {
    const broken = find('skill:' + name);
    assert.equal(broken.problem, name === 'unreadable' ? 'EACCES' : 'skill-entry-missing', name);
    assert.ok(!broken.facts.some(fact => fact.code === 'entry-exists'), name);
  }
  assert.ok(find('skill:code-review').facts.some(fact => fact.code === 'entry-exists'));
  assert.equal(find('skill-set:ssre2').problem, undefined);
  assert.equal(find('skill-set:mattpocock').problem, 'skill-entry-missing');
  assert.match(describeInspection(view), /Matt Pocock\s*：/);
});

test('Matt 更新全部当前成员，保留已退出来源的本地技能和记录', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.names.mattpocock.push('handoff', 'loop-me');
  await scenario.apply(['skill-set:mattpocock']);
  const root = path.join(scenario.claudeRoot, 'skills');
  const extra = path.join(root, 'loop-me');
  const previous = (await scenario.read(scenario.records))[extra];
  await scenario.write(path.join(extra, 'SKILL.md'), 'my local copy');
  scenario.state.names.mattpocock = ['tdd', 'handoff', 'wayfinder', 'code-review', 'setup-pre-commit'];
  scenario.state.generation = 'second';
  assert.equal((await scenario.apply(['skill-set:mattpocock'])).state, 'done');
  assert.match(await fs.readFile(path.join(root, 'handoff/SKILL.md'), 'utf8'), /second/);
  assert.ok(await exists(path.join(root, 'wayfinder/SKILL.md')));
  assert.match(await fs.readFile(path.join(root, 'code-review/SKILL.md'), 'utf8'), /second/);
  assert.equal(await fs.readFile(path.join(extra, 'SKILL.md'), 'utf8'), 'my local copy');
  assert.deepEqual((await scenario.read(scenario.records))[extra], previous);
  assert.equal(await exists(path.join(root, 'setup-pre-commit')), true);
});

test('Matt 来源为空时保留已有技能，停止安装', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  const root = path.join(scenario.claudeRoot, 'skills');
  const before = await scenario.machine.treeStamp(root);
  scenario.state.names.mattpocock = [];
  const plan = await scenario.planSkill('skill-set:mattpocock');
  assert.equal(plan.items[0].problem, 'skill-selection-invalid');
  await scenario.ccw.apply(plan.id);
  assert.equal(await scenario.machine.treeStamp(root), before);
});

for (const owned of [false, true])
  test(`保护${owned ? '修改过的 CCW' : '同名手写'}技能`, async testContext => {
    const scenario = await createSkillsScenario(testContext);
    if (owned) await scenario.apply(['skill-set:mattpocock']);
    const file = path.join(scenario.claudeRoot, 'skills/tdd/SKILL.md');
    await scenario.write(file, 'user content');
    const plan = await scenario.planSkill('skill-set:mattpocock');
    assert.equal(plan.items[0].problem, 'local-edits-preserved');
    await scenario.ccw.apply(plan.id);
    assert.equal(await fs.readFile(file, 'utf8'), 'user content');
  });

test('旧链接入口刷新为拷贝，共享目标保持原样', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const shared = path.join(scenario.home, 'shared/tdd');
  const directory = path.join(scenario.claudeRoot, 'skills/tdd');
  await scenario.write(path.join(shared, 'SKILL.md'), 'shared external content');
  await fs.mkdir(path.dirname(directory), { recursive: true });
  await fs.symlink(shared, directory, process.platform === 'win32' ? 'junction' : 'dir');
  await scenario.json(scenario.records, {
    [directory]: {
      repository: 'https://github.com/mattpocock/skills',
      revision,
      stamp: await scenario.machine.treeStamp(directory),
    },
  });
  assert.equal((await scenario.apply(['skill-set:mattpocock'])).state, 'done');
  assert.equal((await fs.lstat(directory)).isSymbolicLink(), false);
  assert.equal(await fs.readFile(path.join(shared, 'SKILL.md'), 'utf8'), 'shared external content');
});

test('首次安装 Skill：预览后来源记录漂移时不写入文件', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const directory = path.join(scenario.claudeRoot, 'skills/ssre2-design');
  const plan = await scenario.planSkill('skill-set:ssre2');
  assert.equal(plan.items[0].problem, null);
  const foreign = { repository: 'https://example.test/foreign', revision: 'foreign', stamp: 'foreign' };
  await scenario.json(scenario.records, { [directory]: foreign });
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'failed');
  assert.equal(scenario.state.requests.length, 1);
  assert.equal(await scenario.machine.treeStamp(directory), null);
  assert.deepEqual((await scenario.read(scenario.records))[directory], foreign);
});

test('预览后来源记录或目录改变，执行前拒绝清理', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  const file = path.join(scenario.claudeRoot, 'skills/tdd/SKILL.md');
  const plan = await scenario.planSkill('skill-set:mattpocock');
  await scenario.write(file, 'changed after preview');
  const beforeCalls = scenario.state.requests.length;
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'failed');
  assert.equal(await fs.readFile(file, 'utf8'), 'changed after preview');
  assert.equal(scenario.state.requests.length, beforeCalls);
});

test('Matt 拒绝单项安装，套件和独立设置仍执行', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  const plan = await scenario.ccw.plan({
    task: 'install',
    selected: [{ id: 'skill-set:mattpocock' }, { id: 'skill:tdd' }, { id: 'settings', fields: { language: '中文' } }],
  });
  assert.equal(plan.items.find(item => item.id === 'skill:tdd').problem, 'skill-suite-required');
  const result = await scenario.ccw.apply(plan.id);
  assert.equal(result.items.find(item => item.id === 'skill-set:mattpocock').state, 'done');
  assert.equal(result.items.find(item => item.id === 'settings').state, 'done');
});

test('SSRE2 与 Matt 同名成员冲突时均不写入', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.names.ssre2.push('tdd');
  const plan = await scenario.ccw.plan({
    task: 'install',
    selected: [{ id: 'skill-set:ssre2' }, { id: 'skill-set:mattpocock' }],
  });
  assert.deepEqual(
    plan.items.map(item => item.problem),
    ['overlapping-selection', 'overlapping-selection'],
  );
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'failed');
  assert.equal(await exists(path.join(scenario.claudeRoot, 'skills')), false);
});

test('OfficeCLI 配套技能与套件成员同目录时，双方均不执行，独立设置仍可写入', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const binary = Buffer.from('OfficeCLI fixture');
  const { fetchText } = releaseContract({
    tag: 'v1.0.123',
    asset: 'officecli-win-x64.exe',
    digest: createHash('sha256').update(binary).digest('hex'),
    revision,
  });
  const ccw = scenario.createCcw(
    {
      ...scenario.machine,
      fetchText,
      fetchBytes: async () => binary,
      source: async () => [{ path: 'SKILL.md', data: Buffer.from('OfficeCLI') }],
      userPathContains: async () => true,
    },
    { platform: 'win32', arch: 'x64' },
  );
  const office = { id: 'officecli' };
  const suite = { id: 'skill-set:mattpocock' };
  const separate = await ccw.plan({ task: 'install', selected: [office, suite] });
  assert.deepEqual(
    separate.items.map(item => item.problem),
    [null, null],
  );
  for (const [member, pair, language] of [
    ['officecli', [office, suite], '中文'],
    ['OfficeCLI', [suite, office], 'English'],
  ]) {
    scenario.state.names.mattpocock = [member];
    const selected = [...pair, { id: 'settings', fields: { language } }];
    const plan = await ccw.plan({ task: 'install', selected });
    assert.deepEqual(
      plan.items.map(item => item.problem),
      ['overlapping-selection', 'overlapping-selection', null],
    );
    const started = [];
    const result = await ccw.apply(plan.id, undefined, event => {
      if (event.kind === 'started') started.push(event.id);
    });
    assert.equal(result.state, 'partial');
    assert.deepEqual(started, ['settings']);
    assert.equal((await scenario.read(scenario.settingsFile)).language, language);
    assert.equal(await exists(path.join(scenario.home, 'AppData/Local/OfficeCli/officecli.exe')), false);
    assert.equal(await exists(path.join(scenario.claudeRoot, 'skills')), false);
  }
});

test('来源元数据不可读时不删除任何技能', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.write(scenario.records, '{broken');
  const plan = await scenario.planSkill('skill-set:mattpocock');
  assert.equal(plan.items[0].problem, 'source-metadata-unavailable');
  assert.equal(scenario.state.requests.length, 0);
});

test('随包 AMIRC 也通过隔离暂存，卸载仅移出该入口', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  assert.equal((await scenario.apply(['skill:amirc-research'])).state, 'done');
  const result = await scenario.apply(['skill:amirc-research'], 'uninstall');
  assert.equal(result.state, 'done');
  assert.equal(await exists(path.join(scenario.claudeRoot, 'skills/amirc-research')), false);
});

test('显示名包含空格时使用规范目录名，别名碰撞在清理前拒绝', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.names.mattpocock = ['Release Notes'];
  assert.equal((await scenario.apply(['skill-set:mattpocock'])).state, 'done');
  assert.ok((await scenario.read(scenario.records))[path.join(scenario.claudeRoot, 'skills/release-notes')]);
  const before = await scenario.machine.treeStamp(path.join(scenario.claudeRoot, 'skills'));
  scenario.state.names.mattpocock = ['A B', 'a-b'];
  const plan = await scenario.planSkill('skill-set:mattpocock');
  assert.equal(plan.items[0].problem, 'skill-name-conflict');
  assert.equal(await scenario.machine.treeStamp(path.join(scenario.claudeRoot, 'skills')), before);
});

test('Skills 根目录是共享链接时不写入', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const shared = path.join(scenario.home, 'shared-skills');
  await scenario.write(path.join(shared, 'keep'), 'external');
  await fs.mkdir(scenario.claudeRoot, { recursive: true });
  await fs.symlink(shared, path.join(scenario.claudeRoot, 'skills'), process.platform === 'win32' ? 'junction' : 'dir');
  const plan = await scenario.planSkill('skill-set:mattpocock');
  assert.equal(plan.items[0].problem, 'linked-parent');
  assert.equal(scenario.state.requests.length, 0);
  assert.equal(await fs.readFile(path.join(shared, 'keep'), 'utf8'), 'external');
});

test('官方来源的已有共享链接可移出后重装，不修改共享目标', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const shared = path.join(scenario.home, '.agents/skills/tdd');
  const directory = path.join(scenario.claudeRoot, 'skills/tdd');
  await scenario.write(path.join(shared, 'SKILL.md'), 'original shared content');
  await fs.mkdir(path.dirname(directory), { recursive: true });
  await fs.symlink(shared, directory, process.platform === 'win32' ? 'junction' : 'dir');
  await scenario.json(path.join(scenario.home, '.agents/.skill-lock.json'), {
    version: 3,
    skills: { tdd: { source: 'mattpocock/skills', sourceType: 'github' } },
  });
  const result = await scenario.apply(['skill-set:mattpocock']);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal((await fs.lstat(directory)).isSymbolicLink(), false);
  assert.equal(await fs.readFile(path.join(shared, 'SKILL.md'), 'utf8'), 'original shared content');
  assert.ok(!scenario.calls.some(call => call.kind === 'npm' && call.args[0] === 'exec'));
});

test('旧链接需要传统共享位置和对应锁记录同时匹配', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const shared = path.join(scenario.home, 'shared', 'tdd');
  const directory = path.join(scenario.claudeRoot, 'skills', 'tdd');
  await scenario.write(path.join(shared, 'SKILL.md'), 'external content');
  await fs.mkdir(path.dirname(directory), { recursive: true });
  await fs.symlink(shared, directory, process.platform === 'win32' ? 'junction' : 'dir');
  await scenario.json(path.join(scenario.home, '.agents/.skill-lock.json'), {
    version: 3,
    skills: { tdd: { source: 'mattpocock/skills', sourceType: 'github' } },
  });
  const plan = await scenario.planSkill('skill-set:mattpocock');
  assert.equal(plan.items[0].problem, 'local-edits-preserved');
  await scenario.ccw.apply(plan.id);
  assert.equal(await fs.realpath(directory), await fs.realpath(shared));
  assert.equal(scenario.state.requests.length, 1);
});

test('同批 AMIRC 和两套远程技能可反复安装，互不污染来源记录', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const selected = ['skill:amirc-research', 'skill-set:mattpocock', 'skill-set:ssre2'];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await scenario.apply(selected);
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.deepEqual(
      result.items.map(item => item.id),
      selected,
    );
    const records = await scenario.read(scenario.records);
    for (const [name, repository, expectedRevision] of [
      ['amirc-research', 'ccw:amirc-research', 'bundled'],
      ['tdd', 'https://github.com/mattpocock/skills', revision],
      ['ssre2-design', 'https://github.com/HIT-SudoMaker/ssre2-skills', revision],
    ]) {
      const record = records[path.join(scenario.claudeRoot, 'skills', name)];
      assert.equal(record.repository, repository, name);
      assert.equal(record.revision, expectedRevision, name);
    }
  }
});

test('准备后当前技能对应的官方锁来源改变时仍拒绝重装', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  const plan = await scenario.planSkill('skill-set:mattpocock');
  const lockFile = path.join(scenario.home, '.ccw/skills/.skill-lock.json');
  const lock = { skills: { tdd: { sourceType: 'github', source: 'different/owner' } } };
  await scenario.json(lockFile, lock);
  const result = await scenario.ccw.apply(plan.id);
  assert.equal(result.state, 'failed');
  assert.ok(result.items[0].effects.some(effect => effect.code === 'target-changed'));
});

test('安装和更新套件时只检查目标入口，不重复列出同级技能', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const root = path.join(scenario.claudeRoot, 'skills');
  let scans = 0;
  const ccw = scenario.createCcw({
    ...scenario.machine,
    entries: async directory => {
      if (directory === root) scans++;
      return scenario.machine.entries(directory);
    },
  });
  for (let i = 0; i < 2; i++) {
    const plan = await ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
    assert.equal((await ccw.apply(plan.id)).state, 'done');
    assert.ok(scans <= 1, String(scans));
    scans = 0;
  }
});
