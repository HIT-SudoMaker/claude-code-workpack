import assert from 'node:assert/strict';

/** 模拟固定提交查询和隔离暂存 */
export function createSkillSourceFixture() {
  const state = {
    names: { mattpocock: ['tdd', 'code-review'], ssre2: ['ssre2-design', 'ssre2-review'], bundled: ['amirc-research'] },
    mattOther: ['setup-pre-commit'],
    generation: 'first',
    failSource: false,
    requests: [],
  };
  async function skillSource(request, options) {
    const { address, selected } = request;
    state.requests.push(structuredClone(request));
    if (state.failSource) throw new Error('skill-source-unavailable');
    const id = address.includes('mattpocock') ? 'mattpocock' : address.includes('ssre2-skills') ? 'ssre2' : 'bundled';
    if (id !== 'bundled') assert.ok(address.includes('/tree/' + request.revision));
    const main = state.names[id];
    const all = id === 'mattpocock' ? [...main, ...state.mattOther] : main;
    const members = all.map(name => ({
      name,
      path: 'skills/' + name,
      ...(id === 'mattpocock' && main.includes(name) ? { group: 'mattpocock-skills' } : {}),
      hasDuplicates: false,
    }));
    const payloads = new Map();
    if (selected) {
      await state.beforeStage?.(request, options);
      for (const name of selected) {
        assert.ok(all.includes(name));
        payloads.set(name.toLowerCase().replaceAll(' ', '-'), [
          {
            path: 'SKILL.md',
            data: Buffer.from(`---\nname: ${name}\ndescription: fixture\n---\n${state.generation}\n`),
          },
          { path: 'assets/icon.bin', data: Buffer.from([0, 128, 255]) },
        ]);
      }
    }
    return { members, payloads };
  }
  return { state, skillSource };
}
