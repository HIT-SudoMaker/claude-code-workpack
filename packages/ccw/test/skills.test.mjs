import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createTestEnvironment, exists, ok, revision } from './test-environment.mjs';
import { createSkillsCliFixture } from './skills-cli-fixture.mjs';
import { describeInspection, describePlan } from '../dist/render.js';
import { createCcw } from '../dist/ccw.js';
import { readSkillSources } from '../dist/skill-files.js';

test('读取技能来源时保留取消原因', async () => {
  await assert.rejects(
    readSkillSources({
      storage: 'unused',
      machine: {
        read: async () => {
          throw new Error('cancelled');
        },
      },
    }),
    { message: 'cancelled' },
  );
});

async function createSkillsScenario(testContext) {
  const workspace = await createTestEnvironment(testContext);
  const cli = createSkillsCliFixture(workspace);
  const machine = workspace.machine({
    npm: (args, options) =>
      args[0] === 'exec' || args[0] === 'config' || args[1] === 'skills@latest' ? cli.npm(args, options) : ok('{}'),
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
  return { ...workspace, ...cli, machine, ccw, apply, records: path.join(workspace.home, '.ccw/sources.json') };
}

test('同批 Skills 共用 latest 解析结果，预览后版本冻结，新计划自动跟进', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const selected = ['skill-set:mattpocock', 'skill-set:ssre2'];
  await scenario.apply(selected);
  scenario.calls.length = 0;
  scenario.state.cliVersion = '2.0.0';
  const plan = await scenario.ccw.plan({ task: 'install', selected: selected.map(id => ({ id })) });
  scenario.state.cliVersion = '2.1.0';
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'done');
  assert.equal(scenario.calls.filter(call => call.args[1] === 'skills@latest').length, 1);
  const commands = scenario.calls.filter(call => call.args[0] === 'exec');
  assert.ok(commands.some(call => call.args.includes('remove')));
  assert.ok(commands.some(call => call.args.includes('--copy')));
  assert.ok(commands.some(call => call.args.includes('--list')));
  assert.ok(commands.every(call => call.args[2] === '--package=skills@2.0.0'));
  scenario.calls.length = 0;
  await scenario.apply(selected);
  assert.ok(scenario.calls.some(call => call.args[2] === '--package=skills@2.1.0'));
});

test('latest 未能解析时保留已有安装，下次计划可重试', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  const root = path.join(scenario.claudeRoot, 'skills');
  const before = await scenario.machine.treeStamp(root);
  scenario.state.cliVersion = 'latest';
  scenario.calls.length = 0;
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  assert.equal(plan.items[0].problem, 'source-version-unavailable');
  await scenario.ccw.apply(plan.id);
  assert.equal(await scenario.machine.treeStamp(root), before);
  assert.ok(!scenario.calls.some(call => call.args[0] === 'exec'));
  scenario.state.cliVersion = '1.9.1';
  assert.equal((await scenario.apply(['skill-set:mattpocock'])).state, 'done');
});

test('Matt 套件按官方主组选名安装，不写入 Other，保留资源文件', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  assert.equal((await scenario.apply(['skill-set:mattpocock'])).state, 'done');
  assert.deepEqual((await fs.readdir(path.join(scenario.claudeRoot, 'skills'))).sort(), ['code-review', 'tdd']);
  assert.deepEqual(
    await fs.readFile(path.join(scenario.claudeRoot, 'skills/tdd/assets/icon.bin')),
    Buffer.from([0, 128, 255]),
  );
  const add = scenario.calls.find(call => call.kind === 'npm' && call.args.includes('--copy'));
  assert.deepEqual(add.args.slice(add.args.indexOf('--skill') + 1, add.args.indexOf('--agent')), [
    'tdd',
    'code-review',
  ]);
  assert.equal(add.args[6], `https://github.com/mattpocock/skills/tree/${revision}`);
  assert.equal(
    (await scenario.read(scenario.records))[path.join(scenario.claudeRoot, 'skills/tdd')].revision,
    revision,
  );
  assert.equal((await scenario.ccw.inspect()).items.find(item => item.id === 'skill:tdd').canUninstall, true);
});

test('单个远程成员使用套件来源范围，只安装所选成员', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  assert.equal((await scenario.apply(['skill:ssre2-review'])).state, 'done');
  const expectedSource = `https://github.com/HIT-SudoMaker/ssre2-skills/tree/${revision}/.agents/skills`;
  const commands = scenario.calls.filter(call => call.kind === 'npm' && call.args[0] === 'exec');
  assert.equal(commands.find(call => call.args.includes('--list')).args[6], expectedSource);
  const add = commands.find(call => call.args.includes('--copy'));
  assert.equal(add.args[6], expectedSource);
  assert.deepEqual(add.args.slice(add.args.indexOf('--skill') + 1, add.args.indexOf('--agent')), ['ssre2-review']);
  assert.deepEqual(await fs.readdir(path.join(scenario.claudeRoot, 'skills')), ['ssre2-review']);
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
  assert.equal(plan.items[0].problem, 'integration-source-conflict');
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

test('全套更新 SSRE2 时清除旧成员和旧文件，保留手写、其他来源及 OfficeCLI', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock', 'skill-set:ssre2']);
  const root = path.join(scenario.claudeRoot, 'skills');
  await scenario.write(path.join(root, 'manual/SKILL.md'), 'handwritten');
  await scenario.write(path.join(root, 'officecli/SKILL.md'), 'version-matched OfficeCLI');
  const before = await scenario.machine.treeStamp(path.join(root, 'tdd'));
  scenario.state.names.ssre2 = ['ssre2-design', 'new-skill'];
  scenario.state.generation = 'second';
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:ssre2' }] });
  for (const details of [false, true]) {
    const preview = describePlan(plan, details);
    assert.match(preview, /替换[^\n]*ssre2-design/);
    assert.match(preview, /移除[^\n]*ssre2-review/);
    assert.match(preview, /安装[^\n]*new-skill/);
  }
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'done');
  assert.equal(await exists(path.join(root, 'ssre2-review')), false);
  assert.match(await fs.readFile(path.join(root, 'ssre2-design/SKILL.md'), 'utf8'), /second/);
  assert.equal(await fs.readFile(path.join(root, 'manual/SKILL.md'), 'utf8'), 'handwritten');
  assert.equal(await fs.readFile(path.join(root, 'officecli/SKILL.md'), 'utf8'), 'version-matched OfficeCLI');
  assert.equal(await scenario.machine.treeStamp(path.join(root, 'tdd')), before);
  const records = await scenario.read(scenario.records);
  assert.equal(records[path.join(root, 'ssre2-review')], undefined);
  assert.ok(records[path.join(root, 'new-skill')]);
  assert.equal(await exists(path.join(scenario.home, '.ccw/replaced')), false);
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
  assert.equal(plan.items[0].problem, 'skill-payload-missing');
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

test('CLI 部分失败：报告并记录已完成成员，下次可重新安装', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.failAfter = 1;
  const result = await scenario.apply(['skill-set:mattpocock']);
  assert.equal(result.state, 'partial');
  assert.ok((await scenario.read(scenario.records))[path.join(scenario.claudeRoot, 'skills/tdd')]);
  assert.equal(await exists(path.join(scenario.claudeRoot, 'skills/code-review')), false);
  scenario.state.failAfter = Infinity;
  assert.equal((await scenario.apply(['skill-set:mattpocock'])).state, 'done');
});

test('安装回执缺失但已写入本次来源锁：核验内容并允许重新计划', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.afterLock = () => {
    throw new Error('receipt-lost');
  };
  const result = await scenario.apply(['skill-set:ssre2']);
  assert.equal(result.items[0].state, 'partial');
  assert.equal(result.items[0].effects.filter(effect => effect.code === 'skill-installed').length, 2);
  assert.equal(Object.keys(await scenario.read(scenario.records)).length, 2);
  scenario.state.afterLock = undefined;
  assert.equal((await scenario.apply(['skill-set:ssre2'])).state, 'done');
});

test('安装回执和新来源锁都缺失：显示已保留的技能，禁止未经确认的自动替换', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.afterWrite = () => {
    throw new Error('receipt-lost');
  };
  const result = await scenario.apply(['skill-set:ssre2']);
  assert.equal(result.items[0].state, 'partial');
  assert.ok(result.items[0].effects.some(effect => effect.state === 'kept' && effect.code === 'preserved-at'));
  assert.ok(result.items[0].effects.some(effect => effect.code === 'skill-source-unconfirmed'));
  assert.equal(await exists(scenario.records), false);
  await scenario.apply(['skill:ssre2-design'], 'uninstall');
  scenario.state.afterWrite = undefined;
  assert.equal((await scenario.apply(['skill-set:ssre2'])).state, 'done');
});

test('第二阶段目标核验失败时不派发安装', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  let removed = false;
  scenario.state.afterRemove = () => {
    removed = true;
  };
  const root = path.join(scenario.claudeRoot, 'skills');
  const ccw = createCcw({
    home: scenario.home,
    claudeRoot: scenario.claudeRoot,
    cclineRoot: scenario.cclineRoot,
    platform: process.platform,
    machine: {
      ...scenario.machine,
      async realpath(directory) {
        if (removed && directory === root) throw new Error('target-changed');
        return scenario.machine.realpath(directory);
      },
    },
  });
  const plan = await ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  assert.equal(plan.items[0].problem, null);
  scenario.calls.length = 0;
  const result = await ccw.apply(plan.id);
  assert.ok(result.items[0].effects.some(effect => effect.code === 'target-changed'));
  assert.equal(
    scenario.calls.some(call => call.args.includes('--copy')),
    false,
  );
});

test('CLI 移除一部分后失败，保留真实结果并能继续重装', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  scenario.state.removeAfter = 1;
  const result = await scenario.apply(['skill-set:mattpocock']);
  assert.equal(result.state, 'partial');
  const effects = result.items[0].effects;
  assert.ok(effects.some(effect => effect.state === 'failed' && effect.code === 'skill-remove-failed'));
  const removed = effects.filter(effect => effect.code === 'skill-removed');
  assert.equal(removed.length, 1);
  const records = await scenario.read(scenario.records);
  assert.equal(records[path.join(scenario.claudeRoot, 'skills', removed[0].detail)], undefined);
  assert.equal(Object.keys(records).length, 1);
  scenario.state.removeAfter = Infinity;
  assert.equal((await scenario.apply(['skill-set:mattpocock'])).state, 'done');
  assert.equal(Object.keys(await scenario.read(scenario.records)).length, 2);
});

for (const didWrite of [false, true])
  test(
    didWrite ? '写入技能后取消：保留已出现的目录，来源待确认' : '写入技能前取消：仅报告已停止',
    async testContext => {
      const scenario = await createSkillsScenario(testContext);
      const abort = new AbortController();
      scenario.state[didWrite ? 'afterWrite' : 'beforeWrite'] = () => abort.abort();
      const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
      assert.equal(plan.items[0].problem, null);
      const result = await scenario.ccw.apply(plan.id, abort.signal);
      const directory = path.join(scenario.claudeRoot, 'skills/tdd');
      assert.equal(await exists(path.join(directory, 'SKILL.md')), didWrite);
      assert.equal(await exists(path.join(scenario.claudeRoot, 'skills/code-review')), false);
      assert.equal(await exists(scenario.records), false);
      assert.equal(result.state, 'cancelled');
      assert.equal(result.items[0].state, didWrite ? 'partial' : 'cancelled');
      assert.deepEqual(result.items[0].effects, [
        ...(didWrite ? [{ state: 'kept', code: 'preserved-at', detail: directory }] : []),
        { state: 'skipped', code: 'cancelled' },
      ]);
    },
  );

test('CLI 异常退出且没有输出：报告 CLI 安装失败，不改写为原因未知', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.crash = true;
  const result = await scenario.apply(['skill-set:mattpocock']);
  assert.equal(result.state, 'failed');
  const codes = result.items[0].effects.map(effect => effect.code);
  assert.ok(codes.includes('skill-command-failed'), JSON.stringify(result));
  assert.ok(!codes.includes('operation-failed'), JSON.stringify(result));
  assert.equal(await exists(path.join(scenario.claudeRoot, 'skills/tdd')), false);
});

test('预览后来源记录或目录改变，执行前拒绝清理', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.apply(['skill-set:mattpocock']);
  const file = path.join(scenario.claudeRoot, 'skills/tdd/SKILL.md');
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  await scenario.write(file, 'changed after preview');
  const beforeCalls = scenario.calls.length;
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'failed');
  assert.equal(await fs.readFile(file, 'utf8'), 'changed after preview');
  assert.equal(
    scenario.calls.slice(beforeCalls).some(call => call.args.includes('--copy')),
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

test('独立套件声明同一个目标时在预览中拒绝两项', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  scenario.state.names.ssre2.push('tdd');
  const selected = ['skill-set:ssre2', 'skill-set:mattpocock'].map(id => ({ id }));
  const plan = await scenario.ccw.plan({ task: 'install', selected });
  assert.deepEqual(
    plan.items.map(item => item.problem),
    ['overlapping-selection', 'overlapping-selection'],
  );
  await scenario.ccw.apply(plan.id);
  assert.equal(await exists(path.join(scenario.claudeRoot, 'skills')), false);
});

test('来源元数据不可读时不删除任何技能', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  await scenario.write(scenario.records, '{broken');
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  assert.equal(plan.items[0].problem, 'source-metadata-unavailable');
  assert.equal(
    scenario.calls.some(call => call.args.includes('--copy')),
    false,
  );
});

test('随包 AMIRC 也委托 Skills CLI；卸载仅移出该入口', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  assert.equal((await scenario.apply(['skill:amirc-research'])).state, 'done');
  const result = await scenario.apply(['skill:amirc-research'], 'uninstall');
  assert.equal(result.state, 'done');
  assert.equal(await exists(path.join(scenario.claudeRoot, 'skills/amirc-research')), false);
});

test('显示名包含空格时使用 CLI 的目录名，别名碰撞在清理前拒绝', async testContext => {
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

test('Skills 根目录是共享链接时不交给 CLI 写入', async testContext => {
  const scenario = await createSkillsScenario(testContext);
  const shared = path.join(scenario.home, 'shared-skills');
  await scenario.write(path.join(shared, 'keep'), 'external');
  await fs.mkdir(scenario.claudeRoot, { recursive: true });
  await fs.symlink(shared, path.join(scenario.claudeRoot, 'skills'), process.platform === 'win32' ? 'junction' : 'dir');
  const plan = await scenario.ccw.plan({ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] });
  assert.equal(plan.items[0].problem, 'linked-parent');
  assert.equal(
    scenario.calls.some(call => call.args.includes('--copy')),
    false,
  );
  assert.equal(await fs.readFile(path.join(shared, 'keep'), 'utf8'), 'external');
});

test('官方来源的已有共享链接可用 CLI 卸载重装，不修改共享目标', async testContext => {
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
  assert.ok(scenario.calls.some(call => call.kind === 'npm' && call.args.includes('remove')));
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
  assert.ok(!scenario.calls.some(call => call.args.includes('remove') || call.args.includes('--copy')));
});

test('同批 AMIRC 先写共享锁后，两套远程 Skills 仍正常安装和更新', async testContext => {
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
  const lock = await scenario.read(lockFile);
  lock.skills.tdd.source = 'different/owner';
  await scenario.json(lockFile, lock);
  const result = await scenario.ccw.apply(plan.id);
  assert.equal(result.state, 'failed');
  assert.ok(result.items[0].effects.some(effect => effect.code === 'target-changed'));
});
