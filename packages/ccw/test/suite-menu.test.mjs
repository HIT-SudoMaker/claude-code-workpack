import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HOME_TITLE } from '../dist/render.js';
import { runTerminal } from '../dist/terminal.js';

const SSRE2 = 'skill-set:ssre2';
const MATT = 'skill-set:mattpocock';
const OPTIONS = {
  revision: 'a'.repeat(40),
  main: ['grilling', 'tdd'],
  other: [
    { name: 'code-review', installed: true },
    { name: 'perfect-docs', installed: false },
    { name: 'prototype', installed: true },
  ],
};
const EDIT_MATT = { kind: 'edit', index: 1 };
const EDIT_OTHER = { kind: 'edit', index: 1 };

/** 回放菜单操作并记录提交名单 */
async function runMenu(steps, readOptions = () => OPTIONS) {
  const requests = [];
  const notices = [];
  let reads = 0;
  let homes = 0;
  let step = 0;
  const suites = [
    { id: SSRE2, title: 'HIT-SudoMaker/SSRE2' },
    { id: MATT, title: 'Matt Pocock/Skills' },
  ];
  await runTerminal(
    {
      inspect: async () => ({
        items: suites.map(item => ({ ...item, kind: 'skill', facts: [], canInstall: true })),
        problems: [],
      }),
      skillOptions: async (id, signal) => {
        assert.equal(id, MATT);
        assert.equal(signal.aborted, false);
        return readOptions(reads++);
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
  return { requests, notices, reads };
}

test('全选只提交整套 SSRE2 与默认 Matt 主组，不读取上游名单', async () => {
  const { requests, reads } = await runMenu([
    (page, change) => {
      assert.deepEqual(
        page.rows.map(row => row.editable),
        [false, true],
      );
      assert.match(page.rows[0].detail, /Design.*Review/);
      assert.match(page.rows[1].detail, /主组/);
      const all = change({ kind: 'all' });
      assert.match(all.submitLabel, /2 套技能/);
      assert.doesNotMatch(all.submitLabel, /个技能/);
      return 'submit';
    },
    'cancel',
  ]);
  assert.equal(reads, 0);
  assert.deepEqual(requests, [{ task: 'install', selected: [{ id: SSRE2 }, { id: MATT }] }]);
});

for (const edit of [false, true])
  test(`单独勾选 Matt 后${edit ? '编辑分组并取消' : '直接提交'}，仍只使用默认主组`, async () => {
    const { requests, reads } = await runMenu([
      (_page, change) => {
        change({ kind: 'toggle', index: 1 });
        return edit ? EDIT_MATT : 'submit';
      },
      ...(edit
        ? [
            EDIT_OTHER,
            'submit',
            (_page, change) => {
              change({ kind: 'toggle', index: 0 });
              return 'cancel';
            },
            page => {
              assert.equal(page.rows[1].checked, true);
              return 'submit';
            },
          ]
        : []),
      'cancel',
    ]);
    assert.equal(reads, edit ? 1 : 0);
    assert.deepEqual(requests, [{ task: 'install', selected: [{ id: MATT }] }]);
  });

test('进入其他组才预选在用成员，取消放弃本页修改，确认提交同一修订的明确名单', async () => {
  const { requests, reads } = await runMenu([
    EDIT_MATT,
    page => {
      assert.deepEqual(
        page.rows.map(row => row.checked),
        [true, false],
      );
      assert.match(page.submitLabel, /2 个技能/);
      assert.match(page.backLabel, /安装配置/);
      assert.equal(page.rows[1].openOnToggle, true);
      return EDIT_OTHER;
    },
    (page, change) => {
      assert.match(page.backLabel, /分组/);
      assert.deepEqual(
        page.rows.map(row => [row.label, row.checked]),
        [
          ['code-review', true],
          ['perfect-docs', false],
          ['prototype', true],
        ],
      );
      assert.ok(change({ kind: 'all' }).rows.every(row => row.checked));
      return 'cancel';
    },
    page => {
      assert.equal(page.focus, 1);
      assert.equal(page.rows[1].checked, false);
      assert.match(page.submitLabel, /2 个技能/);
      return EDIT_OTHER;
    },
    page => {
      assert.deepEqual(
        page.rows.map(row => row.checked),
        [true, false, true],
      );
      return 'submit';
    },
    page => {
      assert.match(page.submitLabel, /4 个技能/);
      return 'submit';
    },
    page => {
      assert.equal(page.focus, 1);
      assert.deepEqual(
        page.rows.map(row => row.checked),
        [false, true],
      );
      assert.match(page.rows[1].detail, /主组 2 项.*其他 2 项/);
      return 'submit';
    },
    'cancel',
  ]);
  assert.equal(reads, 1);
  assert.deepEqual(requests, [
    {
      task: 'install',
      selected: [
        { id: MATT, skillSelection: { revision: OPTIONS.revision, main: true, other: ['code-review', 'prototype'] } },
      ],
    },
  ]);
});

test('单选其他组新成员，重开分组并取消时保留上次确认的选择', async () => {
  const { requests } = await runMenu([
    EDIT_MATT,
    (_page, change) => {
      change({ kind: 'toggle', index: 0 });
      return EDIT_OTHER;
    },
    (_page, change) => {
      change({ kind: 'all' });
      assert.ok(change({ kind: 'all' }).rows.every(row => !row.checked));
      change({ kind: 'toggle', index: 1 });
      return 'submit';
    },
    'submit',
    EDIT_MATT,
    page => {
      assert.deepEqual(
        page.rows.map(row => row.checked),
        [false, true],
      );
      return EDIT_OTHER;
    },
    (page, change) => {
      assert.deepEqual(
        page.rows.map(row => row.checked),
        [false, true, false],
      );
      change({ kind: 'all' });
      return 'submit';
    },
    'cancel',
    'submit',
    'cancel',
  ]);
  assert.deepEqual(requests, [
    {
      task: 'install',
      selected: [{ id: MATT, skillSelection: { revision: OPTIONS.revision, main: false, other: ['perfect-docs'] } }],
    },
  ]);
});

test('取消勾选后再全选只装主组，保留已勾选套件的分组草稿', async () => {
  const { requests } = await runMenu([
    EDIT_MATT,
    EDIT_OTHER,
    'submit',
    'submit',
    (_page, change) => {
      const all = change({ kind: 'all' });
      assert.match(all.rows[1].detail, /其他 2 项/);
      change({ kind: 'toggle', index: 1 });
      const reset = change({ kind: 'all' });
      assert.match(reset.rows[1].detail, /主组 · Enter 选分组/);
      return 'submit';
    },
    'cancel',
  ]);
  assert.deepEqual(requests, [{ task: 'install', selected: [{ id: SSRE2 }, { id: MATT }] }]);
});

test('已勾选 Matt 后清空分组取消该套件，不生成空计划或回退为默认安装', async () => {
  const { requests } = await runMenu([
    (_page, change) => {
      change({ kind: 'toggle', index: 1 });
      return EDIT_MATT;
    },
    (_page, change) => {
      const empty = change({ kind: 'all' });
      assert.match(empty.submitLabel, /取消选择此套件/);
      return 'submit';
    },
    page => {
      assert.ok(page.rows.every(row => !row.checked));
      return 'submit';
    },
    'cancel',
  ]);
  assert.deepEqual(requests, []);
});

test('名单读取失败仅显示原因，取消重读后仍可单独预览 SSRE2', async () => {
  const { requests, notices } = await runMenu(
    [
      (_page, change) => {
        change({ kind: 'toggle', index: 0 });
        return EDIT_MATT;
      },
      EDIT_MATT,
      'submit',
      'cancel',
    ],
    read => {
      if (read === 0) throw Object.assign(new Error('private-token'), { code: 'source-timeout' });
      return null;
    },
  );
  assert.equal(notices.length, 1);
  assert.match(notices[0], /超时/);
  assert.doesNotMatch(notices[0], /private-token/);
  assert.deepEqual(requests, [{ task: 'install', selected: [{ id: SSRE2 }] }]);
});
