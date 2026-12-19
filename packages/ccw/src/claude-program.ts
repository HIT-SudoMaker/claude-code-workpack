import path from 'node:path';
import { knownTitle } from './management-catalog.js';
import { errorCode, isObject } from './machine.js';
import { commandReceipt, json, userBinary } from './model.js';
import type { Context, Item, ClaudeCommand } from './model.js';
import { npmGlobalRoot, npmVersion, samePath } from './program-channels.js';
import type { CommandResult, ReadMachine } from './machine.js';
import { NPM_ENABLE_SCRIPTS } from './npm-registry.js';

/** Claude npm 包标识 */
export const CLAUDE_PACKAGE = '@anthropic-ai/claude-code';
/** Claude 安装参数 */
export const CLAUDE_NPM_ARGS = [...NPM_ENABLE_SCRIPTS, '--allow-scripts=' + CLAUDE_PACKAGE, '--include=optional'];

/** Claude 程序候选项 */
export type ClaudeProgram = { readonly binary: string; readonly isMissing?: boolean } & (
  | { readonly channel: 'npm'; readonly version: string; readonly npmRoot: string }
  | { readonly channel: 'manual'; readonly version: null }
);

/** 查找 Claude 安装和命令入口 */
export async function claudePrograms(
  ctx: Context,
): Promise<{ items: Item[]; values: Map<string, ClaudeProgram>; problems: string[] }> {
  const kind = 'claude';
  const values = new Map<string, ClaudeProgram>();
  const problems: string[] = [];
  try {
    const version = await npmVersion(ctx, CLAUDE_PACKAGE);
    if (version !== null) {
      const npmRoot = await npmGlobalRoot(ctx);
      const binary = await claudeNpmBinary(ctx, npmRoot);
      values.set(kind, {
        channel: 'npm',
        binary,
        version,
        npmRoot,
        isMissing: (await ctx.machine.readEntryKind(binary)) === undefined,
      });
    }
  } catch (error) {
    problems.push(errorCode(error));
  }
  const native = userBinary(ctx, 'claude');
  if ((await ctx.machine.readEntryKind(native)) !== undefined)
    values.set(kind + ':external:' + native, { channel: 'manual', binary: native, version: null });
  for (const binary of await ctx.machine.locate(kind)) {
    const canonical = await ctx.machine.realpath(binary);
    if (!canonical) continue;
    if (
      [...values.values()].some(
        program =>
          samePath(ctx, program.binary, binary) ||
          samePath(ctx, program.binary, canonical) ||
          (program.channel === 'npm' && containsPath(ctx, path.join(program.npmRoot, CLAUDE_PACKAGE), canonical)),
      )
    )
      continue;
    values.set(kind + ':external:' + binary, {
      channel: 'manual',
      binary,
      version: null,
    });
  }
  return {
    values,
    problems,
    items: await Promise.all(
      [...values.entries()].map(async ([id, program]) => ({
        id,
        title: knownTitle(kind),
        kind,
        location: program.binary,
        ...((await npmLauncher(ctx, program, values.get(kind))) ? { launcherFor: kind } : {}),
        canInstall: program.channel !== 'manual',
        facts: [
          { code: program.isMissing ? 'program-missing' : 'program-exists', detail: program.channel },
          ...(program.version ? [{ code: 'program-version', detail: program.version }] : []),
          ...(program.channel === 'manual' ? [{ code: 'external-program-preserved' }] : []),
        ],
        canUninstall: program.channel !== 'manual',
      })),
    ),
  };
}

/** 固定 Claude 入口路径和指纹 */
export async function freezeClaudeCommand(ctx: Context): Promise<ClaudeCommand> {
  const found = await claudePrograms(ctx);
  if (found.problems.length) throw new Error('installation-state-unconfirmed');
  const program = [...found.values.values()].find(program => !program.isMissing && !program.binary.endsWith('.cmd'));
  if (!program) throw new Error('claude-not-installed');
  const binary = program.binary;
  const stamp = await ctx.machine.fingerprint(binary);
  if (stamp === null) throw new Error('program-not-ready');
  let hasChanged = false;
  return bindClaudeCommand(ctx, async () => {
    hasChanged ||= (await ctx.machine.fingerprint(binary)) !== stamp;
    if (hasChanged) throw new Error('program-changed');
    return binary;
  });
}
/** 绑定 Claude 命令入口 */
export function bindClaudeCommand(ctx: Context, entry: () => Promise<string>): ClaudeCommand {
  const execute = (
    machine: Pick<ReadMachine, 'execute'>,
    target: string,
    args: readonly string[],
    isInteractive = false,
  ) =>
    machine.execute(
      target.endsWith('.js') ? process.execPath : target,
      target.endsWith('.js') ? [target, ...args] : args,
      {
        env: claudeEnvironment(ctx),
        cwd: ctx.home,
        isInteractive,
      },
    );
  return {
    async verify() {
      await entry();
    },
    async read(args) {
      return execute(ctx.machine, await entry(), args);
    },
    async write(args, failure, options) {
      let submitted: Promise<CommandResult>;
      try {
        const target = await entry();
        if (options?.guard) await options.guard();
        submitted = execute(ctx.effects, target, args, options?.interactive);
      } catch (error) {
        return { kind: 'not-sent', failure: errorCode(error) };
      }
      try {
        return commandReceipt(await submitted, failure);
      } catch (error) {
        return { kind: 'unknown', failure: errorCode(error) };
      }
    },
  };
}
/** 解析 Claude 包内命令入口 */
export async function claudeNpmBinary(ctx: Context, root: string) {
  const directory = path.join(root, CLAUDE_PACKAGE);
  const manifest = await json(ctx.machine, path.join(directory, 'package.json'));
  const relative =
    typeof manifest.bin === 'string' ? manifest.bin : isObject(manifest.bin) ? manifest.bin.claude : undefined;
  if (typeof relative !== 'string') throw new Error('program-not-ready');
  const binary = path.resolve(directory, relative);
  if (!binary.startsWith(`${directory}${path.sep}`)) throw new Error('invalid-program-entry');
  return binary;
}
/** 检查文件是否位于指定目录 */
function containsPath(ctx: Context, directory: string, file: string) {
  const root = path.resolve(directory);
  const target = path.resolve(file);
  return ctx.platform === 'win32'
    ? target.toLowerCase().startsWith(`${root.toLowerCase()}${path.sep}`)
    : target.startsWith(`${root}${path.sep}`);
}

/** 识别同一 npm 前缀下的 Windows 启动脚本 */
async function npmLauncher(ctx: Context, candidate: ClaudeProgram, installed: ClaudeProgram | undefined) {
  if (ctx.platform !== 'win32' || candidate.channel !== 'manual' || installed?.channel !== 'npm') return false;
  if (!samePath(ctx, path.dirname(candidate.binary), path.dirname(installed.npmRoot))) return false;
  if (!['claude', 'claude.cmd', 'claude.ps1'].includes(path.basename(candidate.binary).toLowerCase())) return false;
  try {
    const source = (await ctx.machine.read(candidate.binary))?.replaceAll('\\', '/');
    const target = path.relative(path.dirname(candidate.binary), installed.binary).replaceAll('\\', '/');
    return (
      source
        ?.split(/\r?\n/)
        .some(line =>
          [`"%dp0%/${target}"`, `& "$basedir/${target}"`, `exec "$basedir/${target}"`].some(call =>
            line.trim().startsWith(call),
          ),
        ) ?? false
    );
  } catch (error) {
    if (errorCode(error) === 'cancelled') throw error;
    return false;
  }
}

/** 生成 Claude 配置环境变量 */
function claudeEnvironment(ctx: Context) {
  return { CLAUDE_CONFIG_DIR: ctx.stateFile === path.join(ctx.home, '.claude.json') ? undefined : ctx.claudeRoot };
}

/** 检查 Claude 进程 */
export async function claudeRunning(
  machine: { readonly processes: ReadMachine['processes'] },
  signal?: AbortSignal,
): Promise<boolean | null> {
  const found = await machine.processes(signal ? { signal } : undefined);
  if (found === null) return null;
  let hasUnknownCommand = false;
  for (const { name, command } of found) {
    if (/(?:^|[\\/])(?:claude|Claude Code)(?:\.exe)?$/i.test(name)) return true;
    if (!/(?:^|[\\/])node(?:js)?(?:\.exe)?$/i.test(name)) continue;
    if (!command.trim()) hasUnknownCommand = true;
    if (/(?:^|[\\/\s"'])@anthropic-ai[\\/]claude-code(?:[\\/]|$)/i.test(command)) return true;
  }
  return hasUnknownCommand ? null : false;
}

/** 确认 Claude 已停止 */
export async function requireClaudeStopped(ctx: Context, signal?: AbortSignal) {
  const isRunning = await claudeRunning(ctx.machine, signal);
  if (isRunning !== false) throw new Error(isRunning ? 'claude-running' : 'process-state-unconfirmed');
}
