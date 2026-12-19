import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createCcw } from '../dist/ccw.js';
import { createMachine } from '../dist/machine.js';

export { releaseContract } from './office-release.mjs';

/** 模拟命令成功退出 */
export const ok = (stdout = '') => ({ code: 0, stdout, failed: false });
/** 模拟命令以非零状态退出 */
export const fail = () => ({ code: 1, stdout: '', failed: false });
export const revision = '0123456789abcdef0123456789abcdef01234567';
/** 跟随链接检查目标是否存在 */
export async function exists(file) {
  try {
    await fs.stat(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/** 核对可执行计划的项目、顺序和阻断原因 */
export function assertReadyPlan(plan, ids) {
  assert.equal(plan.problem, null);
  assert.deepEqual(
    plan.items.map(({ id, problem }) => [id, problem]),
    ids.map(id => [id, null]),
  );
}

/** 模拟 npm 公共配置查询 */
export function npmConfig(args, registry = 'https://registry.npmjs.org') {
  if (args.length !== 3 || args[0] !== 'config' || args[1] !== 'get') throw new Error('unexpected npm config command');
  if (args[2] === 'registry') return ok(registry);
  if (/^@[a-z0-9._-]+:registry$/i.test(args[2])) return ok('undefined');
  throw new Error('unexpected npm config key');
}
/** 创建并清理测试目录 */
export async function createTemporaryDirectory(testContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ccw-env-')));
  testContext.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

/** 创建隔离的文件和命令测试环境 */
export async function createTestEnvironment(testContext, { layout = 'home', seed = {} } = {}) {
  const root = await createTemporaryDirectory(testContext);
  const home = layout === 'home' ? path.join(root, 'home') : root;
  const claudeRoot = layout === 'home' ? path.join(home, '.claude') : path.join(root, 'claude');
  const stateFile = layout === 'home' ? path.join(home, '.claude.json') : path.join(claudeRoot, '.claude.json');
  const settingsFile = path.join(claudeRoot, 'settings.json');
  const cclineRoot = path.join(claudeRoot, 'ccline');
  const write = async (file, value) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, value);
  };
  const json = (file, value) => write(file, JSON.stringify(value));
  const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
  const roles = { settings: settingsFile, state: stateFile };
  for (const [role, value] of Object.entries(seed)) await json(roles[role] ?? path.join(claudeRoot, role), value);

  const calls = [];
  const faults = { editJson: new Map() };
  const intercept = async fault => {
    if (fault instanceof Error) throw fault;
    if (fault !== undefined) await fault();
  };

  /** 注入命令、读取和写入故障 */
  function machine(overrides = {}) {
    const base = createMachine({}, root);
    return {
      ...base,
      skillSource: overrides.skillSource,
      // 模拟 npm 入口和身份
      npmIdentity: async () => ({ entry: 'test-npm', binary: 'test-npm', stamp: 'test-npm' }),
      locate: overrides.locate ?? (async () => []),
      ...(overrides.read ? { read: file => overrides.read(file, base) } : {}),
      ...(overrides.processes ? { processes: overrides.processes } : {}),
      npm: async (args, options) => {
        calls.push({ kind: 'npm', target: args[0], args: [...args], options });
        if (!overrides.npm) throw new Error(`unexpected npm command: ${args[0]}`);
        return overrides.npm(args, options, base);
      },
      execute: async (file, args, options) => {
        calls.push({ kind: 'execute', target: file, args: [...args], options });
        if (!overrides.execute) throw new Error(`unexpected execute command: ${file}`);
        return overrides.execute(file, args, options, base);
      },
      editJson: async (file, edit) => {
        calls.push({ kind: 'editJson', target: file, args: [] });
        await intercept(faults.editJson.get(file));
        return overrides.editJson ? overrides.editJson(file, edit, base) : base.editJson(file, edit);
      },
    };
  }

  const ccw = (machine, opts = {}) =>
    createCcw({ machine, home, claudeRoot, cclineRoot, ...opts, platform: opts.platform ?? process.platform });

  return {
    root,
    home,
    claudeRoot,
    settingsFile,
    stateFile,
    cclineRoot,
    write,
    json,
    read,
    calls,
    faults,
    machine,
    ccw,
  };
}
