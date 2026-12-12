import { errorCode, READ_COMMAND_TIMEOUT_MS, succeeded } from './machine.js';
import type { ReadMachine } from './machine.js';
import { isReadStop, success } from './model.js';

/** npm 安装来源 */
export type NpmRegistry = string | null;

/** npm 元数据与来源 */
export interface NpmResolution<T> {
  /** 已校验的元数据 */
  readonly value: T;
  /** 已确认的注册表地址 */
  readonly registry: string;
}

const NPM_MIRROR = 'https://registry.npmmirror.com';
/** npm 官方注册表 */
export const NPM_OFFICIAL = 'https://registry.npmjs.org';

const NPM_AUDIT_FREE = ['--no-audit', '--no-fund'] as const;
/** 安装脚本开关 */
export const NPM_ENABLE_SCRIPTS = ['--ignore-scripts=false'] as const;
/** npm 请求的预留时间 */
const NPM_EXIT_MARGIN_MS = 1_000;
const QUERY_FETCH_TIMEOUT_MS = READ_COMMAND_TIMEOUT_MS - NPM_EXIT_MARGIN_MS;
const INSTALL_FETCH_TIMEOUT_MS = 30_000;
const QUERY_FLAGS = ['--fetch-retries=0', `--fetch-timeout=${QUERY_FETCH_TIMEOUT_MS}`] as const;
const INSTALL_FLAGS = ['--fetch-retries=1', `--fetch-timeout=${INSTALL_FETCH_TIMEOUT_MS}`] as const;

/** SemVer 匹配规则 */
const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** 版本核心与预发布标识 */
interface ParsedVersion {
  readonly core: readonly [bigint, bigint, bigint];
  readonly prerelease: readonly (bigint | string)[];
}

/** 校验可比较的版本号 */
export const isVersion = (value: unknown): value is string => typeof value === 'string' && matchVersion(value) !== null;

/** 校验纯三段数字版本号 */
export const isExactVersion = (value: unknown): value is string => isVersion(value) && !/[-+]/.test(value);

/** 查询并校验 npm 元数据 */
export async function resolveNpmView<T>(
  machine: Pick<ReadMachine, 'npm'>,
  packageSpec: string,
  field: string,
  parse: (value: unknown) => T | null,
): Promise<NpmResolution<T> | null> {
  const configured = await configuredRegistry(machine, packageSpec);
  if (configured === null) return null;
  const registries = new URL(configured).href === new URL(NPM_MIRROR).href ? [configured] : [configured, NPM_MIRROR];
  for (const registry of registries) {
    const args = ['view', packageSpec, field, '--json', ...QUERY_FLAGS, ...registryFlags(registry, packageSpec)];
    try {
      const result = await machine.npm(args);
      if (result.reason === 'cancelled') throw new Error('cancelled');
      if (!succeeded(result)) continue;
      const metadata: unknown = JSON.parse(result.stdout);
      const value = parse(metadata);
      if (value !== null) return { value, registry };
    } catch (error) {
      const problem = errorCode(error);
      if (problem === 'npm-changed' || isReadStop(problem)) throw error;
    }
  }
  return null;
}

/** 设置安装来源和网络参数 */
export function npmInstallArgs(args: readonly string[], registry: NpmRegistry): readonly string[] {
  const target = args.at(-1);
  if (target === undefined) throw new Error('invalid-npm-command');
  if (registry === null) throw new Error('source-registry-unconfirmed');
  return [
    ...args.slice(0, -1),
    ...NPM_AUDIT_FREE,
    ...INSTALL_FLAGS,
    ...registryFlags(publicRegistry(registry), target),
    target,
  ];
}

/** 关闭卸载时的审计和资助查询 */
export function npmUninstallArgs(args: readonly string[]): readonly string[] {
  const target = args.at(-1);
  if (target === undefined) throw new Error('invalid-npm-command');
  return [...args.slice(0, -1), ...NPM_AUDIT_FREE, target];
}

/** 比较版本优先级 */
export function compareVersions(left: string, right: string): number {
  const leftVersion = parseVersion(left);
  const rightVersion = parseVersion(right);
  if (leftVersion === null || rightVersion === null) throw new Error('invalid-npm-result');
  for (const [index, number] of leftVersion.core.entries()) {
    const other = rightVersion.core[index] ?? 0n;
    if (number !== other) return number < other ? -1 : 1;
  }
  return comparePrerelease(leftVersion.prerelease, rightVersion.prerelease);
}

/** 校验版本语法和预发布数字标识 */
function matchVersion(value: string): RegExpExecArray | null {
  const match = VERSION_PATTERN.exec(value);
  if (match?.[0] !== value || match[4]?.split('.').some(identifier => /^0\d+$/.test(identifier))) return null;
  return match;
}

/** 解析版本核心和预发布标识 */
function parseVersion(value: string): ParsedVersion | null {
  const match = matchVersion(value);
  if (match === null) return null;
  const [, major, minor, patch, prerelease] = match;
  if (major === undefined || minor === undefined || patch === undefined) return null;
  return {
    core: [BigInt(major), BigInt(minor), BigInt(patch)],
    prerelease:
      prerelease?.split('.').map(identifier => (/^\d+$/.test(identifier) ? BigInt(identifier) : identifier)) ?? [],
  };
}

/** 逐项比较预发布标识 */
function comparePrerelease(left: ParsedVersion['prerelease'], right: ParsedVersion['prerelease']): number {
  if (left.length === 0) return right.length === 0 ? 0 : 1;
  if (right.length === 0) return -1;
  for (const [index, identifier] of left.entries()) {
    const other = right[index];
    if (other === undefined) break;
    // 将数字标识排在字符串标识之前
    if (typeof identifier === 'bigint' && typeof other === 'string') return -1;
    if (typeof identifier === 'string' && typeof other === 'bigint') return 1;
    if (identifier !== other) return identifier < other ? -1 : 1;
  }
  return left.length - right.length;
}

/** 优先读取包作用域注册表 */
async function configuredRegistry(machine: Pick<ReadMachine, 'npm'>, packageSpec: string): Promise<string | null> {
  const scope = packageScope(packageSpec);
  for (const key of [...(scope ? [`${scope}:registry`] : []), 'registry']) {
    const result = await machine.npm(['config', 'get', key]);
    if (result.reason === 'npm-not-found') return null;
    const value = success(result, 'source-registry-unconfirmed').trim();
    if (key !== 'registry' && (value === 'undefined' || value === 'null' || value === '')) continue;
    return publicRegistry(value);
  }
  throw new Error('source-registry-unconfirmed');
}

/** 覆盖全局与包作用域注册表 */
function registryFlags(registry: string, packageSpec: string) {
  const scope = packageScope(packageSpec);
  if (scope === undefined) return [`--registry=${registry}`];
  return [`--registry=${registry}`, `--${scope}:registry=${registry}`];
}

/** 校验并规范化公开注册表地址 */
function publicRegistry(value: string): string {
  try {
    const url = new URL(value);
    if (
      value !== value.trim() ||
      /[\r\n\0]/.test(value) ||
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error();
    return value;
  } catch {
    throw new Error('source-registry-unconfirmed');
  }
}

/** 提取 npm 包作用域 */
function packageScope(packageSpec: string) {
  return /^(@[a-z0-9._-]+)\/[a-z0-9._-]+(?:@[^\s]+)?$/i.exec(packageSpec)?.[1];
}
