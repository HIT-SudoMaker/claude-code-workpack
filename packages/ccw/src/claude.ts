import { prepareDefaultSettings } from './settings.js';
import { knownTitle } from './management-catalog.js';
import type { Context, Domain, Inspection, Prepared, Selection } from './model.js';
import path from 'node:path';
import { READ_COMMAND_TIMEOUT_MS, errorCode, isObject } from './machine.js';
import { claudeRunning } from './claude-program.js';
import { isExactVersion, NPM_OFFICIAL, resolveNpmView } from './npm-registry.js';
import type { NpmResolution } from './npm-registry.js';
import {
  CLAUDE_PACKAGE,
  CLAUDE_NPM_ARGS,
  claudeNpmBinary,
  bindClaudeCommand,
  claudePrograms,
} from './claude-program.js';
import { freezeNpmScope } from './program-channels.js';
import type { ClaudeProgram } from './claude-program.js';
import { npmProgram } from './program-operations.js';
import { sequence } from './work.js';
import { confirmation } from './transition.js';
import { isReadStop, kindOf } from './model.js';

/** 管理 Claude Code */
export function createClaudeDomain(ctx: Context): Domain {
  return {
    inspect: () => inspectClaudePrograms(ctx),
    async prepare(selection) {
      if (kindOf(selection.id) !== 'claude') throw new Error('unknown-selection');
      return prepareClaudeProgram(ctx, selection);
    },
  };
}
/** 汇总 Claude 安装候选项 */
async function inspectClaudePrograms(ctx: Context): Promise<Inspection> {
  const found = await claudePrograms(ctx);
  return {
    items: found.items.length
      ? found.items
      : [
          {
            id: 'claude',
            title: knownTitle('claude'),
            kind: 'claude',
            location: ctx.settingsFile,
            canInstall: true,
            facts: [{ code: found.problems.length ? 'inspection-incomplete' : 'not-installed' }],
          },
        ],
    problems: found.problems.map(code => ({ code, detail: 'claude' })),
  };
}
/** 准备程序变更和安装后配置 */
async function prepareClaudeProgram(ctx: Context, selection: Selection): Promise<Prepared> {
  const { id, action } = selection;
  const kind = 'claude';
  const found = await claudePrograms(ctx);
  const program =
    found.values.get(id) ?? (id === kind && found.values.size === 1 ? [...found.values.values()][0] : undefined);
  if (id !== kind && program === undefined) throw new Error('program-changed');
  if (id === kind && !program && found.values.size > 1) throw new Error('channel-not-supported');
  if (found.problems.length && !(action === 'uninstall' && program && program.channel !== 'npm'))
    throw new Error('installation-state-unconfirmed');
  if (action === 'detach') throw new Error('action-unavailable');
  const programStamp = program ? await ctx.machine.treeStamp(program.binary) : null;
  if (action === 'install' && program && !program.isMissing && programStamp === null)
    throw new Error('program-changed');
  const operation = await prepareClaudeInstallation(ctx, action, program);
  if (action !== 'install') return operation;
  const defaultSettings = await prepareDefaultSettings(ctx);
  return {
    ...sequence([operation, defaultSettings]),
    action: operation.action ?? 'install',
    ...(operation.claude ? { claude: operation.claude } : {}),
  };
}

/** 固定 npm 安装范围和来源 */
async function prepareClaudeInstallation(
  ctx: Context,
  action: Selection['action'],
  program?: ClaudeProgram,
): Promise<Prepared> {
  if (program && program.channel !== 'npm') throw new Error('channel-not-supported');
  if (!['install', 'update', 'uninstall'].includes(action)) throw new Error('action-unavailable');
  const scope = await freezeNpmScope(ctx);
  const beforeVersion = program?.version ?? null;
  const binary = program?.binary ?? path.join(scope.npmRoot, CLAUDE_PACKAGE, 'cli.js');
  const beforeStamp = await ctx.machine.fingerprint(binary);
  if (action === 'uninstall' && !program) throw new Error('program-not-installed');
  const release = action === 'uninstall' ? null : await stableClaudeVersion(ctx);
  if (action === 'uninstall') await assertClaudeStopped(ctx);
  const changeCode =
    action === 'uninstall' ? 'program-uninstall' : beforeVersion ? 'program-update' : 'program-install';
  const job = npmProgram(
    ctx,
    {
      name: CLAUDE_PACKAGE,
      readBinary: () => claudeNpmBinary(ctx, scope.npmRoot),
      binary,
      beforeVersion,
      beforeStamp,
      version: release?.value ?? null,
      registry: release?.registry ?? null,
      scope,
      args: CLAUDE_NPM_ARGS,
      ...(action === 'uninstall' ? { assertReady: () => assertClaudeStopped(ctx) } : {}),
    },
    [{ code: changeCode, detail: release?.value ?? binary }, { code: 'keep-user-data' }],
  );
  const operation = release
    ? sequence([
        job,
        confirmation([], async () => {
          const target = job.binary();
          const result = await ctx.machine.execute(
            target.endsWith('.js') ? process.execPath : target,
            target.endsWith('.js') ? [target, '--version'] : ['--version'],
          );
          if (result.failed || result.code !== 0 || result.stdout.trim().split(/\s/)[0] !== release.value)
            throw new Error('binary-version-mismatch');
          return [{ state: 'done', code: 'program-ready' }];
        }),
      ])
    : job;
  let hasLostBinding = false;
  return {
    ...operation,
    action: action === 'uninstall' ? 'uninstall' : beforeVersion ? 'update' : 'install',
    ...(release
      ? {
          claude: bindClaudeCommand(ctx, async () => {
            if (hasLostBinding || !operation.result().complete) throw new Error('dependency-not-ready');
            try {
              await job.verifyBinary();
              return job.binary();
            } catch (error) {
              if (errorCode(error) === 'cancelled') throw error;
              hasLostBinding = true;
              throw new Error('dependency-not-ready', { cause: error });
            }
          }),
        }
      : {}),
  };
}

/** 解析 stable 版本及来源 */
async function stableClaudeVersion(ctx: Context): Promise<NpmResolution<string>> {
  const release = await resolveNpmView(ctx.machine, `${CLAUDE_PACKAGE}@stable`, 'version', exactVersion);
  if (release !== null) return release;
  // 切换到 npm 官方注册表
  try {
    const metadata: unknown = JSON.parse(
      await ctx.machine.fetchText(`${NPM_OFFICIAL}/@anthropic-ai%2Fclaude-code/stable`, {
        timeoutMs: READ_COMMAND_TIMEOUT_MS,
      }),
    );
    if (!isObject(metadata)) throw new Error('invalid-release');
    const version = exactVersion(metadata.version);
    if (version === null) throw new Error('invalid-release');
    return { value: version, registry: NPM_OFFICIAL };
  } catch (error) {
    if (isReadStop(errorCode(error))) throw error;
    throw new Error('stable-release-unavailable', { cause: error });
  }
}
/** 解析有效的 npm 版本号 */
function exactVersion(value: unknown) {
  return isExactVersion(value) ? value : null;
}

/** 确认 Claude 已停止 */
async function assertClaudeStopped(ctx: Context) {
  const isRunning = await claudeRunning(ctx.machine);
  if (isRunning !== false) throw new Error(isRunning ? 'claude-running' : 'process-state-unconfirmed');
}
