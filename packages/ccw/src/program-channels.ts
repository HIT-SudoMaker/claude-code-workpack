import path from 'node:path';
import { isObject } from './machine.js';
import { normalizePath, success } from './model.js';
import type { Context } from './model.js';
import { isVersion } from './npm-registry.js';

/** npm 全局安装范围与入口标识 */
export interface FrozenNpmScope {
  /** 全局包目录 */
  readonly npmRoot: string;
  /** 解析后的全局根路径 */
  readonly canonical: string;
  /** 全局安装范围参数 */
  readonly args: readonly string[];
  /** npm 入口指纹 */
  readonly identity: { readonly entry: string; readonly binary: string; readonly stamp: string };
}
/** 读取并核验 npm 全局安装范围 */
export async function freezeNpmScope(ctx: Context) {
  const npmRoot = await npmGlobalRoot(ctx);
  const scope: FrozenNpmScope = {
    npmRoot,
    canonical: (await ctx.machine.realpath(npmRoot)) ?? npmRoot,
    args: npmScopeArgs(ctx, npmRoot),
    identity: await ctx.machine.npmIdentity(),
  };
  await verifyNpmScope(ctx, scope);
  return scope;
}
/** 复核 npm 入口和安装范围 */
export async function verifyNpmScope(ctx: Context, scope: FrozenNpmScope) {
  const identity = await ctx.machine.npmIdentity();
  if (
    identity.entry !== scope.identity.entry ||
    identity.binary !== scope.identity.binary ||
    identity.stamp !== scope.identity.stamp
  )
    throw new Error('program-scope-unconfirmed');
  for (const root of [await npmGlobalRoot(ctx), await npmGlobalRoot(ctx, scope.npmRoot)])
    if (!(await matchesNpmScope(ctx, scope, root))) throw new Error('program-scope-unconfirmed');
}
/** 读取全局 npm 包版本 */
export async function npmVersion(ctx: Context, name: string, root?: string): Promise<string | null> {
  const result = await ctx.machine.npm(['ls', '-g', ...npmScopeArgs(ctx, root), '--depth=0', '--json', name]);
  if (result.reason === 'npm-not-found') {
    if (root !== undefined) throw new Error('npm-not-found');
    return null;
  }
  if (result.reason === 'cancelled') throw new Error('cancelled');
  if (result.failed) throw new Error('npm-inspection-failed');
  let npmResult: unknown;
  try {
    npmResult = JSON.parse(result.stdout);
  } catch {
    throw new Error('invalid-npm-result');
  }
  if (
    isObject(npmResult) &&
    isObject(npmResult.error) &&
    npmResult.error.code === 'ENOENT' &&
    (await ctx.machine.readEntryKind(await npmGlobalRoot(ctx, root))) === undefined
  )
    return null;
  if (result.code !== 0 && result.code !== 1) throw new Error('npm-inspection-failed');
  if (
    !isObject(npmResult) ||
    npmResult.error !== undefined ||
    (Array.isArray(npmResult.problems) && npmResult.problems.length)
  )
    throw new Error('npm-inspection-failed');
  if (npmResult.dependencies === undefined) return null;
  if (!isObject(npmResult.dependencies)) throw new Error('invalid-npm-result');
  const entry = npmResult.dependencies[name];
  if (entry === undefined) return null;
  if (!isObject(entry) || !isVersion(entry.version)) throw new Error('invalid-npm-result');
  return entry.version;
}

/** 按平台规则比较路径 */
export function samePath(ctx: Context, left: string, right: string) {
  return normalizePath(ctx.platform, left) === normalizePath(ctx.platform, right);
}

/** 查询 npm 全局包目录 */
export async function npmGlobalRoot(ctx: Context, expected?: string) {
  const result = await ctx.machine.npm(['root', '-g', ...npmScopeArgs(ctx, expected)]);
  if (result.reason === 'npm-not-found') throw new Error('npm-not-found');
  const root = success(result).trim();
  if (!path.isAbsolute(root) || /[\r\n]/.test(root)) throw new Error('invalid-npm-root');
  return root;
}
/** 核对 npm 全局根路径 */
async function matchesNpmScope(ctx: Context, scope: FrozenNpmScope, root: string) {
  return samePath(ctx, (await ctx.machine.realpath(root)) ?? root, scope.canonical);
}

/** 推导 npm 全局前缀参数 */
function npmScopeArgs(ctx: Context, root?: string) {
  if (root === undefined) return [];
  const prefix = ctx.platform === 'win32' ? path.dirname(root) : path.dirname(path.dirname(root));
  return [`--prefix=${prefix}`];
}
