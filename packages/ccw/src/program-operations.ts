import { createHash } from 'node:crypto';
import { transition } from './transition.js';
import type { Work } from './work.js';
import type { Change, Context } from './model.js';
import { commandReceipt } from './model.js';
import { npmVersion, samePath, verifyNpmScope } from './program-channels.js';
import type { FrozenNpmScope } from './program-channels.js';
import { npmInstallArgs, npmUninstallArgs } from './npm-registry.js';
import type { NpmRegistry } from './npm-registry.js';
/**
 * 准备移除摘要匹配的程序文件
 *
 * @param target - 路径与树摘要，null 表示原本不存在
 * @param changes - 预览说明，可为空数组
 * @returns 目标缺失即完成，摘要变化则以 program-changed 阻止移除
 */
export function removeProgramFile(
  ctx: Context,
  target: { readonly file: string; readonly before: string | null },
  changes: readonly Change[],
): Work {
  const { file, before } = target;
  return transition({
    changes,
    observe: () => ctx.machine.treeStamp(file),
    satisfied: current => current === null,
    intact: current => current === before,
    done: current => current === null,
    codes: { drift: 'program-changed', unconfirmed: 'operation-unconfirmed' },
    effects: { done: { code: 'program-removed', detail: file } },
    write: async () => {
      if (before !== null) await ctx.effects.removeTree(file, before);
    },
  });
}
/**
 * 准备按摘要替换程序文件
 *
 * @param target - 路径、原指纹、目标 SHA-256 和字节；bytes 为 null 时仅复用匹配的原件
 * @param changes - 预览说明，可为空数组
 * @returns 按最终摘要确认的替换步骤；拒绝覆盖准备后变化的目标
 * @remarks 写入前复核候选字节的摘要
 */
export function deployProgram(
  ctx: Context,
  target: {
    readonly binary: string;
    readonly before: string | null;
    readonly digest: string;
    readonly bytes: Uint8Array | null;
  },
  changes: readonly Change[],
): Work {
  return transition({
    changes,
    observe: () => ctx.machine.fingerprint(target.binary),
    satisfied: current => current === target.digest && target.bytes === null,
    intact: current => current === target.before,
    done: current => current === target.digest,
    codes: { drift: 'program-changed', unconfirmed: 'program-changed', reverted: 'target-changed' },
    effects: { done: { code: 'program-file-ready' }, kept: { code: 'program-kept' } },
    write: async () => {
      if (!target.bytes || createHash('sha256').update(target.bytes).digest('hex') !== target.digest)
        return { kind: 'not-sent', failure: 'release-checksum-mismatch' };
      await ctx.effects.replaceFile(target.binary, target.bytes, target.before, true);
    },
  });
}
/**
 * 准备将程序目录加入用户 PATH
 *
 * @param directory - 非根绝对目录，不得包含换行或空字符
 * @returns 已包含时直接完成，否则写入后核验
 */
export function programPath(ctx: Context, directory: string, changes: readonly Change[]): Work {
  return transition({
    changes,
    observe: () => ctx.machine.userPathContains(directory),
    satisfied: contains => contains,
    intact: () => true,
    done: contains => contains,
    codes: { drift: 'target-changed', unconfirmed: 'operation-unconfirmed', reverted: 'target-changed' },
    effects: { done: { code: 'program-user-path' }, kept: { code: 'program-user-path' } },
    write: async () => {
      await ctx.effects.ensureUserPath(directory);
    },
  });
}
/**
 * 准备绑定 npm 身份、范围和来源的程序变更
 *
 * @param target - version 为 null 表示卸载；readBinary 重读安装入口，assertReady 检查工具前置条件
 * @returns 延迟步骤、上次核实的入口，以及独立验证入口身份的方法
 * @remarks 每次检查和写入前复核 npm 身份与范围，写入前还复核原版本与指纹
 * 安装使用冻结来源与精确版本；已有目标版本和入口时保留
 * 派发后按版本及捕获指纹确认结果；回执丢失仍捕获，捕获失败不算完成
 */
export function npmProgram(
  ctx: Context,
  target: {
    readonly name: string;
    readonly readBinary?: () => Promise<string>;
    readonly binary: string;
    readonly version: string | null;
    readonly beforeVersion: string | null;
    readonly beforeStamp: string | null;
    readonly scope: FrozenNpmScope;
    readonly registry: NpmRegistry;
    readonly args: readonly string[];
    /** 工具专属前置条件，在观察及派发前再次核对 */
    readonly assertReady?: () => Promise<void>;
  },
  changes: readonly Change[],
): Work & { binary(): string; verifyBinary(): Promise<void> } {
  let installed = { binary: target.binary, stamp: target.beforeStamp };
  const observe = async () => {
    await verifyNpmScope(ctx, target.scope);
    await target.assertReady?.();
    const version = await npmVersion(ctx, target.name, target.scope.npmRoot);
    const binary = target.readBinary && version !== null ? await target.readBinary() : target.binary;
    return { version, binary, stamp: await ctx.machine.fingerprint(binary) };
  };
  const intact = (state: Awaited<ReturnType<typeof observe>>) =>
    samePath(ctx, state.binary, target.binary) &&
    state.version === target.beforeVersion &&
    state.stamp === target.beforeStamp;
  const matchesInstallation = (state: Awaited<ReturnType<typeof observe>>, proof: typeof installed) =>
    samePath(ctx, state.binary, proof.binary) &&
    state.version === target.version &&
    (target.version === null ? state.stamp === null : state.stamp !== null && state.stamp === proof.stamp);
  const operation = transition({
    changes,
    observe,
    // 保留只针对按计划本就无需写入的情形，冻结事实先于已满足判断
    satisfied: state =>
      intact(state) && target.version !== null && state.version === target.version && state.stamp !== null,
    intact,
    done: matchesInstallation,
    captureProof: async () => {
      const binary = target.readBinary && target.version !== null ? await target.readBinary() : target.binary;
      installed = { binary, stamp: await ctx.machine.fingerprint(binary) };
      return installed;
    },
    captureFailed: 'program-installation-unconfirmed',
    diagnose: (state, captured) =>
      !samePath(ctx, state.binary, captured.binary) || state.stamp !== captured.stamp
        ? 'program-changed'
        : target.version === null
          ? 'program-removal-unconfirmed'
          : 'program-not-ready',
    codes: { drift: 'program-changed', unconfirmed: 'program-not-ready' },
    effects: {
      done: { code: target.version === null ? 'program-removed' : 'program-ready' },
      kept: { code: 'program-kept' },
    },
    preflight: async () => {
      if (!intact(await observe())) throw new Error('program-changed');
    },
    write: async () => {
      const result = await ctx.effects.npm(
        target.version === null
          ? npmUninstallArgs(['uninstall', '-g', ...target.scope.args, '--ignore-scripts', target.name])
          : npmInstallArgs(
              ['install', '-g', ...target.scope.args, ...target.args, target.name + '@' + target.version],
              target.registry,
            ),
      );
      return commandReceipt(result, target.version === null ? 'npm-uninstall-failed' : 'npm-install-failed');
    },
  });
  return {
    ...operation,
    binary() {
      if (target.version === null || !operation.result().complete) throw new Error('dependency-not-ready');
      return installed.binary;
    },
    async verifyBinary() {
      if (!matchesInstallation(await observe(), installed)) throw new Error('program-changed');
    },
  };
}
