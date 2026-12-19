import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { createInstallClient, runMenu } from './terminal-session.mjs';
import { createTestEnvironment, ok, revision } from './test-environment.mjs';
import { createSkillSourceFixture } from './skill-source-fixture.mjs';

test('登记失败时直接重新预览，核验并补登记后可从检查页确认无需变更', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const { skillSource, state } = createSkillSourceFixture();
  const ccw = workspace.ccw(
    workspace.machine({ skillSource, npm: async () => ok('{}'), execute: async () => ok(revision) }),
  );
  const records = path.join(workspace.home, '.ccw/sources.json');
  workspace.faults.editJson.set(records, new Error('EACCES'));
  const { screens } = await runMenu(
    ccw,
    ['安装配置', '检查状态'],
    [
      (page, change) => {
        change({ kind: 'toggle', index: page.rows.findIndex(row => row.label === 'SSRE2') });
        return 'submit';
      },
    ],
    {
      choose(title, choices, focus) {
        if (choices[0] === '重新预览未完成的技能') {
          workspace.faults.editJson.delete(records);
          return 0;
        }
        if (title.startsWith('检查状态') && state.requests.length === 2) return choices.indexOf('检查更新 · SSRE2');
        return title.startsWith('变更预览') ? 0 : focus;
      },
    },
  );
  assert.match(screens[1].title, /来源待登记/);
  assert.deepEqual(screens[2].choices, ['确认补登记', '返回修改']);
  assert.match(screens[3].title, /已补登记.*ssre2-design.*ssre2-review/s);
  assert.match(screens[4].title, /已核验 · 0123456789ab/);
  assert.match(screens[5].title, /无需变更/);
  assert.deepEqual(screens[5].choices, ['返回修改']);
  assert.equal(state.requests.length, 3);
});

test('首次进入和重新进入安装页时三个技能都未勾选，空预览不读取技能来源', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const root = path.join(workspace.claudeRoot, 'skills');
  const records = path.join(workspace.home, '.ccw/sources.json');
  await workspace.write(path.join(root, 'tdd/SKILL.md'), 'local');
  const skillSource = testContext.mock.fn();
  const machine = workspace.machine({ npm: async () => ok('{}'), skillSource });
  const reads = ['read', 'readEntryKind', 'entries', 'treeStamp', 'realpath'].map(name =>
    testContext.mock.method(machine, name),
  );
  const ccw = workspace.ccw(machine);
  const inspect = testContext.mock.method(ccw, 'inspect');
  const plan = testContext.mock.method(ccw, 'plan');
  function checkDefaults(page) {
    assert.deepEqual(
      page.rows
        .filter(row => row.group === 'Skills')
        .map(({ label, detail, checked, editable }) => [label, detail, checked, editable]),
      [
        ['AMIRC', '学术调研', false, false],
        ['Matt Pocock', '软件工程设计与开发', false, false],
        ['SSRE2', '科学软件设计与评审', false, false],
      ],
    );
    assert.equal(page.submitLabel, '查看变更 · 0 项');
  }
  const { screens } = await runMenu(
    ccw,
    ['安装配置', '安装配置'],
    [
      (page, change) => {
        checkDefaults(page);
        const index = page.rows.findIndex(row => row.label === 'Matt Pocock');
        assert.equal(change({ kind: 'toggle', index }).submitLabel, '查看变更 · 1 项 · 含 1 套技能');
        return 'cancel';
      },
      page => {
        checkDefaults(page);
        return 'submit';
      },
      page => {
        assert.equal(page.submitLabel, '请先勾选要操作的项目');
        return 'cancel';
      },
    ],
  );
  assert.deepEqual(screens, []);
  assert.equal(plan.mock.callCount(), 0);
  const view = await inspect.mock.calls[0].result;
  assert.deepEqual(
    view.items.filter(item => item.kind === 'skill').map(item => item.id),
    ['skill:amirc-research', 'skill-set:mattpocock', 'skill-set:ssre2'],
  );
  const paths = reads.flatMap(read => read.mock.calls.map(call => call.arguments[0]));
  assert.deepEqual(
    paths.filter(file => file === records || file === root || file.startsWith(root + path.sep)),
    [],
  );
  assert.equal(skillSource.mock.callCount(), 0);
  assert.ok(!workspace.calls.some(call => call.kind === 'execute'));
});

const suites = ['ssre2', 'mattpocock'].map(name => ({
  id: 'skill-set:' + name,
  title: name,
  kind: 'skill',
  canInstall: true,
  facts: [],
}));

test('只勾选其他工具时预览不包含技能，返回后保持焦点', async () => {
  const ccw = createInstallClient([
    ...suites,
    { id: 'skill:amirc-research', title: 'AMIRC', kind: 'skill', canInstall: true, facts: [] },
    { id: 'officecli', title: 'OfficeCLI', kind: 'officecli', canInstall: true, facts: [] },
  ]);
  const { screens } = await runMenu(ccw, '安装配置', [
    (page, change) => {
      assert.ok(page.rows.every(row => !row.checked));
      change({ kind: 'toggle', index: 3 });
      return 'submit';
    },
    page => {
      assert.equal(page.focus, 3);
      return 'cancel';
    },
  ]);
  assert.equal(screens.length, 1);
  assert.match(screens[0].title, /^变更预览.*OfficeCLI/s);
  assert.doesNotMatch(screens[0].title, /Skills|AMIRC|Matt Pocock|SSRE2/);
  assert.deepEqual(ccw.requests, [{ task: 'install', selected: [{ id: 'officecli' }] }]);
  assert.deepEqual(ccw.applied, []);
});

test('全选后按套取消，返回修改保留选择，清空后不生成第二份计划', async () => {
  const ccw = createInstallClient(suites);
  await runMenu(ccw, '安装配置', [
    (_, change) => {
      const all = change({ kind: 'all' });
      assert.deepEqual(
        all.rows.map(row => row.checked),
        [true, true],
      );
      assert.match(all.submitLabel, /2 套技能/);
      assert.match(change({ kind: 'toggle', index: 0 }).submitLabel, /1 套技能/);
      return 'submit';
    },
    (page, change) => {
      assert.deepEqual(
        page.rows.map(row => row.checked),
        [false, true],
      );
      change({ kind: 'all' });
      assert.deepEqual(
        change({ kind: 'all' }).rows.map(row => row.checked),
        [false, false],
      );
      return 'submit';
    },
    page => {
      assert.equal(page.submitLabel, '请先勾选要操作的项目');
      return 'cancel';
    },
  ]);
  assert.deepEqual(ccw.requests, [{ task: 'install', selected: [{ id: 'skill-set:mattpocock' }] }]);
  assert.deepEqual(ccw.applied, []);
});
