import path from 'node:path';
import { knownTitle, PLUGIN_SPECS, PLUGIN_MARKETPLACE } from './management-catalog.js';
import { isObject, errorCode } from './machine.js';
import { json, object, restOf, unchanged } from './model.js';
import type { Change, Context, Domain, Prepared, ClaudeCommand } from './model.js';
import { jsonFingerprint, frozenJsonWork, jsonField } from './frozen-json.js';
import { transition } from './transition.js';
import { sequence, step, diagnoseVerificationException } from './work.js';
const names = Object.keys(PLUGIN_SPECS);
/**
 * 管理目录内插件的安装，以及本机用户级插件的启用声明
 *
 * @remarks 安装使用绑定的 Claude 命令，拒绝同名市场来源冲突，不管理访问令牌
 * 完成须确认文件和启用声明；更新还须命令成功退出
 * 停用只写设置并保留文件，不依赖 Claude 命令
 */
export function createPluginsDomain(ctx: Context): Domain {
  return {
    async inspect() {
      const [settings, installed] = await Promise.allSettled([
        json(ctx.machine, ctx.settingsFile).then(document => object(document.enabledPlugins)),
        installedPlugins(ctx),
      ]);
      const declarations = settings.status === 'fulfilled' ? settings.value : {};
      const registrations = installed.status === 'fulfilled' ? installed.value : {};
      const items = [];
      for (const name of new Set([...names, ...Object.keys(declarations), ...Object.keys(registrations)])) {
        const facts: Change[] = [];
        const item = {
          id: 'plugin:' + name,
          title: knownTitle('plugin:' + name, name),
          kind: 'plugin' as const,
          location: ctx.settingsFile,
          canInstall: names.includes(name),
          canUninstall: false,
          facts,
        };
        try {
          if (settings.status === 'rejected') throw settings.reason;
          const enabled = jsonField(declarations, [name]);
          item.canUninstall = enabled === true;
          if (enabled !== undefined) facts.push({ code: enabled === true ? 'declared-enabled' : 'declared-disabled' });
          if (installed.status === 'rejected') throw installed.reason;
          const records = userPluginRecords(registrations, name);
          if (!item.canInstall && enabled === undefined && !records.length) continue;
          item.canUninstall ||= enabled === undefined && records.length > 0;
          if (item.canInstall) {
            const current = await installationStatus(ctx, records);
            facts.unshift({ code: current.ready ? 'plugin-installed' : 'plugin-not-installed' });
          } else if (records.length) facts.push({ code: 'plugin-user-record' });
          items.push(item);
        } catch (error) {
          items.push({ ...item, problem: errorCode(error) });
        }
      }
      return { items, problems: [] };
    },
    async prepare(selection, claude) {
      const name = restOf(selection.id);
      if (!name) throw new Error('unknown-selection');
      if (selection.action === 'detach') return disablePlugin(ctx, name);
      if (!names.includes(name)) throw new Error('unknown-selection');
      const command = await claude?.();
      if (!command) throw new Error('claude-not-installed');
      return prepareInstall(ctx, name, command);
    },
  };
}
/** 停用只修改启用声明，保留插件文件与市场 */
async function disablePlugin(ctx: Context, name: string) {
  const enabled = await readEnabled(ctx, name);
  const records = enabled === undefined ? userPluginRecords(await installedPlugins(ctx), name) : undefined;
  if (enabled !== true && !records?.length) throw new Error('no-connection');
  return frozenJsonWork(ctx, {
    file: ctx.settingsFile,
    fields: [{ path: ['enabledPlugins', name], before: jsonFingerprint(enabled), value: false }],
    changes: [{ code: 'plugin-disable', detail: name }, { code: 'keep-plugin-files' }],
    effect: { code: 'plugin-disabled' },
    ...(records
      ? { beforeWrite: async () => unchanged(userPluginRecords(await installedPlugins(ctx), name), records) }
      : {}),
  });
}

/** 只给实际发出添加命令且已确认来源的条目记录共享市场效果 */
async function prepareMarketplace(ctx: Context, claude: ClaudeCommand, checkTarget: () => Promise<void>) {
  const hadMarket = await marketplace(ctx);
  return transition({
    changes: hadMarket ? [] : [{ code: 'marketplace-add' }],
    observe: () => marketplace(ctx),
    satisfied: present => present,
    intact: () => !hadMarket,
    done: present => present,
    codes: { drift: 'marketplace-source-conflict', unconfirmed: 'marketplace-add-failed' },
    effects: { done: { code: 'marketplace-added' } },
    write: () =>
      claude.write(
        ['plugin', 'marketplace', 'add', PLUGIN_MARKETPLACE.repository, '--scope', 'user'],
        'marketplace-add-failed',
        {
          guard: async () => {
            await checkTarget();
            unchanged(await marketplace(ctx), false);
          },
        },
      ),
  });
}

/** 核实安装或更新后才允许启用，保留前一条命令已确认的效果 */
async function prepareInstall(ctx: Context, name: string, claude: ClaudeCommand): Promise<Prepared> {
  const before = await observe(ctx, name);
  const verb = before.installation.ready ? 'update' : 'install';
  const checkTarget = async () => unchanged(await observe(ctx, name), before);
  const market = await prepareMarketplace(ctx, claude, checkTarget);
  const installed = {
    state: 'done',
    code: verb === 'install' ? 'plugin-installed' : 'plugin-updated',
    detail: name,
  } as const;
  let installationProof: { readonly stamp: string } | { readonly problem: string } | undefined;
  const sendPluginCommand = (command: string, guard: () => Promise<void>) =>
    claude.write(['plugin', command, name, '--scope', 'user'], 'plugin-command-failed', {
      guard: async () => {
        if (!(await marketplace(ctx))) throw new Error('marketplace-source-conflict');
        await guard();
      },
    });
  const install = step(
    [{ code: verb === 'update' ? 'plugin-update' : 'plugin-install', detail: name }, { code: 'new-session-required' }],
    async attempt => {
      if (attempt.phase === 'pending') {
        await checkTarget();
        return { state: 'ready' };
      }
      const { receipt } = attempt;
      if (receipt.kind === 'not-sent' || installationProof === undefined)
        return { state: 'blocked', problem: receipt.failure ?? 'plugin-not-ready' };
      if ('problem' in installationProof) return { state: 'blocked', problem: installationProof.problem };
      const current = await observe(ctx, name);
      if (current.installation.stamp !== installationProof.stamp)
        return { state: 'blocked', problem: 'target-changed' };
      if (current.enabled !== true) return { state: 'blocked', problem: receipt.failure ?? 'plugin-not-ready' };
      return { state: 'complete', effects: [installed, { state: 'done', code: 'plugin-ready', detail: name }] };
    },
    async (_signal, verify) => {
      const receipt = await sendPluginCommand(verb, checkTarget);
      if (receipt.kind === 'not-sent') return { receipt };
      let installation;
      try {
        installation = await verify(() => observeInstallation(ctx, name));
      } catch (error) {
        installationProof = { problem: diagnoseVerificationException(receipt, error) };
        return { receipt };
      }
      // 旧文件本来就存在，更新还需本次命令的正常回执
      if (!installation.ready || (verb === 'update' && receipt.failure !== null)) return { receipt };
      installationProof = { stamp: installation.stamp };
      const effects = [installed];
      if (verb === 'update' && before.enabled !== true) {
        try {
          const enabled = await verify(() => readEnabled(ctx, name));
          if (enabled !== true) {
            const enableReceipt = await sendPluginCommand('enable', async () =>
              unchanged(await observe(ctx, name), { enabled, installation }),
            );
            return { receipt: enableReceipt, effects };
          }
        } catch (error) {
          return { receipt: { kind: 'not-sent', failure: errorCode(error) }, effects };
        }
      }
      return { receipt, effects };
    },
  );
  return { ...sequence([market, install]), action: verb };
}
/** 同时观察用户启用声明与实际安装，供转换核对漂移 */
async function observe(ctx: Context, name: string) {
  return { enabled: await readEnabled(ctx, name), installation: await observeInstallation(ctx, name) };
}
/** 读取单个插件的启用声明，保留未设置与 false 的区别 */
async function readEnabled(ctx: Context, name: string) {
  return jsonField(await json(ctx.machine, ctx.settingsFile), ['enabledPlugins', name]);
}
/** 读取安装登记，缺失文件按空登记处理 */
async function installedPlugins(ctx: Context) {
  return object((await json(ctx.machine, path.join(ctx.claudeRoot, 'plugins/installed_plugins.json'))).plugins);
}
/** 验证安装记录的形状并保留用户级记录 */
function userPluginRecords(registrations: Readonly<Record<string, unknown>>, name: string): readonly unknown[] {
  const value = jsonField(registrations, [name]);
  if (value !== undefined && !Array.isArray(value)) throw new Error('invalid-plugin-record');
  if ((value ?? []).some((record: unknown) => !isObject(record) || typeof record.scope !== 'string'))
    throw new Error('invalid-plugin-record');
  return (value ?? []).filter((record: unknown) => isObject(record) && record.scope === 'user');
}
/** 用当前用户级记录及其实际目录核验安装状态 */
async function observeInstallation(ctx: Context, name: string) {
  return installationStatus(ctx, userPluginRecords(await installedPlugins(ctx), name));
}
/** 将安装记录与实际文件树共同纳入状态摘要 */
async function installationStatus(ctx: Context, records: readonly unknown[]) {
  const files = [];
  for (const record of records) {
    if (!isObject(record) || typeof record.installPath !== 'string') throw new Error('invalid-plugin-record');
    files.push(await ctx.machine.treeStamp(record.installPath));
  }
  return {
    stamp: jsonFingerprint({ records, files }),
    ready: records.length > 0 && files.every(stamp => stamp !== null),
  };
}
/** 核对已知市场的仓库身份，缺失时返回 false */
async function marketplace(ctx: Context) {
  const value = (await json(ctx.machine, path.join(ctx.claudeRoot, 'plugins/known_marketplaces.json')))[
    PLUGIN_MARKETPLACE.market
  ];
  if (value === undefined) return false;
  const source = object(object(value).source);
  const repo =
    typeof source.repo === 'string'
      ? source.repo
      : typeof source.url === 'string'
        ? source.url.replace(/^https:\/\/github.com\//, '').replace(/\.git$/, '')
        : '';
  if (!PLUGIN_MARKETPLACE.acceptedRepositories.some(accepted => accepted === repo))
    throw new Error('marketplace-source-conflict');
  return true;
}
