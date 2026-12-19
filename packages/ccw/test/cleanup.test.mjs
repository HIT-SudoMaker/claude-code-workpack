import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { assertReadyPlan, createTestEnvironment, ok } from './test-environment.mjs';
import { createRunPresentation, describePlan } from '../dist/render.js';
import { runMenu } from './terminal-session.mjs';

test('Windows 清理预览识别大小写不同的 Daemon 父目录', { skip: process.platform !== 'win32' }, async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const ccw = workspace.ccw(workspace.machine({ processes: async () => [] }));
  const file = path.join(workspace.claudeRoot, 'Daemon/dispatch/task');
  await workspace.write(file, 'task');
  const view = await ccw.inspect(undefined, 'data');
  assert.equal(view.items.find(item => item.id === 'data:runtime').canClean, true);
  const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:runtime' }] });
  assert.match(describePlan(plan), /1 个文件 · 1 个目录 · 4 B/);
  assert.equal(await fs.readFile(file, 'utf8'), 'task');
});

test('按 Windows 路径规则清理历史时保留大小写不同的 Memory 目录', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const ccw = workspace.ccw(workspace.machine({ processes: async () => [] }), { platform: 'win32' });
  const memory = path.join(workspace.claudeRoot, 'projects/demo/Memory/MEMORY.md');
  await workspace.write(memory, 'keep');
  await workspace.write(path.join(workspace.claudeRoot, 'projects/demo/log.jsonl'), 'log');
  const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:history' }] });
  assert.match(describePlan(plan), /1 个文件 · 0 个目录 · 3 B/);
  assert.equal((await ccw.apply(plan.id)).state, 'done');
  assert.equal(await fs.readFile(memory, 'utf8'), 'keep');
  const remaining = await ccw.inspect(undefined, 'data');
  assert.equal(remaining.items.find(item => item.id === 'data:history').canClean, false);
  assert.equal(remaining.items.find(item => item.id === 'data:memory').canClean, true);
});

test('清理数据独立预览和执行，只删除所选类别并保留配置与记忆', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const ccw = workspace.ccw(workspace.machine({ processes: async () => [] }));
  for (const [file, text] of [
    ['cache/a', 'cached'],
    ['projects/demo/session.jsonl', 'history'],
    ['projects/demo/memory/MEMORY.md', 'memory'],
    ['settings.json', '{"env":{"ANTHROPIC_API_KEY":"keep"}}'],
    ['skills/custom/SKILL.md', 'custom'],
  ])
    await workspace.write(path.join(workspace.claudeRoot, file), text);
  const view = await ccw.inspect(undefined, 'data');
  assert.equal(view.items.find(i => i.id === 'data:cache').canClean, true);
  const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:cache' }, { id: 'data:history' }] });
  assertReadyPlan(plan, ['data:cache', 'data:history']);
  assert.equal(await fs.readFile(path.join(workspace.claudeRoot, 'cache/a'), 'utf8'), 'cached');
  assert.equal((await ccw.apply(plan.id)).state, 'done');
  for (const file of ['cache/a', 'projects/demo/session.jsonl'])
    await assert.rejects(fs.lstat(path.join(workspace.claudeRoot, file)), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(workspace.claudeRoot, 'projects/demo/memory/MEMORY.md'), 'utf8'), 'memory');
  assert.deepEqual(await workspace.read(workspace.settingsFile), { env: { ANTHROPIC_API_KEY: 'keep' } });
  assert.equal(await fs.readFile(path.join(workspace.claudeRoot, 'skills/custom/SKILL.md'), 'utf8'), 'custom');
});

test('清理数据保护预览后修改的文件及共享链接目标', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const ccw = workspace.ccw(workspace.machine({ processes: async () => [] }));
  const file = path.join(workspace.claudeRoot, 'cache/a');
  await workspace.write(file, 'before');
  const shared = path.join(workspace.home, 'shared');
  await workspace.write(path.join(shared, 'keep'), 'shared');
  await fs.symlink(
    shared,
    path.join(workspace.claudeRoot, 'cache/shared'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:cache' }] });
  assert.equal(plan.items[0].problem, null);
  await workspace.write(file, 'modified');
  assert.equal((await ccw.apply(plan.id)).state, 'failed');
  assert.equal(await fs.readFile(file, 'utf8'), 'modified');
  assert.equal(await fs.readFile(path.join(shared, 'keep'), 'utf8'), 'shared');
});

test('清理检查与预览以二进制单位显示逻辑文件大小', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const ccw = workspace.ccw(workspace.machine({ processes: async () => [] }));
  const directory = path.join(workspace.claudeRoot, 'cache');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'first.bin'), Buffer.alloc(512));

  for (const [secondFileSizeBytes, expectedSize] of [
    [511, '1023 B'],
    [512, '1.0 KiB'],
    [768, '1.3 KiB'],
  ]) {
    await fs.writeFile(path.join(directory, 'second.bin'), Buffer.alloc(secondFileSizeBytes));
    const expectedSummary = `2 个文件 · 1 个目录 · ${expectedSize}`;
    const inspection = await ccw.inspect(undefined, 'data');
    const cache = inspection.items.find(item => item.id === 'data:cache');
    assert.equal(cache.facts.find(fact => fact.code === 'data-size').detail, expectedSummary);
    const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:cache' }] });
    assert.ok(describePlan(plan).includes(expectedSummary));
  }
});

test('清理准备：无法获取已清点文件的摘要时不生成可执行条目', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const file = path.join(workspace.claudeRoot, 'cache', 'sample.bin');
  await workspace.write(file, 'keep');
  const machine = workspace.machine({ processes: async () => [] });
  const ccw = workspace.ccw({
    ...machine,
    fingerprint: (target, signal) => (target === file ? Promise.resolve(null) : machine.fingerprint(target, signal)),
  });
  const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:cache' }] });
  assert.equal(plan.items[0].problem, 'target-changed');
  assert.deepEqual(plan.items[0].changes, []);
  assert.equal((await ccw.apply(plan.id)).state, 'failed');
  assert.equal(await fs.readFile(file, 'utf8'), 'keep');
});

for (const [label, processEntry, problem] of [
  ['Claude 正在运行', { name: 'claude.exe', command: 'claude' }, 'claude-running'],
  ['Node 启动参数不可读', { name: 'node.exe', command: '' }, 'process-state-unconfirmed'],
]) {
  test(label + '时只阻止清理，预览和执行均须核验', async testContext => {
    const workspace = await createTestEnvironment(testContext);
    const file = path.join(workspace.claudeRoot, 'cache/a');
    await workspace.write(file, 'keep');
    let running = [processEntry];
    const processes = testContext.mock.fn(async () => running);
    const ccw = workspace.ccw(workspace.machine({ processes, npm: async () => ok('{}') }));
    const install = await ccw.inspect(undefined, 'install');
    assert.ok(install.items.some(item => item.id === 'settings' && item.canInstall));
    assert.equal(processes.mock.callCount(), 0);

    const request = { task: 'clean', selected: [{ id: 'data:cache' }] };
    const blocked = await ccw.plan(request);
    assert.equal(blocked.items[0].problem, problem);
    assert.equal((await ccw.apply(blocked.id)).state, 'failed');
    assert.equal(await fs.readFile(file, 'utf8'), 'keep');

    running = [];
    const approved = await ccw.plan(request);
    assertReadyPlan(approved, ['data:cache']);
    running = [processEntry];
    const result = await ccw.apply(approved.id);
    assert.equal(result.state, 'failed');
    assert.ok(result.items[0].effects.some(effect => effect.code === problem));
    assert.equal(await fs.readFile(file, 'utf8'), 'keep');
  });
}

test('清理默认返回并保留文件，明确确认后才永久删除', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const ccw = workspace.ccw(workspace.machine({ processes: async () => [] }));
  const apply = testContext.mock.method(ccw, 'apply');
  const file = path.join(workspace.claudeRoot, 'cache/a');
  await workspace.write(file, 'cached');
  function selectCache(page, change) {
    assert.match(page.title, /清理数据/);
    assert.deepEqual(
      page.rows.map(row => [row.label, row.checked]),
      [['缓存与日志', false]],
    );
    change({ kind: 'toggle', index: 0 });
    return 'submit';
  }
  const { screens } = await runMenu(ccw, '清理数据', [selectCache, 'cancel']);
  assert.equal(screens.length, 1);
  assert.match(screens[0].title, /^变更预览 · 清理数据.*仅清理所选类别/s);
  assert.match(screens[0].title, /永久删除.*保留程序、配置与凭据/);
  assert.deepEqual(screens[0].choices, ['确认永久删除', '返回修改']);
  assert.equal(apply.mock.callCount(), 0);
  assert.equal(await fs.readFile(file, 'utf8'), 'cached');

  const confirmed = await runMenu(ccw, '清理数据', [selectCache], { choose: () => 0 });
  assert.deepEqual(confirmed.screens[0], screens[0]);
  assert.equal(apply.mock.callCount(), 1);
  assert.match(confirmed.screens[1].title, /^运行结果 · 完成/);
  await assert.rejects(fs.lstat(file), { code: 'ENOENT' });
});

test('取消清理只停止后续删除，保留已完成结果', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const abort = new AbortController();
  const base = workspace.machine({ processes: async () => [] });
  const ccw = workspace.ccw({
    ...base,
    async removeFile(...args) {
      await base.removeFile(...args);
      abort.abort();
    },
  });
  const first = path.join(workspace.claudeRoot, 'cache/a'),
    second = path.join(workspace.claudeRoot, 'cache/b');
  await workspace.write(first, 'a');
  await workspace.write(second, 'b');
  const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:cache' }] });
  const result = await ccw.apply(plan.id, abort.signal);
  assert.equal(result.state, 'cancelled');
  assert.equal(await base.treeStamp(first), null);
  assert.equal(await fs.readFile(second, 'utf8'), 'b');
});

test('仅有项目记忆时历史不可清理，清理记忆不会删除历史目录', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const ccw = workspace.ccw(workspace.machine({ processes: async () => [] }));
  const memory = path.join(workspace.claudeRoot, 'projects/demo/memory');
  await fs.mkdir(memory, { recursive: true });
  let view = await ccw.inspect(undefined, 'data');
  assert.equal(view.items.find(item => item.id === 'data:history').canClean, false);
  assert.equal(view.items.find(item => item.id === 'data:memory').canClean, true);
  const history = path.join(workspace.claudeRoot, 'projects/demo/session.jsonl');
  await workspace.write(history, 'history');
  const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:memory' }] });
  assert.equal((await ccw.apply(plan.id)).state, 'done');
  assert.equal(await fs.readFile(history, 'utf8'), 'history');
  assert.equal(await workspace.machine().treeStamp(memory), null);
  view = await ccw.inspect(undefined, 'data');
  assert.equal(view.items.find(item => item.id === 'data:memory').canClean, false);
});

test('会话清理保留空项目记忆目录，预览明确说明跳过共享链接', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const ccw = workspace.ccw(workspace.machine({ processes: async () => [] }));
  const memory = path.join(workspace.claudeRoot, 'projects/demo/memory');
  await fs.mkdir(memory, { recursive: true });
  await workspace.write(path.join(workspace.claudeRoot, 'projects/demo/session.jsonl'), 'history');
  const shared = path.join(workspace.home, 'shared');
  await workspace.write(path.join(shared, 'keep'), 'shared');
  await fs.symlink(
    shared,
    path.join(workspace.claudeRoot, 'projects/demo/shared'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:history' }] });
  assert.match(describePlan(plan), /保留共享链接及其目标/);
  assert.equal((await ccw.apply(plan.id)).state, 'done');
  assert.ok((await fs.stat(memory)).isDirectory());
  assert.equal(await fs.readFile(path.join(shared, 'keep'), 'utf8'), 'shared');
  const view = await ccw.inspect(undefined, 'data');
  assert.equal(view.items.find(item => item.id === 'data:history').canClean, false);
});

for (const hasFile of [false, true])
  test(`清理失败保留权限原因，空目录也必须核验并允许重试：${hasFile}`, async testContext => {
    const workspace = await createTestEnvironment(testContext);
    const directory = path.join(workspace.claudeRoot, 'cache');
    await fs.mkdir(directory, { recursive: true });
    if (hasFile) await workspace.write(path.join(directory, 'a'), 'cache');
    const base = workspace.machine({ processes: async () => [] });
    let blocked = true;
    const ccw = workspace.ccw({
      ...base,
      removeFile: async (...args) => {
        if (blocked) throw Object.assign(new Error('fixture'), { code: 'EACCES' });
        return base.removeFile(...args);
      },
      removeEmptyDirectory: async (...args) => {
        if (blocked) throw Object.assign(new Error('fixture'), { code: 'EACCES' });
        return base.removeEmptyDirectory(...args);
      },
    });
    const request = { task: 'clean', selected: [{ id: 'data:cache' }] };
    const plan = await ccw.plan(request);
    assert.match(describePlan(plan), /1 个目录/);
    const failed = await ccw.apply(plan.id);
    assert.equal(failed.state, 'failed');
    assert.ok(failed.items[0].effects.some(effect => effect.state === 'failed' && effect.code === 'EACCES'));
    assert.ok(!failed.items[0].effects.some(effect => effect.code === 'cleanup-incomplete'));
    assert.ok((await fs.stat(directory)).isDirectory());
    blocked = false;
    const retry = await ccw.plan(request);
    assert.equal((await ccw.apply(retry.id)).state, 'done');
    assert.equal(await base.treeStamp(directory), null);
  });

async function writeCacheFiles(root, count) {
  const cache = path.join(root, 'cache');
  await fs.mkdir(cache, { recursive: true });
  await Promise.all(Array.from({ length: count }, (_, i) => fs.writeFile(path.join(cache, String(i)), 'data')));
  return cache;
}

test('批量清理限制摘要并发，按批检查进程并复用根目录清单', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const root = workspace.claudeRoot;
  testContext.mock.method(performance, 'now', () => 0);
  const count = 128;
  await writeCacheFiles(root, count);
  let checks = 0;
  let rootReads = 0;
  let active = 0;
  let maximumConcurrentHashes = 0;
  let hashes = 0;
  const base = workspace.machine({
    processes: async () => {
      checks++;
      return [];
    },
  });
  const ccw = workspace.ccw({
    ...base,
    entries: async directory => {
      if (directory === root) rootReads++;
      return base.entries(directory);
    },
    fingerprint: async (...args) => {
      hashes++;
      maximumConcurrentHashes = Math.max(maximumConcurrentHashes, ++active);
      try {
        return await base.fingerprint(...args);
      } finally {
        active--;
      }
    },
  });
  const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:cache' }] });
  assert.equal((await ccw.apply(plan.id)).state, 'done');
  assert.equal(checks, 4, '预览一次，执行 128 个文件和一个目录共三批');
  assert.ok(maximumConcurrentHashes > 1 && maximumConcurrentHashes <= 8);
  assert.equal(hashes, count * 2);
  assert.ok(rootReads > 0 && rootReads <= 4);
  assert.equal(await base.treeStamp(path.join(root, 'cache')), null);
});

test('清理记忆跳过会话子树，清理历史跳过记忆子树', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const base = workspace.machine({ processes: async () => [] });
  const root = path.join(workspace.claudeRoot, 'projects/demo');
  for (const [category, skip] of [
    ['memory', 'sessions'],
    ['history', 'memory'],
  ]) {
    const visited = [];
    const ccw = workspace.ccw({
      ...base,
      entries: async directory => {
        visited.push(directory);
        return base.entries(directory);
      },
    });
    for (const name of ['memory', 'sessions']) await workspace.write(path.join(root, name, 'sample'), 'data');
    const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:' + category }] });
    assert.equal((await ccw.apply(plan.id)).state, 'done');
    assert.ok(!visited.includes(path.join(root, skip)));
    assert.equal(await fs.readFile(path.join(root, skip, 'sample'), 'utf8'), 'data');
  }
});

for (const isDelayed of [false, true])
  test('批次边界发现 Claude 重启后停止清理 · ' + (isDelayed ? '时间' : '数量'), async testContext => {
    const workspace = await createTestEnvironment(testContext);
    let nowMs = 0;
    let removed = 0;
    testContext.mock.method(performance, 'now', () => nowMs);
    const base = workspace.machine({
      processes: async () => (removed ? [{ name: 'claude.exe', command: 'claude' }] : []),
    });
    const ccw = workspace.ccw({
      ...base,
      removeFile: async (...args) => {
        await base.removeFile(...args);
        removed++;
        if (isDelayed) nowMs += 1_000;
      },
    });
    const root = await writeCacheFiles(workspace.claudeRoot, isDelayed ? 2 : 65);
    const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:cache' }] });
    const result = await ccw.apply(plan.id);
    assert.equal(result.state, 'partial');
    assert.ok(result.items[0].effects.some(effect => effect.code === 'claude-running'));
    assert.equal(removed, isDelayed ? 1 : 64);
    assert.equal(createRunPresentation(plan, 'clean').result(result).rows[0].notice, '已删除 ' + removed + ' 个文件');
    assert.equal((await fs.readdir(root)).length, 1);
  });

for (const order of [
  ['history', 'memory'],
  ['memory', 'history'],
])
  test('合并清理只在最后移除共用项目目录 · ' + order.join('、'), async testContext => {
    const workspace = await createTestEnvironment(testContext);
    let checks = 0;
    const base = workspace.machine({
      processes: async () => {
        checks++;
        return [];
      },
    });
    const removed = [];
    const scans = [];
    const ccw = workspace.ccw({
      ...base,
      entries: directory => {
        scans.push(directory);
        return base.entries(directory);
      },
      removeEmptyDirectory: async directory => {
        removed.push(directory);
        await base.removeEmptyDirectory(directory);
      },
    });
    const root = path.join(workspace.claudeRoot, 'projects');
    for (const name of ['a/session.jsonl', 'a/memory/notes', 'b/memory/notes', 'c/logs/file', 'root.log'])
      await workspace.write(path.join(root, name), 'sample');
    const selected = order.map(name => ({ id: 'data:' + name }));
    const plan = await ccw.plan({ task: 'clean', selected });
    assert.equal(checks, 1);
    assert.ok(scans.includes(root));
    assert.equal(new Set(scans).size, scans.length);
    scans.length = 0;
    const result = await ccw.apply(plan.id);
    assert.equal(result.state, 'done');
    assert.ok(scans.includes(root));
    assert.equal(new Set(removed).size, removed.length);
    assert.equal(removed.at(-1), root);
    assert.equal(await base.treeStamp(root), null);
  });

test('合并清理仍保留跨类别的共享链接及父目录', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const base = workspace.machine({ processes: async () => [] });
  const ccw = workspace.ccw(base);
  const project = path.join(workspace.claudeRoot, 'projects/demo');
  const shared = path.join(workspace.home, 'shared');
  await workspace.write(path.join(shared, 'file'), 'keep');
  await workspace.write(path.join(project, 'history/session'), 'remove');
  await workspace.write(path.join(project, 'memory/note'), 'remove');
  await fs.symlink(shared, path.join(project, 'history/link'), process.platform === 'win32' ? 'junction' : 'dir');
  const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:history' }, { id: 'data:memory' }] });
  assert.equal((await ccw.apply(plan.id)).state, 'done');
  assert.equal(await fs.readFile(path.join(project, 'history/link/file'), 'utf8'), 'keep');
  assert.equal(await base.treeStamp(path.join(project, 'memory')), null);
});

test('清理执行共享查询会话，结束后立即关闭，下一次计划重新查询', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const sessions = [];
  const ccw = workspace.ccw(
    workspace.machine({
      processes: async options => {
        const session = options?.cleanupSession;
        if (session) assert.equal(session.aborted, false);
        sessions.push(session);
        return [];
      },
    }),
  );
  for (let i = 0; i < 2; i++) {
    for (const dir of ['cache', 'jobs']) await workspace.write(path.join(workspace.claudeRoot, dir, 'file'), 'data');
    const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:cache' }, { id: 'data:runtime' }] });
    assert.equal((await ccw.apply(plan.id)).state, 'done');
    const [preview, first, second] = sessions.slice(-3);
    assert.equal(preview, undefined);
    assert.ok(first);
    assert.equal(first, second);
    assert.equal(first.aborted, true);
  }
  assert.notEqual(sessions[1], sessions[4]);
});

test('移除空子目录后父目录拒绝写入时报告部分完成', async testContext => {
  const workspace = await createTestEnvironment(testContext);
  const root = path.join(workspace.claudeRoot, 'cache');
  const child = path.join(root, 'empty');
  await fs.mkdir(child, { recursive: true });
  const base = workspace.machine({ processes: async () => [] });
  const ccw = workspace.ccw({
    ...base,
    removeEmptyDirectory: async directory => {
      if (directory === root) throw Object.assign(new Error('fixture'), { code: 'EACCES' });
      await base.removeEmptyDirectory(directory);
    },
  });
  const plan = await ccw.plan({ task: 'clean', selected: [{ id: 'data:cache' }] });
  const result = await ccw.apply(plan.id);
  assert.equal(result.state, 'partial');
  assert.equal(await base.treeStamp(child), null);
  const row = createRunPresentation(plan, 'clean').result(result).rows[0];
  assert.equal(row.notice, '已删除 1 个目录');
  assert.match(row.status, /权限不足.*检查/);
  assert.deepEqual(result.items[0].effects, [
    { state: 'done', code: 'data-directory-removed', detail: child },
    { state: 'failed', code: 'EACCES' },
  ]);
});

for (const order of [
  ['history', 'memory'],
  ['memory', 'history'],
])
  test('保留前项受阻的项目目录并继续清理其他项目 · ' + order.join('、'), async testContext => {
    const workspace = await createTestEnvironment(testContext);
    const root = path.join(workspace.claudeRoot, 'projects');
    const paths = { history: 'session.jsonl', memory: 'memory/notes' };
    const blocked = path.join(root, 'a', paths[order[0]]);
    await workspace.write(blocked, 'keep');
    for (const project of ['a', 'b']) await workspace.write(path.join(root, project, paths[order[1]]), 'remove');
    const base = workspace.machine({ processes: async () => [] });
    const ccw = workspace.ccw({
      ...base,
      removeFile: async (file, stamp) => {
        if (file === blocked) throw Object.assign(new Error('fixture'), { code: 'EACCES' });
        await base.removeFile(file, stamp);
      },
    });
    const plan = await ccw.plan({ task: 'clean', selected: order.map(name => ({ id: 'data:' + name })) });
    const result = await ccw.apply(plan.id);
    assert.deepEqual(
      result.items.map(item => item.state),
      ['failed', 'done'],
    );
    assert.equal(await fs.readFile(blocked, 'utf8'), 'keep');
    assert.equal(await base.treeStamp(path.join(root, 'b')), null);
    assert.equal(await base.treeStamp(path.join(root, 'a', paths[order[1]])), null);
  });
