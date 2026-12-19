import type { Work, Receipt } from './work.js';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { isObject, succeeded } from './machine.js';
import type { CommandResult, Machine, ReadMachine, ScopedReadMachine, EffectMachine } from './machine.js';

/** 计划操作 */
export type Action =
  'install' | 'update' | 'register' | 'keep' | 'configure' | 'detach' | 'uninstall' | 'restore' | 'clean';
/** 工具类别 */
export type Kind =
  'claude' | 'settings' | 'plugin' | 'mcp' | 'skill' | 'command' | 'officecli' | 'ccline' | 'data' | 'restore';
/** 检查结果与可用操作 */
export interface Item {
  /** 条目标识 */
  readonly id: string;
  /** 显示标题 */
  readonly title: string;
  readonly kind: Kind;
  readonly facts: readonly Change[];
  /** 允许安装或配置 */
  readonly canInstall?: boolean;
  readonly canUninstall?: boolean;
  readonly canRestore?: boolean;
  readonly canClean?: boolean;
  readonly location?: string;
  /** 关联 npm 启动脚本 */
  readonly launcherFor?: string;
  readonly problem?: string;
  readonly skillSet?: string;
  readonly values?: Readonly<Record<string, string>>;
  /** 标记有效凭据 */
  readonly hasCredential?: boolean;
}
/** 不含凭据的事实或变更说明 */
export interface Change {
  readonly code: string;
  readonly detail?: string;
}
/** 用户选择与编辑字段 */
export interface Pick {
  readonly id: string;
  readonly fields?: Readonly<Record<string, string>>;
}
/** 附带计划操作的用户选择 */
export interface Selection extends Pick {
  readonly action: Action;
}
/** 批量操作请求 */
export interface Request {
  readonly task: 'install' | 'uninstall' | 'clean' | 'restore';
  readonly selected: readonly Pick[];
}
/** 已发生的操作及状态 */
export interface Effect extends Change {
  readonly state: 'done' | 'kept' | 'failed' | 'skipped';
}
/** 计划项核验结果 */
export interface ItemResult {
  readonly id: string;
  /** 计划项标题 */
  readonly title: string;
  readonly state: 'done' | 'partial' | 'failed' | 'cancelled' | 'skipped';
  readonly effects: readonly Effect[];
}
/** 检查条目与读取问题 */
export interface Inspection {
  readonly items: readonly Item[];
  readonly problems: readonly Change[];
}
/** 单项变更预览 */
export interface PlanItem {
  readonly id: string;
  /** 计划生成的标题 */
  readonly title: string;
  readonly action: Action;
  readonly changes: readonly Change[];
  readonly problem: string | null;
}
/** 当前实例的计划预览 */
export interface Plan {
  readonly id: string;
  readonly items: readonly PlanItem[];
  readonly problem: string | null;
}
/** 批量执行结果 */
export interface RunResult {
  readonly state: 'done' | 'partial' | 'failed' | 'cancelled';
  readonly items: readonly ItemResult[];
}
/** 单项核验与批次复核进度 */
export type Progress =
  | { readonly kind: 'started'; readonly id: string }
  | { readonly kind: 'effect'; readonly id: string; readonly effect: Effect }
  | { readonly kind: 'checked'; readonly id: string; readonly result: ItemResult }
  | { readonly kind: 'verifying' }
  | { readonly kind: 'finished'; readonly id: string; readonly result: ItemResult };
/** 资源准备阶段 */
export type PreparationStage = 'inspect' | 'metadata' | 'download' | 'source';
/** 条目准备进度 */
export interface PreparationProgress {
  readonly id: string;
  /** 准备阶段的显示标题 */
  readonly title: string;
  readonly stage: PreparationStage;
}
/** CCW 初始化选项 */
export interface CcwOptions {
  readonly machine: Machine;
  readonly home: string;
  readonly claudeRoot: string;
  readonly cclineRoot: string;
  readonly platform: 'win32' | 'darwin' | 'linux';
  readonly claudeState?: string;
  readonly inheritedKeys?: readonly string[];
  readonly localAppData?: string;
  readonly arch?: string;
  readonly libc?: 'glibc' | 'musl';
}
/** 工具配置路径与读写接口 */
export interface Context extends Omit<CcwOptions, 'machine'> {
  readonly machine: ScopedReadMachine;
  readonly effects: EffectMachine;
  readonly settingsFile: string;
  readonly stateFile: string;
  readonly storage: string;
}
/** 用户目录、配置路径与平台信息 */
type ContextBase = Omit<Context, 'machine' | 'effects'>;
/** 待执行操作及其依赖 */
export interface Prepared extends Work {
  readonly title?: string;
  readonly action?: Action;
  readonly claude?: ClaudeCommand;
  /** 声明需要检查写入冲突的入口路径 */
  readonly entryPaths?: readonly string[];
}

/** 绑定 Claude 入口及读写命令 */
export interface ClaudeCommand {
  /** 核验绑定入口 */
  verify(): Promise<void>;
  /** 通过绑定入口查询状态 */
  read(args: readonly string[]): Promise<CommandResult>;
  /** 核验入口和目标后执行写命令 */
  write(
    args: readonly string[],
    failure: string,
    options?: { readonly guard?: () => Promise<void>; readonly interactive?: boolean },
  ): Promise<Receipt>;
}

/** JSON 值 */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
/** 工具检查与准备接口 */
export interface Domain {
  /** 只读检查工具状态 */
  inspect(scope?: 'install' | 'contents'): Promise<Inspection>;
  /** 准备工具变更及核验步骤 */
  prepare(selection: Selection, claude?: () => Promise<ClaudeCommand>): Promise<Prepared>;
}

/** 解析命令行环境中的配置目录和状态文件 */
export function resolveConfigPaths(home: string, env: Readonly<NodeJS.ProcessEnv>) {
  const customRoot = env.CLAUDE_CONFIG_DIR?.trim();
  const claudeRoot = path.resolve(customRoot || path.join(home, '.claude'));
  return {
    claudeRoot,
    claudeState: path.join(customRoot ? claudeRoot : home, '.claude.json'),
    cclineRoot: path.resolve(env.CCLINE_HOME?.trim() || path.join(home, '.claude/ccline')),
  };
}

/** 校验配置根并解析存储路径 */
export function context(options: Omit<CcwOptions, 'machine'>): ContextBase {
  for (const directory of [options.home, options.claudeRoot, options.cclineRoot])
    if (!path.isAbsolute(directory) || path.resolve(directory) === path.parse(path.resolve(directory)).root)
      throw new Error('invalid-config-root');
  return {
    ...options,
    settingsFile: path.join(options.claudeRoot, 'settings.json'),
    stateFile:
      options.claudeState ??
      path.join(
        options.claudeRoot === path.join(options.home, '.claude') ? options.home : options.claudeRoot,
        '.claude.json',
      ),
    storage: path.join(options.home, '.ccw'),
  };
}

/** 获取用户 .local/bin 路径 */
export const userBinDirectory = (ctx: Context) => path.join(ctx.home, '.local/bin');
/** 生成用户可执行文件路径 */
export const userBinary = (ctx: Context, name: string) =>
  path.join(userBinDirectory(ctx), ctx.platform === 'win32' ? `${name}.exe` : name);

/** 提取标识中的类别 */
export function kindOf(id: string): string {
  const index = id.indexOf(':');
  return index === -1 ? id : id.slice(0, index);
}

/** 提取标识中的名称或路径 */
export function restOf(id: string): string | undefined {
  const index = id.indexOf(':');
  return index === -1 ? undefined : id.slice(index + 1);
}

/** 按平台规则统一路径大小写 */
export function normalizePathCase(platform: Context['platform'], name: string) {
  return platform === 'win32' ? name.toLowerCase() : name;
}

/** 按平台规则规范化绝对路径 */
export function normalizePath(platform: Context['platform'], file: string) {
  return normalizePathCase(platform, path.resolve(file));
}

/** 校验技能目录与共享目录相互独立 */
export function verifySkillSeparation(ctx: Context) {
  const target = normalizePath(ctx.platform, path.join(ctx.claudeRoot, 'skills'));
  const shared = normalizePath(ctx.platform, path.join(ctx.home, '.agents', 'skills'));
  if (target === shared || target.startsWith(shared + path.sep) || shared.startsWith(target + path.sep))
    throw new Error('invalid-config-root');
}

/** 读取并解析 JSON 对象 */
export async function json(
  machine: { readonly read: ReadMachine['read'] },
  file: string,
): Promise<Record<string, unknown>> {
  const text = await machine.read(file);
  let value: unknown;
  try {
    value = text === null ? {} : JSON.parse(text);
  } catch (error) {
    throw new Error('invalid-settings', { cause: error });
  }
  if (!isObject(value)) throw new Error('invalid-settings');
  return value;
}

/** 校验配置对象并补齐缺省值 */
export function object(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isObject(value)) throw new Error('invalid-settings');
  return value;
}

/** 生成命令回执 */
export function commandReceipt(result: CommandResult, failure: string): Receipt {
  return result.failed || result.code === null
    ? { kind: 'unknown', failure: result.reason === 'cancelled' ? 'cancelled' : failure }
    : { kind: 'returned', failure: succeeded(result) ? null : failure };
}

/** 提取成功命令的标准输出 */
export function success(result: CommandResult, code = 'command-failed') {
  if (!succeeded(result)) throw new Error(result.reason === 'cancelled' ? 'cancelled' : code);
  return result.stdout;
}

/** 检查取消信号 */
export function cancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('cancelled');
}

/** 识别读取取消或超时 */
export function isReadStop(code: string): boolean {
  return code === 'cancelled' || code === 'inspection-timeout' || code === 'verification-timeout';
}

/** 核对当前值与冻结值 */
export function unchanged(value: unknown, expected: unknown) {
  if (!isDeepStrictEqual(value, expected)) throw new Error('target-changed');
}
