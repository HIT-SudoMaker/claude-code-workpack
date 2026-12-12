import type { Change } from './model.js';
import { step, sequence } from './work.js';
import { confirmation, transition } from './transition.js';
import { knownTitle } from './management-catalog.js';
import { isObject } from './machine.js';
import { json, object, success } from './model.js';
import type { Context, Domain, Item, Prepared, Selection, Json, ClaudeCommand } from './model.js';
import { applyFrozenJson, jsonField, jsonFingerprint as digest } from './frozen-json.js';

interface OrderedField {
  readonly placement: 'prefix' | 'suffix';
}

type RootField = OrderedField &
  (
    | { readonly role: 'preserve' | 'helper' | 'environment' | 'preference' }
    | {
        readonly role: 'attribution';
        readonly value: { readonly commit: string; readonly pr: string; readonly sessionUrl: boolean };
      }
  );

type EnvField = OrderedField &
  (
    | { readonly role: 'preserve' | 'base' | 'key' | 'token' }
    | { readonly role: 'model'; readonly modelField: { readonly key: string; readonly label: string } }
    | {
        readonly role: 'default';
        readonly when: 'configure' | 'win32' | 'custom-base';
        readonly value: string;
      }
  );

type SettingsPatch = {
  readonly path: readonly string[];
  readonly before: string;
  readonly after: string;
} & (
  | { readonly mode: 'credential'; readonly value?: never }
  | { readonly mode: 'default'; readonly value: Json }
  | { readonly mode: 'value'; readonly value: Json | undefined }
);

// 定义根字段顺序和写入策略
const ROOT_FIELDS = {
  $schema: { placement: 'prefix', role: 'preserve' },
  defaultShell: { placement: 'prefix', role: 'preserve' },
  permissions: { placement: 'prefix', role: 'preserve' },
  includeCoAuthoredBy: { placement: 'prefix', role: 'preserve' },
  attribution: { placement: 'prefix', role: 'attribution', value: { commit: '', pr: '', sessionUrl: false } },
  language: { placement: 'prefix', role: 'preference' },
  outputStyle: { placement: 'prefix', role: 'preference' },
  statusLine: { placement: 'prefix', role: 'preserve' },
  enabledPlugins: { placement: 'prefix', role: 'preserve' },
  autoCompactEnabled: { placement: 'prefix', role: 'preserve' },
  autoCompactWindow: { placement: 'prefix', role: 'preserve' },
  autoUpdatesChannel: { placement: 'prefix', role: 'preserve' },
  skipDangerousModePermissionPrompt: { placement: 'prefix', role: 'preserve' },
  apiKeyHelper: { placement: 'suffix', role: 'helper' },
  env: { placement: 'suffix', role: 'environment' },
  model: { placement: 'suffix', role: 'preserve' },
} as const satisfies Readonly<Record<string, RootField>>;

const ENV_FIELDS = {
  DISABLE_TELEMETRY: { placement: 'prefix', role: 'default', when: 'configure', value: '1' },
  DISABLE_ERROR_REPORTING: { placement: 'prefix', role: 'default', when: 'configure', value: '1' },
  DISABLE_INSTALLATION_CHECKS: { placement: 'prefix', role: 'default', when: 'configure', value: '1' },
  CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: { placement: 'prefix', role: 'default', when: 'configure', value: '80' },
  CLAUDE_CODE_USE_POWERSHELL_TOOL: { placement: 'prefix', role: 'default', when: 'win32', value: '1' },
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: { placement: 'prefix', role: 'default', when: 'configure', value: '1' },
  CLAUDE_CODE_ATTRIBUTION_HEADER: { placement: 'prefix', role: 'default', when: 'custom-base', value: '0' },
  MCP_TIMEOUT: { placement: 'prefix', role: 'preserve' },
  ANTHROPIC_BASE_URL: { placement: 'suffix', role: 'base' },
  ANTHROPIC_CUSTOM_HEADERS: { placement: 'suffix', role: 'preserve' },
  ANTHROPIC_API_KEY: { placement: 'suffix', role: 'key' },
  ANTHROPIC_AUTH_TOKEN: { placement: 'suffix', role: 'token' },
  ANTHROPIC_MODEL: { placement: 'suffix', role: 'model', modelField: { key: 'model', label: '默认模型' } },
  ANTHROPIC_DEFAULT_MODEL: { placement: 'suffix', role: 'preserve' },
  ANTHROPIC_DEFAULT_FABLE_MODEL: { placement: 'suffix', role: 'model', modelField: { key: 'fable', label: 'Fable' } },
  ANTHROPIC_DEFAULT_OPUS_MODEL: { placement: 'suffix', role: 'model', modelField: { key: 'opus', label: 'Opus' } },
  ANTHROPIC_DEFAULT_SONNET_MODEL: {
    placement: 'suffix',
    role: 'model',
    modelField: { key: 'sonnet', label: 'Sonnet' },
  },
  ANTHROPIC_DEFAULT_HAIKU_MODEL: { placement: 'suffix', role: 'model', modelField: { key: 'haiku', label: 'Haiku' } },
} as const satisfies Readonly<Record<string, EnvField>>;

const rootFields = Object.entries(ROOT_FIELDS);

const envFields = Object.entries(ENV_FIELDS);

/** 模型字段与显示顺序 */
export const MODEL_FIELDS = Object.freeze(
  envFields.flatMap(([, field]) => (field.role === 'model' ? [Object.freeze({ ...field.modelField })] : [])),
);

const connectionKeys = envFields
  .filter(([, field]) => ['base', 'key', 'token', 'model'].includes(field.role))
  .map(([key]) => key);

const helperKeys = rootFields.filter(([, field]) => field.role === 'helper').map(([key]) => key);

/** 检查是否可解除连接 */
function hasConnection(settings: Readonly<Record<string, unknown>>, env: Readonly<Record<string, unknown>>) {
  return connectionKeys.some(key => env[key] !== undefined) || helperKeys.some(key => settings[key] !== undefined);
}

/** 创建用户设置域 */
export function createSettingsDomain(ctx: Context): Domain {
  return {
    inspect: async () => ({ items: [await inspectSettings(ctx)], problems: [] }),
    async prepare(selection, getClaudeCommand) {
      if (selection.id !== 'settings') throw new Error('unknown-selection');
      return prepareSettings(ctx, selection, getClaudeCommand);
    },
  };
}

/** 准备安装后的默认设置 */
export function prepareDefaultSettings(ctx: Context): Promise<Prepared> {
  return prepareSettings(ctx, { action: 'configure' });
}

/** 准备用户设置变更 */
async function prepareSettings(
  ctx: Context,
  selection: Pick<Selection, 'action' | 'fields'>,
  getClaudeCommand?: () => Promise<ClaudeCommand>,
): Promise<Prepared> {
  if (!['configure', 'detach'].includes(selection.action)) throw new Error('action-unavailable');
  const fields = selection.action === 'detach' ? {} : (selection.fields ?? {});
  const shouldLogIn = fields.mode === 'official' && fields.login === 'yes';
  const loginCommand = shouldLogIn ? await getClaudeCommand?.() : undefined;
  const settings = await json(ctx.machine, ctx.settingsFile);
  const env = object(settings.env);
  if (selection.action === 'detach' && !hasConnection(settings, env)) throw new Error('no-connection');
  const changes: Record<string, unknown> = {};
  const preferences: Record<string, unknown> = {};
  if (shouldLogIn && !loginCommand) throw new Error('claude-not-installed');
  const shouldControlHelper = selection.action === 'detach' || fields.mode === 'official' || fields.mode === 'api';
  if (selection.action === 'detach' || fields.mode === 'official') {
    for (const key of connectionKeys) changes[key] = undefined;
  }
  if (fields.mode === 'api') {
    const selectedCredential = fields.auth === 'token' ? 'token' : 'key';
    let base = fields.baseUrl?.trim();
    let credential = fields.secret?.trim();
    for (const [key, field] of envFields) {
      const value = env[key];
      if (typeof value !== 'string') continue;
      if (field.role === 'base') base ??= value.trim();
      if (field.role === selectedCredential) credential ||= value;
    }
    const problem = apiConfigurationProblem(base, Boolean(credential?.trim()));
    if (problem) throw new Error(problem);
    for (const [key, field] of envFields) {
      if (field.role === 'base') changes[key] = base;
      if (field.role === 'key' || field.role === 'token')
        changes[key] = field.role === selectedCredential ? credential : undefined;
    }
  }
  if (shouldControlHelper) for (const key of helperKeys) preferences[key] = undefined;
  for (const [key, field] of envFields)
    if (field.role === 'model' && fields[field.modelField.key] !== undefined)
      changes[key] = fields[field.modelField.key]?.trim() || undefined;
  for (const [key, field] of rootFields)
    if (field.role === 'preference' && fields[key] !== undefined) preferences[key] = fields[key] || undefined;
  if ((ctx.inheritedKeys ?? []).some(key => Object.hasOwn(changes, key)))
    throw new Error('inherited-configuration-conflict');
  const patches: SettingsPatch[] = [];
  const preview: Change[] = [];
  const add = (path: readonly string[], after: unknown, mode: SettingsPatch['mode'] = 'value') => {
    const before = jsonField(settings, path);
    if (mode === 'default' && before !== undefined) return;
    const patch = { path, before: digest(before), after: digest(after) };
    // 仅预览值发生变化的字段
    if (patch.before !== patch.after) preview.push(previewSetting(path, mode, before, after));
    if (mode === 'credential') patches.push({ ...patch, mode });
    else if (mode === 'default') patches.push({ ...patch, mode, value: jsonValue(after) });
    else patches.push({ ...patch, mode, value: after === undefined ? undefined : jsonValue(after) });
  };
  for (const [key, value] of Object.entries(changes)) {
    const isCredential = value !== undefined && ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].includes(key);
    add(['env', key], value, isCredential ? 'credential' : 'value');
  }
  for (const [key, value] of Object.entries(preferences)) add([key], value);
  if (selection.action === 'configure') {
    const hasCustomBaseUrl = hasCustomBase({ ...env, ...changes });
    for (const [key, field] of envFields)
      if (
        field.role === 'default' &&
        !ctx.inheritedKeys?.includes(key) &&
        (field.when !== 'win32' || ctx.platform === 'win32') &&
        (field.when !== 'custom-base' || hasCustomBaseUrl)
      )
        add(['env', key], field.value, 'default');
    if (settings.includeCoAuthoredBy !== true) add(['attribution'], ROOT_FIELDS.attribution.value, 'default');
    if (settings.autoUpdatesChannel !== 'stable') add(['autoUpdatesChannel'], 'stable');
    add(['permissions', 'defaultMode'], 'bypassPermissions', 'default');
    add(['skipDangerousModePermissionPrompt'], true, 'default');
  }
  // 预览删除字段时新建的空 env 对象
  if (preview.length && settings.env === undefined) {
    const environment = patches.filter(patch => patch.path[0] === 'env');
    if (environment.length && environment.every(patch => patch.mode === 'value' && patch.value === undefined))
      preview.push({ code: 'settings-field-add', detail: 'env → {}' });
  }
  const code =
    selection.action === 'detach' ? 'settings-disconnect' : preview.length ? 'settings-edit' : 'settings-current';
  const write = writeSettings(ctx, patches, fields.secret?.trim() || undefined, [
    { code, detail: ctx.settingsFile },
    ...preview,
  ]);
  return loginCommand
    ? sequence([confirmation([], () => loginCommand.verify()), write, loginWork(loginCommand)])
    : write;
}

/** 仅展示允许公开的配置值 */
function previewSetting(path: readonly string[], mode: SettingsPatch['mode'], before: unknown, after: unknown): Change {
  const name = path.join('.');
  if (after === undefined) return { code: 'settings-field-remove', detail: name };
  if (mode === 'default') {
    const code =
      name === 'permissions.defaultMode'
        ? 'settings-field-mode'
        : name === 'skipDangerousModePermissionPrompt'
          ? 'settings-field-prompt'
          : 'settings-field-default';
    return { code, detail: name + ' → ' + JSON.stringify(after) };
  }
  if (name === 'autoUpdatesChannel') {
    const from = before === undefined ? '未设置' : before === 'latest' ? 'latest' : '已有值';
    return { code: 'settings-field-channel', detail: name + ' ' + from + ' → ' + JSON.stringify(after) };
  }
  const shouldShowValue =
    rootFields.some(([key, field]) => field.role === 'preference' && key === name) ||
    envFields.some(([key, field]) => field.role === 'model' && key === path[1]);
  return {
    code: before === undefined ? 'settings-field-add' : 'settings-field-replace',
    detail: shouldShowValue ? name + ' → ' + JSON.stringify(after) : name,
  };
}

/** 读取模型与偏好并隐藏凭据 */
async function inspectSettings(ctx: Context): Promise<Item> {
  const settings = await json(ctx.machine, ctx.settingsFile);
  const env = object(settings.env);
  const hasApiConfiguration = envFields.some(
    ([key, field]) => ['base', 'key', 'token'].includes(field.role) && typeof env[key] === 'string',
  );
  const values: Record<string, string> = {};
  if (hasApiConfiguration || Object.keys(settings).length > 0) values.mode = hasApiConfiguration ? 'api' : 'official';
  // 从设置推断认证方式
  values.auth = envFields.some(
    ([key, field]) => field.role === 'token' && typeof env[key] === 'string' && env[key].trim() !== '',
  )
    ? 'token'
    : 'key';
  for (const [key, field] of envFields) {
    const value = env[key];
    if (typeof value === 'string') {
      if (field.role === 'base') values.baseUrl = value;
      if (field.role === 'model') values[field.modelField.key] = value;
    }
  }
  for (const [key, field] of rootFields)
    if (field.role === 'preference' && typeof settings[key] === 'string') values[key] = settings[key];
  if (values.baseUrl !== undefined) {
    try {
      const url = new URL(values.baseUrl);
      if (url.username || url.password || url.search || url.hash) delete values.baseUrl;
    } catch {
      delete values.baseUrl;
    }
  }
  return {
    id: 'settings',
    title: knownTitle('settings'),
    kind: 'settings',
    canInstall: true,
    location: ctx.settingsFile,
    values,
    hasCredential: envFields.some(
      ([key, field]) => field.role === values.auth && typeof env[key] === 'string' && env[key].trim() !== '',
    ),
    facts: [{ code: hasApiConfiguration ? 'api-configured' : 'official-connection' }],
    canUninstall: hasConnection(settings, env),
  };
}

/** 准备并核验字段变更 */
function writeSettings(
  ctx: Context,
  patches: readonly SettingsPatch[],
  secret: string | undefined,
  changes: readonly Change[],
) {
  let frozenDefaults = new Map<SettingsPatch, string>();
  const saved = [{ state: 'done', code: 'settings-saved' }] as const;
  const canFill = (patch: SettingsPatch, value: unknown, current: Readonly<Record<string, unknown>>) =>
    value === undefined && !(patch.path[0] === 'attribution' && current.includeCoAuthoredBy === true);
  const beforeDigest = (patch: SettingsPatch, actual: string) =>
    patch.path[0] === 'autoUpdatesChannel' && actual === patch.after ? actual : patch.before;
  return step(
    changes,
    async fact => {
      const current = await json(ctx.machine, ctx.settingsFile);
      const defaults = new Map<SettingsPatch, string>();
      const fields = patches.map(patch => {
        const value = jsonField(current, patch.path);
        const actual = digest(value);
        if (patch.mode !== 'default')
          return { intact: actual === beforeDigest(patch, actual), done: actual === patch.after };
        const target = canFill(patch, value, current) ? patch.after : actual;
        defaults.set(patch, target);
        return { intact: true, done: actual === (frozenDefaults.get(patch) ?? target) };
      });
      if (fields.every(field => field.done))
        return fact.phase === 'pending' || fact.receipt.kind === 'not-sent'
          ? { state: 'complete' }
          : { state: 'complete', effects: saved };
      if (fact.confirmed || fact.receipt?.failure === null || !fields.every(field => field.intact))
        return { state: 'blocked', problem: 'target-changed' };
      // 固定写入前的默认值快照
      frozenDefaults = defaults;
      return { state: 'ready' };
    },
    async () => {
      await ctx.effects.editJson(ctx.settingsFile, current => {
        const fields = patches.map(patch => {
          const currentValue = jsonField(current, patch.path);
          if (patch.mode === 'default') {
            const expected = frozenDefaults.get(patch);
            const canFillField = canFill(patch, currentValue, current);
            if (expected === undefined || (canFillField && expected !== patch.after)) throw new Error('target-changed');
            return {
              path: patch.path,
              before: canFillField ? patch.before : expected,
              value: canFillField ? patch.value : currentValue,
            };
          }
          const value = patch.mode === 'credential' ? (secret ?? currentValue) : patch.value;
          if (patch.mode === 'credential' && digest(value) !== patch.after) throw new Error('credential-required');
          return { path: patch.path, before: beforeDigest(patch, digest(currentValue)), value };
        });
        applyFrozenJson(current, fields);
        if (current.env !== undefined) orderFields(object(current.env), envFields);
        orderFields(current, rootFields);
      });
      return { receipt: { kind: 'returned', failure: null }, effects: saved };
    },
  );
}

/** 准备交互登录并核验认证状态 */
function loginWork(claude: ClaudeCommand): Prepared {
  return transition({
    changes: [{ code: 'login-browser' }],
    observe: async receipt => {
      // 核验登录命令执行后的认证状态
      if (!receipt || (receipt.kind === 'returned' && receipt.failure !== null)) return false;
      const status: unknown = JSON.parse(success(await claude.read(['auth', 'status', '--json'])));
      return isObject(status) && status.loggedIn === true;
    },
    intact: () => true,
    done: isLoggedIn => isLoggedIn,
    codes: { drift: 'operation-unconfirmed', unconfirmed: 'login-unconfirmed' },
    effects: { done: { code: 'logged-in' } },
    write: () => claude.write(['auth', 'login'], 'login-failed', { interactive: true }),
  });
}

/** 按有效地址检查网关兼容设置 */
function hasCustomBase(env: Readonly<Record<string, unknown>>) {
  return envFields.some(([key, field]) => {
    const base = env[key];
    return (
      field.role === 'base' &&
      typeof base === 'string' &&
      apiConfigurationProblem(base, true) === null &&
      new URL(base).hostname !== 'api.anthropic.com'
    );
  });
}

/** 重排配置字段并保留未知键顺序 */
function orderFields(value: Record<string, unknown>, fields: readonly (readonly [string, OrderedField])[]) {
  const known = new Set(fields.map(([key]) => key));
  const ordered = Object.fromEntries(
    [
      ...fields.filter(([key, field]) => field.placement === 'prefix' && Object.hasOwn(value, key)),
      ...Object.entries(value).filter(([key]) => !known.has(key)),
      ...fields.filter(([key, field]) => field.placement === 'suffix' && Object.hasOwn(value, key)),
    ].map(([key]) => [key, value[key]]),
  );
  for (const key of Object.keys(value)) delete value[key];
  // 按自有属性重建配置
  Object.defineProperties(value, Object.getOwnPropertyDescriptors(ordered));
}

/** 递归校验 JSON 字段值 */
function jsonValue(value: unknown): Json {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return value;
  if (Array.isArray(value)) return value.map(jsonValue);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, jsonValue(child)]));
  throw new Error('invalid-settings');
}

/** 校验 API 地址和凭据 */
export function apiConfigurationProblem(baseUrl: string | undefined, hasCredential: boolean): string | null {
  if (!baseUrl?.trim()) return hasCredential ? 'base-url-required' : 'api-fields-required';
  try {
    const url = new URL(baseUrl.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.password || url.username || url.search || url.hash)
      return 'invalid-base-url';
  } catch {
    return 'invalid-base-url';
  }
  return hasCredential ? null : 'credential-required';
}
