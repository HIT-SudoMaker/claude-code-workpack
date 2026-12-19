import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import {
  FETCH_BYTES_TIMEOUT_MS,
  FETCH_TEXT_TIMEOUT_MS,
  GIT_COMMAND_TIMEOUT_MS,
  READ_COMMAND_TIMEOUT_MS,
  SOURCE_TIMEOUT_MS,
} from './machine.js';
import type { CommandOptions, ReadMachine, ScopedReadMachine } from './machine.js';
import { cancelled } from './model.js';
import type { PreparationStage, Request } from './model.js';

/** 预览期间的只读快照与进度 */
export interface PreparationScope {
  readonly signal?: AbortSignal;
  readonly directoryReads?: Map<string, ReturnType<ReadMachine['entries']>>;
  readonly volumeReads?: Map<string, ReturnType<ReadMachine['volumeId']>>;
  readonly report?: (stage: PreparationStage) => void;
}

/** 按任务限定预览内可复用的查询 */
export function createPreparationScope({ task, selected }: Request, signal?: AbortSignal): PreparationScope {
  return {
    ...(signal ? { signal } : {}),
    ...(task === 'clean' && selected.length > 1 ? { directoryReads: new Map() } : {}),
    ...(task === 'uninstall' ? { volumeReads: new Map() } : {}),
  };
}

/** 读取期限与核验限制 */
export interface ReadScope extends PreparationScope {
  /** 基于 performance.now() 的毫秒截止时间 */
  readonly deadlineMs?: number;
  /** 单次命令时限 */
  readonly commandTimeoutMs?: number;
  readonly timeoutCode?: 'verification-timeout';
  /** 禁止核验阶段写入 */
  readonly denyWrites?: true;
}

/** 限制查询命令并管理读取时限 */
export function createReadMachine(
  machine: ReadMachine,
  current: () => ReadScope | undefined,
  options: { readonly shouldShareReads?: boolean; readonly getCleanupSession?: () => AbortSignal | undefined } = {},
): ScopedReadMachine {
  const nested = new AsyncLocalStorage<ReadScope>();
  const active = () => nested.getStore() ?? current();
  const read = async <T>(
    work: (signal: AbortSignal | undefined, remainingMs: () => number) => Promise<T>,
    cancellation?: AbortSignal,
  ) => {
    const scope = active();
    const cancellationSignal =
      cancellation && scope?.signal ? AbortSignal.any([cancellation, scope.signal]) : (cancellation ?? scope?.signal);
    const timeoutCode = scope?.timeoutCode ?? 'inspection-timeout';
    const remainingMs = () => {
      cancelled(cancellationSignal);
      const milliseconds = (scope?.deadlineMs ?? Infinity) - performance.now();
      if (milliseconds <= 0) throw new Error(timeoutCode);
      return milliseconds;
    };
    const budgetMs = remainingMs();
    const expiry = Number.isFinite(budgetMs) ? new AbortController() : undefined;
    const readSignal =
      cancellationSignal && expiry
        ? AbortSignal.any([cancellationSignal, expiry.signal])
        : (expiry?.signal ?? cancellationSignal);
    if (!readSignal) return work(undefined, remainingMs);
    let listener: ReturnType<typeof addAbortListener> | undefined;
    const stopped = new Promise<never>((_, reject) => {
      listener = addAbortListener(readSignal, () =>
        reject(new Error(cancellationSignal?.aborted ? 'cancelled' : timeoutCode)),
      );
    });
    const timer = expiry ? setTimeout(() => expiry.abort(), Math.ceil(budgetMs)) : undefined;
    try {
      const operation = async () => work(readSignal, remainingMs);
      return await Promise.race([operation(), stopped]);
    } finally {
      clearTimeout(timer);
      listener?.[Symbol.dispose]();
      remainingMs();
    }
  };
  const shared = <T>(load: (key: string) => Promise<T>, scopedReads?: () => Map<string, Promise<T>> | undefined) => {
    const inspectionReads = options.shouldShareReads ? new Map<string, Promise<T>>() : undefined;
    return (key: string): Promise<T> =>
      read(async () => {
        const values = inspectionReads ?? scopedReads?.();
        if (!values) return load(key);
        let value = values.get(key);
        if (!value) {
          value = load(key);
          values.set(key, value);
        }
        const result = await value;
        return result !== null && typeof result === 'object' ? structuredClone(result) : result;
      });
  };
  const command = async <T>(
    stage: PreparationStage,
    timeoutMs: number,
    options: CommandOptions | undefined,
    work: (options: CommandOptions) => Promise<T>,
  ) => {
    const scope = active();
    if (!scope) return work(options ?? {});
    if (stage === 'inspect') timeoutMs = scope.commandTimeoutMs ?? timeoutMs;
    return read(async (signal, remainingMs) => {
      scope.report?.(stage);
      return work({
        ...options,
        timeoutMs: Math.max(1, Math.ceil(Math.min(options?.timeoutMs ?? timeoutMs, timeoutMs, remainingMs()))),
        ...(signal ? { signal } : {}),
      });
    }, options?.signal);
  };
  const skillSource = machine.skillSource?.bind(machine);
  return {
    ...(skillSource
      ? {
          skillSource: (request, options) =>
            command('source', SOURCE_TIMEOUT_MS, options, bounded => skillSource(request, bounded)),
        }
      : {}),
    npmIdentity: () => read(() => machine.npmIdentity()),
    userPathContains: (directory, options) =>
      command('inspect', READ_COMMAND_TIMEOUT_MS, options, bounded => machine.userPathContains(directory, bounded)),
    read: shared(file => machine.read(file)),
    entries: shared(
      directory => machine.entries(directory),
      () => active()?.directoryReads,
    ),
    readEntryKind: (file, match) => read(() => machine.readEntryKind(file, match)),
    volumeId: shared(
      directory => machine.volumeId(directory),
      () => active()?.volumeReads,
    ),
    realpath: shared(file => machine.realpath(file)),
    locate: shared(name => machine.locate(name)),
    fingerprint: (file, signal) => read(active => machine.fingerprint(file, active), signal),
    treeStamp: (file, signal) => read(active => machine.treeStamp(file, active), signal),
    processes: input =>
      command('inspect', READ_COMMAND_TIMEOUT_MS, input, bounded => {
        const session = options.getCleanupSession?.();
        return machine.processes(session ? { ...bounded, cleanupSession: session } : bounded);
      }),
    npm: async (args, options) => {
      if (!isNpmObservation(args)) throw new Error('read-command-not-allowed');
      return command(args[0] === 'view' ? 'metadata' : 'inspect', READ_COMMAND_TIMEOUT_MS, options, bounded =>
        machine.npm(args, bounded),
      );
    },
    execute: async (file, args, options) => {
      if (!isObservationCommand(file, args)) throw new Error('read-command-not-allowed');
      return command(
        file === 'git' ? 'metadata' : 'inspect',
        file === 'git' ? GIT_COMMAND_TIMEOUT_MS : READ_COMMAND_TIMEOUT_MS,
        options,
        bounded => machine.execute(file, args, bounded),
      );
    },
    fetchText: (url, options) =>
      command('metadata', FETCH_TEXT_TIMEOUT_MS, options, bounded => machine.fetchText(url, bounded)),
    fetchBytes: (url, options) =>
      command('download', FETCH_BYTES_TIMEOUT_MS, options, bounded => machine.fetchBytes(url, bounded)),
    source: (repository, revision, folder, options) =>
      command('source', SOURCE_TIMEOUT_MS, options, bounded => machine.source(repository, revision, folder, bounded)),
    share: <T>(read: () => Promise<T>): Promise<T> => {
      const scope = active();
      const budgetMs = scope?.commandTimeoutMs ?? READ_COMMAND_TIMEOUT_MS;
      const deadlineMs = Math.min(scope?.deadlineMs ?? Infinity, performance.now() + budgetMs);
      return nested.run({ ...(scope ?? {}), deadlineMs }, read);
    },
  };
}

/** 校验只读命令 */
function isObservationCommand(file: string, args: readonly string[]): boolean {
  const name = file
    .split(/[\\/]/)
    .at(-1)
    ?.toLowerCase()
    .replace(/\.exe$/, '');
  const isClaudeNodeEntry =
    name === 'node' &&
    args[0]?.endsWith('.js') &&
    args[0].replaceAll('\\', '/').toLowerCase().includes('/@anthropic-ai/claude-code/');
  const actual = isClaudeNodeEntry ? args.slice(1) : args;
  const isKnownProgram =
    isClaudeNodeEntry || ['claude', 'officecli', 'ccline', 'git'].some(program => program === name);
  if (isKnownProgram && actual.length === 1 && (actual[0] === '--version' || actual[0] === '--help')) return true;
  if (
    (name === 'claude' || isClaudeNodeEntry) &&
    actual.length === 3 &&
    actual[0] === 'auth' &&
    actual[1] === 'status' &&
    actual[2] === '--json'
  )
    return true;
  if (name === 'git')
    return (
      args.length === 3 && args[0] === 'ls-remote' && /^https:\/\/[^\s]+$/.test(args[1] ?? '') && args[2] === 'HEAD'
    );
  return false;
}

/** 限制 npm 查询范围 */
function isNpmObservation(args: readonly string[]): boolean {
  if (args[0] === 'config')
    return (
      args.length === 3 &&
      args[1] === 'get' &&
      (args[2] === 'registry' || /^@[a-z0-9._-]+:registry$/i.test(args[2] ?? ''))
    );
  return (
    (args[0] === 'view' || args[0] === 'ls' || args[0] === 'root') &&
    !args.some(arg => arg === '--' || /^--(?:globalconfig|userconfig|script-shell|cache|logfile)(?:=|$)/.test(arg))
  );
}
