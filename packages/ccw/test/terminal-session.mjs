import assert from 'node:assert/strict';
import { HOME_TITLE } from '../dist/render.js';
import { runTerminal } from '../dist/terminal.js';

/** 按顺序进入菜单，记录对话框并核对实际走过的页面 */
export async function runMenu(ccw, action, selections = [], { choose, forms = [] } = {}) {
  const actions = [action].flat().concat('退出程序');
  const screens = [];
  let visits = 0;
  let step = 0;
  let formIndex = 0;
  let home;
  await runTerminal(ccw, {
    wait: (_title, work) => work(new AbortController().signal),
    show() {},
    choose(title, choices, focus = 0, options) {
      if (title === HOME_TITLE) {
        assert.equal(options.home, true);
        home ??= choices;
        const label = actions[visits++];
        const index = choices.findIndex(row => row.label === label);
        assert.notEqual(index, -1, '未预期的主页操作 ' + label);
        return index;
      }
      screens.push({ title, choices, focus });
      return choose?.(title, choices, focus) ?? focus;
    },
    select(page, change) {
      const next = selections[step++];
      assert.ok(next, '未预期的选择页 ' + page.title);
      return typeof next === 'function' ? next(page, change) : next;
    },
    form(...args) {
      const form = forms[formIndex++];
      assert.ok(form, '未预期的表单 ' + args[0]);
      return form(...args);
    },
  });
  assert.equal(visits, actions.length, '主页访问次数');
  assert.equal(step, selections.length, '选择页访问次数');
  assert.equal(formIndex, forms.length, '表单访问次数');
  // 预览流程会捕获回调异常，退出后再检查错误页和默认焦点
  for (const { title, choices, focus } of screens) {
    assert.doesNotMatch(title, /^(预览失败|无法确认执行结果)/);
    if (title.startsWith('变更预览')) assert.equal(choices[focus], '返回修改');
  }
  return { home, screens };
}

/** 记录安装请求并为每次预览分配独立的计划 ID */
export function createInstallClient(items) {
  const requests = [];
  const applied = [];
  return {
    requests,
    applied,
    inspect(_signal, scope) {
      assert.equal(scope, 'install');
      return { items, problems: [] };
    },
    plan(request) {
      requests.push(structuredClone(request));
      return {
        id: 'plan-' + requests.length,
        problem: null,
        items: request.selected.map(({ id }) => ({
          id,
          title: items.find(item => item.id === id)?.title ?? id,
          action: id === 'settings' ? 'configure' : 'install',
          changes: [],
          problem: null,
        })),
      };
    },
    apply(id) {
      applied.push(id);
      return {
        state: 'done',
        items: requests.at(-1).selected.map(({ id }) => ({ id, title: id, state: 'done', effects: [] })),
      };
    },
  };
}
