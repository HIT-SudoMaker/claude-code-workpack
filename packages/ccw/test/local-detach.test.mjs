import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createTestEnvironment, exists, ok } from './test-environment.mjs';
import { runTerminal } from '../dist/terminal.js';
import { HOME_TITLE } from '../dist/render.js';
import { createCommandsDomain } from '../dist/local-entries.js';

/** 准备隔离的移除计划和链接入口 */
async function createDetachScenario(testContext) {
  const workspace = await createTestEnvironment(testContext, { layout: 'root' });
  const ccw = workspace.ccw(workspace.machine({ npm: async () => ok('{}') }));
  const plan = (...ids) => ccw.plan({ task: 'uninstall', selected: ids.map(id => ({ id })) });
  const link = async (target, entry) => {
    await fs.mkdir(path.dirname(entry), { recursive: true });
    await fs.symlink(target, entry, process.platform === 'win32' ? 'junction' : 'dir');
  };
  return { ...workspace, ccw, plan, link };
}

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
  const forged = await scenario.plan(
    'skill:notes',
    'skill:../shared',
    'command:aliases/SKILL.md',
    'command:../../shared/SKILL.md',
    'command:team/keep.txt',
  );
  assert.ok(forged.items.every(item => item.problem));
  scenario.calls.length = 0;
  const plan = await scenario.plan(...wanted);
  assert.ok(
    plan.items.every(item => item.problem === null),
    JSON.stringify(plan),
  );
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
  const plan = await scenario.plan('command:task.md', 'mcp:server', 'plugin:one@local');
  assert.ok(plan.items.every(item => !item.problem));
  await scenario.write(file, 'after');
  await scenario.json(scenario.stateFile, { mcpServers: { server: { command: 'after' } } });
  await scenario.json(metadata, { plugins: { 'one@local': [{ scope: 'project', installPath: scenario.root }] } });
  const result = await scenario.ccw.apply(plan.id);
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
  let home = 0;
  let selected = false;
  await runTerminal(scenario.ccw, {
    wait: (_title, work) => work(new AbortController().signal),
    show() {},
    choose: async title => (title === HOME_TITLE ? (home++ ? 4 : 2) : 0),
    select: async (page, change) => {
      assert.ok(page.rows.some(row => row.label === 'Matt Pocock/Skills'));
      const index = page.rows.findIndex(row => row.label === 'loop-me');
      assert.ok(index >= 0);
      const mainIndex = page.rows.findIndex(row => row.label === 'tdd');
      const suiteIndex = page.rows.findIndex(row => row.label === 'Matt Pocock/Skills');
      const group = change({ kind: 'toggle', index: suiteIndex });
      assert.equal(group.submitLabel, '查看变更 · 1 项');
      assert.ok(group.rows[index].checked && group.rows[mainIndex].checked);
      const narrowed = change({ kind: 'toggle', index: mainIndex });
      assert.ok(narrowed.rows[index].checked && !narrowed.rows[suiteIndex].checked);
      selected = true;
      return 'submit';
    },
  });
  assert.ok(selected);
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
    await fs.rename(backup, link);
  }
});
