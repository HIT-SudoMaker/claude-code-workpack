import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createTestEnvironment, exists, ok, releaseContract, revision } from './test-environment.mjs';
import { createSkillSourceFixture } from './skill-source-fixture.mjs';
import { describeInspection, describePlan } from '../dist/render.js';
import { createCcw } from '../dist/ccw.js';
import { readSkillSources } from '../dist/skill-files.js';

for (const problem of ['cancelled', 'inspection-timeout', 'verification-timeout'])
  test(`读取技能来源时保留 ${problem}`, async () => {
    await assert.rejects(
      readSkillSources({
        storage: 'unused',
        machine: {
          read: async () => {
            throw new Error(problem);
          },
        },
      }),
      { message: problem },
    );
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
  const apply = async (selected, task = 'install') => {
    const plan = await ccw.plan({ task, selected: selected.map(id => ({ id })) });
    assert.ok(
      plan.items.every(item => item.problem === null),
      JSON.stringify(plan),
    );
    return ccw.apply(plan.id);
  };
  return {
    ...workspace,
    ...fixture,
    machine,
    ccw,
    apply,
    createCcw: workspace.ccw,
    records: path.join(workspace.home, '.ccw/sources.json'),
  };
}

test('固定套件拒绝单项，明确选齐两项归并为一次安装', async testContext => {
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
    scenario.state.requests.filter(request => request.selected).map(request => request.selected),
    [['ssre2-design', 'ssre2-review']],
  );
  assert.ok(
    scenario.state.requests.every(
      request =>
        request.address === 'https://github.com/HIT-SudoMaker/ssre2-skills/tree/' + revision + '/.agents/skills',
    ),
  );
});

test('Matt 主组使用明确名单，保留资源文件，无需 npm exec', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  const root = path.join(scenario.claudeRoot, 'skills');
  assert.deepEqual((await fs.readdir(root)).sort(), ['code-review', 'tdd']);
  assert.deepEqual(await fs.readFile(path.join(root, 'tdd/assets/icon.bin')), Buffer.from([0, 128, 255]));
  const staged = scenario.state.requests.find(request => request.selected);
  assert.equal(staged.address, 'https://github.com/mattpocock/skills/tree/' + revision);
  assert.deepEqual(staged.selected, ['tdd', 'code-review']);
  assert.equal((await scenario.read(scenario.records))[path.join(root, 'tdd')].revision, revision);
  assert.ok(!scenario.calls.some(call => call.kind === 'npm' && call.args[0] === 'exec'));
});

test('仅按需查询 Matt，已登记、非空且仍有效的其他成员才预选', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const id = 'skill-set:mattpocock';
  scenario.state.mattOther = ['setup-pre-commit', 'different', 'new-one'];
  const root = path.join(scenario.claudeRoot, 'skills');
  await scenario.ccw.inspect();
  assert.deepEqual(scenario.state.requests, []);
  const before = await scenario.ccw.skillOptions(id);
  assert.deepEqual(before.main, ['tdd', 'code-review']);
  assert.deepEqual(
    before.other.map(member => member.installed),
    [false, false, false],
  );
  const plan = await scenario.ccw.plan({
    task: 'install',
    selected: [{ id, skillSelection: { revision, main: false, other: ['setup-pre-commit'] } }],
  });
  assert.equal(plan.items[0].changes.find(change => change.code === 'skills-group-refresh').detail, '其他 1 个');
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'done');
  assert.deepEqual(await fs.readdir(root), ['setup-pre-commit']);
  await scenario.write(path.join(root, 'different/SKILL.md'), 'manual');
  assert.deepEqual(
    (await scenario.ccw.skillOptions(id)).other.map(member => member.installed),
    [true, false, false],
  );
  const beforeExtra = await scenario.machine.treeStamp(path.join(root, 'setup-pre-commit'));
  scenario.state.generation = 'second';
  await scenario.apply([id]);
  assert.equal(await scenario.machine.treeStamp(path.join(root, 'setup-pre-commit')), beforeExtra);
  const update = await scenario.ccw.plan({
    task: 'install',
    selected: [{ id, skillSelection: { revision, main: true, other: ['setup-pre-commit'] } }],
  });
  assert.equal((await scenario.ccw.apply(update.id)).state, 'done');
  assert.notEqual(await scenario.machine.treeStamp(path.join(root, 'setup-pre-commit')), beforeExtra);
  assert.equal(await fs.readFile(path.join(root, 'different/SKILL.md'), 'utf8'), 'manual');
  assert.equal(await exists(path.join(root, 'new-one')), false);
});

for (const damaged of ['broken', 'empty', 'missing'])
  test('Matt 预选跳过无效链接 ' + damaged, async testContext => {
    const scenario = await createSkillsScenario(testContext);
    const name = 'setup-pre-commit';
    const entry = path.join(scenario.claudeRoot, 'skills', name);
    const shared = path.join(scenario.home, '.agents', 'skills', name);
    await fs.mkdir(path.dirname(entry), { recursive: true });
    await fs.mkdir(shared, { recursive: true });
    await fs.symlink(shared, entry, process.platform === 'win32' ? 'junction' : 'dir');
    if (damaged === 'broken') await fs.rmdir(shared);
    if (damaged === 'empty') await scenario.write(path.join(shared, 'SKILL.md'), '  \n');
    await scenario.json(scenario.records, {
      [entry]: { repository: 'https://github.com/mattpocock/skills', revision, stamp: 'old' },
    });
    const options = await scenario.ccw.skillOptions('skill-set:mattpocock');
    assert.deepEqual(options.other, [{ name, installed: false }]);
    const view = await scenario.ccw.inspect();
    assert.equal(view.items.find(item => item.id === 'skill:' + name).problem, 'skill-entry-missing');
  });

for (const [label, skillSelection, expectedProblem] of [
  ['未选任何成员', { revision, main: false, other: [] }, 'skill-selection-invalid'],
  ['其他组包含主组成员', { revision, main: true, other: ['tdd'] }, 'skill-selection-invalid'],
  ['未知成员', { revision, main: false, other: ['no-such-skill'] }, 'skill-selection-invalid'],
  ['重复成员', { revision, main: true, other: ['setup-pre-commit', 'setup-pre-commit'] }, 'skill-selection-invalid'],
  ['通配符', { revision, main: true, other: ['*'] }, 'skill-selection-invalid'],
  ['主组标记类型错误', { revision, main: 1, other: [] }, 'skill-selection-invalid'],
  ['空值', null, 'skill-selection-invalid'],
  ['来源版本过期', { revision: 'f'.repeat(40), main: true, other: [] }, 'skill-list-changed'],
]) {
  test('Matt 拒绝无效选择且不创建目录 · ' + label, async testContext => {
    const scenario = await createSkillsScenario(testContext);
    const plan = await scenario.ccw.plan({
      task: 'install',
      selected: [{ id: 'skill-set:mattpocock', skillSelection }],
    });
    assert.equal(plan.items[0].problem, expectedProblem);
    assert.equal((await scenario.ccw.apply(plan.id)).state, 'failed');
    assert.ok(!scenario.state.requests.some(request => request.selected));
    assert.equal(await exists(path.join(scenario.claudeRoot, 'skills')), false);
  });
}

test('SSRE2 缺少任一成员不得清旧，新增的第三项不自动安装', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const id = 'skill-set:ssre2';
  await scenario.apply([id]);
  const root = path.join(scenario.claudeRoot, 'skills');
  const before = await scenario.machine.treeStamp(root);
  const records = await scenario.read(scenario.records);
  for (const name of ['ssre2-review', 'ssre2-design']) {
    scenario.state.names.ssre2 = [name, 'new-skill'];
    const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id }] });
    assert.equal(plan.items[0].problem, 'skill-required-missing');
    assert.ok(describePlan(plan).includes(name === 'ssre2-design' ? 'ssre2-review' : 'ssre2-design'));
    assert.deepEqual(plan.items[0].changes, []);
    assert.equal((await scenario.ccw.apply(plan.id)).state, 'failed');
    assert.equal(await scenario.machine.treeStamp(root), before);
    assert.deepEqual(await scenario.read(scenario.records), records);
  }
  scenario.state.names.ssre2 = ['ssre2-review', 'ssre2-design', 'new-skill'];
  scenario.state.generation = 'second';
  await scenario.write(path.join(root, 'manual/SKILL.md'), 'handwritten');
  await scenario.write(path.join(root, 'officecli/SKILL.md'), 'version-matched OfficeCLI');
  await scenario.apply([id]);
  assert.equal(await exists(path.join(root, 'new-skill')), false);
  assert.equal(await fs.readFile(path.join(root, 'manual/SKILL.md'), 'utf8'), 'handwritten');
  assert.equal(await fs.readFile(path.join(root, 'officecli/SKILL.md'), 'utf8'), 'version-matched OfficeCLI');
  for (const member of ['ssre2-review', 'ssre2-design'])
    assert.match(await fs.readFile(path.join(root, member, 'SKILL.md'), 'utf8'), /second/);
});

test('套件状态与计划使用相同的登记归属，同名来源冲突仍可单项移出', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.names.mattpocock.push('ssre2-review');
  const collision = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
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
  assert.match(describeInspection(empty), /Matt Pocock\/Skills\s*：未安装/);
  await scenario.apply(['skill-set:mattpocock']);
  const installed = await scenario.ccw.inspect();
  assert.doesNotMatch(describeInspection(installed), /Matt Pocock\/Skills\s*：/);
  assert.equal(installed.items.find(item => item.id === 'skill-set:mattpocock').canUninstall, true);
  await fs.rm(path.join(scenario.claudeRoot, 'skills'), { recursive: true });
  const removed = await scenario.ccw.inspect();
  const suite = removed.items.find(item => item.id === 'skill-set:mattpocock');
  assert.equal(suite.canUninstall, false);
  assert.deepEqual(suite.facts, [{ code: 'not-installed' }]);
  assert.match(describeInspection(removed), /Matt Pocock\/Skills\s*：未安装/);
});

for (const damage of ['missing', 'empty', 'unreadable'])
  test(`技能状态检查入口文件并隔离单项错误：${damage}`, async testContext => {
    const scenario = await createSkillsScenario(testContext);
    await scenario.apply(['skill-set:mattpocock', 'skill-set:ssre2']);
    const file = path.join(scenario.claudeRoot, 'skills/tdd/SKILL.md');
    if (damage === 'missing') await fs.unlink(file);
    if (damage === 'empty') await scenario.write(file, '  \n');
    const machine = {
      ...scenario.machine,
      read: async target => {
        if (target === file && damage === 'unreadable') throw Object.assign(new Error('fixture'), { code: 'EACCES' });
        return scenario.machine.read(target);
      },
    };
    const view = await createCcw({
      machine,
      home: scenario.home,
      claudeRoot: scenario.claudeRoot,
      cclineRoot: scenario.cclineRoot,
      platform: process.platform,
    }).inspect();
    const broken = view.items.find(item => item.id === 'skill:tdd');
    assert.equal(broken.problem, damage === 'unreadable' ? 'EACCES' : 'skill-entry-missing');
    assert.ok(!broken.facts.some(fact => fact.code === 'entry-exists'));
    assert.ok(
      view.items.find(item => item.id === 'skill:code-review').facts.some(fact => fact.code === 'entry-exists'),
    );
    assert.equal(view.items.find(item => item.id === 'skill-set:ssre2').problem, undefined);
    assert.equal(view.items.find(item => item.id === 'skill-set:mattpocock').problem, broken.problem);
    assert.match(describeInspection(view), /Matt Pocock\/Skills\s*：/);
  });

test('Matt 全量安装切换到主组时只替换当期主组，保留旧的 Other 和来源记录', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.names.mattpocock.push('handoff', 'loop-me');
  await scenario.apply(['skill-set:mattpocock']);
  const root = path.join(scenario.claudeRoot, 'skills');
  const extra = path.join(root, 'loop-me');
  const previous = (await scenario.read(scenario.records))[extra];
  await scenario.write(path.join(extra, 'SKILL.md'), 'my local copy');
  scenario.state.names.mattpocock = ['tdd', 'handoff', 'wayfinder'];
  scenario.state.mattOther.push('loop-me', 'code-review');
  scenario.state.generation = 'second';
  assert.equal((await scenario.apply(['skill-set:mattpocock'])).state, 'done');
  assert.match(await fs.readFile(path.join(root, 'handoff/SKILL.md'), 'utf8'), /second/);
  assert.ok(await exists(path.join(root, 'wayfinder/SKILL.md')));
  assert.match(await fs.readFile(path.join(root, 'code-review/SKILL.md'), 'utf8'), /first/);
  assert.equal(await fs.readFile(path.join(extra, 'SKILL.md'), 'utf8'), 'my local copy');
  assert.deepEqual((await scenario.read(scenario.records))[extra], previous);
  assert.equal(await exists(path.join(root, 'setup-pre-commit')), false);
});

test('Matt 主组无法识别时保留已有技能，停止安装', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  const root = path.join(scenario.claudeRoot, 'skills');
  const before = await scenario.machine.treeStamp(root);
  scenario.state.names.mattpocock = [];
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  assert.equal(plan.items[0].problem, 'skill-group-missing');
  await scenario.ccw.apply(plan.id);
  assert.equal(await scenario.machine.treeStamp(root), before);
});

test('来源读取失败时，旧技能不先清空', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  const before = await scenario.machine.treeStamp(path.join(scenario.claudeRoot, 'skills'));
  scenario.state.failSource = true;
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  assert.equal(plan.items[0].problem, 'skill-source-unavailable');
  assert.equal(await scenario.machine.treeStamp(path.join(scenario.claudeRoot, 'skills')), before);
});

for (const owned of [false, true])
  test(`保护${owned ? '修改过的 CCW' : '同名手写'}技能`, async testContext => {
    const scenario = await createSkillsScenario(testContext);
    if (owned) await scenario.apply(['skill-set:mattpocock']);
    const file = path.join(scenario.claudeRoot, 'skills/tdd/SKILL.md');
    await scenario.write(file, 'user content');
    const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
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
  const workspace = await createTestEnvironment(testContext);
  const directory = path.join(workspace.claudeRoot, 'skills/ssre2-design');
  const sources = path.join(workspace.home, '.ccw/sources.json');
  const fixture = createSkillSourceFixture();
  const base = workspace.machine({ execute: async () => ok(revision), skillSource: fixture.skillSource });
  const ccw = workspace.ccw(base);
  const plan = await ccw.plan({ task: 'install', selected: [{ id: 'skill-set:ssre2' }] });
  assert.equal(plan.items[0].problem, null);
  const foreign = { repository: 'https://example.test/foreign', revision: 'foreign', stamp: 'foreign' };
  await workspace.json(sources, { [directory]: foreign });
  const result = await ccw.apply(plan.id);
  assert.equal(result.state, 'failed');
  assert.equal(
    fixture.state.requests.some(request => request.selected),
    false,
  );
  assert.equal(await base.treeStamp(directory), null);
  assert.deepEqual((await workspace.read(sources))[directory], foreign);
});

test('预览后来源记录或目录改变，执行前拒绝清理', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  const file = path.join(scenario.claudeRoot, 'skills/tdd/SKILL.md');
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  await scenario.write(file, 'changed after preview');
  const beforeCalls = scenario.state.requests.length;
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'failed');
  assert.equal(await fs.readFile(file, 'utf8'), 'changed after preview');
  assert.equal(
    scenario.state.requests.slice(beforeCalls).some(request => request.selected),
    false,
  );
});

test('套件与成员选择重叠时跳过成员，独立设置仍执行', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  const plan = await scenario.ccw.plan({
    task: 'install',
    selected: [{ id: 'skill-set:mattpocock' }, { id: 'skill:tdd' }, { id: 'settings', fields: { language: '中文' } }],
  });
  assert.equal(plan.items.find(item => item.id === 'skill:tdd').problem, 'overlapping-selection');
  const result = await scenario.ccw.apply(plan.id);
  assert.equal(result.items.find(item => item.id === 'settings').state, 'done');
});

test('SSRE2 未声明的同名成员不会抢占 Matt 的目录', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.names.ssre2.push('tdd');
  const result = await scenario.apply(['skill-set:ssre2', 'skill-set:mattpocock']);
  assert.equal(result.state, 'done');
  const db = await scenario.read(scenario.records);
  assert.equal(db[path.join(scenario.claudeRoot, 'skills/tdd')].repository, 'https://github.com/mattpocock/skills');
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
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  assert.equal(plan.items[0].problem, 'source-metadata-unavailable');
  assert.equal(
    scenario.state.requests.some(request => request.selected),
    false,
  );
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
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  assert.equal(plan.items[0].problem, 'skill-name-conflict');
  assert.equal(await scenario.machine.treeStamp(path.join(scenario.claudeRoot, 'skills')), before);
});

test('Skills 根目录是共享链接时不写入', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const shared = path.join(scenario.home, 'shared-skills');
  await scenario.write(path.join(shared, 'keep'), 'external');
  await fs.mkdir(scenario.claudeRoot, { recursive: true });
  await fs.symlink(shared, path.join(scenario.claudeRoot, 'skills'), process.platform === 'win32' ? 'junction' : 'dir');
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  assert.equal(plan.items[0].problem, 'linked-parent');
  assert.equal(
    scenario.state.requests.some(request => request.selected),
    false,
  );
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
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  assert.equal(plan.items[0].problem, 'local-edits-preserved');
  await scenario.ccw.apply(plan.id);
  assert.equal(await fs.realpath(directory), await fs.realpath(shared));
  assert.ok(!scenario.state.requests.some(request => request.selected));
});

test('同批 AMIRC 和两套远程技能可反复安装，互不污染来源记录', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const selected = ['skill:amirc-research', 'skill-set:mattpocock', 'skill-set:ssre2'];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await scenario.apply(selected);
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.ok(result.items.every(item => item.state === 'done'));
  }
});

test('准备后当前技能对应的官方锁来源改变时仍拒绝重装', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  const lockFile = path.join(scenario.home, '.ccw/skills/.skill-lock.json');
  const lock = { skills: { tdd: { sourceType: 'github', source: 'different/owner' } } };
  await scenario.json(lockFile, lock);
  const result = await scenario.ccw.apply(plan.id);
  assert.equal(result.state, 'failed');
  assert.ok(result.items[0].effects.some(effect => effect.code === 'target-changed'));
});
