#!/usr/bin/env node
import os from 'node:os';

import { createCcw } from './ccw.js';
import { acquireInstance } from './instance.js';
import { resolveConfigPaths } from './model.js';
import { createMachine, errorCode, isObject } from './machine.js';
import { BRAND, describeInspection, HELP_TEXT, startupFailure } from './render.js';
import { runTerminal } from './terminal.js';
import { createTerminal } from './terminal-view.js';

/** 互斥的命令行模式 */
const CLI_MODES = ['--help', '--version', '--inspect'] as const;

type Mode = (typeof CLI_MODES)[number] | undefined;

/** 处理命令行请求 */
async function main(args: readonly string[]) {
  const { mode: argument, hasDetails } = parseArguments(args);
  if (argument === '--version') {
    process.stdout.write(`${BRAND.versionNumber}\n`);
    return;
  }
  if (argument === '--help') {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (process.platform !== 'win32' && process.platform !== 'darwin' && process.platform !== 'linux')
    throw new Error('unsupported-platform');
  const instance = await acquireInstance();
  try {
    if (argument === undefined && !process.stdin.isTTY) throw new Error('interactive-terminal-required');
    const home = os.homedir();
    const report = process.platform === 'linux' ? process.report.getReport() : undefined;
    const machineArch = os.machine();
    const libc: 'glibc' | 'musl' =
      isObject(report) && isObject(report.header) && typeof report.header.glibcVersionRuntime === 'string'
        ? 'glibc'
        : 'musl';
    const abort = new AbortController();
    const stop = () => abort.abort();
    const terminal = argument === undefined ? createTerminal(stop) : undefined;
    const ccw = createCcw({
      machine: createMachine(process.env, process.cwd(), terminal ? work => terminal.handoff(work) : undefined),
      home,
      ...resolveConfigPaths(home, process.env),
      inheritedKeys: Object.keys(process.env),
      ...(process.platform === 'win32' && process.env.LOCALAPPDATA ? { localAppData: process.env.LOCALAPPDATA } : {}),
      arch: /arm64|aarch64/i.test(machineArch) ? 'arm64' : /x86_64|amd64|x64/i.test(machineArch) ? 'x64' : process.arch,
      ...(process.platform === 'linux' ? { libc } : {}),
      platform: process.platform,
    });
    if (argument === '--inspect') {
      const view = await ccw.inspect();
      process.stdout.write(`${describeInspection(view, hasDetails)}\n`);
      if (view.problems.length || view.items.some(item => item.problem)) process.exitCode = 1;
      return;
    }
    if (!terminal) return;
    process.on('SIGINT', stop);
    try {
      await runTerminal(ccw, terminal, abort.signal, hasDetails);
    } finally {
      process.off('SIGINT', stop);
      await terminal.close();
    }
  } finally {
    await instance.release();
  }
}

/** 校验命令行参数 */
function parseArguments(args: readonly string[]): { mode: Mode; hasDetails: boolean } {
  let mode: Mode;
  let hasDetails = false;
  for (const argument of args) {
    if (argument === '--details' && !hasDetails) hasDetails = true;
    else if (isMode(argument) && mode === undefined) mode = argument;
    else if (argument === 'start') throw new Error('unsupported-start');
    else throw new Error('unknown-argument');
  }
  return { mode, hasDetails };
}

const isMode = (value: string): value is (typeof CLI_MODES)[number] => CLI_MODES.some(mode => mode === value);

const args = process.argv.slice(2);
main(args).catch((error: unknown) => {
  const hasDetails = args.includes('--details');
  const cause = error instanceof Error ? error.cause : undefined;
  process.stderr.write(`${startupFailure(errorCode(error), hasDetails, cause)}\n`);
  process.exitCode = 1;
});
