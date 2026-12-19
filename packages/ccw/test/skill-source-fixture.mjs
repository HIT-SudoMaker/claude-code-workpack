import assert from 'node:assert/strict';
import { revision } from './test-environment.mjs';

/** 模拟固定提交查询和隔离暂存 */
export function createSkillSourceFixture() {
  const state = {
    names: {
      mattpocock: ['tdd', 'code-review', 'setup-pre-commit'],
      ssre2: ['ssre2-design', 'ssre2-review'],
      bundled: ['amirc-research'],
    },
    generation: 'first',
    failSource: false,
    requests: [],
  };
  async function skillSource(request, options) {
    const { address } = request;
    state.requests.push(structuredClone(request));
    if (state.failSource) throw new Error('skill-source-unavailable');
    const id = address.includes('mattpocock') ? 'mattpocock' : address.includes('ssre2-skills') ? 'ssre2' : 'bundled';
    if (id === 'ssre2') assert.ok(address.includes('/tree/' + request.revision));
    const all = state.names[id];
    const members = all.map(name => ({
      name,
      path: 'skills/' + name,
      hasDuplicates: false,
    }));
    const payloads = new Map();
    await state.beforeStage?.(request, options);
    for (const name of all) {
      payloads.set(name.toLowerCase().replaceAll(' ', '-'), [
        {
          path: 'SKILL.md',
          data: Buffer.from(`---\nname: ${name}\ndescription: fixture\n---\n${state.generation}\n`),
        },
        { path: 'assets/icon.bin', data: Buffer.from([0, 128, 255]) },
      ]);
    }
    return { members, payloads, ...(id === 'bundled' ? {} : { revision: request.revision ?? revision }) };
  }
  return { state, skillSource };
}
