import { AsyncLocalStorage } from 'node:async_hooks';
import type { EffectMachine } from './machine.js';

/** 创建写入作用域 */
export function createEffectScope(machine: EffectMachine, denied?: () => boolean) {
  const execution = new AsyncLocalStorage<{ readonly signal?: AbortSignal }>();
  let active: ReturnType<typeof execution.getStore>;
  return {
    machine: createEffectMachine(machine, () => {
      if (active === undefined || execution.getStore() !== active) return false;
      if (active.signal?.aborted) throw new Error('cancelled');
      return denied?.() !== true;
    }),
    /** 授权当前调用链写入 */
    run<T>(work: () => Promise<T>, cancellation?: AbortSignal): Promise<T> {
      if (active !== undefined) return Promise.reject(new Error('operation-in-progress'));
      active = cancellation ? { signal: cancellation } : {};
      return execution.run(active, async () => {
        try {
          return await work();
        } finally {
          active = undefined;
        }
      });
    },
  };
}

/** 校验写入权限 */
export function createEffectMachine(machine: EffectMachine, allowed: () => boolean): EffectMachine {
  const guarded =
    <A extends unknown[], R>(work: (...args: A) => R) =>
    (...args: A): R => {
      if (!allowed()) throw new Error('effect-not-authorized');
      return work(...args);
    };
  return {
    initialize: guarded((file, text) => machine.initialize(file, text)),
    editJson: guarded((file, edit) => machine.editJson(file, edit)),
    npm: guarded((args, options) => machine.npm(args, options)),
    removeFile: guarded((file, expectedFingerprint) => machine.removeFile(file, expectedFingerprint)),
    removeEmptyDirectory: guarded(directory => machine.removeEmptyDirectory(directory)),
    removeTree: guarded((file, expected, preserveAt) => machine.removeTree(file, expected, preserveAt)),
    replaceTree: guarded((directory, files, expected, preserveAt) =>
      machine.replaceTree(directory, files, expected, preserveAt),
    ),
    // 区分授权异常与命令失败
    execute: guarded(async (file, args, options) => machine.execute(file, args, options)),
    replaceFile: guarded((file, data, expected, isExecutable) =>
      machine.replaceFile(file, data, expected, isExecutable),
    ),
    ensureUserPath: guarded(directory => machine.ensureUserPath(directory)),
  };
}
