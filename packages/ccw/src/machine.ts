import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { mapReads } from './concurrent-reads.js';
import { WINDOWS_CLEANUP_QUERY, WINDOWS_PROCESS_QUERY } from './windows-process-probe.js';

/** 命令退出状态与标准输出 */
export interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly failed: boolean;
  /** 命令中止原因 */
  readonly reason?: 'npm-not-found' | 'cancelled';
}
/** 目录条目类型与字节数 */
export interface FileEntry {
  readonly name: string;
  readonly kind: 'file' | 'directory' | 'link';
  readonly sizeBytes: bigint;
}
/** 进程名与命令行 */
interface ProcessEntry {
  readonly name: string;
  readonly command: string;
}
/** 文件相对路径与原始字节 */
export interface TreeFile {
  readonly path: string;
  readonly data: Uint8Array;
}
/** 来源查询与暂存参数 */
export interface SkillSourceRequest {
  readonly address: string;
  readonly revision?: string;
  readonly folder?: string;
}
/** 来源成员与按目录索引的候选文件 */
export interface SkillSourceSnapshot {
  /** 来源进程实际检出的 Git 提交 */
  readonly revision?: string;
  readonly members: readonly {
    readonly name: string;
    readonly path: string;
    readonly hasDuplicates: boolean;
  }[];
  readonly payloads: ReadonlyMap<string, readonly TreeFile[]>;
}
/** 子进程选项 */
export interface CommandOptions {
  /** 覆盖子进程环境变量 */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly isInteractive?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}
/** 读取时限与取消信号 */
type ReadOptions = Pick<CommandOptions, 'timeoutMs' | 'signal'>;

interface RemoteRead {
  readonly signal: AbortSignal;
  readonly check: () => void;
}
/** 访问文件、进程和远程来源 */
export interface Machine {
  /** 固定并复核 npm 入口及指纹 */
  npmIdentity(): Promise<{ readonly entry: string; readonly binary: string; readonly stamp: string }>;
  /** 检查用户 PATH 是否包含指定目录 */
  userPathContains(directory: string, options?: ReadOptions): Promise<boolean>;
  /** 读取不超过 2 MiB 的 UTF-8 文件 */
  read(file: string): Promise<string | null>;
  /** 流式计算文件的 SHA-256 摘要 */
  fingerprint(file: string, signal?: AbortSignal): Promise<string | null>;
  /** 以独占方式创建 UTF-8 文件 */
  initialize(file: string, text: string): Promise<boolean>;
  /** 核对原文并原子更新 JSON */
  editJson(file: string, edit: (value: Record<string, unknown>) => void): Promise<void>;
  /** 通过固定入口执行 npm 命令 */
  npm(args: readonly string[], options?: CommandOptions): Promise<CommandResult>;
  /** 读取入口自身类型，精确匹配时核对父目录和原始名称 */
  readEntryKind(file: string, match?: 'exact-name'): Promise<FileEntry['kind'] | undefined>;
  /** 按名称列出直属条目 */
  entries(directory: string): Promise<readonly FileEntry[]>;
  /** 读取所在文件系统的设备号 */
  volumeId(directory: string): Promise<bigint>;
  /** 计算文件树摘要，不跟随链接 */
  treeStamp(file: string, signal?: AbortSignal): Promise<string | null>;
  /** 按摘要移除普通文件 */
  removeFile(file: string, expectedFingerprint: string): Promise<void>;
  /** 仅移除空目录 */
  removeEmptyDirectory(directory: string): Promise<void>;
  /** 核对摘要后删除或移出目标 */
  removeTree(file: string, expected: string, preserveAt?: string): Promise<void>;
  /** 暂存文件并按摘要替换目录 */
  replaceTree(
    directory: string,
    files: readonly TreeFile[],
    expected: string | null,
    preserveAt?: string,
  ): Promise<void>;
  /** 按参数列表执行命令 */
  execute(executable: string, args: readonly string[], options?: CommandOptions): Promise<CommandResult>;
  /** 在 PATH 中查找同名文件 */
  locate(command: string): Promise<readonly string[]>;
  /** 解析真实路径 */
  realpath(file: string): Promise<string | null>;
  /** 下载不超过 8 MiB 的 HTTPS 文本 */
  fetchText(url: string, options?: ReadOptions): Promise<string>;
  /** 下载不超过 256 MiB 的 HTTPS 响应体 */
  fetchBytes(url: string, options?: ReadOptions): Promise<Uint8Array>;
  /** 按摘要替换文件并复核新内容 */
  replaceFile(file: string, data: Uint8Array, expected: string | null, shouldMarkExecutable?: boolean): Promise<void>;
  /** 补齐用户和当前实例的 PATH */
  ensureUserPath(directory: string): Promise<void>;
  /** 读取指定 GitHub 提交的文件树 */
  source(
    repository: string,
    revision: string,
    subdirectory: string,
    options?: ReadOptions,
  ): Promise<readonly TreeFile[]>;
  /** 暂存全部来源技能 */
  skillSource?(request: SkillSourceRequest, options?: ReadOptions): Promise<SkillSourceSnapshot>;
  /** 列出进程名和命令行 */
  processes(options?: ReadOptions & { readonly cleanupSession?: AbortSignal }): Promise<readonly ProcessEntry[] | null>;
}

/** 受控写入与命令执行接口 */
export type EffectMachine = Pick<
  Machine,
  | 'initialize'
  | 'editJson'
  | 'npm'
  | 'removeFile'
  | 'removeEmptyDirectory'
  | 'removeTree'
  | 'replaceTree'
  | 'execute'
  | 'replaceFile'
  | 'ensureUserPath'
>;

/** 只读查询与来源暂存接口 */
export type ReadMachine = Pick<
  Machine,
  | 'npmIdentity'
  | 'userPathContains'
  | 'read'
  | 'fingerprint'
  | 'npm'
  | 'readEntryKind'
  | 'entries'
  | 'volumeId'
  | 'treeStamp'
  | 'execute'
  | 'locate'
  | 'realpath'
  | 'fetchText'
  | 'fetchBytes'
  | 'source'
  | 'skillSource'
  | 'processes'
>;

/** 受时限和取消信号约束的读取接口 */
export type ScopedReadMachine = ReadMachine & {
  /** 限制回调内的读取时限 */
  share<T>(read: () => Promise<T>): Promise<T>;
};

/** 短命令默认时限 */
export const READ_COMMAND_TIMEOUT_MS = 5_000;
/** Git 查询默认时限 */
export const GIT_COMMAND_TIMEOUT_MS = 15_000;
/** 文本下载默认时限 */
export const FETCH_TEXT_TIMEOUT_MS = 30_000;
/** 二进制下载默认时限 */
export const FETCH_BYTES_TIMEOUT_MS = 120_000;
/** 来源检出默认时限 */
export const SOURCE_TIMEOUT_MS = 120_000;
const COMMAND_TIMEOUT_MS = 300_000;
const INTERACTIVE_COMMAND_TIMEOUT_MS = 900_000;
const FORCE_STOP_DELAY_MS = 250;

/** 校验 Git 提交号格式 */
export const isGitRevision = (value: string): boolean => /^[a-f0-9]{40}$/.test(value);

/** 限制单次读取大小 */
const FILE_LIMIT_BYTES = 2 * 1024 * 1024;
const FILE_STAT_CONCURRENCY = 32;
const OUTPUT_LIMIT_BYTES = 1024 * 1024;
const TEXT_LIMIT_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_LIMIT_BYTES = 256 * 1024 * 1024;
const SOURCE_LIMIT_BYTES = 256 * 1024 * 1024;
const SOCKET_PUBLISH_RETRIES = 2;

/** 复用 Windows 清理进程查询 */
function createWindowsProcessProbe(environment: NodeJS.ProcessEnv, cwd: string, session: AbortSignal) {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_CLEANUP_QUERY], {
    cwd,
    env: environment,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let finish: ((result: string | null) => void) | undefined;
  let isClosed = false;
  let buffer = '';
  const close = () => {
    if (isClosed) return;
    isClosed = true;
    session.removeEventListener('abort', close);
    child.stdin.destroy();
    if (child.exitCode === null) child.kill();
    finish?.(null);
  };
  session.addEventListener('abort', close, { once: true });
  child.once('error', close);
  child.once('close', close);
  child.stdin.on('error', close);
  child.stdout.on('error', close);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    if (!finish || buffer.length > OUTPUT_LIMIT_BYTES) return close();
    if (!buffer.endsWith('\n')) return;
    const line = buffer;
    buffer = '';
    if (Buffer.byteLength(line) > OUTPUT_LIMIT_BYTES) return close();
    finish(line);
  });
  return (timeoutMs: number, signal?: AbortSignal) =>
    new Promise<string | null>(resolve => {
      if (isClosed || finish || signal?.aborted) return resolve(null);
      const timer = setTimeout(close, timeoutMs);
      finish = result => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', close);
        finish = undefined;
        resolve(result);
      };
      signal?.addEventListener('abort', close, { once: true });
      child.stdin.write('query\n');
    });
}

/** 创建本机访问接口 */
export function createMachine(
  environment: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  handoff?: (work: () => Promise<CommandResult>) => Promise<CommandResult>,
): Machine {
  environment = normalizeEnvironment(environment);
  const probes = new WeakMap<AbortSignal, ReturnType<typeof createWindowsProcessProbe>>();
  const inheritedPath = environment.PATH ?? '';
  let npmTool: Promise<{ entry: string; binary: string; stamp: string }> | undefined;
  const resolveNpm = async (signal?: AbortSignal) => {
    npmTool ??= (async () => {
      const entry = path.resolve(await npmPath(environment));
      const binary = await fs.realpath(entry);
      const stamp = await fingerprint(binary);
      if (stamp === null) throw new Error('npm-not-found');
      return { entry, binary, stamp };
    })().catch(error => {
      npmTool = undefined;
      throw error;
    });
    const tool = await npmTool;
    if ((await fs.realpath(tool.entry)) !== tool.binary || (await fingerprint(tool.binary, signal)) !== tool.stamp)
      throw new Error('npm-changed');
    return { ...tool };
  };
  return {
    read,
    fingerprint,
    editJson,
    entries,
    readEntryKind,
    volumeId,
    treeStamp,
    removeFile,
    removeEmptyDirectory,
    removeTree,
    replaceFile,
    async realpath(file) {
      try {
        return await fs.realpath(file);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return null;
        throw error;
      }
    },
    async locate(command) {
      if (!/^[\w.-]+$/.test(command)) throw new Error('invalid-command');
      const found: string[] = [];
      for (const directory of (environment.PATH ?? '').split(path.delimiter).filter(Boolean)) {
        for (const extension of process.platform === 'win32' ? ['.exe', '.cmd', '.ps1', ''] : ['']) {
          const file = path.resolve(directory, `${command}${extension}`);
          try {
            if ((await fs.stat(file)).isFile() && !found.includes(file)) found.push(file);
          } catch (error) {
            if (errorCode(error) !== 'ENOENT' && errorCode(error) !== 'ENOTDIR') throw error;
          }
        }
      }
      return found;
    },
    execute(executable, args, options = {}) {
      const work = () =>
        run(
          executable,
          args,
          { ...environment, ...normalizeEnvironment(options.env ?? {}) },
          options.cwd ?? cwd,
          options,
        );
      return options.isInteractive && handoff ? handoff(work) : work();
    },
    async processes(options = {}) {
      const commandOptions = { ...options, timeoutMs: options.timeoutMs ?? READ_COMMAND_TIMEOUT_MS };
      if (process.platform !== 'win32') {
        const result = await this.execute('ps', ['-A', '-o', 'comm=', '-o', 'args='], commandOptions);
        if (!succeeded(result)) return null;
        return result.stdout.split('\n').flatMap(line => {
          const match = /^(\S+)\s+(.*)$/.exec(line.trim());
          return match === null ? [] : [{ name: match[1] ?? '', command: match[2] ?? '' }];
        });
      }
      try {
        const session = options.cleanupSession;
        let output: string | null;
        if (session) {
          if (session.aborted || options.signal?.aborted) return null;
          let probe = probes.get(session);
          if (!probe) {
            probe = createWindowsProcessProbe(environment, cwd, session);
            probes.set(session, probe);
          }
          output = await probe(commandOptions.timeoutMs, options.signal);
        } else {
          const result = await this.execute(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_QUERY],
            commandOptions,
          );
          output = succeeded(result) ? result.stdout : null;
        }
        if (!output?.trim()) return null;
        const value: unknown = JSON.parse(output);
        const list: unknown[] = Array.isArray(value) ? value : [value];
        const found: ProcessEntry[] = [];
        for (const entry of list) {
          if (!isObject(entry) || typeof entry.Name !== 'string') return null;
          // 保留命令行不可读的进程
          found.push({ name: entry.Name, command: typeof entry.CommandLine === 'string' ? entry.CommandLine : '' });
        }
        return found;
      } catch {
        return null;
      }
    },
    async fetchText(url, options = {}) {
      return remoteRead(options, FETCH_TEXT_TIMEOUT_MS, async reading =>
        new TextDecoder().decode(await download(url, TEXT_LIMIT_BYTES, reading)),
      );
    },
    async fetchBytes(url, options = {}) {
      return remoteRead(options, FETCH_BYTES_TIMEOUT_MS, reading => download(url, DOWNLOAD_LIMIT_BYTES, reading, true));
    },
    async userPathContains(directory, options = {}) {
      if (pathIncludes(inheritedPath, directory)) return true;
      const target = userPathProfile(environment, directory);
      if (process.platform !== 'win32')
        return (await read(target.profile))?.split(/\r?\n/).includes(target.line) ?? false;
      const script =
        "$ErrorActionPreference='Stop'; $entry=$env:CCW_PATH_ENTRY; $parts=@(([Environment]::GetEnvironmentVariable('Path','User') + ';' + [Environment]::GetEnvironmentVariable('Path','Machine')) -split ';' | Where-Object { $_ }); if ($parts | Where-Object { $_.TrimEnd('\\') -ieq $entry.TrimEnd('\\') }) { 'true' } else { 'false' }";
      const result = await this.execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        ...options,
        timeoutMs: options.timeoutMs ?? READ_COMMAND_TIMEOUT_MS,
        env: { CCW_PATH_ENTRY: directory },
      });
      if (!succeeded(result) || !['true', 'false'].includes(result.stdout.trim()))
        throw new Error('user-path-unconfirmed');
      return result.stdout.trim() === 'true';
    },
    async ensureUserPath(directory) {
      const separator = path.delimiter;
      const current = environment.PATH ?? '';
      if (pathIncludes(current, directory)) return;
      const home =
        process.platform === 'win32'
          ? (environment.USERPROFILE ?? environment.HOME)
          : (environment.HOME ?? environment.USERPROFILE);
      if (!home || !path.isAbsolute(home)) throw new Error('user-home-unconfirmed');
      if (process.platform === 'win32') {
        const script =
          "$ErrorActionPreference='Stop'; $entry=$env:CCW_PATH_ENTRY; $current=[Environment]::GetEnvironmentVariable('Path','User'); $parts=@($current -split ';' | Where-Object { $_ }); if (-not ($parts | Where-Object { $_.TrimEnd('\\') -ieq $entry.TrimEnd('\\') })) { [Environment]::SetEnvironmentVariable('Path', (($parts + $entry) -join ';'), 'User') }";
        const result = await run(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', script],
          { ...environment, CCW_PATH_ENTRY: directory },
          cwd,
        );
        if (!succeeded(result)) throw new Error('user-path-save-failed');
      } else {
        const { profile, line } = userPathProfile(environment, directory);
        const before = await read(profile);
        if (!before?.split(/\r?\n/).includes(line)) {
          const expected = before === null ? null : createHash('sha256').update(before).digest('hex');
          await replaceFile(
            profile,
            Buffer.from(`${before ?? ''}${before?.endsWith('\n') || !before ? '' : '\n'}${line}\n`),
            expected,
          );
        }
      }
      const updated = `${directory}${current ? separator + current : ''}`;
      environment.PATH = updated;
    },
    async replaceTree(directory, files, expected, preserveAt) {
      await prepareParent(directory);
      const staged = `${directory}.${randomUUID()}.tmp`;
      await fs.mkdir(staged, { mode: 0o700 });
      try {
        for (const file of files) {
          const target = relativeFile(staged, file.path);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, file.data, { flag: 'wx', mode: 0o600 });
        }
        if ((await treeStamp(directory)) !== expected) throw new Error('target-changed');
        if (expected !== null) await removeTree(directory, expected, preserveAt);
        await checkParentLinks(directory);
        if ((await treeStamp(directory)) !== null) throw new Error('target-changed');
        await fs.rename(staged, directory);
      } finally {
        await fs.rm(staged, { recursive: true, force: true });
      }
    },
    async source(repository, revision, subdirectory, options = {}) {
      return remoteRead(options, SOURCE_TIMEOUT_MS, async reading => {
        if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\.git)?$/.test(repository) || !isGitRevision(revision))
          throw new Error('invalid-source');
        const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'ccw-source-'));
        const git = async (args: readonly string[]) => {
          reading.check();
          const result = await this.execute('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
            env: { GIT_TERMINAL_PROMPT: '0' },
            cwd: temporary,
            signal: reading.signal,
            timeoutMs: options.timeoutMs ?? SOURCE_TIMEOUT_MS,
          });
          reading.check();
          if (!succeeded(result)) throw new Error('source-unavailable');
          return result.stdout;
        };
        try {
          const root = subdirectory === '.' ? temporary : relativeFile(temporary, subdirectory);
          await git(['init', '--quiet']);
          if (subdirectory !== '.') await git(['sparse-checkout', 'set', '--cone', subdirectory]);
          await git([
            '-c',
            'protocol.version=2',
            'fetch',
            '--quiet',
            '--filter=blob:none',
            '--depth=1',
            repository,
            revision,
          ]);
          await git(['checkout', '--quiet', '--detach', 'FETCH_HEAD']);
          return await readSourceTree(root, reading, { remainingBytes: SOURCE_LIMIT_BYTES }, root === temporary);
        } finally {
          await fs.rm(temporary, { recursive: true, force: true });
        }
      });
    },
    skillSource: (request, options = {}) => querySkills(environment, request, options),
    async initialize(file, text) {
      await prepareParent(file);
      try {
        await fs.writeFile(file, text, { flag: 'wx', mode: 0o600 });
        return true;
      } catch (error) {
        if (errorCode(error) === 'EEXIST') {
          await fileStat(file);
          return false;
        }
        throw error;
      }
    },
    npmIdentity: resolveNpm,
    async npm(args, options) {
      try {
        const tool = await resolveNpm(options?.signal);
        return await run(
          process.execPath,
          [tool.binary, ...args],
          { ...environment, ...normalizeEnvironment(options?.env ?? {}) },
          options?.cwd ?? cwd,
          options,
        );
      } catch (error) {
        const code = errorCode(error);
        if (code === 'npm-changed') throw error;
        return {
          code: null,
          stdout: '',
          failed: true,
          ...(code === 'npm-not-found' || code === 'cancelled' ? { reason: code } : {}),
        };
      }
    },
  };
}

/** 计算待部署文件树的摘要 */
export function treeFilesStamp(files: readonly TreeFile[]) {
  type Node = Map<string, Node | Uint8Array>;
  const root: Node = new Map();
  for (const file of files) {
    if (!file.path || file.path.includes('\\') || path.isAbsolute(file.path)) throw new Error('invalid-source-path');
    const parts = file.path.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part === '.git' || part.includes('\0')))
      throw new Error('invalid-source-path');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      const existing = node.get(part);
      if (existing instanceof Uint8Array) throw new Error('invalid-source-path');
      if (existing === undefined) {
        const child: Node = new Map();
        node.set(part, child);
        node = child;
      } else node = existing;
    }
    const name = parts.at(-1);
    if (name === undefined || node.has(name)) throw new Error('invalid-source-path');
    node.set(name, file.data);
  }
  const stamp = (node: Node): string => {
    const hash = createHash('sha256');
    for (const [name, value] of [...node.entries()].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    )) {
      const child = value instanceof Uint8Array ? createHash('sha256').update(value).digest('hex') : stamp(value);
      hash.update(`${name}\0${child}\0`);
    }
    return hash.digest('hex');
  };
  return stamp(root);
}

/** 检查命令是否正常退出 */
export function succeeded(result: CommandResult) {
  return !(result.failed || result.code !== 0);
}

/** 提取错误码 */
export function errorCode(error: unknown): string {
  if (isObject(error) && typeof error.code === 'string') return error.code;
  if (error instanceof Error && /^[a-z][a-z-]+$/.test(error.message)) return error.message;
  return 'operation-failed';
}

/** 排除 null、数组和非对象值 */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 在 macOS 上原子发布已监听的私有套接字目录 */
export async function publishInstanceSocket(
  identity: string,
  uid: number,
  listen: (endpoint: string) => Promise<void>,
  isAbandoned: (endpoint: string) => Promise<boolean>,
): Promise<() => Promise<void>> {
  const active = `/private/tmp/ccw-${identity.slice(0, 32)}`;
  const staged = await fs.mkdtemp('/private/tmp/ccw-start-');
  const name = `${randomUUID()}.sock`;
  const endpoint = path.join(staged, name);
  let isListening = false;
  try {
    await listen(endpoint);
    isListening = true;
    // 通过目录重命名争用实例锁
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(staged, active);
        return () => removeInstanceSocket(active, name);
      } catch (error) {
        if (attempt >= SOCKET_PUBLISH_RETRIES || !['EEXIST', 'ENOTEMPTY'].includes(errorCode(error))) throw error;
        if (!(await clearAbandonedSocket(active, uid, isAbandoned))) throw error;
      }
    }
  } catch (error) {
    if (isListening) await removeInstanceSocket(staged, name);
    else await fs.rmdir(staged);
    throw error;
  }
}

/** 只清理本用户拒绝连接且身份未变的套接字 */
async function clearAbandonedSocket(
  directory: string,
  uid: number,
  isAbandoned: (endpoint: string) => Promise<boolean>,
) {
  try {
    const owner = await fs.lstat(directory);
    if (!owner.isDirectory() || owner.uid !== uid || (owner.mode & 0o077) !== 0) return false;
    const entries = await fs.readdir(directory);
    if (!entries.length) return true;
    const name = entries[0];
    if (entries.length !== 1 || !name || !/^[a-f0-9-]{36}\.sock$/.test(name)) return false;
    const file = path.join(directory, name);
    const before = await fs.lstat(file);
    if (!before.isSocket() || before.uid !== uid || !(await isAbandoned(file))) return false;
    const after = await fs.lstat(file);
    if (!after.isSocket() || after.dev !== before.dev || after.ino !== before.ino) return false;
    await fs.unlink(file);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return true;
    throw error;
  }
}

/** 移除本实例的套接字并回收空目录 */
async function removeInstanceSocket(directory: string, name: string) {
  try {
    await fs.unlink(path.join(directory, name));
    await fs.rmdir(directory);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(error))) throw error;
  }
}

/** 按大小限制读取 UTF-8 文件 */
async function read(file: string): Promise<string | null> {
  const stat = await fileStat(file);
  if (stat === null) return null;
  if (stat.size > FILE_LIMIT_BYTES) throw new Error('file-too-large');
  return fs.readFile(file, 'utf8');
}

/** 统一读取取消错误码 */
async function unlessCancelled<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
  if (signal?.aborted) throw new Error('cancelled');
  try {
    return await read();
  } catch (error) {
    throw signal?.aborted ? new Error('cancelled', { cause: error }) : error;
  }
}

/** 流式计算普通文件摘要 */
async function hashFile(file: string, signal?: AbortSignal) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash, { signal });
  return hash.digest('hex');
}

/** 核对文件类型并计算摘要 */
async function fingerprint(file: string, signal?: AbortSignal): Promise<string | null> {
  return unlessCancelled(signal, async () => {
    if ((await fileStat(file)) === null) return null;
    return hashFile(file, signal);
  });
}

/** 核对原文并替换 JSON 文件 */
async function editJson(file: string, edit: (value: Record<string, unknown>) => void) {
  await prepareParent(file);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const before = await read(file);
    const value: unknown = before === null ? {} : JSON.parse(before);
    if (!isObject(value)) throw new Error('invalid-settings');
    edit(value);
    const stat = await fileStat(file);
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: stat?.mode ?? 0o600 });
    if ((await read(file)) !== before) throw new Error('settings-changed');
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** 按文件状态识别入口类型 */
function classifyFile(stat: BigIntStats): FileEntry['kind'] {
  if (stat.isSymbolicLink()) return 'link';
  if (stat.isDirectory()) return 'directory';
  if (stat.isFile()) return 'file';
  throw new Error('special-file');
}

/** 列出非链接目录下的原始名称 */
async function readChildNames(directory: string) {
  if ((await fs.lstat(directory)).isSymbolicLink()) throw new Error('linked-parent');
  return fs.readdir(directory);
}

/** 查询单个入口 */
async function readEntryKind(file: string, match?: 'exact-name') {
  try {
    if (match === 'exact-name' && !(await readChildNames(path.dirname(file))).includes(path.basename(file)))
      return undefined;
    return classifyFile(await fs.lstat(file, { bigint: true }));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/** 按名称列出直属条目 */
async function entries(directory: string): Promise<readonly FileEntry[]> {
  try {
    return await mapReads(
      (await readChildNames(directory)).sort(),
      async name => {
        const stat = await fs.lstat(path.join(directory, name), { bigint: true });
        return { name, kind: classifyFile(stat), sizeBytes: stat.size };
      },
      FILE_STAT_CONCURRENCY,
    );
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
}

/** 查找最近现有祖先的设备号 */
async function volumeId(directory: string): Promise<bigint> {
  try {
    return (await fs.stat(directory, { bigint: true })).dev;
  } catch (error) {
    const parent = path.dirname(directory);
    if (errorCode(error) !== 'ENOENT' || parent === directory) throw error;
    return volumeId(parent);
  }
}

/** 计算文件树和链接目标文本的摘要 */
async function treeStamp(file: string, signal?: AbortSignal): Promise<string | null> {
  return unlessCancelled(signal, async () => {
    try {
      const stat = await fs.lstat(file);
      if (stat.isFile()) return hashFile(file, signal);
      const hash = createHash('sha256');
      if (stat.isSymbolicLink()) return hash.update(`link:${await fs.readlink(file)}`).digest('hex');
      if (!stat.isDirectory()) throw new Error('special-file');
      for (const name of (await fs.readdir(file)).sort())
        hash.update(`${name}\0${await treeStamp(path.join(file, name), signal)}\0`);
      return hash.digest('hex');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    }
  });
}

/** 核对父路径和摘要后删除文件 */
async function removeFile(file: string, expectedFingerprint: string) {
  await checkParentLinks(file);
  if ((await fingerprint(file)) !== expectedFingerprint) throw new Error('target-changed');
  await fs.unlink(file);
}

/** 移除空目录并检测新增内容 */
async function removeEmptyDirectory(directory: string) {
  if (path.resolve(directory) === path.parse(path.resolve(directory)).root) throw new Error('invalid-target');
  await checkParentLinks(directory);
  try {
    if (!(await fs.lstat(directory)).isDirectory()) throw new Error('target-changed');
    await fs.rmdir(directory);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return;
    if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR')
      throw new Error('target-changed', { cause: error });
    throw error;
  }
}

/** 按摘要移除或保留入口 */
async function removeTree(file: string, expected: string, preserveAt?: string) {
  if (path.resolve(file) === path.parse(path.resolve(file)).root) throw new Error('invalid-target');
  await prepareParent(file);
  if ((await treeStamp(file)) !== expected) throw new Error('target-changed');
  if (preserveAt !== undefined) {
    await prepareParent(preserveAt);
    if ((await treeStamp(preserveAt)) !== null) throw new Error('backup-exists');
    await fs.rename(file, preserveAt);
  } else if ((await fs.lstat(file)).isSymbolicLink()) await fs.unlink(file);
  else await fs.rm(file, { recursive: true });
  if ((await treeStamp(file)) !== null) throw new Error('target-remains');
}

/** 同步暂存文件并按摘要替换目标 */
async function replaceFile(file: string, data: Uint8Array, expected: string | null, shouldMarkExecutable = false) {
  await prepareParent(file);
  const stat = await fileStat(file);
  if ((await fingerprint(file)) !== expected) throw new Error('target-changed');
  const staged = `${file}.${randomUUID()}.tmp`;
  try {
    const output = await fs.open(staged, 'wx', shouldMarkExecutable ? 0o755 : (stat?.mode ?? 0o600));
    try {
      await output.writeFile(data);
      await output.sync();
    } finally {
      await output.close();
    }
    if ((await fingerprint(file)) !== expected) throw new Error('target-changed');
    await fs.rename(staged, file);
    await syncParentDirectory(file);
    if ((await fingerprint(file)) !== createHash('sha256').update(data).digest('hex'))
      throw new Error('target-changed');
  } finally {
    await fs.rm(staged, { force: true });
  }
}

/** 控制远程读取时限和取消 */
async function remoteRead<T>(
  options: ReadOptions,
  timeoutMs: number,
  read: (reading: RemoteRead) => Promise<T>,
): Promise<T> {
  const timeout = new AbortController();
  const timer = setTimeout(() => {
    timeout.abort();
  }, options.timeoutMs ?? timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
  const check = () => {
    if (options.signal?.aborted) throw new Error('cancelled');
    if (timeout.signal.aborted) throw new Error('source-timeout');
  };
  try {
    check();
    return await read({ signal, check });
  } finally {
    clearTimeout(timer);
    check();
  }
}

/** 按共享字节上限读取暂存文件 */
async function readSourceTree(
  root: string,
  reading: RemoteRead,
  budget: { remainingBytes: number },
  shouldSkipGitMetadata = false,
) {
  const files: TreeFile[] = [];
  const collect = async (directory: string): Promise<void> => {
    reading.check();
    for (const entry of await entries(directory)) {
      reading.check();
      if (shouldSkipGitMetadata && directory === root && entry.name === '.git') continue;
      const file = path.join(directory, entry.name);
      if (entry.kind === 'link') throw new Error('source-link-unsupported');
      if (entry.kind === 'directory') await collect(file);
      else {
        budget.remainingBytes -= Number(entry.sizeBytes);
        if (budget.remainingBytes < 0) throw new Error('source-too-large');
        files.push({
          path: path.relative(root, file).split(path.sep).join('/'),
          data: await fs.readFile(file, { signal: reading.signal }),
        });
      }
    }
  };
  await collect(root);
  if (!files.length) throw new Error('source-empty');
  return files;
}

/** 在独立目录查询并暂存技能 */
async function querySkills(
  environment: NodeJS.ProcessEnv,
  request: SkillSourceRequest,
  options: ReadOptions,
): Promise<SkillSourceSnapshot> {
  return remoteRead(options, SOURCE_TIMEOUT_MS, async reading => {
    const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ccw-skill-source-'));
    try {
      const command = await run(
        process.execPath,
        [
          fileURLToPath(new URL('./skill-source-worker.js', import.meta.url)),
          request.address,
          request.revision ?? '',
          request.folder ?? '',
        ],
        {
          ...environment,
          HOME: root,
          USERPROFILE: root,
          CLAUDE_CONFIG_DIR: root,
          XDG_STATE_HOME: root,
          XDG_CONFIG_HOME: root,
          TEMP: root,
          TMP: root,
          TMPDIR: root,
          DO_NOT_TRACK: '1',
          DISABLE_TELEMETRY: '1',
          GIT_TERMINAL_PROMPT: '0',
          NODE_OPTIONS: undefined,
        },
        root,
        { signal: reading.signal },
      );
      reading.check();
      let response: unknown;
      try {
        response = JSON.parse(command.stdout);
      } catch {
        throw new Error(succeeded(command) ? 'skill-cli-output-invalid' : 'skill-source-unavailable');
      }
      if (!succeeded(command)) {
        const problem = isObject(response) ? response.problem : undefined;
        throw new Error(
          problem === 'target-changed' || problem === 'skill-command-failed' ? problem : 'skill-source-unavailable',
        );
      }
      if (!isObject(response) || !Array.isArray(response.members)) throw new Error('skill-cli-output-invalid');
      const members = (response.members as readonly unknown[]).map(member => {
        if (
          !isObject(member) ||
          typeof member.name !== 'string' ||
          typeof member.path !== 'string' ||
          typeof member.hasDuplicates !== 'boolean'
        )
          throw new Error('skill-cli-output-invalid');
        return {
          name: member.name,
          path: member.path,
          hasDuplicates: member.hasDuplicates,
        };
      });
      const payloads = new Map<string, readonly TreeFile[]>();
      if (members.length) {
        const staged = path.join(root, '.agents', 'skills');
        await checkParentLinks(staged);
        const limit = { remainingBytes: SOURCE_LIMIT_BYTES };
        for (const entry of await entries(staged)) {
          if (entry.kind !== 'directory') throw new Error('skill-payload-missing');
          payloads.set(entry.name, await readSourceTree(path.join(staged, entry.name), reading, limit));
        }
      }
      return { members, payloads, ...(typeof response.revision === 'string' ? { revision: response.revision } : {}) };
    } finally {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
}

/** 限制 HTTPS 下载时长和大小 */
async function download(
  url: string,
  maximumBytes: number,
  reading: RemoteRead,
  needsBody = false,
): Promise<Uint8Array> {
  if (new URL(url).protocol !== 'https:') throw new Error('invalid-source-url');
  reading.check();
  const response = await fetch(url, { signal: reading.signal });
  try {
    reading.check();
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }
  const problem =
    new URL(response.url || url).protocol !== 'https:'
      ? 'invalid-source-url'
      : !response.ok || (needsBody && !response.body)
        ? 'source-unavailable'
        : Number(response.headers.get('content-length')) > maximumBytes
          ? 'source-too-large'
          : undefined;
  if (problem) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(problem);
  }
  const chunks: Uint8Array[] = [];
  let sizeBytes = 0;
  if (response.body)
    for await (const chunk of response.body) {
      reading.check();
      sizeBytes += chunk.byteLength;
      if (sizeBytes > maximumBytes) throw new Error('source-too-large');
      chunks.push(chunk);
    }
  reading.check();
  return Buffer.concat(chunks, sizeBytes);
}

/** 按 Windows 规则合并环境变量 */
function normalizeEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return { ...environment };
  const normalized: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(environment).sort()) {
    const name = key.toUpperCase();
    if (!Object.hasOwn(normalized, name)) normalized[name] = environment[key];
  }
  return normalized;
}

/** 定位 npm CLI 入口 */
async function npmPath(environment: NodeJS.ProcessEnv) {
  const candidates = [
    environment[process.platform === 'win32' ? 'NPM_EXECPATH' : 'npm_execpath'],
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
  ];
  for (const directory of (environment.PATH ?? '').split(path.delimiter)) {
    candidates.push(path.join(directory, 'node_modules/npm/bin/npm-cli.js'));
    if (process.platform !== 'win32') {
      try {
        candidates.push(await fs.realpath(path.join(directory, 'npm')));
      } catch {
        // 跳过无法解析的 PATH 条目
      }
    }
  }
  for (const candidate of candidates) {
    if (candidate?.endsWith('npm-cli.js') && (await fileStat(candidate)) !== null) return candidate;
  }
  throw new Error('npm-not-found');
}

/** 直接执行命令并限制输出 */
async function run(
  executable: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  cwd: string,
  options: CommandOptions = {},
): Promise<CommandResult> {
  if (options.signal?.aborted) return { code: null, stdout: '', failed: true, reason: 'cancelled' };
  if (process.platform === 'win32') {
    if (path.extname(executable).toLowerCase() === '.ps1' || executable === 'scoop') {
      const candidates =
        executable === 'scoop'
          ? (environment.PATH ?? '')
              .split(path.delimiter)
              .filter(Boolean)
              .map(directory => path.join(directory, 'scoop.ps1'))
          : [executable];
      for (const candidate of candidates)
        if ((await fileStat(candidate)) !== null)
          return run(
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', candidate, ...args],
            environment,
            cwd,
            options,
          );
    }
  }
  return new Promise(resolve => {
    const child = spawn(executable, args, {
      cwd,
      env: environment,
      windowsHide: true,
      detached: process.platform !== 'win32' && !options.isInteractive,
      stdio: options.isInteractive ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let sizeBytes = 0;
    let hasFailed = false;
    let isStopping = false;
    let isCancelled = false;
    const decoder = new StringDecoder('utf8');
    let forceStop: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      hasFailed = true;
      if (isStopping || child.pid === undefined) return;
      isStopping = true;
      // 按平台终止子进程
      if (process.platform === 'win32') {
        const killer = spawn(
          path.join(process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows', 'System32/taskkill.exe'),
          ['/PID', `${child.pid}`, '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' },
        );
        killer.once('error', () => {
          child.kill();
        });
        killer.once('close', code => {
          if (code !== 0) child.kill();
        });
      } else if (!options.isInteractive) {
        const pid = child.pid;
        try {
          process.kill(-pid, 'SIGTERM');
          forceStop = setTimeout(() => {
            try {
              process.kill(-pid, 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          }, FORCE_STOP_DELAY_MS);
        } catch {
          child.kill('SIGKILL');
        }
      } else {
        // 仅终止选中的交互子进程
        child.kill();
        forceStop = setTimeout(() => {
          child.kill('SIGKILL');
        }, FORCE_STOP_DELAY_MS);
      }
    };
    const timer = setTimeout(
      stop,
      options.timeoutMs ?? (options.isInteractive ? INTERACTIVE_COMMAND_TIMEOUT_MS : COMMAND_TIMEOUT_MS),
    );
    // 标记主动取消的命令
    const abort = () => {
      if (!hasFailed) isCancelled = true;
      stop();
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    child.stdout?.on('data', (chunk: Buffer) => {
      sizeBytes += chunk.length;
      if (sizeBytes > OUTPUT_LIMIT_BYTES) stop();
      else stdout += decoder.write(chunk);
    });
    child.stderr?.on('data', () => {
      // 丢弃标准错误输出
    });
    child.once('error', () => {
      hasFailed = true;
    });
    child.once('close', code => {
      if (sizeBytes <= OUTPUT_LIMIT_BYTES) stdout += decoder.end();
      clearTimeout(timer);
      clearTimeout(forceStop);
      options.signal?.removeEventListener('abort', abort);
      resolve({ code, stdout, failed: hasFailed, ...(isCancelled ? { reason: 'cancelled' as const } : {}) });
    });
  });
}

/** 生成用户 PATH 配置路径和写入内容 */
function userPathProfile(environment: NodeJS.ProcessEnv, directory: string) {
  const home =
    process.platform === 'win32'
      ? (environment.USERPROFILE ?? environment.HOME)
      : (environment.HOME ?? environment.USERPROFILE);
  if (!home || !path.isAbsolute(home)) throw new Error('user-home-unconfirmed');
  const shell = path.basename(environment.SHELL ?? '');
  const shellRoot =
    shell === 'zsh'
      ? (environment.ZDOTDIR ?? home)
      : shell === 'fish'
        ? environment.XDG_CONFIG_HOME || path.join(home, '.config')
        : home;
  if (!path.isAbsolute(shellRoot)) throw new Error('user-home-unconfirmed');
  const profile = path.join(
    shellRoot,
    shell === 'fish' ? 'fish/config.fish' : shell === 'zsh' ? '.zshrc' : shell === 'bash' ? '.bashrc' : '.profile',
  );
  const quoted = "'" + directory.replaceAll("'", "'\\''") + "'";
  const line = shell === 'fish' ? 'fish_add_path -- ' + quoted : 'export PATH=' + quoted + ':"$PATH"';
  return { profile, line };
}

/** 按平台规则检查 PATH 条目 */
function pathIncludes(value: string, directory: string) {
  if (
    !path.isAbsolute(directory) ||
    path.parse(directory).root === path.resolve(directory) ||
    /[\r\n\0]/.test(directory)
  )
    throw new Error('invalid-target');
  return value
    .split(path.delimiter)
    .filter(Boolean)
    .some(entry =>
      process.platform === 'win32'
        ? path.resolve(entry).toLowerCase() === path.resolve(directory).toLowerCase()
        : entry === directory,
    );
}

/** 校验来源文件的相对路径 */
function relativeFile(root: string, relative: string) {
  const result = path.resolve(root, relative);
  if (
    !result.startsWith(`${path.resolve(root)}${path.sep}`) ||
    relative.includes('\\') ||
    relative.split('/').some(part => part === '.' || part === '..' || part === '.git') ||
    path.isAbsolute(relative)
  )
    throw new Error('invalid-source-path');
  return result;
}

/** 检查并创建父目录 */
async function prepareParent(file: string) {
  await checkParentLinks(file);
  await fs.mkdir(path.dirname(file), { recursive: true });
}

/** 拒绝含符号链接的父路径 */
async function checkParentLinks(file: string) {
  let directory = path.dirname(file);
  while (directory !== path.dirname(directory)) {
    try {
      if ((await fs.lstat(directory)).isSymbolicLink()) throw new Error('linked-parent');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    directory = path.dirname(directory);
  }
}

/** 读取普通文件状态 */
async function fileStat(file: string) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not-regular-file');
    return stat;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

/** 在 POSIX 上同步目录项 */
async function syncParentDirectory(file: string) {
  if (os.type() === 'Windows_NT') return;
  const directory = await fs.open(path.dirname(file), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
