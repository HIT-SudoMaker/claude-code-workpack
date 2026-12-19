import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import { runTerminal } from '../dist/terminal.js';
import { HOME_TITLE } from '../dist/render.js';
import { createTestEnvironment, ok } from './test-environment.mjs';
import { createInstallClient, runMenu } from './terminal-session.mjs';

const claude = { id: 'claude', title: 'Claude Code', kind: 'claude', facts: [], canInstall: true };
const settings = {
  id: 'settings',
  title: '模型配置',
  kind: 'settings',
  canInstall: true,
  facts: [{ code: 'api-configured' }],
};

function selectFirst(page, change) {
  assert.equal(page.rows[0].checked, false);
  assert.equal(change({ kind: 'toggle', index: 0 }).rows[0].checked, true);
  return 'submit';
}

test('主页提供四类操作，确认后执行当前预览并展示结果', async () => {
  const ccw = createInstallClient([claude]);
  const { home, screens } = await runMenu(ccw, '安装配置', [selectFirst], { choose: () => 0 });
  assert.deepEqual(
    home.map(row => row.label),
    ['安装配置', '检查状态', '移除程序', '清理数据', '退出程序'],
  );
  assert.ok(home.every(row => row.detail));
  assert.equal(screens.length, 2);
  assert.match(screens[0].title, /^变更预览.*Claude Code/s);
  assert.deepEqual(screens[0].choices, ['确认应用', '返回修改']);
  assert.match(screens[1].title, /^运行结果 · 完成/);
  assert.deepEqual(screens[1].choices, ['返回主菜单']);
  assert.deepEqual(ccw.requests, [{ task: 'install', selected: [{ id: 'claude' }] }]);
  assert.deepEqual(ccw.applied, ['plan-1']);
});

test('检查失败后能从主菜单重新检查，不回显原始异常', async () => {
  let attempts = 0;
  const ccw = {
    inspect(_signal, scope) {
      assert.equal(scope, 'contents');
      if (++attempts === 1) throw Object.assign(new Error('private-token'), { code: 'EACCES' });
      return { items: [claude], problems: [] };
    },
  };
  const { screens } = await runMenu(ccw, ['检查状态', '检查状态']);
  assert.equal(screens.length, 2);
  assert.match(screens[0].title, /^检查失败.*权限不足/s);
  assert.doesNotMatch(screens[0].title, /private-token/);
  assert.match(screens[1].title, /^检查状态.*Claude Code/s);
  for (const screen of screens) assert.deepEqual(screen.choices, ['返回主菜单']);
});

test('单选默认语言时展示附带权限及环境设置，默认返回且不写入', async testContext => {
  const workspace = await createTestEnvironment(testContext, { seed: { settings: {} } });
  const ccw = workspace.ccw(workspace.machine({ npm: async () => ok('{}') }));
  const { screens } = await runMenu(ccw, '安装配置', [
    (page, change) => {
      const index = page.rows.findIndex(row => row.label === '默认语言');
      assert.ok(index >= 0);
      change({ kind: 'toggle', index });
      return 'submit';
    },
    'cancel',
  ]);
  assert.equal(screens.length, 1);
  assert.match(screens[0].title, /^变更预览.*权限影响.*bypassPermissions.*language.*Simplified Chinese/s);
  assert.match(screens[0].title, /env.DISABLE_TELEMETRY/);
  assert.deepEqual(await workspace.read(workspace.settingsFile), {});
  assert.ok(!workspace.calls.some(call => call.kind === 'editJson'));
});

for (const [action, scope, kind, ability] of [
  ['安装配置', 'install', 'plugin', 'canInstall'],
  ['移除程序', 'contents', 'plugin', 'canUninstall'],
  ['清理数据', 'data', 'data', 'canClean'],
]) {
  test(action + '在有无可操作项目时都显示检查失败原因', async () => {
    const problem = { id: 'broken', title: '问题项目', kind, facts: [], problem: 'inspection-timeout' };
    const available = { id: 'available', title: '可操作项目', kind, facts: [], [ability]: true };
    for (const items of [[], [problem], [available], [problem, available]]) {
      const ccw = {
        inspect(_signal, actual) {
          assert.equal(actual, scope);
          return { items, problems: [{ code: 'inspection-timeout', detail: '来源检查' }] };
        },
      };
      let title;
      const select = page => {
        title = page.title;
        assert.deepEqual(
          page.rows.map(row => row.label),
          ['可操作项目'],
        );
        return 'cancel';
      };
      const { screens } = await runMenu(ccw, action, items.includes(available) ? [select] : []);
      assert.equal(screens.length, items.includes(available) ? 0 : 1);
      title ??= screens[0].title;
      assert.ok(title.startsWith(action));
      assert.equal(title.includes('问题项目：检查超时'), items.includes(problem));
      assert.match(title, /检查未完成\n检查超时：来源检查/);
      assert.doesNotMatch(title, /没有可|未发现可展示/);
    }
  });
}

for (const [label, editors, fields, cancelOn, deselect] of [
  ['只改语言', [1], { language: 'English' }],
  ['只改风格', [2], { outputStyle: 'Concise' }],
  ['合并预览', [1, 2], { language: 'English', outputStyle: 'Concise' }],
  ['取消勾选语言', [1, 2], { outputStyle: 'Concise' }, undefined, 1],
  ['取消再次编辑', [1, 1], { language: 'English' }, 1],
  ['取消首次编辑', [1], undefined, 0],
]) {
  test('独立编辑设置 · ' + label, async () => {
    const ccw = createInstallClient([
      { ...settings, values: { language: 'Simplified Chinese', outputStyle: 'Explanatory', model: 'keep-model' } },
    ]);
    let chosen = 0;
    const edits = editors.map(index => ({ kind: 'edit', index }));
    const finish = (page, change) => {
      assert.deepEqual(
        page.rows.map(row => row.label),
        ['模型配置', '默认语言', '输出风格'],
      );
      if (deselect !== undefined) {
        const toggle = { kind: 'toggle', index: deselect };
        assert.equal(change(toggle).rows[1].detail, '中文');
        assert.equal(change(toggle).rows[1].detail, '英文');
        page = change(toggle);
      }
      assert.deepEqual(
        page.rows.map(row => row.checked),
        [false, !!fields?.language, !!fields?.outputStyle],
      );
      if (fields?.language) assert.equal(page.rows[1].detail, '英文');
      assert.equal(page.backLabel, fields ? '返回主菜单（放弃选择和草稿）' : '返回主菜单');
      if (fields?.outputStyle) assert.equal(page.rows[2].detail, '简洁型 · Concise');
      if (fields?.language && fields?.outputStyle) assert.equal(page.submitLabel, '查看变更 · 1 项 · 2 项设置合并预览');
      return fields ? 'submit' : 'cancel';
    };
    await runMenu(ccw, '安装配置', [...edits, finish, ...(fields ? ['cancel'] : [])], {
      choose(title, choices) {
        if (title.startsWith('变更预览')) return;
        if (chosen++ === cancelOn) return choices.length - 1;
        const choice = choices.indexOf(title === '默认语言' ? '英文' : '简洁型 · Concise');
        assert.ok(choice >= 0, title);
        return choice;
      },
    });
    assert.equal(chosen, editors.length);
    assert.deepEqual(ccw.requests, fields ? [{ task: 'install', selected: [{ id: 'settings', fields }] }] : []);
    assert.deepEqual(ccw.applied, []);
  });
}

function readApiForm(title, fields) {
  assert.equal(title, '第三方 API');
  assert.deepEqual(
    fields.map(field => field.key),
    ['baseUrl', 'secret', 'model', 'fable', 'opus', 'sonnet', 'haiku'],
  );
  return Object.fromEntries(fields.map(field => [field.key, field.value]));
}

async function previewModelTwice(testContext, savedEnvironment, secondMode, changes) {
  const workspace = await createTestEnvironment(testContext, { seed: { settings: { env: savedEnvironment } } });
  const ccw = workspace.ccw(workspace.machine({ npm: async () => ok('{}') }));
  const plan = testContext.mock.method(ccw, 'plan');
  const edit = page => ({ kind: 'edit', index: page.rows.findIndex(row => row.label === '模型配置') });
  const initial = [];
  const { screens } = await runMenu(ccw, '安装配置', [edit, 'submit', edit, 'submit', 'cancel'], {
    choose(title, choices) {
      if (title !== '模型配置') return;
      assert.deepEqual(choices, ['官方登录', '第三方 API', '返回']);
      return choices.indexOf(plan.mock.callCount() ? secondMode : '第三方 API');
    },
    forms: changes.map(change => (title, fields, validate) => {
      const values = readApiForm(title, fields);
      initial.push(values);
      const edited = { ...values, ...change };
      assert.equal(validate(edited), null);
      return edited;
    }),
  });
  const requests = plan.mock.calls.map(call => call.arguments[0]);
  const previews = screens.filter(screen => screen.title.startsWith('变更预览'));
  assert.equal(requests.length, 2);
  assert.equal(previews.length, 2);
  assert.deepEqual(await workspace.read(workspace.settingsFile), { env: savedEnvironment });
  return { initial, requests, previews, screens };
}

test('模型配置预览 Fable，返回后切换官方登录丢弃第三方字段', async testContext => {
  const env = {
    ANTHROPIC_BASE_URL: 'https://gateway.example.test',
    ANTHROPIC_API_KEY: 'existing-fixture-key',
    ANTHROPIC_DEFAULT_FABLE_MODEL: 'previous-fable',
  };
  const { initial, requests, previews, screens } = await previewModelTwice(testContext, env, '官方登录', [
    { fable: 'updated-fable', secret: 'private-fixture-key' },
  ]);
  assert.equal(initial[0].fable, 'previous-fable');
  assert.equal(initial[0].secret, '');
  assert.equal(requests[0].selected[0].fields.fable, 'updated-fable');
  assert.deepEqual(requests[1].selected, [{ id: 'settings', fields: { mode: 'official', login: 'yes' } }]);
  assert.match(previews[0].title, /updated-fable/);
  assert.doesNotMatch(previews[1].title, /updated-fable/);
  assert.doesNotMatch(JSON.stringify(screens), /private-fixture-key|existing-fixture-key/);
});

for (const credential of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
  test(`返回修改清空草稿后仍使用已保存的 ${credential}`, async testContext => {
    const env = { ANTHROPIC_BASE_URL: 'https://gateway.example.test', [credential]: 'fixture-saved' };
    const { initial, requests, previews, screens } = await previewModelTwice(testContext, env, '第三方 API', [
      { secret: 'fixture-draft' },
      { secret: '' },
    ]);
    assert.deepEqual(
      initial.map(values => values.secret),
      ['', 'fixture-draft'],
    );
    assert.equal(requests[1].selected[0].fields.secret, '');
    assert.equal(requests[1].selected[0].fields.auth, credential === 'ANTHROPIC_AUTH_TOKEN' ? 'token' : 'key');
    assert.ok(previews.every(screen => screen.choices.includes('确认应用')));
    assert.doesNotMatch(JSON.stringify(screens), /fixture-saved|fixture-draft/);
  });
}

test('缺少凭据时必须显示表单，空密钥校验失败后取消不提交', async () => {
  const ccw = createInstallClient([
    { ...settings, hasCredential: false, values: { baseUrl: 'https://gateway.example.test' } },
  ]);
  await runMenu(ccw, '安装配置', [selectFirst, 'cancel'], {
    choose: () => 1,
    forms: [
      (title, fields, validate) => {
        const values = readApiForm(title, fields);
        assert.equal(validate(values)?.field, 'secret');
        assert.equal(validate({ ...values, secret: '  ' })?.field, 'secret');
        assert.equal(validate({ ...values, secret: 'valid-key' }), null);
        return null;
      },
    ],
  });
  assert.deepEqual(ccw.requests, []);
  assert.deepEqual(ccw.applied, []);
});

for (const mode of ['api', 'official'])
  test(`已有 ${mode} 连接、语言和风格时直接预览，不重复询问`, async () => {
    const ccw = createInstallClient([
      {
        ...settings,
        facts: [{ code: mode === 'api' ? 'api-configured' : 'official-connection' }],
        hasCredential: mode === 'api',
        values: {
          mode,
          baseUrl: 'https://gateway.example.test',
          auth: 'token',
          language: 'English',
          outputStyle: 'Concise',
        },
      },
    ]);
    const { screens } = await runMenu(
      ccw,
      '安装配置',
      [
        (_, change) => {
          change({ kind: 'all' });
          return 'submit';
        },
      ],
      { choose: () => 0 },
    );
    assert.deepEqual(
      screens.map(screen => screen.title.split('\n')[0]),
      ['变更预览 · 安装配置', '运行结果 · 完成'],
    );
    assert.deepEqual(ccw.requests, [
      { task: 'install', selected: [{ id: 'settings', fields: { language: 'English', outputStyle: 'Concise' } }] },
    ]);
    assert.deepEqual(ccw.applied, ['plan-1']);
  });

test('插件安装无需令牌，返回修改后只执行第二次确认的计划', async () => {
  const items = ['GitHub', 'Context7', 'Serena'].map(title => ({
    id: 'plugin:' + title.toLowerCase() + '@claude-plugins-official',
    title,
    kind: 'plugin',
    canInstall: true,
    facts: [],
  }));
  const ccw = createInstallClient(items);
  const { screens } = await runMenu(
    ccw,
    '安装配置',
    [
      (page, change) => {
        assert.ok(page.rows.every(row => !row.editable && !row.checked));
        assert.doesNotMatch(JSON.stringify(page), /令牌|credential|secret/);
        change({ kind: 'all' });
        return 'submit';
      },
      page => {
        assert.deepEqual(ccw.applied, []);
        assert.deepEqual(
          page.rows.map(row => row.checked),
          [true, true, true],
        );
        return 'submit';
      },
    ],
    { choose: () => (ccw.requests.length === 1 ? 1 : 0) },
  );
  assert.equal(screens.filter(screen => screen.title.startsWith('变更预览')).length, 2);
  const request = { task: 'install', selected: items.map(({ id }) => ({ id })) };
  assert.deepEqual(ccw.requests, [request, request]);
  assert.deepEqual(ccw.applied, ['plan-2']);
});

test('全部项目受阻时只提供返回修改，回车也不执行', async () => {
  const ccw = createInstallClient([claude]);
  ccw.plan = () => ({
    id: 'blocked',
    problem: null,
    items: [{ id: 'claude', title: 'Claude Code', action: 'install', changes: [], problem: 'inspection-timeout' }],
  });
  const { screens } = await runMenu(ccw, '安装配置', [selectFirst, 'cancel']);
  assert.equal(screens.length, 1);
  assert.deepEqual(screens[0].choices, ['返回修改']);
  assert.match(screens[0].title, /无法执行.*检查超时/);
  assert.deepEqual(ccw.applied, []);
});

for (const details of [false, true])
  test(`检查与操作异常${details ? '显示' : '隐藏'}原因码且不泄露原始异常`, async () => {
    const screens = [];
    const homeChoices = [1, 0, 4];
    let selections = 0;
    const ccw = createInstallClient([claude]);
    const fail = () => {
      throw Object.assign(new Error('private-token=never-display'), { code: 'invalid-settings' });
    };
    const plan = ccw.plan;
    ccw.inspect = () => ({ items: [claude], problems: [{ code: 'invalid-settings' }] });
    ccw.plan = request => (selections === 1 ? fail() : plan(request));
    ccw.apply = fail;
    const terminal = {
      wait: (_title, work) => work(new AbortController().signal),
      show() {},
      choose: async (title, choices) => {
        if (title === HOME_TITLE) return homeChoices.shift();
        if (!title.startsWith('变更预览')) screens.push({ title, choices });
        return 0;
      },
      select: (page, change) => {
        if (++selections === 1) return selectFirst(page, change);
        assert.equal(selections, 2, '执行异常后应回到主菜单');
        assert.equal(page.rows[0].checked, true, '预览失败后保留选择');
        return 'submit';
      },
    };
    await runTerminal(ccw, terminal, undefined, details);
    assert.deepEqual(
      screens.map(screen => screen.choices),
      [['返回主菜单'], ['返回修改'], ['返回主菜单']],
    );
    const [inspection, preview, execution] = screens.map(screen => screen.title);
    assert.match(inspection, /^检查状态\n系统 (Windows|macOS|Linux)/);
    assert.ok(inspection.includes('Node ' + process.version));
    assert.equal(inspection.includes('主目录 ' + os.homedir()), details);
    assert.match(preview, /^预览失败.*未执行/);
    assert.match(execution, /^无法确认执行结果.*检查状态/s);
    for (const { title: screen } of screens) {
      assert.match(screen, /配置文件格式无效/);
      assert.equal(screen.includes('代码：invalid-settings'), details);
      assert.doesNotMatch(screen, /private-token|never-display|Error:|\bat .*terminal-flow/);
    }
  });
