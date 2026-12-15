import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import stringWidth from 'string-width';
import { MESSAGES } from './messages.js';
import { isBundledSkill, skillSuiteFor } from './management-catalog.js';
import { errorCode, isObject } from './machine.js';
import { MODEL_FIELDS } from './settings.js';
import type {
  Action,
  Change,
  Effect,
  Inspection,
  Item,
  ItemResult,
  Kind,
  Plan,
  PlanItem,
  PreparationProgress,
  Progress,
  Request,
  RunResult,
} from './model.js';

const FIRST_PRINTABLE_ASCII_CODE = 0x20;
const ASCII_DELETE_CODE = 0x7f;

/** 菜单标签与补充说明 */
export interface MenuRow {
  readonly label: string;
  readonly detail?: string;
  readonly group?: string;
}

type RunState = ItemResult['state'] | 'waiting' | 'running';

interface RunRow {
  readonly symbol: string;
  readonly status: string;
  readonly title: string;
  readonly titleWidth?: number;
  /** 附加提示 */
  readonly notice?: string;
}

/** 执行进度与结果视图 */
export interface RunView {
  readonly title: string;
  readonly summary: string;
  readonly rows: readonly RunRow[];
}

interface ExecutionItem {
  readonly id: string;
  readonly title: string;
  readonly action?: Action;
  readonly state: ItemResult['state'] | 'waiting' | 'running';
  readonly effects: readonly Effect[];
  readonly skillNames?: readonly string[];
}

const manifest: unknown = createRequire(import.meta.url)('../package.json');

const packageVersion = isObject(manifest) && typeof manifest.version === 'string' ? manifest.version : '';

/** 终端品牌与版本 */
export const BRAND = {
  title: 'Claude Code Workpack',
  versionNumber: packageVersion,
  credit: 'Designed By AMIRC',
  logo: [
    ' ██████╗  ██████╗ ██╗    ██╗',
    '██╔════╝ ██╔════╝ ██║    ██║',
    '██║      ██║      ██║ █╗ ██║',
    '██║      ██║      ██║███╗██║',
    '╚██████╗ ╚██████╗ ╚███╔███╔╝',
    ' ╚═════╝  ╚═════╝  ╚══╝╚══╝',
  ],
} as const;

/** 命令行帮助 */
export const HELP_TEXT = `CCW ${BRAND.versionNumber} · ${BRAND.credit}\n无参数：打开菜单\n--inspect：检查状态\n--version：查看版本\n--help：查看帮助\n--details：显示诊断代码与检查明细\n安装配置、移除程序、清理数据：选择后预览确认\n检查状态：只读查看\n`;

/** 主菜单标题 */
export const HOME_TITLE = 'CCW ' + BRAND.versionNumber;

/** 返回主菜单的提示 */
export const BACK_TO_HOME = '返回主菜单';

const ACTION_NAMES: Readonly<Record<Action, string>> = {
  install: '安装',
  update: '更新',
  configure: '配置',
  detach: '解除接入',
  uninstall: '移除程序',
  clean: '清理',
};

/** 设置编辑器顺序 */
export const SETTINGS_EDITORS = ['connection', 'language', 'outputStyle'] as const;
/** 设置编辑器标识 */
export type SettingsEditor = (typeof SETTINGS_EDITORS)[number];

/** 偏好名称、默认值与选项 */
export const PREFERENCE_EDITORS = {
  language: {
    label: '默认语言',
    defaultValue: 'Simplified Chinese',
    choices: [
      { value: 'Simplified Chinese', label: '中文' },
      { value: 'English', label: '英文' },
    ],
  },
  outputStyle: {
    label: '输出风格',
    defaultValue: 'Explanatory',
    choices: [
      { value: 'Default', label: '默认型 · Default' },
      { value: 'Proactive', label: '主动型 · Proactive' },
      { value: 'Concise', label: '简洁型 · Concise' },
      { value: 'Explanatory', label: '解释型 · Explanatory' },
      { value: 'Learning', label: '学习型 · Learning' },
    ],
  },
} as const;

const INDICATORS: Readonly<Record<RunState, Pick<RunRow, 'symbol' | 'status'>>> = {
  waiting: { symbol: '·', status: '等待' },
  running: { symbol: '▶', status: '执行中' },
  done: { symbol: '✔', status: '完成' },
  partial: { symbol: '!', status: '部分完成' },
  failed: { symbol: '✕', status: '失败' },
  skipped: { symbol: '○', status: '已跳过' },
  cancelled: { symbol: '○', status: '已停止' },
};

const GROUPS: Readonly<Record<Kind, string>> = {
  claude: '基础配置',
  settings: '基础配置',
  plugin: 'Plugins',
  mcp: 'MCP',
  skill: 'Skills',
  command: 'Commands',
  officecli: '附加工具',
  ccline: '附加工具',
  data: '清理数据',
};

/** 生成内容菜单行 */
export function contentRow(item: Item, task: Request['task'] = 'install'): MenuRow {
  if (task === 'install' && !item.problem) {
    if (isBundledSkill(item.id)) return { label: contentName(item), detail: '随包提供', group: GROUPS.skill };
    const suite = skillSuiteFor(item.id);
    if (suite) return { label: suite.label, detail: suite.description, group: GROUPS.skill };
  }
  return { label: contentName(item), detail: shortStatus(item), group: GROUPS[item.kind] };
}

/** 生成设置菜单行 */
export function settingsRow(item: Item, editor: SettingsEditor, fields?: Readonly<Record<string, string>>): MenuRow {
  const values = { ...item.values, ...fields };
  if (editor === 'connection')
    return {
      label: '模型配置',
      group: GROUPS.settings,
      detail: item.problem
        ? reason(item.problem)
        : effectiveConnection(values, item.facts) === 'api'
          ? '第三方 API'
          : '官方登录',
    };
  const { label, defaultValue, choices } = PREFERENCE_EDITORS[editor];
  const value = values[editor] ?? defaultValue;
  return {
    label,
    group: GROUPS.settings,
    detail: item.problem
      ? reason(item.problem)
      : (choices.find(choice => choice.value === value)?.label ?? safeText(value)),
  };
}

/** 生成检查报告 */
export function describeInspection(view: Inspection, details = false) {
  const lines: string[] = [];
  const groups = new Map<string, Item[]>();
  for (const item of view.items) {
    if (
      !details &&
      item.id.startsWith('skill-set:') &&
      !item.problem &&
      item.facts.some(fact => fact.code === 'skill-members-present')
    )
      continue;
    if (!details && item.launcherFor && view.items.some(parent => parent.id === item.launcherFor)) continue;
    const group = GROUPS[item.kind];
    groups.set(group, [...(groups.get(group) ?? []), item]);
  }
  for (const [group, items] of groups) {
    lines.push((lines.length ? '\n' : '') + '── ' + group);
    const nameWidth = Math.max(...items.map(item => stringWidth(contentName(item))));
    const commonPath =
      !details && items.every(item => item.kind === 'plugin' && item.location === items[0]?.location)
        ? items[0]?.location
        : undefined;
    if (commonPath) lines.push('  路径：' + safeText(commonPath));
    for (const item of items) lines.push(describeItem(item, nameWidth, details, commonPath));
  }
  if (!view.items.length) lines.push('未发现可展示的项目');
  if (view.problems.length)
    lines.push('\n── 检查未完成', ...view.problems.map(change => describeChange(change, details)));
  return lines.join('\n');
}

/** 解析当前连接模式 */
export function effectiveConnection(values: Readonly<Record<string, string>>, facts: readonly Change[]) {
  return values.mode === 'api' || (values.mode !== 'official' && facts.some(fact => fact.code === 'api-configured'))
    ? 'api'
    : 'official';
}

/** 生成准备进度提示 */
export function describePreparation(event: PreparationProgress) {
  return '准备：' + contentName(event);
}

/** 统计待安装的套件和成员 */
function planGroupHeading(group: string, items: readonly PlanItem[]) {
  const suites = items.filter(item => item.id.startsWith('skill-set:') && !item.problem && item.action !== 'detach');
  const memberCount = suites.reduce(
    (total, item) => total + item.changes.filter(change => change.code.startsWith('skill-preview-')).length,
    0,
  );
  const scope = memberCount ? ' · ' + suites.length + ' 套 · ' + memberCount + ' 个技能' : '';
  return '── ' + group + scope;
}

/** 对齐操作、名称和版本 */
function planItemLine(item: PlanItem, actionWidth: number, nameWidth: number) {
  const action = planVerb(item);
  const name = contentName(item).replaceAll('\n', ' ');
  const version =
    item.id === 'claude'
      ? item.changes.find(change => ['program-install', 'program-update'].includes(change.code))?.detail
      : undefined;
  const suffix = item.problem
    ? '无法执行：' + reason(item.problem)
    : version && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)
      ? version
      : '';
  return (
    '  ' +
    action +
    ' '.repeat(actionWidth - stringWidth(action) + 2) +
    name +
    (suffix ? ' '.repeat(nameWidth - stringWidth(name) + 2) + suffix : '')
  );
}

/** 提取简洁预览中的关键变更 */
function summarizeChange(change: Change, action: Action) {
  const { code } = change;
  if (code === 'skills-refresh') return reason(code);
  if (code === 'login-browser') return '打开浏览器完成登录';
  if (
    code.startsWith('settings-field-') ||
    code.startsWith('plugin-preserve-') ||
    ['settings-current', 'data-delete', 'data-links-kept'].includes(code) ||
    (action === 'detach' && ['preserved-at', 'mcp-remove-registration', 'keep-plugin-files'].includes(code))
  )
    return describeChange(change);
}

/** 按类别生成预览并置顶权限提示 */
export function describePlan(plan: Plan, details = false) {
  const counts = new Map<string, number>();
  for (const item of plan.items) {
    const action = item.problem ? '不可执行' : planVerb(item);
    counts.set(action, (counts.get(action) ?? 0) + 1);
  }
  const lines = [
    '共 ' + plan.items.length + ' 项' + [...counts].map(([label, count]) => ` · ${label} ${count}`).join(''),
  ];
  const groups = new Map<string, PlanItem[]>();
  const warnings: string[] = [];
  const sharedDefaults = new Set<string>();
  for (const item of plan.items) {
    const kind = item.id.split(':')[0];
    const group =
      kind === 'skill-set' ? GROUPS.skill : (Object.entries(GROUPS).find(([key]) => key === kind)?.[1] ?? '其他');
    groups.set(group, [...(groups.get(group) ?? []), item]);
  }
  const actionWidth = Math.max(0, ...plan.items.map(item => stringWidth(planVerb(item))));
  const nameWidth = Math.max(0, ...plan.items.map(item => stringWidth(contentName(item))));
  for (const [group, items] of groups) {
    lines.push('', planGroupHeading(group, items));
    const settingsPaths = new Set<string>();
    const dataPaths = new Set<string>();
    const recoveryPaths: string[] = [];
    const defaults: string[] = [];
    for (const item of items) {
      lines.push(planItemLine(item, actionWidth, nameWidth));
      if (item.problem) {
        if (details) lines.push('    ' + describeChange({ code: item.problem }, true).replaceAll('\n', '\n    '));
        continue;
      }
      const skillActions = new Map<string, string[]>();
      const file = item.changes.find(change => change.code === 'settings-edit')?.detail;
      for (const change of item.changes) {
        const { code, detail } = change;
        const isPermission = code === 'settings-field-mode' || code === 'settings-field-prompt';
        // 合并同一配置文件的重复默认项
        if (file && (isPermission || code === 'settings-field-default' || code === 'settings-field-channel')) {
          const key = JSON.stringify([file, code, detail]);
          if (sharedDefaults.has(key)) continue;
          sharedDefaults.add(key);
        }
        if (isPermission) {
          warnings.push('  ' + describeChange(change, details).replaceAll('\n', '\n  '));
          continue;
        }
        if (details) {
          lines.push('    ' + describeChange(change, true).replaceAll('\n', '\n    '));
          continue;
        }
        if (code.startsWith('skill-preview-') && detail) {
          const names = skillActions.get(code) ?? [];
          names.push(detail);
          skillActions.set(code, names);
        } else if (code === 'skill-recovery-location' && detail) recoveryPaths.push(detail);
        else if (code === 'data-root' && detail) dataPaths.add(detail);
        else if ((code === 'settings-edit' || code === 'settings-disconnect') && detail) settingsPaths.add(detail);
        else if (code === 'settings-field-default' && detail) defaults.push('      ' + safeText(detail));
        else {
          const summary = summarizeChange(change, item.action);
          if (summary) lines.push('    ' + summary);
        }
      }
      for (const [code, names] of skillActions) lines.push('    ' + describeChange({ code, detail: names.join('、') }));
    }
    if (!details) {
      const locations =
        recoveryPaths.length > 1 ? new Set(recoveryPaths.map(file => path.dirname(file))) : recoveryPaths;
      for (const location of locations)
        lines.push(
          '  ' +
            describeChange({ code: 'skill-recovery-location', detail: location }) +
            (recoveryPaths.length > 1 ? ' · 逐项路径见 --details' : ''),
        );
      if (defaults.length) lines.push('    缺失时同时补齐', ...defaults);
      for (const directory of dataPaths) lines.push('  清理目录：' + safeText(directory));
      if (items.some(item => item.changes.some(change => change.code === 'data-permanent')))
        lines.push('  永久删除所选数据，保留程序、配置与凭据');
      for (const file of settingsPaths) lines.push('  配置文件：' + safeText(file));
      if (items.some(item => !item.problem && item.changes.some(change => change.code === 'marketplace-add')))
        lines.push('  ' + reason('marketplace-add'));
      if (items.some(item => !item.problem && item.changes.some(change => change.code === 'new-session-required')))
        lines.push('  新会话或重新加载后生效');
      if (
        items.some(item => item.action === 'uninstall' && item.changes.some(change => change.code === 'keep-user-data'))
      )
        lines.push('  保留会话记录和个人文件');
    }
  }
  if (warnings.length) lines.splice(1, 0, '', '── 权限影响', ...warnings);
  if (plan.problem) lines.push('', describeChange({ code: plan.problem }, details));
  return lines.join('\n');
}

/** 生成进度与结果视图 */
export function createRunPresentation(
  plan: { readonly items: readonly PlanItem[] },
  task?: Request['task'],
  details = false,
) {
  const execution = new Map<string, ExecutionItem>(
    plan.items.map(item => [
      item.id,
      {
        id: item.id,
        title: item.title,
        action: item.action,
        state: 'waiting',
        effects: [],
        skillNames: item.changes.flatMap(change =>
          change.code.startsWith('skill-preview-') && change.detail ? [change.detail] : [],
        ),
      },
    ]),
  );
  const items = () => [...execution.values()];
  const recordResult = (result: RunResult) => {
    for (const item of result.items) {
      const previous = execution.get(item.id);
      execution.set(item.id, {
        ...previous,
        ...item,
        title: previous?.title ?? item.title,
      });
    }
  };
  return {
    /** 更新执行进度 */
    progress(event?: Progress): RunView {
      if (event) {
        const previous = execution.get(event.id);
        if (previous) {
          execution.set(
            event.id,
            event.kind === 'finished' || event.kind === 'checked'
              ? { ...previous, ...event.result, title: previous.title }
              : event.kind === 'started'
                ? { ...previous, state: 'running' }
                : { ...previous, effects: [...previous.effects, event.effect] },
          );
        }
      }
      return progressView(items(), details);
    },
    /** 合并执行结果 */
    result(result: RunResult): RunView {
      recordResult(result);
      return resultView(result, items(), details, task);
    },
  };
}

/** 生成执行报告 */
export function describeRun(view: RunView) {
  return [view.title, view.summary, ...view.rows.map(statusLine)].filter(Boolean).join('\n');
}

/** 生成启动失败提示 */
export function startupFailure(code: string, hasDetails: boolean, cause?: unknown) {
  const prefix = 'CCW 启动失败：';
  if (code !== 'instance-lock-unavailable') return prefix + describeChange({ code }, hasDetails);
  const systemCode = errorCode(cause);
  const isPermissionDenied = systemCode === 'EACCES' || systemCode === 'EPERM';
  const message = prefix + reason(isPermissionDenied ? 'instance-lock-denied' : code);
  if (!hasDetails) return message + '，请运行 ccw --details 查看原因。';
  const method =
    process.platform === 'win32'
      ? 'Windows 命名管道'
      : process.platform === 'linux'
        ? 'Linux 抽象套接字'
        : 'macOS 本地套接字';
  const lines = [message, `代码：${code}`, `锁定方式：${method}`];
  if (Object.hasOwn(os.constants.errno, systemCode)) lines.push(`系统错误：${systemCode}`);
  return lines.join('\n');
}

/** 格式化单项检查结果 */
function describeItem(item: Item, nameWidth: number, details: boolean, commonPath?: string) {
  const facts = item.facts;
  const values = item.values ?? {};
  const information: [string, string][] = [];
  if (item.kind === 'ccline')
    information.push(['状态栏', facts.some(fact => fact.code === 'connected') ? '已配置' : '未配置']);
  if (item.kind === 'settings' && !item.problem) {
    for (const { key, label } of MODEL_FIELDS) information.push([label, values[key]?.trim() || '未配置']);
    for (const [key, preference] of Object.entries(PREFERENCE_EDITORS)) {
      const value = values[key];
      if (value) information.push([preference.label, value]);
    }
  }
  if (item.location && item.location !== commonPath) information.push(['路径', item.location]);
  const labelWidth = Math.max(0, ...information.map(([label]) => stringWidth(label)));
  const name = contentName(item);
  return [
    name +
      ' '.repeat(nameWidth - stringWidth(name)) +
      '：' +
      (item.problem ? describeChange({ code: item.problem }, details) : shortStatus(item)),
    ...information.map(
      ([label, value]) => '  ' + label + ' '.repeat(labelWidth - stringWidth(label)) + '：' + safeText(value),
    ),
    ...(details ? facts.map(change => '  ' + describeChange(change, true).replaceAll('\n', '\n  ')) : []),
  ].join('\n');
}

/** 提取条目状态 */
function shortStatus(item: Item) {
  if (item.problem) return reason(item.problem);
  if (item.launcherFor) return 'npm 启动脚本';
  const has = (code: string) => item.facts.some(fact => fact.code === code);
  if (item.kind === 'data') return item.facts.find(fact => fact.code === 'data-size')?.detail ?? '暂无数据';
  if (has('program-missing')) return '程序入口缺失';
  if (item.kind === 'settings') return has('api-configured') ? '第三方 API' : '官方连接';
  if (has('mcp-registered')) return '已注册';
  if (has('entry-link')) return '链接入口';
  if (item.kind === 'plugin') {
    if (has('plugin-installed')) return has('declared-disabled') ? '已安装 · 已停用' : '已安装';
    if (item.canInstall === false && has('declared-disabled')) return '已停用';
    if (has('plugin-user-record')) return '已登记安装';
    return has('declared-enabled') ? '已声明启用' : '未安装';
  }
  const version = item.kind === 'claude' ? item.facts.find(fact => fact.code === 'program-version')?.detail : undefined;
  if (has('entry-exists') || has('program-exists'))
    return '已安装' + (version ? ' ' + version : '') + (has('external-program-preserved') ? ' · 仅查看' : '');
  return has('skill-members-present') ? '已安装' : '未安装';
}

/** 生成进度视图 */
function progressView(items: readonly ExecutionItem[], details: boolean): RunView {
  return {
    title: '执行进度',
    summary: executionSummary(items),
    rows: executionRows(items, details),
  };
}

/** 生成结果视图 */
function resultView(
  result: RunResult,
  items: readonly ExecutionItem[],
  details: boolean,
  task?: Request['task'],
): RunView {
  return {
    title: '运行结果 · ' + (result.state === 'failed' ? failureLabel(task) : INDICATORS[result.state].status),
    summary: executionSummary(items),
    rows: executionRows(
      [...items].sort((left, right) => Number(left.state === 'done') - Number(right.state === 'done')),
      details,
    ),
  };
}

/** 汇总执行状态 */
function executionSummary(items: readonly ExecutionItem[]) {
  const states = items.map(item => item.state);
  const count = (state: RunState) => states.filter(value => value === state).length;
  const processed = states.length - count('waiting') - count('running');
  const partial = count('partial');
  const stopped = count('cancelled');
  return `处理 ${processed}/${items.length} · 完成 ${count('done')}${partial ? ` · 部分完成 ${partial}` : ''} · 失败 ${count('failed')} · 跳过 ${count('skipped')}${stopped ? ` · 已停止 ${stopped}` : ''}`;
}

/** 对齐执行条目并显示失败原因 */
function executionRows(items: readonly ExecutionItem[], details: boolean): RunRow[] {
  const titleWidth = Math.max(0, ...items.map(item => stringWidth(contentName(item))));
  return items.map(item => {
    const state = item.state;
    const indicator = INDICATORS[state];
    const problem = ['failed', 'partial', 'skipped'].includes(state)
      ? ([...item.effects].reverse().find(effect => effect.state === 'failed') ??
        item.effects.find(effect => effect.state === 'skipped'))
      : undefined;
    const status =
      state === 'failed'
        ? failureLabel(item.action)
        : state === 'done' && item.id === 'settings' && !item.effects.length
          ? '已符合'
          : indicator.status;
    const notices: string[] = [];
    if ((state === 'failed' || state === 'partial') && item.skillNames?.length) {
      const confirmed = new Set(
        item.effects.flatMap(effect =>
          ((effect.state === 'done' && effect.code === 'skill-installed') ||
            (effect.state === 'kept' && effect.code === 'skill-current')) &&
          effect.detail
            ? [effect.detail]
            : [],
        ),
      );
      const pending = item.skillNames.filter(name => !confirmed.has(name));
      if (confirmed.size) notices.push('已核验入口：' + safeText([...confirmed].join('、')));
      if (pending.length) notices.push('未确认完成：' + safeText(pending.join('、')));
    }
    for (const effect of item.effects) {
      if (
        effect.state === 'kept' &&
        [
          'source-metadata-unavailable',
          'skill-link-preserved-at',
          'preserved-at',
          'skill-recovery-unconfirmed',
        ].includes(effect.code)
      )
        notices.push(describeChange(effect, details));
      else if (
        (state === 'done' && effect.state === 'done' && effect.code.startsWith('plugin-preserved-')) ||
        (effect !== problem && effect.state === 'failed' && effect.code.startsWith('plugin-activation-')) ||
        (state === 'partial' &&
          effect.state === 'done' &&
          ['marketplace-added', 'plugin-installed', 'plugin-updated'].includes(effect.code))
      )
        notices.push(describeChange({ code: effect.code }, details));
    }
    return {
      title: contentName(item),
      titleWidth,
      ...indicator,
      status: problem ? `${status}：${describeChange({ code: problem.code }, details)}` : status,
      ...(notices.length ? { notice: notices.join('\n') } : {}),
    };
  });
}

/** 格式化执行状态行 */
export const statusLine = (row: RunRow) =>
  `${row.symbol} ${safeText(row.title).replaceAll('\n', ' ')}${' '.repeat(Math.max(0, (row.titleWidth ?? stringWidth(row.title)) - stringWidth(row.title)) + 2)}${row.status.replaceAll('\n', '\n  ')}` +
  (row.notice ? '\n  提示：' + row.notice.replaceAll('\n', '\n  ') : '');

/** 格式化变更说明和诊断码 */
export function describeChange(change: Change, details = false) {
  const code = /^[a-zA-Z][a-zA-Z0-9-]{0,79}$/.test(change.code) ? change.code : 'operation-failed';
  const text = reason(code) + (change.detail ? '：' + safeText(change.detail) : '');
  return text + (details ? '\n代码：' + code : '');
}

/** 清理标题中的控制字符 */
function contentName(item: { readonly title: string }) {
  return safeText(item.title);
}

/** 获取操作名称 */
function planVerb(item: { readonly action: Action }) {
  return ACTION_NAMES[item.action];
}

/** 生成操作失败标题 */
function failureLabel(action?: Action) {
  return action ? ACTION_NAMES[action] + '失败' : '操作失败';
}

/** 解析原因码文案 */
export function reason(code: string): string {
  return (Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : undefined) ?? '原因未知';
}

/** 移除换行以外的 ASCII 控制字符 */
export function safeText(text: string) {
  return Array.from(text)
    .filter(
      character =>
        character === '\n' ||
        (character.charCodeAt(0) >= FIRST_PRINTABLE_ASCII_CODE && character.charCodeAt(0) !== ASCII_DELETE_CODE),
    )
    .join('');
}
