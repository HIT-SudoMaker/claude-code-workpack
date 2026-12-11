import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { ok, fail, npmConfig } from './test-environment.mjs';

const CLI_PREFIX_LENGTH = 5;
const REMOVE_FLAGS = ['--global', '--agent', 'claude-code', '--yes'];
const INSTALL_FLAGS = ['--agent', 'claude-code', '--global', '--yes', '--copy', '--json'];

/**
 * 在独立测试目录模拟 Skills CLI 成员发现、安装、移除和来源锁
 *
 * @returns 可注入失败或竞争写入的状态及相应 npm 适配器
 */
export function createSkillsCliFixture(workspace) {
  const state = {
    cliVersion: '1.9.0',
    names: { mattpocock: ['tdd', 'code-review'], ssre2: ['ssre2-design', 'ssre2-review'], bundled: ['amirc-research'] },
    mattOther: ['setup-pre-commit'],
    failSource: false,
    failAfter: Infinity,
    crash: false,
    removeAfter: Infinity,
    generation: 'first',
    beforeWrite: undefined,
    afterWrite: undefined,
    afterRemove: undefined,
    afterLock: undefined,
  };
  /** 检查调用参数和隔离路径，并为受支持的命令生成夹具回执 */
  async function npm(args, options) {
    if (args[0] === 'config') return npmConfig(args);
    if (args[0] === 'view') {
      assert.deepEqual(args.slice(0, 4), ['view', 'skills@latest', 'version', '--json']);
      return ok(JSON.stringify(state.cliVersion));
    }
    assert.match(args[2], /^--package=skills@\d+\.\d+\.\d+$/);
    assert.deepEqual(args.slice(0, CLI_PREFIX_LENGTH), ['exec', '--yes', args[2], '--', 'skills']);
    assert.equal(options.env.npm_config_registry, 'https://registry.npmjs.org');
    const [operation, source] = args.slice(CLI_PREFIX_LENGTH);
    assert.equal(options.env.CLAUDE_CONFIG_DIR, workspace.claudeRoot);
    assert.equal(options.env.XDG_STATE_HOME, path.join(workspace.home, '.ccw'));
    if (operation === 'remove') {
      assert.equal(options.env.HOME, path.join(workspace.home, '.ccw/skills-cli'));
      assert.equal(options.env.USERPROFILE, options.env.HOME);
      assert.deepEqual(args.slice(-REMOVE_FLAGS.length), REMOVE_FLAGS);
      const names = args.slice(CLI_PREFIX_LENGTH + 1, -REMOVE_FLAGS.length);
      for (const [index, name] of names.entries()) {
        if (index >= state.removeAfter) return fail();
        await fs.rm(path.join(workspace.claudeRoot, 'skills', name), { recursive: true, force: true });
      }
      const lockFile = path.join(options.env.XDG_STATE_HOME, 'skills/.skill-lock.json');
      const lock = await fs.readFile(lockFile, 'utf8').then(JSON.parse, () => ({ version: 3, skills: {} }));
      for (const name of names) delete lock.skills[name];
      await workspace.json(lockFile, lock);
      await state.afterRemove?.();
      return ok();
    }
    assert.equal(operation, 'a');
    assert.equal(options.env.HOME, undefined);
    const group = source.includes('mattpocock') ? 'mattpocock' : source.includes('ssre2-skills') ? 'ssre2' : 'bundled';
    if (group !== 'bundled') assert.match(source, /\/tree\/[a-f0-9]{40}(?:\/|$)/);
    const selectedFolder = path.posix.basename(source.replaceAll('\\', '/'));
    const grouped = group === 'mattpocock' && /^[a-f0-9]{40}$/.test(selectedFolder);
    let names = group === 'mattpocock' ? [...state.names[group], ...state.mattOther] : [...state.names[group]];
    if (names.includes(selectedFolder)) names = [selectedFolder];
    if (args.at(-1) === '--list') {
      if (state.failSource) return fail();
      const rows = members => members.map(name => `│    ${name}\n│      Fixture description`).join('\n');
      const listing =
        grouped && state.names[group].length
          ? `Mattpocock Skills\n${rows(state.names[group])}\n\nGeneral\n${rows(state.mattOther)}`
          : rows(names);
      return ok(`│\n◇  Available Skills\n${listing}\n└  Use --skill <name> to install specific skills\n`);
    }
    assert.deepEqual(args.slice(-INSTALL_FLAGS.length), INSTALL_FLAGS);
    assert.ok(args.includes('--skill'));
    assert.ok(!args.includes('--all'));
    // CLI 自行以非零码退出，和未取得退出结果的传输失败分开
    if (state.crash) return { code: 1, stdout: '', failed: false };
    const selection = args.slice(args.indexOf('--skill') + 1, args.indexOf('--agent'));
    if (!selection.includes('*')) names = names.filter(name => selection.includes(name));
    const results = [];
    await state.beforeWrite?.();
    for (const [index, name] of names.entries()) {
      if (options.signal?.aborted) break;
      if (index >= state.failAfter) {
        results.push({ name, status: 'failed', error: 'fixture failure' });
        continue;
      }
      const directory = path.join(workspace.claudeRoot, 'skills', name.toLowerCase().replaceAll(' ', '-'));
      await workspace.write(
        path.join(directory, 'SKILL.md'),
        `---\nname: ${name}\ndescription: fixture\n---\n${state.generation}\n`,
      );
      await workspace.write(path.join(directory, 'assets/icon.bin'), Buffer.from([0, 128, 255]));
      results.push({
        name,
        status: 'installed',
        path: directory,
        scope: 'global',
        mode: 'copy',
        agents: ['Claude Code'],
      });
      await state.afterWrite?.(name);
    }
    const lockFile = path.join(options.env.XDG_STATE_HOME, 'skills/.skill-lock.json');
    // 文件可能已写入，取消后仍可能拿不到 CLI 输出和锁记录
    if (options.signal?.aborted) return { code: null, stdout: '', failed: true, reason: 'cancelled' };
    const lock = await fs.readFile(lockFile, 'utf8').then(JSON.parse, () => ({ version: 3, skills: {} }));
    for (const item of results.filter(item => item.status === 'installed'))
      lock.skills[item.name] = {
        source:
          group === 'mattpocock' ? 'mattpocock/skills' : group === 'ssre2' ? 'HIT-SudoMaker/ssre2-skills' : source,
        sourceType: group === 'bundled' ? 'local' : 'github',
        sourceUrl: source,
      };
    await workspace.json(lockFile, lock);
    await state.afterLock?.();
    return { ...ok(JSON.stringify(results)), code: results.some(result => result.status === 'failed') ? 1 : 0 };
  }
  return { state, npm };
}
