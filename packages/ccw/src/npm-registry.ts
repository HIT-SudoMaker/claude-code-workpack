import { errorCode, READ_COMMAND_TIMEOUT_MS, succeeded } from './machine.js';
import type { ReadMachine } from './machine.js';
import { isReadStop, success } from './model.js';

/** 安装计划使用已确认的公开注册表，卸载计划以 null 表示无需来源 */
export type NpmRegistry = string | null;

/** 已解析的 npm 元数据及取得该值时使用的来源 */
export interface NpmResolution<T> {
  /** 通过调用者校验的元数据 */
  readonly value: T;
  /** 随元数据冻结的已确认公开来源地址，供后续安装复用 */
  readonly registry: string;
}

const NPM_MIRROR = 'https://registry.npmmirror.com';
/** npm 官方公共注册表 */
export const NPM_OFFICIAL = 'https://registry.npmjs.org';

const NPM_AUDIT_FREE = ['--no-audit', '--no-fund'] as const;
/** Claude 与 CCometixLine 所需的安装期脚本开关，集中维护该固定策略 */
export const NPM_ENABLE_SCRIPTS = ['--ignore-scripts=false'] as const;
/** 默认读取预算内为 npm 自行结束网络请求预留的时间 */
const NPM_EXIT_MARGIN_MS = 1_000;
const QUERY_FETCH_TIMEOUT_MS = READ_COMMAND_TIMEOUT_MS - NPM_EXIT_MARGIN_MS;
const INSTALL_FETCH_TIMEOUT_MS = 30_000;
const QUERY_FLAGS = ['--fetch-retries=0', `--fetch-timeout=${QUERY_FETCH_TIMEOUT_MS}`] as const;
const INSTALL_FLAGS = ['--fetch-retries=1', `--fetch-timeout=${INSTALL_FETCH_TIMEOUT_MS}`] as const;

/** SemVer 核心、预发布与构建元数据 */
const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** 三段数字核心与预发布标识；构建后缀不参与先后比较 */
interface ParsedVersion {
  readonly core: readonly [bigint, bigint, bigint];
  readonly prerelease: readonly (bigint | string)[];
}

/**
 * 判断输入是否为可比较的版本：三段数字，可带预发布或构建后缀
 *
 * @param value - 待校验的边界数据
 * @returns 是否为版本字符串
 */
export const isVersion = (value: unknown): value is string => typeof value === 'string' && matchVersion(value) !== null;

/**
 * 判断输入是否为不含预发布或构建后缀的三段数字版本号
 *
 * @param value - 待校验的边界数据
 * @returns 是否可收窄为精确版本字符串
 */
export const isExactVersion = (value: unknown): value is string => isVersion(value) && !/[-+]/.test(value);

/**
 * 从当前 npm 来源及镜像查询并校验元数据
 *
 * @param packageSpec - 包名及可选版本或标签
 * @param field - npm view 查询字段
 * @param parse - 校验解析后的 JSON，无效值返回 null
 * @returns 首个有效值及来源；npm 不可用或全部查询无效时为 null
 * @throws Error - 来源配置或地址无法确认、配置查询拒绝、npm 身份变化、取消或作用域到期时拒绝
 * @remarks 单次查询失败或内容无效时尝试不同地址的镜像；返回来源供安装绑定，不修改 npm 配置
 * 单个查询的时限取自当前读取作用域
 */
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

/**
 * 为安装命令绑定已冻结的公开来源及网络参数
 *
 * @param args - 末项为目标包的 npm 安装参数
 * @param registry - 已确认的来源地址，不能为 null
 * @returns 保留目标包末项并补入来源、重试及关闭审计参数的新数组
 * @throws Error - 目标包缺失时抛出 invalid-npm-command，来源无效时抛出 source-registry-unconfirmed
 * @remarks 仅构造参数，不执行命令或修改 npm 配置；作用域包同时绑定作用域来源
 */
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

/**
 * 为卸载命令补入关闭审计与资助查询的参数
 *
 * @param args - 末项为目标包的 npm 卸载参数
 * @returns 保留目标包末项的新参数数组，不执行命令
 * @throws Error - 目标包缺失时抛出 invalid-npm-command
 */
export function npmUninstallArgs(args: readonly string[]): readonly string[] {
  const target = args.at(-1);
  if (target === undefined) throw new Error('invalid-npm-command');
  return [...args.slice(0, -1), ...NPM_AUDIT_FREE, target];
}

/**
 * 按先后比较两个版本号，用于阻止程序降级
 *
 * @param left - 左侧版本
 * @param right - 右侧版本
 * @returns 正值表示左侧更新，负值表示右侧更新，零表示先后相同
 * @throws Error - 任一版本不符合 SemVer 时抛出 invalid-npm-result
 * @remarks 预发布版本早于同核心的正式版本
 * 数字标识按数值比较且早于非数字标识，构建元数据不参与比较
 */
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

/** 匹配版本语法并拒绝带前导零的数字预发布标识 */
function matchVersion(value: string): RegExpExecArray | null {
  const match = VERSION_PATTERN.exec(value);
  if (match?.[0] !== value || match[4]?.split('.').some(identifier => /^0\d+$/.test(identifier))) return null;
  return match;
}

/** 解析版本；忽略构建元数据，数字标识保持精确 */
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

/**
 * 逐位比较预发布标识
 *
 * @remarks 无预发布的正式版本最晚；前面的标识全部相同时，标识较多者靠后
 */
function comparePrerelease(left: ParsedVersion['prerelease'], right: ParsedVersion['prerelease']): number {
  if (left.length === 0) return right.length === 0 ? 0 : 1;
  if (right.length === 0) return -1;
  for (const [index, identifier] of left.entries()) {
    const other = right[index];
    if (other === undefined) break;
    // 数字标识按数值比较，且早于字母标识
    if (typeof identifier === 'bigint' && typeof other === 'string') return -1;
    if (typeof identifier === 'string' && typeof other === 'bigint') return 1;
    if (identifier !== other) return identifier < other ? -1 : 1;
  }
  return left.length - right.length;
}

// 按 npm view 的项目及用户配置解析作用域来源，再将同一来源绑定到全局安装
/** 优先读取包作用域的注册表，未配置时使用全局注册表 */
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

/** 同时覆盖全局与包作用域配置，使操作沿用计划固定的来源 */
function registryFlags(registry: string, packageSpec: string) {
  const scope = packageScope(packageSpec);
  if (scope === undefined) return [`--registry=${registry}`];
  return [`--registry=${registry}`, `--${scope}:registry=${registry}`];
}

/** 规范化可公开的来源地址，拒绝凭据、查询参数和片段 */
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

/** 从带版本或标签的 npm 包标识提取作用域 */
function packageScope(packageSpec: string) {
  return /^(@[a-z0-9._-]+)\/[a-z0-9._-]+(?:@[^\s]+)?$/i.exec(packageSpec)?.[1];
}
