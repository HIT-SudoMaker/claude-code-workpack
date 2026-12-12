import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { describePlan } from '../dist/render.js';
import { createTestEnvironment, exists, ok, revision } from './test-environment.mjs';

const names = ['ssre2-design', 'ssre2-review'];
const suite = 'skill-set:ssre2';

/** 模拟 Windows 文本和二进制文件暂存 */
async function createStagedSkillsScenario(testContext) {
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
      async treeStamp(file, signal) {
        state.beforeStamp?.(file);
        return base.treeStamp(file, signal);
      },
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
  const scenario = await createStagedSkillsScenario(testContext);
  assert.equal(await exists(scenario.root), false);
  assert.equal((await scenario.apply()).state, 'done');
  const before = await scenario.read(scenario.records);
  scenario.state.writes.length = 0;
  scenario.state.beforeStage = () => {
    throw new Error('skill-source-unavailable');
  };
  const plan = await scenario.plan();
  assert.match(describePlan(plan), /替换失败时的保留位置/);
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'failed');
  assert.deepEqual(scenario.state.writes, []);
  assert.deepEqual(await scenario.read(scenario.records), before);
  assert.equal(await scenario.manifest(names[0]), names[0] + ' 1');
});

for (const [label, expires, aborts, expectedProblem] of [
  ['系统拒绝写入', false, false, 'EACCES'],
  ['目标核验超时', true, false, 'verification-timeout'],
  ['取消后目标核验超时', true, true, 'cancelled'],
])
  test(`旧树已移出，${label}时报告可恢复位置和原因`, async testContext => {
    const scenario = await createStagedSkillsScenario(testContext);
    assert.equal((await scenario.apply()).state, 'done');
    const records = await scenario.read(scenario.records);
    const abort = new AbortController();
    const target = scenario.target(names[0]);
    let nowMs = 0;
    let moved = false;
    let deadlineReached = false;
    testContext.mock.method(performance, 'now', () => nowMs);
    scenario.state.generation = 2;
    scenario.state.writes.length = 0;
    scenario.state.replace = async (base, file, _files, before, preserveAt) => {
      assert.ok(preserveAt);
      await base.removeTree(file, before, preserveAt);
      moved = true;
      if (aborts) {
        abort.abort();
        throw new Error('cancelled');
      }
      throw Object.assign(new Error('fixture'), { code: 'EACCES' });
    };
    scenario.state.beforeStamp = file => {
      if (moved && expires && !deadlineReached && file === target) {
        deadlineReached = true;
        nowMs += 31_000;
      }
    };
    const plan = await scenario.plan();
    const backup = plan.items[0].changes.find(change => change.code === 'skill-recovery-location').detail;
    const result = await scenario.ccw.apply(plan.id, abort.signal);
    assert.equal(deadlineReached, expires);
    assert.deepEqual(scenario.state.writes, [target]);
    assert.equal(result.state, aborts ? 'cancelled' : 'partial');
    assert.equal(result.items[0].state, 'partial');
    assert.deepEqual(result.items[0].effects, [
      { state: 'kept', code: 'preserved-at', detail: backup },
      { state: aborts ? 'skipped' : 'failed', code: expectedProblem },
    ]);
    assert.equal(await fs.readFile(path.join(backup, 'SKILL.md'), 'utf8'), names[0] + ' 1');
    assert.equal(await scenario.manifest(names[1]), names[1] + ' 1');
    assert.deepEqual(await scenario.read(scenario.records), records);
  });

test('候选已发布但写入回执丢失，按实际内容登记并清理保留副本', async testContext => {
  const scenario = await createStagedSkillsScenario(testContext);
  assert.equal((await scenario.apply()).state, 'done');
  scenario.state.generation = 2;
  scenario.state.replace = async (base, ...args) => {
    await base.replaceTree(...args);
    throw new Error('receipt-lost');
  };
  const result = await scenario.apply();
  assert.equal(result.state, 'done');
  assert.deepEqual(await fs.readdir(scenario.root), names);
  assert.equal(await scenario.manifest(names[0]), names[0] + ' 2');
  assert.deepEqual(Object.keys(await scenario.read(scenario.records)).sort(), names.map(scenario.target));
  assert.deepEqual(await fs.readdir(path.dirname(scenario.records)), ['sources.json']);
});

test('旧受管链接按入口替换，候选部署不触碰共享文件', async testContext => {
  const scenario = await createStagedSkillsScenario(testContext);
  const name = names[0];
  const shared = path.join(scenario.home, '.agents', 'skills', name);
  await scenario.write(path.join(shared, 'SKILL.md'), 'shared content');
  await fs.mkdir(scenario.root, { recursive: true });
  await fs.symlink(shared, scenario.target(name), process.platform === 'win32' ? 'junction' : 'dir');
  await scenario.json(path.join(scenario.home, '.agents', '.skill-lock.json'), {
    skills: { [name]: { sourceType: 'github', source: 'HIT-SudoMaker/ssre2-skills' } },
  });
  assert.equal((await scenario.apply()).state, 'done');
  assert.equal((await fs.lstat(scenario.target(name))).isSymbolicLink(), false);
  assert.equal(await fs.readFile(path.join(shared, 'SKILL.md'), 'utf8'), 'shared content');
  assert.deepEqual(await fs.readdir(path.dirname(scenario.records)), ['sources.json']);
});

test('写入中取消只核验已提交目标，保留旧副本且不派发后续目标', async testContext => {
  const scenario = await createStagedSkillsScenario(testContext);
  assert.equal((await scenario.apply()).state, 'done');
  const abort = new AbortController();
  scenario.state.generation = 2;
  scenario.state.writes.length = 0;
  scenario.state.replace = async (base, ...args) => {
    await base.replaceTree(...args);
    abort.abort();
  };
  const plan = await scenario.plan();
  const result = await scenario.ccw.apply(plan.id, abort.signal);
  assert.equal(result.state, 'cancelled');
  assert.deepEqual(scenario.state.writes, [scenario.target(names[0])]);
  assert.equal(await scenario.manifest(names[0]), names[0] + ' 2');
  assert.equal(await scenario.manifest(names[1]), names[1] + ' 1');
  assert.ok(result.items[0].effects.some(effect => effect.code === 'preserved-at'));
  scenario.state.replace = undefined;
  scenario.state.writes.length = 0;
  const recovery = await scenario.plan();
  assert.match(describePlan(recovery), /核对并登记现有技能/);
  assert.equal((await scenario.ccw.apply(recovery.id)).state, 'done');
  assert.deepEqual(scenario.state.writes, [scenario.target(names[1])]);
  assert.equal(await scenario.manifest(names[1]), names[1] + ' 2');
});

test('来源登记失败后重新计划可核对一致的文件，保留不同的本地内容', async testContext => {
  const scenario = await createStagedSkillsScenario(testContext);
  const member = suite;
  scenario.faults.editJson.set(scenario.records, new Error('source-metadata-unavailable'));
  const first = await scenario.apply(member);
  assert.equal(first.state, 'done');
  assert.ok(first.items[0].effects.some(effect => effect.code === 'source-metadata-unavailable'));
  scenario.faults.editJson.delete(scenario.records);
  const plan = await scenario.plan(member);
  assert.match(describePlan(plan), /核对并登记现有技能/);
  scenario.state.writes.length = 0;
  assert.equal((await scenario.ccw.apply(plan.id)).state, 'done');
  assert.deepEqual(scenario.state.writes, []);
  assert.ok((await scenario.read(scenario.records))[scenario.target(names[0])]);

  await scenario.write(path.join(scenario.target(names[1]), 'SKILL.md'), 'hand-written');
  const blocked = await scenario.plan();
  assert.equal(blocked.items[0].problem, 'local-edits-preserved');
  const result = await scenario.ccw.apply(blocked.id);
  assert.equal(result.state, 'failed');
  assert.equal(await scenario.manifest(names[1]), 'hand-written');
  assert.deepEqual(scenario.state.writes, []);
});
