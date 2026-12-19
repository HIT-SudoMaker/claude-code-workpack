import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { createTestEnvironment, exists, ok, revision } from './test-environment.mjs';

const names = ['ssre2-design', 'ssre2-review'];
const repository = 'https://github.com/HIT-SudoMaker/ssre2-skills';
const linkKind = process.platform === 'win32' ? 'junction' : 'dir';
const sharedRecord = { sourceType: 'github', source: 'HIT-SudoMaker/ssre2-skills' };

/** 记录技能移出、登记和备份清理 */
async function scenario(testContext, { sharedRoot = false } = {}) {
  const workspace = await createTestEnvironment(testContext);
  const claudeRoot = sharedRoot ? path.join(workspace.home, '.agents') : workspace.claudeRoot;
  const root = path.join(claudeRoot, 'skills');
  const target = name => path.join(root, name);
  const manifest = directory => fs.readFile(path.join(directory, 'SKILL.md'), 'utf8');
  const records = path.join(workspace.home, '.ccw', 'sources.json');
  const lock = path.join(workspace.home, '.agents', '.skill-lock.json');
  const shared = path.join(workspace.home, '.agents', 'skills', names[0]);
  const entry = target(names[0]);
  const events = [];
  const inputs = new Map(names.map(name => [name, [{ path: 'SKILL.md', data: Buffer.from(name) }]]));
  const hooks = {};
  const base = workspace.machine({
    execute: async () => ok(revision),
    skillSource: async () => {
      const members = names.map(name => ({ name, path: name, hasDuplicates: false }));
      events.push('stage');
      return { members, payloads: inputs };
    },
  });
  const machine = {
    ...base,
    async treeStamp(file, signal) {
      hooks.beforeStamp?.(file);
      return base.treeStamp(file, signal);
    },
    async replaceTree(file, files, before, backup) {
      events.push(path.basename(file));
      if (hooks.replace) return hooks.replace(file, files, before, backup);
      return base.replaceTree(file, files, before, backup);
    },
    async editJson(file, update) {
      events.push('record');
      if (hooks.record) return hooks.record(file, update);
      return base.editJson(file, update);
    },
    async removeTree(file, before, preserveAt) {
      events.push('cleanup');
      if (hooks.cleanup) return hooks.cleanup(file, before);
      return base.removeTree(file, before, preserveAt);
    },
  };
  const ccw = workspace.ccw(machine, { claudeRoot });
  const plan = () => ccw.plan({ task: 'install', selected: [{ id: 'skill-set:ssre2' }] });
  const install = async signal => {
    const approved = await plan();
    assert.equal(approved.items[0].problem, null);
    return ccw.apply(approved.id, signal);
  };
  const record = stamp => ({ repository, revision, stamp });
  const seedDirectories = async () => {
    const prior = {};
    for (const name of names) {
      const directory = target(name);
      await workspace.write(path.join(directory, 'SKILL.md'), 'old ' + name);
      await workspace.write(path.join(directory, 'obsolete'), name);
      prior[directory] = record(await base.treeStamp(directory));
    }
    await workspace.json(records, prior);
    return prior;
  };
  const seedLink = async ({ directory = shared, content = 'old', proof = 'tree', source = sharedRecord } = {}) => {
    await workspace.write(path.join(directory, 'SKILL.md'), content);
    await fs.mkdir(root, { recursive: true });
    await fs.symlink(directory, entry, linkKind);
    if (source) await workspace.json(lock, { skills: { [names[0]]: source } });
    if (proof === 'none') return;
    const stamp = proof === 'old' ? 'e'.repeat(64) : await base.treeStamp(proof === 'entry' ? entry : directory);
    await workspace.json(records, { [entry]: record(stamp) });
  };
  return {
    ...workspace,
    claudeRoot,
    target,
    shared,
    entry,
    lock,
    records,
    manifest,
    hooks,
    events,
    base,
    ccw,
    plan,
    install,
    inputs,
    seedDirectories,
    seedLink,
  };
}

const paths = (effects, code) => effects.filter(effect => effect.code === code).map(effect => effect.detail);

for (const [label, task, id] of [
  ['安装套件', 'install', 'skill-set:ssre2'],
  ['单独移出成员', 'uninstall', 'skill:ssre2-design'],
  ['移出整套', 'uninstall', 'skill-set:ssre2'],
])
  test(`Claude 技能根与共享技能根相同时拒绝${label}，即使来源登记和摘要相符`, async testContext => {
    const run = await scenario(testContext, { sharedRoot: true });
    const before = await run.seedDirectories();
    const plan = await run.ccw.plan({ task, selected: [{ id }] });
    assert.equal(plan.items[0].problem, 'invalid-config-root');
    assert.equal((await run.ccw.apply(plan.id)).state, 'failed');
    assert.ok(run.events.every(event => event === 'stage'));
    for (const name of names) assert.equal(await run.base.treeStamp(run.target(name)), before[run.target(name)].stamp);
    assert.deepEqual(await run.read(run.records), before);
  });

for (const [label, proof, content] of [
  ['共享树匹配旧登记', 'tree', 'old'],
  ['共享树仅匹配候选', 'old', names[0]],
  ['无登记但锁与共享路径一致', 'none', 'shared'],
])
  test(`${label}时预览链接转副本，执行保留共享目录和锁`, async testContext => {
    const run = await scenario(testContext);
    await run.seedLink({ proof, content });
    const lock = await fs.readFile(run.lock);
    const plan = await run.plan();
    assert.equal(plan.items[0].problem, null);
    assert.deepEqual(paths(plan.items[0].changes, 'skill-preview-copy'), [names[0]]);
    assert.deepEqual(run.events, ['stage']);
    assert.equal((await fs.lstat(run.entry)).isSymbolicLink(), true);
    assert.equal((await run.ccw.apply(plan.id)).state, 'done');
    assert.deepEqual(run.events, ['stage', ...names, 'record', 'cleanup']);
    assert.equal((await fs.lstat(run.entry)).isDirectory(), true);
    assert.equal(await run.manifest(run.entry), names[0]);
    assert.equal(await run.manifest(run.shared), content);
    assert.deepEqual(await fs.readFile(run.lock), lock);
  });

for (const cause of ['目标与两份证据都不同', '错锁', '无锁', '错路径', '树内链接'])
  test(`入口摘要不匹配且${cause}时整套保留`, async testContext => {
    const run = await scenario(testContext);
    const directory = cause === '错路径' ? path.join(run.home, 'external') : run.shared;
    const source =
      cause === '无锁' ? null : cause === '错锁' ? { ...sharedRecord, source: 'other/owner' } : sharedRecord;
    await run.seedLink({ directory, source, proof: cause === '目标与两份证据都不同' ? 'old' : 'tree' });
    if (cause === '树内链接') {
      await fs.symlink(run.home, path.join(directory, 'nested'), linkKind);
      const records = await run.read(run.records);
      records[run.entry].stamp = await run.base.treeStamp(directory);
      await run.json(run.records, records);
    }
    const plan = await run.plan();
    assert.equal(plan.items[0].problem, 'local-edits-preserved');
    assert.match(plan.items[0].title, /ssre2-design/);
    assert.equal((await run.ccw.apply(plan.id)).state, 'failed');
    assert.equal((await fs.lstat(run.entry)).isSymbolicLink(), true);
    assert.equal(await run.manifest(directory), 'old');
    assert.equal(await exists(run.target(names[1])), false);
    assert.ok(run.events.every(event => event === 'stage'));
  });

for (const change of ['目标内容', '链接指向', '同源锁', '登记', '候选字节'])
  test(`预览后${change}变化时不再转换链接`, async testContext => {
    const run = await scenario(testContext);
    await run.seedLink({ content: names[0], proof: 'old' });
    const plan = await run.plan();
    assert.equal(plan.items[0].problem, null);
    if (change === '目标内容') await run.write(path.join(run.shared, 'SKILL.md'), 'external edit');
    if (change === '同源锁')
      await run.json(run.lock, { skills: { [names[0]]: { ...sharedRecord, commit: 'changed' } } });
    if (change === '登记') await run.json(run.records, {});
    if (change === '候选字节') run.inputs.get(names[1])[0].data.fill(123);
    if (change === '链接指向') {
      const other = path.join(run.home, 'other');
      await run.write(path.join(other, 'SKILL.md'), names[0]);
      await fs.unlink(run.entry);
      await fs.symlink(other, run.entry, linkKind);
    }
    const result = await run.ccw.apply(plan.id);
    assert.equal(result.state, 'failed');
    assert.deepEqual(result.items[0].effects, [{ state: 'failed', code: 'target-changed' }]);
    assert.equal((await fs.lstat(run.entry)).isSymbolicLink(), true);
    assert.deepEqual(run.events, ['stage']);
  });

test('内容一致时跳过受管技能，仅补记缺少的登记，再次预览和执行均不写入', async testContext => {
  const run = await scenario(testContext);
  assert.equal((await run.install()).state, 'done');
  const records = await run.read(run.records);
  delete records[run.entry];
  await run.json(run.records, records);
  run.events.length = 0;
  const plan = await run.plan();
  const changes = plan.items[0].changes;
  assert.deepEqual(paths(changes, 'skill-preview-confirm'), [names[0]]);
  assert.deepEqual(paths(changes, 'skill-preview-current'), [names[1]]);
  assert.equal(paths(changes, 'skill-recovery-location').length, 0);
  assert.equal((await run.ccw.apply(plan.id)).state, 'done');
  assert.deepEqual(run.events, ['stage', 'record']);
  assert.ok((await run.read(run.records))[run.entry]);
  run.events.length = 0;
  const again = await run.plan();
  assert.deepEqual(paths(again.items[0].changes, 'skill-preview-current'), names);
  assert.equal((await run.ccw.apply(again.id)).state, 'done');
  assert.deepEqual(run.events, ['stage']);
  const stale = await run.plan();
  await run.write(path.join(run.entry, 'local'), 'edited');
  assert.equal((await run.ccw.apply(stale.id)).state, 'failed');
  assert.deepEqual(run.events, ['stage', 'stage']);
});

test('上游提交变化但文件相同只更新登记，不替换文件', async testContext => {
  const run = await scenario(testContext);
  await run.install();
  const records = await run.read(run.records);
  for (const record of Object.values(records)) record.revision = 'a'.repeat(40);
  await run.json(run.records, records);
  run.events.length = 0;
  const plan = await run.plan();
  assert.equal(plan.items[0].action, 'register');
  assert.deepEqual(paths(plan.items[0].changes, 'skill-preview-confirm'), names);
  assert.equal((await run.ccw.apply(plan.id)).state, 'done');
  assert.deepEqual(run.events, ['stage', 'record']);
  for (const record of Object.values(await run.read(run.records))) assert.equal(record.revision, revision);
});

test('最后一个候选缺失时首个旧入口与登记均未移动', async testContext => {
  const run = await scenario(testContext);
  const before = await run.seedDirectories();
  run.inputs.delete(names[1]);
  const plan = await run.plan();
  assert.equal(plan.items[0].problem, 'skill-payload-missing');
  const result = await run.ccw.apply(plan.id);
  assert.equal(result.state, 'failed');
  assert.deepEqual(result.items[0].effects, [{ state: 'failed', code: 'skill-payload-missing' }]);
  assert.deepEqual(run.events, ['stage']);
  for (const name of names) assert.equal(await run.manifest(run.target(name)), 'old ' + name);
  assert.deepEqual(await run.read(run.records), before);
});

for (const cancel of [false, true])
  test(`第二个旧入口移出后${cancel ? '取消' : '写入失败'}，保留两个副本并标明未完成登记`, async testContext => {
    const run = await scenario(testContext);
    const before = await run.seedDirectories();
    const abort = new AbortController();
    run.hooks.replace = async (file, files, stamp, backup) => {
      if (file === run.entry) return run.base.replaceTree(file, files, stamp, backup);
      await run.base.removeTree(file, stamp, backup);
      if (cancel) abort.abort();
      throw new Error(cancel ? 'cancelled' : 'write-failed');
    };
    const result = await run.install(abort.signal);
    assert.equal(result.state, cancel ? 'cancelled' : 'partial');
    assert.equal(result.items[0].state, 'partial');
    const effects = result.items[0].effects;
    assert.deepEqual(paths(effects, 'skill-installed'), [names[0]]);
    assert.deepEqual(paths(effects, 'source-metadata-unavailable'), [names[0]]);
    const backups = paths(effects, 'preserved-at');
    assert.equal(backups.length, 2);
    for (const [index, backup] of backups.entries()) assert.equal(await run.manifest(backup), 'old ' + names[index]);
    assert.equal(await run.manifest(run.entry), names[0]);
    assert.equal(await exists(path.join(run.entry, 'obsolete')), false);
    assert.equal(await exists(run.target(names[1])), false);
    assert.deepEqual(await run.read(run.records), before);
    assert.deepEqual(run.events, ['stage', ...names]);
  });

test('登记返回成功但未落盘时保留全部副本，读回后才能清理', async testContext => {
  const run = await scenario(testContext);
  const before = await run.seedDirectories();
  run.hooks.record = async () => {};
  const result = await run.install();
  const effects = result.items[0].effects;
  assert.deepEqual(paths(effects, 'skill-installed'), names);
  assert.deepEqual(paths(effects, 'source-metadata-unavailable'), [names.join('、')]);
  const backups = paths(effects, 'preserved-at');
  assert.equal(backups.length, 2);
  for (const [index, backup] of backups.entries()) assert.equal(await run.manifest(backup), 'old ' + names[index]);
  assert.deepEqual(await run.read(run.records), before);
  assert.deepEqual(run.events, ['stage', ...names, 'record']);
});

test('已登记的非标准指向仅保留入口，登记失败不改共享文件', async testContext => {
  const run = await scenario(testContext);
  const directory = path.join(run.home, 'external');
  await run.seedLink({ directory, proof: 'entry', source: null });
  run.hooks.record = async () => {
    throw new Error('source-metadata-unavailable');
  };
  const result = await run.install();
  const effects = result.items[0].effects;
  assert.deepEqual(paths(effects, 'source-metadata-unavailable'), [names.join('、')]);
  const [backup] = paths(effects, 'skill-link-preserved-at');
  assert.equal((await fs.lstat(backup)).isSymbolicLink(), true);
  assert.equal(await fs.realpath(backup), await fs.realpath(directory));
  assert.equal(await run.manifest(directory), 'old');
  assert.equal((await fs.lstat(run.entry)).isDirectory(), true);
});

test('登记期间已有成员被并发修改时保留旧副本，不覆盖编辑', async testContext => {
  const run = await scenario(testContext);
  await run.seedDirectories();
  run.hooks.record = async (file, update) => {
    await run.base.editJson(file, update);
    await run.write(path.join(run.entry, 'SKILL.md'), 'external edit');
  };
  const result = await run.install();
  assert.equal(result.state, 'partial');
  assert.equal(paths(result.items[0].effects, 'preserved-at').length, 2);
  assert.equal(await run.manifest(run.entry), 'external edit');
  assert.deepEqual(run.events, ['stage', ...names, 'record']);
});

test('清理时发现副本内容改变，停止清理且仅列出仍可核验的副本', async testContext => {
  const run = await scenario(testContext);
  await run.seedDirectories();
  const plan = await run.plan();
  const [first, second] = paths(plan.items[0].changes, 'skill-recovery-location');
  run.hooks.cleanup = async (file, stamp) => {
    await run.write(path.join(file, 'SKILL.md'), 'external edit');
    await run.base.removeTree(file, stamp);
  };
  const result = await run.ccw.apply(plan.id);
  assert.equal(result.state, 'partial');
  assert.deepEqual(paths(result.items[0].effects, 'preserved-at'), [second]);
  assert.equal(await run.manifest(first), 'external edit');
  assert.equal(await run.manifest(second), 'old ' + names[1]);
  assert.deepEqual(run.events, ['stage', ...names, 'record', 'cleanup']);
});

for (const lost of ['正式目录', '来源登记'])
  test(`清理 Design 副本期间 Review 的${lost}消失，保留 Review 的旧副本`, async testContext => {
    const run = await scenario(testContext);
    await run.seedDirectories();
    const plan = await run.plan();
    const [first, second] = paths(plan.items[0].changes, 'skill-recovery-location');
    const review = run.target(names[1]);
    run.hooks.cleanup = async (file, stamp) => {
      await run.base.removeTree(file, stamp);
      if (file !== first) return;
      if (lost === '正式目录') await fs.rename(review, path.join(run.home, 'moved-review'));
      else
        await run.base.editJson(run.records, records => {
          delete records[review];
        });
    };
    const result = await run.ccw.apply(plan.id);
    assert.equal(result.state, 'partial');
    assert.deepEqual(paths(result.items[0].effects, 'preserved-at'), [second]);
    assert.equal(await exists(first), false);
    assert.equal(await run.manifest(second), 'old ' + names[1]);
    if (lost === '正式目录') assert.equal(await exists(review), false);
    else assert.equal((await run.read(run.records))[review], undefined);
    assert.deepEqual(run.events, ['stage', ...names, 'record', 'cleanup']);
  });

test('清理前已消失的副本在报告时无法读取，不得沿用首次核验的保留位置', async testContext => {
  const run = await scenario(testContext);
  await run.seedDirectories();
  const plan = await run.plan();
  const [first, second] = paths(plan.items[0].changes, 'skill-recovery-location');
  run.hooks.record = async (file, update) => {
    await run.base.editJson(file, update);
    await fs.rename(first, path.join(run.home, 'moved-design'));
    let observedMissing = false;
    run.hooks.beforeStamp = location => {
      if (location !== first) return;
      if (observedMissing) throw Object.assign(new Error('fixture'), { code: 'EACCES' });
      observedMissing = true;
    };
  };
  const result = await run.ccw.apply(plan.id);
  assert.equal(result.state, 'partial');
  assert.deepEqual(paths(result.items[0].effects, 'preserved-at'), [second]);
  assert.equal(await exists(first), false);
  assert.equal(await run.manifest(second), 'old ' + names[1]);
  assert.deepEqual(run.events, ['stage', ...names, 'record']);
});
