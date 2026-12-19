import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createCcw } from '../dist/ccw.js';
import { createMachine } from '../dist/machine.js';
import { runTerminal } from '../dist/terminal.js';
import { createTerminal } from '../dist/terminal-view.js';
import { contentRow, describeRun } from '../dist/render.js';

const session = new AbortController();
const terminal = createTerminal(() => session.abort());
const scenario = process.argv[2];
if (['home', 'narrow', 'compact', 'tiny'].includes(scenario)) {
  await runTerminal(
    {
      inspect: async () => ({ items: [], problems: [] }),
      apply: () => {
        throw new Error('unexpected apply');
      },
    },
    terminal,
  );
} else if (scenario === 'inspection') {
  const lines = [
    'FIRST_ENTRY',
    ...Array.from({ length: 30 }, (_, i) => `入口 ${i + 1}：已安装 /path/${i + 1}`),
    'LAST_ENTRY',
  ];
  await terminal.choose('检查状态\n' + lines.join('\n'), ['返回主菜单']);
} else if (scenario === 'selection') {
  const checked = new Set();
  const items = [
    ['claude', 'Claude Code'],
    ['settings', '模型配置'],
    ['plugin', 'GitHub'],
    ['plugin', 'Serena'],
    ['skill', 'SSRE2'],
    ['officecli', 'OfficeCLI'],
    ['ccline', 'CCometixLine'],
  ].map(([kind, title]) => ({ id: kind, kind, title, facts: [] }));
  const page = () => ({
    title: 'SELECTION',
    backLabel: '返回主菜单',
    rows: items.map((item, index) => ({
      ...contentRow(item),
      checked: checked.has(index),
    })),
    submitLabel: checked.size === 0 ? 'EMPTY' : checked.size === 1 ? 'SINGLE' : 'ALL',
  });
  const result = await terminal.select(page(), event => {
    const indices = event.kind === 'all' ? items.map((_item, index) => index) : [event.index];
    const add = event.kind === 'all' && checked.size < items.length;
    for (const i of indices) {
      if (event.kind === 'all' ? add : !checked.has(i)) checked.add(i);
      else checked.delete(i);
    }
    return page();
  });
  assert.equal(result, 'submit');
  assert.deepEqual([...checked], [0, 1, 2, 3, 4, 5, 6]);
} else if (scenario === 'settings') {
  const pending = Promise.withResolvers();
  let reads = 0;
  const ccw = createCcw({
    platform: 'win32',
    home: 'C:/fixture',
    claudeRoot: 'C:/fixture/.claude',
    cclineRoot: 'C:/fixture/.ccline',
    machine: { read: () => (++reads === 1 ? pending.promise : Promise.resolve('{}')) },
  });
  await runTerminal(
    {
      inspect: async () => ({
        items: [
          {
            id: 'settings',
            title: '模型配置',
            kind: 'settings',
            canInstall: true,
            facts: [{ code: 'api-configured' }],
            values: { language: 'Simplified Chinese', outputStyle: 'Explanatory' },
          },
        ],
        problems: [],
      }),
      plan: (request, signal, progress) => {
        assert.deepEqual(request, { task: 'install', selected: [{ id: 'settings', fields: { language: 'English' } }] });
        return ccw.plan(request, signal, progress);
      },
      apply: async () => {
        throw new Error('未确认时不应写入');
      },
    },
    terminal,
  );
  pending.resolve('{}');
  assert.equal(reads, 2);
} else if (scenario === 'suites') {
  const items = ['skill:amirc-research', 'skill-set:mattpocock', 'skill-set:ssre2'].map(id => ({
    id,
    title: id,
    kind: 'skill',
    canInstall: true,
    facts: [],
  }));
  let previews = 0;
  await runTerminal(
    {
      inspect: async () => ({ items, problems: [] }),
      plan: async request => {
        assert.deepEqual(request.selected, [{ id: 'skill-set:ssre2' }]);
        return {
          id: 'plan-' + ++previews,
          problem: null,
          items: [{ id: request.selected[0].id, title: 'SSRE2', action: 'install', changes: [], problem: null }],
        };
      },
      apply: async (id, signal, progress) => {
        assert.equal(id, 'plan-2', '只执行确认过的第二次预览');
        progress({ kind: 'started', id: 'skill-set:ssre2' });
        await once(signal, 'abort');
        return {
          state: 'cancelled',
          items: [{ id: 'skill-set:ssre2', title: 'SSRE2', state: 'cancelled', effects: [] }],
        };
      },
    },
    terminal,
    session.signal,
  );
  assert.equal(session.signal.aborted, false);
} else if (scenario === 'notes') {
  const page = {
    title: '清理数据\nFIRST_NOTE\nSECOND_NOTE\nLAST_NOTE',
    backLabel: '返回主菜单',
    rows: Array.from({ length: 24 }, (_, index) => ({ label: 'entry-' + index, checked: false })),
    submitLabel: '查看变更',
  };
  let moved = false;
  const response = await terminal.select(page, event => {
    assert.equal(event.kind, 'toggle');
    assert.ok(event.index > 0 && event.index < page.rows.length);
    moved = true;
    return { ...page, submitLabel: 'ITEM_SELECTED' };
  });
  assert.equal(moved, true);
  assert.equal(response, 'cancel');
} else if (scenario === 'progress') {
  const view = {
    title: '执行进度',
    summary: '处理 20/20 · 完成 18 · 部分完成 1 · 失败 1 · 跳过 0',
    rows: [
      { symbol: '!', title: 'FIRST_ITEM', status: '部分完成' },
      ...Array.from({ length: 18 }, (_, i) => ({ symbol: '✔', title: '组件 ' + i, status: '完成' })),
      { symbol: '✕', title: 'LAST_ITEM', status: '安装失败' },
    ],
  };
  const interrupted = Promise.withResolvers();
  terminal.show(view, interrupted.resolve);
  await interrupted.promise;
  const report = describeRun({ ...view, title: '运行结果 · 部分完成' });
  assert.equal(await terminal.choose(report, ['返回主菜单']), 0);
} else if (scenario === 'form') {
  const values = await terminal.form(
    'FORM_INPUT',
    [
      { key: 'name', label: '默认模型', value: '' },
      { key: 'secret', label: 'Fable', value: '', secret: true },
    ],
    values => (values.name ? null : { message: 'NAME_REQUIRED', field: 'name' }),
  );
  assert.deepEqual(values, { name: '中文 name', secret: 'private-token' });
} else if (scenario === 'handoff') {
  assert.equal(await terminal.choose('HANDOFF_START', ['Start', 'Back']), 0);
  const machine = createMachine(process.env, process.cwd(), terminal.handoff);
  assert.equal((await machine.execute(process.execPath, ['-e', 'process.exit(0)'])).code, 0);
  assert.equal(process.stdin.isRaw, true, '非交互命令执行期间保留 TUI 输入');
  const result = await machine.execute(process.execPath, [fileURLToPath(import.meta.url), 'child'], {
    isInteractive: true,
  });
  assert.equal(result.code, 0);
  assert.equal(await terminal.choose('AFTER_CHILD', ['A', 'B']), 1);
} else if (scenario === 'child') {
  const input = createInterface({ input: process.stdin });
  console.log('CHILD_READY');
  const value = await new Promise(resolve => input.once('line', resolve));
  assert.equal(value, 'hello');
  input.close();
  process.stdin.pause();
  console.log('CHILD_OK');
} else if (scenario === 'cancel') {
  assert.equal(await terminal.form('CANCEL_READY', [{ key: 'value', label: '文本', value: '' }], () => null), null);
  assert.equal(session.signal.aborted, true);
  process.exitCode = 130;
} else if (scenario === 'waiting') {
  const late = Promise.withResolvers();
  let wasAborted = false;
  assert.equal(
    await terminal.wait('WAIT_READY', signal => {
      signal.addEventListener(
        'abort',
        () => {
          wasAborted = true;
        },
        { once: true },
      );
      return late.promise;
    }),
    null,
  );
  assert.equal(wasAborted, true);
  late.reject(new Error('late inspection failure'));
  assert.equal(await terminal.choose('AFTER_WAIT', ['A', 'B']), 1);
} else throw new Error('Unknown scenario');

if (scenario !== 'child') {
  await terminal.close();
  assert.equal(process.stdin.isRaw, false);
  console.log(scenario.toUpperCase() + '_DONE');
}
