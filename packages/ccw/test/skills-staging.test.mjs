import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { describePlan } from '../dist/render.js';
import { createTestEnvironment, exists, ok, revision } from './test-environment.mjs';

const names = ['ssre2-design', 'ssre2-review'];
const suite = 'skill-set:ssre2';

async function scenario(testContext) {
  const workspace = await createTestEnvironment(testContext);
  const root = path.join(workspace.claudeRoot, 'skills');
  const records = path.join(workspace.home, '.ccw', 'sources.json');
  const target = name => path.join(root, name);
  const payload = (name, generation) => [
    { path: 'SKILL.md', data: Buffer.from(name + ' ' + generation) },
    { path: 'references/body.bin', data: Buffer.from([0, 255, generation]) },
  ];
  const state = { generation: 1, writes: [] };
  const base = workspace.machine({
    execute: async () => ok(revision),
    skillSource: async ({ address, revision: requestedRevision, selected }) => {
      assert.match(address, /ssre2-skills/);
      assert.equal(requestedRevision, revision);
      const members = names.map(name => ({ name, path: 'nested/' + name, hasDuplicates: false }));
      if (!selected) return { members, payloads: new Map() };
      await state.beforeStage?.();
      return {
        members,
        payloads: new Map(selected.map(name => [name, payload(name, state.generation)])),
      };
    },
  });
  const ccw = workspace.ccw(
    {
      ...base,
      async replaceTree(file, files, before, preserveAt) {
        state.writes.push(file);
        if (state.replace) await state.replace(base, file, files, before, preserveAt);
        else await base.replaceTree(file, files, before, preserveAt);
      },
    },
    { platform: 'win32' },
  );
  const plan = (id = suite) => ccw.plan({ task: 'install', selected: [{ id }] });
  const manifest = name => fs.readFile(path.join(target(name), 'SKILL.md'), 'utf8');
  const apply = async id => {
    const prepared = await plan(id);
    assert.equal(prepared.items[0].problem, null);
    return ccw.apply(prepared.id);
  };
  return { ...workspace, ccw, plan, apply, state, target, records, manifest, root };
}

test('候选获取失败时未改动旧技能或登记', async testContext => {
  const work = await scenario(testContext);
  assert.equal(await exists(work.root), false);
  assert.equal((await work.apply()).state, 'done');
  const before = await work.read(work.records);
  work.state.writes.length = 0;
  work.state.beforeStage = () => {
    throw new Error('skill-source-unavailable');
  };
  const plan = await work.plan();
  assert.match(describePlan(plan), /替换失败时的保留位置/);
  assert.equal((await work.ccw.apply(plan.id)).state, 'failed');
  assert.deepEqual(work.state.writes, []);
  assert.deepEqual(await work.read(work.records), before);
  assert.equal(await work.manifest(names[0]), names[0] + ' 1');
});

test('旧树移出后提交失败时报告原内容可恢复的位置', async testContext => {
  const work = await scenario(testContext);
  assert.equal((await work.apply()).state, 'done');
  work.state.generation = 2;
  work.state.replace = async (base, file, _files, before, preserveAt) => {
    assert.ok(preserveAt);
    await base.removeTree(file, before, preserveAt);
    throw new Error('operation-unconfirmed');
  };
  const plan = await work.plan();
  const backup = plan.items[0].changes.find(change => change.code === 'skill-recovery-location').detail;
  const result = await work.ccw.apply(plan.id);
  assert.equal(result.items[0].state, 'partial');
  assert.ok(result.items[0].effects.some(effect => effect.code === 'preserved-at' && effect.detail === backup));
  assert.equal(await fs.readFile(path.join(backup, 'SKILL.md'), 'utf8'), names[0] + ' 1');
  assert.equal(await work.manifest(names[1]), names[1] + ' 1');
});

test('候选已发布但写入回执丢失，按实际内容登记并清理保留副本', async testContext => {
  const work = await scenario(testContext);
  assert.equal((await work.apply()).state, 'done');
  work.state.generation = 2;
  work.state.replace = async (base, ...args) => {
    await base.replaceTree(...args);
    throw new Error('receipt-lost');
  };
  const result = await work.apply();
  assert.equal(result.state, 'done');
  assert.deepEqual(await fs.readdir(work.root), names);
  assert.equal(await work.manifest(names[0]), names[0] + ' 2');
  assert.deepEqual(Object.keys(await work.read(work.records)).sort(), names.map(work.target));
  assert.deepEqual(await fs.readdir(path.dirname(work.records)), ['sources.json']);
});

test('旧受管链接按入口替换，候选部署不触碰共享文件', async testContext => {
  const work = await scenario(testContext);
  const name = names[0];
  const shared = path.join(work.home, '.agents', 'skills', name);
  await work.write(path.join(shared, 'SKILL.md'), 'shared content');
  await fs.mkdir(work.root, { recursive: true });
  await fs.symlink(shared, work.target(name), process.platform === 'win32' ? 'junction' : 'dir');
  await work.json(path.join(work.home, '.agents', '.skill-lock.json'), {
    skills: { [name]: { sourceType: 'github', source: 'HIT-SudoMaker/ssre2-skills' } },
  });
  assert.equal((await work.apply('skill:' + name)).state, 'done');
  assert.equal((await fs.lstat(work.target(name))).isSymbolicLink(), false);
  assert.equal(await fs.readFile(path.join(shared, 'SKILL.md'), 'utf8'), 'shared content');
  assert.deepEqual(await fs.readdir(path.dirname(work.records)), ['sources.json']);
});

test('写入中取消只核验已提交目标，保留旧副本且不派发后续目标', async testContext => {
  const work = await scenario(testContext);
  assert.equal((await work.apply()).state, 'done');
  const abort = new AbortController();
  work.state.generation = 2;
  work.state.writes.length = 0;
  work.state.replace = async (base, ...args) => {
    await base.replaceTree(...args);
    abort.abort();
  };
  const plan = await work.plan();
  const result = await work.ccw.apply(plan.id, abort.signal);
  assert.equal(result.state, 'cancelled');
  assert.deepEqual(work.state.writes, [work.target(names[0])]);
  assert.equal(await work.manifest(names[0]), names[0] + ' 2');
  assert.equal(await work.manifest(names[1]), names[1] + ' 1');
  assert.ok(result.items[0].effects.some(effect => effect.code === 'preserved-at'));
  work.state.replace = undefined;
  work.state.writes.length = 0;
  const recovery = await work.plan();
  assert.match(describePlan(recovery), /核对并登记现有技能/);
  assert.equal((await work.ccw.apply(recovery.id)).state, 'done');
  assert.deepEqual(work.state.writes, [work.target(names[1])]);
  assert.equal(await work.manifest(names[1]), names[1] + ' 2');
});

test('来源登记失败后重新计划可核对一致的文件，保留不同的本地内容', async testContext => {
  const work = await scenario(testContext);
  const member = 'skill:' + names[0];
  work.faults.editJson.set(work.records, new Error('source-metadata-unavailable'));
  const first = await work.apply(member);
  assert.equal(first.state, 'done');
  assert.ok(first.items[0].effects.some(effect => effect.code === 'source-metadata-unavailable'));
  work.faults.editJson.delete(work.records);
  const plan = await work.plan(member);
  assert.match(describePlan(plan), /核对并登记现有技能/);
  work.state.writes.length = 0;
  assert.equal((await work.ccw.apply(plan.id)).state, 'done');
  assert.deepEqual(work.state.writes, []);
  assert.ok((await work.read(work.records))[work.target(names[0])]);

  await work.write(path.join(work.target(names[1]), 'SKILL.md'), 'hand-written');
  const result = await work.apply();
  assert.equal(result.state, 'failed');
  assert.equal(await work.manifest(names[1]), 'hand-written');
  assert.deepEqual(work.state.writes, []);
});
