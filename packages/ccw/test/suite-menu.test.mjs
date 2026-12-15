import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HOME_TITLE } from '../dist/render.js';
import { runTerminal } from '../dist/terminal.js';

const SSRE2 = 'skill-set:ssre2';
const MATT = 'skill-set:mattpocock';

/** 回放菜单操作并记录提交名单 */
async function runMenu(steps, additionalItems = []) {
  const requests = [];
  const notices = [];

  let homes = 0;
  let step = 0;
  const suites = [
    { id: SSRE2, title: 'HIT-SudoMaker/SSRE2' },
    { id: MATT, title: 'Matt Pocock/Skills' },
  ];
  await runTerminal(
    {
      inspect: async (_signal, scope) => {
        assert.equal(scope, 'install');
        return {
          items: [...suites.map(item => ({ ...item, kind: 'skill', facts: [], canInstall: true })), ...additionalItems],
          problems: [],
        };
      },
      plan: async request => {
        requests.push(request);
        return {
          id: 'preview',
          items: request.selected.map(({ id }) => ({ id, title: id, action: 'install', changes: [], problem: null })),
          problem: null,
        };
      },
    },
    {
      wait: (_title, work) => work(new AbortController().signal),
      choose: async (title, choices, defaultIndex) => {
        if (title === HOME_TITLE) return homes++ ? 4 : 0;
        if (title.startsWith('变更预览')) {
          assert.equal(choices[defaultIndex], '返回修改');
          return defaultIndex;
        }
        notices.push(title);
        return 0;
      },
      select: async (page, change) => {
        const action = steps[step++];
        assert.ok(action, '未预期的选择页 ' + page.title);
        return typeof action === 'function' ? action(page, change) : action;
      },
    },
  );
  assert.equal(step, steps.length);
  assert.deepEqual(notices, []);
  return requests;
}

test('默认勾选两套技能，直接预览，无分组编辑或名单查询', async () => {
  const requests = await runMenu([
    page => {
      assert.deepEqual(
        page.rows.map(({ label, detail, checked, editable }) => [label, detail, checked, editable]),
        [
          ['SSRE2', 'Design & Review', true, false],
          ['Matt Pocock', 'Software Engineering', true, false],
        ],
      );
      assert.match(page.submitLabel, /2 套技能/);
      return 'submit';
    },
    'cancel',
  ]);
  assert.deepEqual(requests, [{ task: 'install', selected: [{ id: SSRE2 }, { id: MATT }] }]);
});

test('预选套件不影响随包技能和其他工具', async () => {
  const requests = await runMenu(
    [
      page => {
        assert.deepEqual(
          page.rows.map(row => row.checked),
          [true, true, false, false],
        );
        return 'submit';
      },
      'cancel',
    ],
    [
      { id: 'skill:amirc-research', title: 'AMIRC Research', kind: 'skill', facts: [], canInstall: true },
      { id: 'officecli', title: 'OfficeCLI', kind: 'officecli', facts: [], canInstall: true },
    ],
  );
  assert.deepEqual(requests, [{ task: 'install', selected: [{ id: SSRE2 }, { id: MATT }] }]);
});

test('按套切换、全选和返回修改均保留当前选择', async () => {
  const requests = await runMenu([
    (_, change) => {
      assert.ok(change({ kind: 'all' }).rows.every(row => !row.checked));
      assert.ok(change({ kind: 'all' }).rows.every(row => row.checked));
      const one = change({ kind: 'toggle', index: 0 });
      assert.match(one.submitLabel, /1 套技能/);
      return 'submit';
    },
    page => {
      assert.deepEqual(
        page.rows.map(row => row.checked),
        [false, true],
      );
      return 'cancel';
    },
  ]);
  assert.deepEqual(requests, [{ task: 'install', selected: [{ id: MATT }] }]);
});

test('取消全部套件后不提交空计划', async () => {
  assert.deepEqual(
    await runMenu([
      (_, change) => {
        change({ kind: 'all' });
        return 'submit';
      },
      'cancel',
    ]),
    [],
  );
});
