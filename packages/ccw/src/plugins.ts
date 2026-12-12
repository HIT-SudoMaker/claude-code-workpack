import path from 'node:path';
import { knownTitle, PLUGIN_SPECS, PLUGIN_MARKETPLACE } from './management-catalog.js';
import { isObject, errorCode } from './machine.js';
import { json, object, restOf, unchanged } from './model.js';
import type { Change, Context, Domain, Prepared, ClaudeCommand } from './model.js';
import { jsonFingerprint, frozenJsonWork, jsonField } from './frozen-json.js';
import { transition } from './transition.js';
import { sequence, step, diagnoseVerificationException } from './work.js';
const names = Object.keys(PLUGIN_SPECS);
/** 管理插件安装和用户启用状态 */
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
          const isEnabled = enabledDeclaration(declarations, name);
          item.canUninstall = isEnabled === true;
          if (isEnabled !== undefined)
            facts.push({ code: isEnabled === true ? 'declared-enabled' : 'declared-disabled' });
          if (installed.status === 'rejected') throw installed.reason;
          const records = userPluginRecords(registrations, name);
          if (!item.canInstall && isEnabled === undefined && !records.length) continue;
          item.canUninstall ||= isEnabled === undefined && records.length > 0;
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
/** 停用插件并保留文件和市场 */
async function disablePlugin(ctx: Context, name: string) {
  const isEnabled = await readEnabled(ctx, name);
  const records = isEnabled === undefined ? userPluginRecords(await installedPlugins(ctx), name) : undefined;
  if (isEnabled !== true && !records?.length) throw new Error('no-connection');
  return frozenJsonWork(ctx, {
    file: ctx.settingsFile,
    fields: [{ path: ['enabledPlugins', name], before: jsonFingerprint(isEnabled), value: false }],
    changes: [{ code: 'plugin-disable', detail: name }, { code: 'keep-plugin-files' }],
    effect: { code: 'plugin-disabled' },
    ...(records
      ? { beforeWrite: async () => unchanged(userPluginRecords(await installedPlugins(ctx), name), records) }
      : {}),
  });
}

/** 记录已核验的市场添加操作 */
async function prepareMarketplace(ctx: Context, claude: ClaudeCommand, checkTarget: () => Promise<void>) {
  const wasMarketplacePresent = await marketplace(ctx);
  return transition({
    changes: wasMarketplacePresent ? [] : [{ code: 'marketplace-add' }],
    observe: () => marketplace(ctx),
    satisfied: isPresent => isPresent,
    intact: () => !wasMarketplacePresent,
    done: isPresent => isPresent,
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

/** 首次安装时启用插件，更新时核对原状态 */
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
  const install = step(
    [
      { code: verb === 'update' ? 'plugin-update' : 'plugin-install', detail: name },
      ...(verb === 'update' ? [{ code: `plugin-preserve-${before.activation}` }] : []),
      { code: 'new-session-required' },
    ],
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
      if (verb === 'install' && current.activation !== 'enabled')
        return { state: 'blocked', problem: receipt.failure ?? 'plugin-not-ready' };
      if (verb === 'update' && current.activation !== before.activation)
        return { state: 'blocked', problem: `plugin-activation-${before.activation}-to-${current.activation}` };
      const code = verb === 'install' ? 'plugin-ready' : `plugin-preserved-${before.activation}`;
      return { state: 'complete', effects: [installed, { state: 'done', code, detail: name }] };
    },
    async (_signal, verify) => {
      const receipt = await claude.write(['plugin', verb, name, '--scope', 'user'], 'plugin-command-failed', {
        guard: async () => {
          if (!(await marketplace(ctx))) throw new Error('marketplace-source-conflict');
          await checkTarget();
        },
      });
      if (receipt.kind === 'not-sent') return { receipt };
      let installation;
      try {
        installation = await verify(() => observeInstallation(ctx, name));
      } catch (error) {
        installationProof = { problem: diagnoseVerificationException(receipt, error) };
        return { receipt };
      }
      // 核对本次更新回执
      if (!installation.ready || (verb === 'update' && receipt.failure !== null)) return { receipt };
      installationProof = { stamp: installation.stamp };
      return { receipt, effects: [installed] };
    },
  );
  return { ...sequence([market, install]), action: verb };
}
/** 读取启用声明和安装状态 */
async function observe(ctx: Context, name: string) {
  const isEnabled = await readEnabled(ctx, name);
  const activation = isEnabled === undefined ? 'unset' : isEnabled ? 'enabled' : 'disabled';
  return { activation, installation: await observeInstallation(ctx, name) };
}
/** 区分未声明与明确停用 */
function enabledDeclaration(declarations: Readonly<Record<string, unknown>>, name: string) {
  const value = jsonField(declarations, [name]);
  if (value !== undefined && typeof value !== 'boolean') throw new Error('invalid-plugin-activation');
  return value;
}
/** 读取当前插件的用户级声明 */
async function readEnabled(ctx: Context, name: string) {
  const settings = await json(ctx.machine, ctx.settingsFile);
  return enabledDeclaration(object(settings.enabledPlugins), name);
}
/** 读取插件安装登记 */
async function installedPlugins(ctx: Context) {
  return object((await json(ctx.machine, path.join(ctx.claudeRoot, 'plugins/installed_plugins.json'))).plugins);
}
/** 校验并筛选用户级安装记录 */
function userPluginRecords(registrations: Readonly<Record<string, unknown>>, name: string): readonly unknown[] {
  const value = jsonField(registrations, [name]);
  if (value !== undefined && !Array.isArray(value)) throw new Error('invalid-plugin-record');
  if ((value ?? []).some((record: unknown) => !isObject(record) || typeof record.scope !== 'string'))
    throw new Error('invalid-plugin-record');
  return (value ?? []).filter((record: unknown) => isObject(record) && record.scope === 'user');
}
/** 核对安装记录与实际目录 */
async function observeInstallation(ctx: Context, name: string) {
  return installationStatus(ctx, userPluginRecords(await installedPlugins(ctx), name));
}
/** 计算安装记录和文件树的合并摘要 */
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
/** 核验插件市场的仓库身份 */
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
