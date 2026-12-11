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
import { skillsCliArgs } from './management-catalog.js';
import { isVersion } from './npm-registry.js';
import type { PreparationStage } from './model.js';

/** 约束当前读取的期限、取消和准备进度 */
export interface ReadScope {
  readonly signal?: AbortSignal;
  /** 以 performance.now() 为基准的单调时钟绝对期限 */
  readonly deadlineMs?: number;
  /** 检查短命令及共享查询使用的单次毫秒时限 */
  readonly commandTimeoutMs?: number;
  readonly timeoutCode?: 'verification-timeout';
  /** 核验期间禁止派发受管写入 */
  readonly denyWrites?: true;
  readonly report?: (stage: PreparationStage) => void;
}

/**
 * 限定观察命令，管理读取预算、取消和准备进度
 *
 * @param current - 当前作用域，deadlineMs 以 performance.now() 为基准
 * @param options - shouldShareReads 按原始参数缓存 read、entries、realpath、locate 的 Promise
 * @returns 读取包装，启用共享时缓存成功与失败，成功值在交付时克隆
 * @remarks 所有作用域读取共享单调期限；耗尽使用 timeoutCode，默认 inspection-timeout
 * 缓存按实例保存，每次检查使用新实例
 * 读取在取消时以 cancelled 拒绝，缓存命中也适用，支持信号的底层读取会收到中止信号
 * 非观察命令以 read-command-not-allowed 拒绝，底层及进度异常原样传播
 */
export function createReadMachine(
  machine: ReadMachine,
  current: () => ReadScope | undefined,
  options: { readonly shouldShareReads?: boolean } = {},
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
  const shared = <T>(load: (key: string) => Promise<T>) => {
    const values = new Map<string, Promise<T>>();
    return (key: string): Promise<T> =>
      read(async () => {
        if (!options.shouldShareReads) return load(key);
        let value = values.get(key);
        if (!value) {
          value = load(key);
          values.set(key, value);
        }
        return structuredClone(await value);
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
    entries: shared(directory => machine.entries(directory)),
    volumeId: directory => read(() => machine.volumeId(directory)),
    realpath: shared(file => machine.realpath(file)),
    locate: shared(name => machine.locate(name)),
    fingerprint: (file, signal) => read(active => machine.fingerprint(file, active), signal),
    treeStamp: (file, signal) => read(active => machine.treeStamp(file, active), signal),
    processes: options => command('inspect', READ_COMMAND_TIMEOUT_MS, options, bounded => machine.processes(bounded)),
    npm: async (args, options) => {
      if (!isNpmObservation(args)) throw new Error('read-command-not-allowed');
      return command(
        args[0] === 'exec' ? 'source' : args[0] === 'view' ? 'metadata' : 'inspect',
        args[0] === 'exec' ? SOURCE_TIMEOUT_MS : READ_COMMAND_TIMEOUT_MS,
        options,
        bounded => machine.npm(args, bounded),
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

/** 只允许固定观察命令；其他外部命令须通过执行能力派发 */
function isObservationCommand(file: string, args: readonly string[]): boolean {
  const name = file
    .split(/[\\/]/)
    .at(-1)
    ?.toLowerCase()
    .replace(/\.exe$/, '');
  const nodeEntry =
    name === 'node' &&
    args[0]?.endsWith('.js') &&
    args[0].replaceAll('\\', '/').toLowerCase().includes('/@anthropic-ai/claude-code/');
  const actual = nodeEntry ? args.slice(1) : args;
  const knownProgram = nodeEntry || ['claude', 'officecli', 'ccline', 'git'].some(program => program === name);
  if (knownProgram && actual.length === 1 && (actual[0] === '--version' || actual[0] === '--help')) return true;
  if (
    (name === 'claude' || nodeEntry) &&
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

/** 识别允许的 npm 查询，只放行固定版本 Skills CLI 的成员列表命令 */
function isNpmObservation(args: readonly string[]): boolean {
  if (args[0] === 'exec') {
    const version = args[2]?.slice('--package=skills@'.length);
    if (!isVersion(version)) return false;
    const prefix = skillsCliArgs(version);
    const [action, source, option, ...extra] = args.slice(prefix.length);
    return (
      prefix.every((part, index) => args[index] === part) &&
      action === 'a' &&
      source !== undefined &&
      source !== '' &&
      !source.startsWith('-') &&
      option === '--list' &&
      extra.length === 0
    );
  }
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
