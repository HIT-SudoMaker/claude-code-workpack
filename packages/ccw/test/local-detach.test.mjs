import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { assertReadyPlan, createTestEnvironment, exists, ok } from './test-environment.mjs';
import { runMenu } from './terminal-session.mjs';
import { createCommandsDomain } from '../dist/local-entries.js';

/** 准备隔离的移除计划和链接入口 */
async function createDetachScenario(testContext) {
  const workspace = await createTestEnvironment(testContext, { layout: 'root' });
  const open = () => workspace.ccw(workspace.machine({ npm: async () => ok('{}') }));
  const ccw = open();
  const plan = (...ids) => ccw.plan({ task: 'uninstall', selected: ids.map(id => ({ id })) });
  const link = async (target, entry) => {
    await fs.mkdir(path.dirname(entry), { recursive: true });
    await fs.symlink(target, entry, process.platform === 'win32' ? 'junction' : 'dir');
  };
  return { ...workspace, ccw, open, plan, link };
}

async function previewCommandRemoval(testContext) {
  const workspace = await createTestEnvironment(testContext);
  const command = path.join(workspace.claudeRoot, 'commands/demo.md');
  await workspace.write(command, 'original');
  const machine = workspace.machine({ npm: async () => ok('{}') });
  const ccw = workspace.ccw(machine);
  const plan = await ccw.plan({ task: 'uninstall', selected: [{ id: 'command:demo.md' }] });
  assertReadyPlan(plan, ['command:demo.md']);
  const receipt = plan.items[0].changes.find(change => change.code === 'restore-record').detail;
  return { ccw, machine, command, receipt, plan };
}

test('重启后可从检查页恢复技能与嵌套命令，恢复前复核保留内容并且不覆盖已有入口', async testContext => {
  const workspace = await createDetachScenario(testContext);
  const skill = path.join(workspace.claudeRoot, 'skills/local');
  const command = path.join(workspace.claudeRoot, 'commands/team/example.md');
  await workspace.write(path.join(skill, 'SKILL.md'), 'original');
  await workspace.write(command, 'command');
  const remove = await workspace.plan('skill:local', 'command:team/example.md');
  const result = await workspace.ccw.apply(remove.id);
  assert.equal(result.state, 'done');
  const backup = result.items[0].effects.find(effect => effect.code === 'entry-disabled').detail;
  const reopened = workspace.open();
  const find = async () => (await reopened.inspect()).items.filter(item => item.canRestore);
  const selected = (await find()).map(({ id }) => ({ id }));
  assert.equal(selected.length, 2);
  const request = { task: 'restore', selected };
  const stale = await reopened.plan(request);
  await workspace.write(command, 'new');
  await workspace.write(path.join(backup, 'SKILL.md'), 'changed');
  assert.equal((await reopened.apply(stale.id)).state, 'failed');
  assert.equal(await fs.readFile(command, 'utf8'), 'new');
  assert.equal(await exists(skill), false);
  assert.ok((await reopened.plan(request)).items.every(item => item.problem));
  await fs.unlink(command);
  await workspace.write(path.join(backup, 'SKILL.md'), 'original');
  const { screens } = await runMenu(
    reopened,
    '检查状态',
    [
      (page, change) => {
        assert.equal(page.rows.length, 2);
        change({ kind: 'all' });
        return 'submit';
      },
    ],
    {
      choose(title, choices, focus) {
        if (title.startsWith('检查状态')) return choices.indexOf('恢复已移出项目');
        return title.startsWith('变更预览') ? 0 : focus;
      },
    },
  );
  assert.deepEqual(screens[1].choices, ['确认恢复', '返回修改']);
  assert.match(screens[1].title, /保留位置/);
  assert.match(screens[1].title, /恢复到/);
  assert.match(screens[1].title, /恢复成功后清除对应的恢复记录/);
  assert.ok(screens[2].title.includes('已恢复入口：' + command));
  assert.equal(await fs.readFile(path.join(skill, 'SKILL.md'), 'utf8'), 'original');
  assert.equal(await fs.readFile(command, 'utf8'), 'command');
  assert.deepEqual(await find(), []);
  await assert.rejects(reopened.plan({ ...request, task: 'install' }), /action-unavailable/);
});

test('入口已移出但恢复记录在复核前丢失，报告保留位置和记录异常', async testContext => {
  const { ccw, machine, command, receipt, plan } = await previewCommandRemoval(testContext);
  const { removeTree } = machine;
  testContext.mock.method(machine, 'removeTree', async (...args) => {
    await removeTree(...args);
    await fs.unlink(receipt);
  });
  const result = await ccw.apply(plan.id);
  const effects = result.items[0].effects;
  const backup = effects.find(effect => effect.code === 'entry-disabled').detail;
  assert.equal(await fs.readFile(backup, 'utf8'), 'original');
  assert.equal(await exists(command), false);
  assert.equal(result.state, 'partial');
  assert.ok(effects.some(effect => effect.code === 'restore-record-lost'));
});

test('恢复后删除记录失败时报告已恢复的入口，检查只提示残留记录', async testContext => {
  const { ccw, machine, command, receipt, plan } = await previewCommandRemoval(testContext);
  assert.equal((await ccw.apply(plan.id)).state, 'done');
  const removeFile = testContext.mock.method(machine, 'removeFile', async () => {
    throw new Error('EACCES');
  });
  const { id } = (await ccw.inspect()).items.find(item => item.canRestore);
  const restore = await ccw.plan({ task: 'restore', selected: [{ id }] });
  const result = await ccw.apply(restore.id);
  assert.equal(await fs.readFile(command, 'utf8'), 'original');
  assert.equal(result.state, 'partial');
  assert.ok(result.items[0].effects.some(effect => effect.code === 'entry-restored'));
  assert.equal(removeFile.mock.callCount(), 1);
  assert.equal(removeFile.mock.calls[0].arguments[0], receipt);
  const retained = await fs.readFile(receipt);
  const after = await ccw.inspect();
  assert.ok(after.problems.some(problem => problem.code === 'restore-record-stale'));
  assert.equal(
    after.items.some(item => item.canRestore),
    false,
  );
  assert.deepEqual(await fs.readFile(receipt), retained);
  assert.equal(removeFile.mock.callCount(), 1);
});

test('恢复记录写入后读不到时，保留原入口', async testContext => {
  const { ccw, machine, command, receipt, plan } = await previewCommandRemoval(testContext);
  testContext.mock.method(machine, 'initialize', async () => true);
  assert.equal((await ccw.apply(plan.id)).state, 'failed');
  assert.equal(await exists(receipt), false);
  assert.equal(await fs.readFile(command, 'utf8'), 'original');
});

test('同一原路径的多个副本可区分，不能同批恢复，不能借恢复记录改写其他目录', async testContext => {
  const workspace = await createDetachScenario(testContext);
  const target = path.join(workspace.claudeRoot, 'commands/review.md');
  for (const content of ['first', 'second']) {
    await workspace.write(target, content);
    const plan = await workspace.plan('command:review.md');
    assert.equal((await workspace.ccw.apply(plan.id)).state, 'done');
  }
  const backups = (await workspace.ccw.inspect()).items.filter(item => item.canRestore);
  assert.equal(backups.length, 2);
  assert.notEqual(backups[0].title, backups[1].title);
  const selected = backups.map(({ id }) => ({ id }));
  const plan = await workspace.ccw.plan({ task: 'restore', selected });
  assert.ok(plan.items.every(item => item.problem === 'overlapping-selection'));
  const request = { task: 'restore', selected: [selected[0]] };
  const single = await workspace.ccw.plan(request);
  const file = single.items[0].changes.find(change => change.code === 'restore-record').detail;
  const record = await workspace.read(file);
  await workspace.json(file, {
    ...record,
    relative: path.join('commands', 'nested') + path.sep + '..' + path.sep + 'review.md',
  });
  assert.equal((await workspace.ccw.apply(single.id)).state, 'failed');
  assert.equal((await workspace.ccw.plan(request)).items[0].problem, 'restore-changed');
  assert.equal(await exists(target), false);
  for (const item of backups) assert.equal(await exists(item.location), true);
});

test('安装页跳过命令与 MCP，检查和移除仍能发现这些入口', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const commands = path.join(workspace.claudeRoot, 'commands');
  await workspace.write(path.join(commands, 'demo.md'), 'demo');
  await workspace.json(workspace.stateFile, { mcpServers: { demo: {} } });
  const base = workspace.machine({ npm: async () => ok('{}') });
  const reads = [];
  const ccw = workspace.ccw({
    ...base,
    entries: directory => {
      reads.push(directory);
      return base.entries(directory);
    },
    read: file => {
      reads.push(file);
      return base.read(file);
    },
  });
  const install = await ccw.inspect(undefined, 'install');
  assert.ok(!install.items.some(item => item.kind === 'command' || item.kind === 'mcp'));
  assert.ok(!reads.includes(commands) && !reads.includes(workspace.stateFile));
  const contents = await ccw.inspect();
  for (const id of ['command:demo.md', 'mcp:demo'])
    assert.ok(contents.items.some(item => item.id === id && item.canUninstall));
});

test('批量移除只在本次预览复用目录，执行前仍核对文件', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const root = path.join(workspace.claudeRoot, 'commands');
  const files = ['a.md', 'b.md'];
  for (const name of files) await workspace.write(path.join(root, name), 'initial');
  const base = workspace.machine();
  let scans = 0;
  const volumeReads = [];
  const ccw = workspace.ccw({
    ...base,
    volumeId: directory => {
      volumeReads.push(directory);
      return base.volumeId(directory);
    },
    entries: directory => {
      if (directory === root) scans++;
      return base.entries(directory);
    },
  });
  const request = { task: 'uninstall', selected: files.map(name => ({ id: 'command:' + name })) };
  const plan = await ccw.plan(request);
  assert.equal(scans, 1);
  assert.deepEqual(volumeReads, [root, path.join(workspace.home, '.ccw/disabled')]);
  await workspace.write(path.join(root, 'a.md'), 'changed');
  const result = await ccw.apply(plan.id);
  assert.equal(result.state, 'partial');
  assert.equal(scans, 1);
  assert.equal(await fs.readFile(path.join(root, 'a.md'), 'utf8'), 'changed');
  assert.equal(await exists(path.join(root, 'b.md')), false);
  scans = 0;
  const next = await ccw.plan(request);
  assert.equal(scans, 1);
  assert.equal(next.items[1].problem, 'no-connection');
});

test('预览后仅改变命令文件名大小写也保留改名后的文件', async testContext => {
  const scenario = await createDetachScenario(testContext);
  const root = path.join(scenario.claudeRoot, 'commands');
  const original = path.join(root, 'change.md');
  const renamed = path.join(root, 'CHANGE.md');
  await scenario.write(original, 'same');
  const plan = await scenario.plan('command:change.md');
  await fs.rename(original, renamed);
  const result = await scenario.ccw.apply(plan.id);
  assert.equal(result.state, 'failed');
  assert.ok(result.items[0].effects.some(effect => effect.code === 'target-changed'));
  assert.equal(await fs.readFile(renamed, 'utf8'), 'same');
});

test('批量移出技能只读取一次来源登记，执行与下次预览重新核对', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const root = path.join(workspace.claudeRoot, 'skills');
  const records = path.join(workspace.home, '.ccw/sources.json');
  const names = ['first', 'second', 'third'];
  for (const name of names) await workspace.write(path.join(root, name, 'SKILL.md'), name);
  const base = workspace.machine();
  let reads = 0;
  const ccw = workspace.ccw({
    ...base,
    read: file => {
      if (file === records) reads++;
      return base.read(file);
    },
  });
  const request = { task: 'uninstall', selected: names.map(name => ({ id: 'skill:' + name })) };
  const plan = await ccw.plan(request);
  assertReadyPlan(
    plan,
    request.selected.map(item => item.id),
  );
  assert.equal(reads, 1);
  const first = path.join(root, 'first');
  await workspace.json(records, { [first]: { repository: 'other' } });
  const result = await ccw.apply(plan.id);
  assert.deepEqual(
    result.items.map(item => item.state),
    ['failed', 'done', 'done'],
  );
  assert.equal(await exists(first), true);
  reads = 0;
  const next = await ccw.plan(request);
  assert.equal(reads, 1);
  assert.deepEqual(
    next.items.map(item => item.problem),
    [null, 'no-connection', 'no-connection'],
  );
});

test('POSIX 命令文件名可以包含反斜杠', async testContext => {
  const workspace = await createTestEnvironment(testContext, { layout: 'root' });
  const root = path.join(workspace.claudeRoot, 'commands');
  const name = 'review\\draft.md';
  const location = path.join(root, name);
  const base = workspace.machine();
  const machine = {
    ...base,
    entries: async directory =>
      directory === root ? [{ name, kind: 'file', sizeBytes: 1n }] : base.entries(directory),
    treeStamp: async file => (file === location ? 'frozen-command' : base.treeStamp(file)),
    volumeId: async () => 1n,
  };
  const domain = createCommandsDomain({
    machine,
    effects: machine,
    home: workspace.home,
    claudeRoot: workspace.claudeRoot,
    cclineRoot: workspace.cclineRoot,
    platform: 'linux',
    settingsFile: workspace.settingsFile,
    stateFile: workspace.stateFile,
    storage: path.join(workspace.home, '.ccw'),
  });
  const prepared = await domain.prepare({ id: 'command:' + name, action: 'detach' });
  assert.ok(prepared.changes.some(change => change.code === 'entry-disable' && change.detail === location));
});

test('解除实际入口：手写技能、未知来源、目录链接、嵌套命令与失效链接', async testContext => {
  const scenario = await createDetachScenario(testContext);
  const skills = path.join(scenario.claudeRoot, 'skills');
  const commands = path.join(scenario.claudeRoot, 'commands');
  const shared = path.join(scenario.root, 'shared');
  await scenario.write(path.join(shared, 'SKILL.md'), 'shared content');
  await scenario.write(path.join(skills, '我的 Skill/SKILL.md'), 'my edits');
  await scenario.write(path.join(skills, 'notes/readme'), 'ordinary directory');
  await scenario.link(shared, path.join(skills, 'linked'));
  await scenario.write(path.join(commands, 'team/review.md'), 'review');
  await scenario.write(path.join(commands, 'team/keep.txt'), 'keep');
  await scenario.link(shared, path.join(commands, 'aliases'));
  await scenario.link(path.join(scenario.root, 'missing'), path.join(skills, 'broken'));
  const records = path.join(scenario.home, '.ccw/sources.json');
  const foreign = { repository: 'local:other', stamp: 'prior-content' };
  await scenario.json(records, { [path.join(skills, '我的 Skill')]: foreign, elsewhere: foreign });
  const wanted = ['skill:我的 Skill', 'skill:linked', 'skill:broken', 'command:team/review.md', 'command:aliases'];
  const view = await scenario.ccw.inspect();
  for (const id of wanted) {
    const entry = view.items.find(item => item.id === id);
    assert.equal(entry?.canUninstall, true, id);
    assert.ok(!entry.canInstall, id);
  }
  assert.ok(
    !view.items.some(item => ['skill:notes', 'command:team/keep.txt', 'command:aliases/SKILL.md'].includes(item.id)),
  );
  const invalid = [
    'skill:notes',
    'skill:../shared',
    'command:aliases/SKILL.md',
    'command:../../shared/SKILL.md',
    'command:team/keep.txt',
  ];
  const forged = await scenario.plan(...invalid);
  assert.deepEqual(
    forged.items.map(item => item.id),
    invalid,
  );
  assert.ok(forged.items.every(item => item.problem));
  scenario.calls.length = 0;
  const plan = await scenario.plan(...wanted);
  assertReadyPlan(plan, wanted);
  const result = await scenario.ccw.apply(plan.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  for (const item of result.items) {
    const backup = item.effects.find(effect => effect.code === 'entry-disabled').detail;
    assert.equal(path.dirname(path.dirname(backup)), path.join(scenario.home, '.ccw/disabled'));
    if (['skill:linked', 'skill:broken', 'command:aliases'].includes(item.id))
      assert.ok((await fs.lstat(backup)).isSymbolicLink());
    if (item.id === 'skill:我的 Skill')
      assert.equal(await fs.readFile(path.join(backup, 'SKILL.md'), 'utf8'), 'my edits');
    if (item.id === 'command:team/review.md') assert.equal(await fs.readFile(backup, 'utf8'), 'review');
  }
  assert.deepEqual(await fs.readdir(skills), ['notes']);
  assert.deepEqual(await fs.readdir(path.join(commands, 'team')), ['keep.txt']);
  assert.equal(await fs.readFile(path.join(shared, 'SKILL.md'), 'utf8'), 'shared content');
  assert.deepEqual(await scenario.read(records), { elsewhere: foreign });
  assert.ok(scenario.calls.every(call => call.kind !== 'npm' && call.kind !== 'execute'));
});

test('解除用户 MCP 和第三方插件保留项目声明、未选注册和插件文件', async testContext => {
  const scenario = await createDetachScenario(testContext);
  const project = { mcpServers: { external: { command: 'project' } } };
  const registration = { command: 'server', env: { token: 'private-value' } };
  const keep = { command: 'keep' };
  await scenario.json(scenario.stateFile, { projects: { project }, mcpServers: { external: registration, keep } });
  await scenario.json(scenario.settingsFile, {
    enabledPlugins: { 'declared@other': true, 'off@other': false },
    other: 1,
  });
  const files = path.join(scenario.claudeRoot, 'plugins/cache/local');
  await scenario.write(path.join(files, 'data'), 'keep');
  const metadata = path.join(scenario.claudeRoot, 'plugins/installed_plugins.json');
  const plugins = {
    'implicit@other': [{ scope: 'user', installPath: files }],
    'project@other': [{ scope: 'project', installPath: files }],
  };
  await scenario.json(metadata, { plugins });
  const view = await scenario.ccw.inspect();
  for (const id of ['mcp:external', 'plugin:declared@other', 'plugin:implicit@other']) {
    const item = view.items.find(item => item.id === id);
    assert.equal(item?.canUninstall, true);
    assert.ok(!item.canInstall);
  }
  assert.ok(!view.items.find(item => item.id === 'plugin:off@other').canUninstall);
  assert.ok(!view.items.some(item => item.id === 'plugin:project@other'));
  const plan = await scenario.plan('mcp:external', 'plugin:declared@other', 'plugin:implicit@other');
  assert.ok(!JSON.stringify([view, plan]).includes('private-value'));
  const result = await scenario.ccw.apply(plan.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.deepEqual(await scenario.read(scenario.stateFile), { projects: { project }, mcpServers: { keep } });
  assert.deepEqual(await scenario.read(scenario.settingsFile), {
    enabledPlugins: { 'declared@other': false, 'off@other': false, 'implicit@other': false },
    other: 1,
  });
  assert.deepEqual(await scenario.read(metadata), { plugins });
  assert.equal(await fs.readFile(path.join(files, 'data'), 'utf8'), 'keep');
});

test('预览后命令或 MCP 被编辑、插件安装改为项目级时拒绝旧计划', async testContext => {
  const scenario = await createDetachScenario(testContext);
  const file = path.join(scenario.claudeRoot, 'commands/task.md');
  const metadata = path.join(scenario.claudeRoot, 'plugins/installed_plugins.json');
  await scenario.write(file, 'before');
  await scenario.json(scenario.stateFile, { mcpServers: { server: { command: 'before' } } });
  await scenario.json(metadata, { plugins: { 'one@local': [{ scope: 'user', installPath: scenario.root }] } });
  const ids = ['command:task.md', 'mcp:server', 'plugin:one@local'];
  const plan = await scenario.plan(...ids);
  assertReadyPlan(plan, ids);
  await scenario.write(file, 'after');
  await scenario.json(scenario.stateFile, { mcpServers: { server: { command: 'after' } } });
  await scenario.json(metadata, { plugins: { 'one@local': [{ scope: 'project', installPath: scenario.root }] } });
  const result = await scenario.ccw.apply(plan.id);
  assert.deepEqual(
    result.items.map(item => item.id),
    ids,
  );
  assert.ok(
    result.items.every(
      item => item.state === 'failed' && item.effects.some(effect => effect.code === 'target-changed'),
    ),
  );
  assert.equal(await fs.readFile(file, 'utf8'), 'after');
  assert.deepEqual((await scenario.read(scenario.stateFile)).mcpServers.server, { command: 'after' });
  assert.equal(await exists(scenario.settingsFile), false);
});

test('来源记录损坏也能移出单个 Skill，保留原登记供修复', async testContext => {
  const scenario = await createDetachScenario(testContext);
  const entry = path.join(scenario.claudeRoot, 'skills/manual');
  const records = path.join(scenario.home, '.ccw/sources.json');
  await scenario.write(path.join(entry, 'SKILL.md'), 'local');
  await scenario.write(records, '{broken');
  assert.equal((await scenario.ccw.inspect()).items.find(item => item.id === 'skill:manual').canUninstall, true);
  const plan = await scenario.plan('skill:manual');
  assert.equal(plan.items[0].problem, null);
  const result = await scenario.ccw.apply(plan.id);
  assert.equal(result.state, 'done');
  assert.ok(result.items[0].effects.some(effect => effect.code === 'source-metadata-unavailable'));
  assert.equal(await exists(entry), false);
  assert.equal(await fs.readFile(records, 'utf8'), '{broken');
});

test('预览后的空命令变成目录，即使摘要相同也保留新目录', async testContext => {
  const scenario = await createDetachScenario(testContext);
  const entry = path.join(scenario.claudeRoot, 'commands/task.md');
  await scenario.write(entry, '');
  const plan = await scenario.plan('command:task.md');
  assert.equal(plan.items[0].problem, null);
  await fs.unlink(entry);
  await fs.mkdir(entry);
  const result = await scenario.ccw.apply(plan.id);
  assert.equal(result.state, 'failed');
  assert.ok(result.items[0].effects.some(effect => effect.code === 'target-changed'));
  assert.ok((await fs.lstat(entry)).isDirectory());
});

test('移除菜单可单选已登记的 Matt 额外成员，也可勾选整个套件', async testContext => {
  const scenario = await createDetachScenario(testContext);
  const extra = path.join(scenario.claudeRoot, 'skills/loop-me');
  const main = path.join(scenario.claudeRoot, 'skills/tdd');
  const records = path.join(scenario.home, '.ccw/sources.json');
  const sources = {};
  for (const directory of [extra, main]) {
    await scenario.write(path.join(directory, 'SKILL.md'), 'keep original');
    sources[directory] = {
      repository: 'https://github.com/mattpocock/skills',
      stamp: await scenario.machine().treeStamp(directory),
    };
  }
  await scenario.json(records, sources);
  const { screens } = await runMenu(
    scenario.ccw,
    '移除程序',
    [
      (page, change) => {
        assert.match(page.title, /移除程序.*保留会话记录和个人文件/s);
        assert.doesNotMatch(page.title + page.submitLabel, /卸载|[（）()]/);
        assert.ok(page.rows.some(row => row.label === 'Matt Pocock' && row.detail === '移出该套件已登记的所有技能'));
        const index = page.rows.findIndex(row => row.label === 'loop-me');
        assert.ok(index >= 0);
        const mainIndex = page.rows.findIndex(row => row.label === 'tdd');
        const suiteIndex = page.rows.findIndex(row => row.label === 'Matt Pocock');
        const group = change({ kind: 'toggle', index: suiteIndex });
        assert.equal(group.submitLabel, '查看变更 · 1 项');
        assert.ok(group.rows[index].checked && group.rows[mainIndex].checked);
        const narrowed = change({ kind: 'toggle', index: mainIndex });
        assert.ok(narrowed.rows[index].checked && !narrowed.rows[suiteIndex].checked);
        return 'submit';
      },
    ],
    { choose: () => 0 },
  );
  assert.equal(screens.length, 2);
  assert.match(screens[0].title, /^变更预览 · 移除程序.*loop-me/s);
  assert.deepEqual(screens[0].choices, ['确认移除', '返回修改']);
  assert.match(screens[1].title, /^运行结果 · 完成/);
  assert.equal(await exists(extra), false);
  assert.equal(await exists(main), true);
  const plan = await scenario.plan('skill:tdd', 'skill-set:mattpocock');
  assert.deepEqual(
    plan.items.map(item => item.id),
    ['skill-set:mattpocock'],
  );
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'done');
  assert.equal(await exists(main), false);
  assert.deepEqual(await scenario.read(records), {});
});

test('停用长文件名的命令时保留原内容，预览给出实际备份位置', async testContext => {
  const scenario = await createDetachScenario(testContext);
  const name = 'a'.repeat(220) + '.md';
  const entry = path.join(scenario.claudeRoot, 'commands', name);
  await scenario.write(entry, 'original');
  const plan = await scenario.plan('command:' + name);
  const backup = plan.items[0].changes.find(change => change.code === 'preserved-at').detail;
  const result = await scenario.ccw.apply(plan.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(await fs.readFile(backup, 'utf8'), 'original');
  assert.equal(await exists(entry), false);
});

test('自定义配置跨盘时在同卷停用链接，预览只读且不接触共享目标', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const parent = path.join(workspace.claudeRoot, 'skills');
  const link = path.join(parent, 'linked');
  const shared = path.join(workspace.home, 'shared');
  await workspace.write(path.join(shared, 'SKILL.md'), 'keep');
  await fs.mkdir(parent, { recursive: true });
  await fs.symlink(shared, link, process.platform === 'win32' ? 'junction' : 'dir');
  const remoteStorage = path.join(workspace.home, '.ccw/disabled');
  for (const separateMount of [false, true]) {
    const ccw = workspace.ccw({
      ...workspace.machine(),
      volumeId: async directory => {
        if (directory === remoteStorage) return 1n;
        if (separateMount && directory === path.join(workspace.claudeRoot, '.ccw-disabled')) return 3n;
        return 2n;
      },
    });
    const plan = await ccw.plan({ task: 'uninstall', selected: [{ id: 'skill:linked' }] });
    const backup = plan.items[0].changes.find(change => change.code === 'preserved-at').detail;
    const backupRoot = path.join(separateMount ? parent : workspace.claudeRoot, '.ccw-disabled');
    assert.equal(path.dirname(path.dirname(backup)), backupRoot);
    assert.equal(await exists(backupRoot), false);
    assert.equal((await ccw.apply(plan.id)).state, 'done');
    assert.ok((await fs.lstat(backup)).isSymbolicLink());
    assert.equal(await fs.readFile(path.join(shared, 'SKILL.md'), 'utf8'), 'keep');
    assert.equal(await exists(link), false);
    const saved = (await ccw.inspect()).items.find(item => item.canRestore && item.location === backup);
    assert.ok(saved);
    const restore = await ccw.plan({ task: 'restore', selected: [{ id: saved.id }] });
    assert.equal(restore.items[0].problem, null);
    assert.equal((await ccw.apply(restore.id)).state, 'done');
    assert.ok((await fs.lstat(link)).isSymbolicLink());
    assert.equal(await fs.readFile(path.join(shared, 'SKILL.md'), 'utf8'), 'keep');
  }
});
