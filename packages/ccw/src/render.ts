import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import stringWidth from 'string-width';
import { MESSAGES } from './messages.js';
import { catalogEntry, skillInstallOptionFor, skillSuiteFor } from './management-catalog.js';
import { kindOf } from './model.js';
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

/** 菜单标签与补充说明 */
export interface MenuRow {
  readonly label: string;
  readonly detail?: string;
  readonly group?: string;
}

type RunState = ItemResult['state'] | 'waiting' | 'running';
type RunPhase = 'running' | 'verifying' | 'result';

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
  readonly actionLabel?: string;
  readonly action?: Action;
  readonly state: RunState;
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
export const HELP_TEXT = `CCW ${BRAND.versionNumber} · ${BRAND.credit}
无参数：打开菜单
--inspect：只读检查本机状态
--version：查看版本
--help：查看帮助
--details：显示诊断代码与检查明细
主页按 1–4 进入任务，按 Q 退出。多选页按分组数字定位，按 P 预览。
检查状态可继续核对技能来源、检查更新或恢复已移出项目。变更均需预览确认。
`;

/** 主菜单标题 */
export const HOME_TITLE = 'CCW ' + BRAND.versionNumber;

/** 返回主菜单的提示 */
export const BACK_TO_HOME = '返回主菜单';

const ACTION_NAMES: Readonly<Record<Action, string>> = {
  install: '安装',
  update: '更新',
  keep: '无需变更',
  register: '补登记',
  restore: '恢复',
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
  restore: '已移出项目',
};

/** 生成内容菜单行 */
export function contentRow(item: Item, task: Request['task'] = 'install'): MenuRow {
  if (task === 'install' && item.kind === 'skill' && !item.problem) {
    const skill = skillInstallOptionFor(item.id);
    if (skill) return { label: skill.label, detail: skill.description, group: GROUPS.skill };
  }
  if (task === 'uninstall' && item.id.startsWith('skill-set:') && !item.problem)
    return { label: contentName(item), detail: '移出该套件已登记的所有技能', group: GROUPS.skill };
  return { label: contentName(item), detail: shortStatus(item), group: GROUPS[item.kind] };
}

/** 生成设置菜单行 */
export function settingsRow(item: Item, editor: SettingsEditor, fields?: Readonly<Record<string, string>>): MenuRow {
  const values = item.values ?? {};
  if (editor === 'connection')
    return {
      label: '模型配置',
      group: GROUPS.settings,
      detail: item.problem
        ? reason(item.problem)
        : fields?.login === 'yes'
          ? '确认后登录官方账号'
          : connectionLabel(fields?.mode === undefined ? values : fields, item.facts),
    };
  const { label, defaultValue, choices } = PREFERENCE_EDITORS[editor];
  const preference = fields?.[editor] ?? values[editor];
  const value = preference ?? defaultValue;
  const display = choices.find(choice => choice.value === value)?.label ?? safeText(value);
  return {
    label,
    group: GROUPS.settings,
    detail: item.problem ? reason(item.problem) : preference === undefined ? '默认值 · ' + display : display,
  };
}

/** 按出现顺序追加分组内容 */
function appendGroup<T>(groups: Map<string, T[]>, key: string, item: T) {
  const group = groups.get(key);
  if (group) group.push(item);
  else groups.set(key, [item]);
}

/** 生成检查报告 */
export function describeInspection(view: Inspection, details = false) {
  const lines: string[] = [];
  const groups = new Map<string, Item[]>();
  const ids = details ? undefined : new Set(view.items.map(item => item.id));
  for (const item of view.items) {
    if (
      !details &&
      item.id.startsWith('skill-set:') &&
      !item.problem &&
      item.facts.length === 1 &&
      item.facts[0]?.code === 'skill-members-present'
    )
      continue;
    if (item.launcherFor && ids?.has(item.launcherFor)) continue;
    appendGroup(groups, GROUPS[item.kind], item);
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
  if (view.problems.length)
    lines.push(
      (lines.length ? '\n' : '') + '── 检查未完成',
      ...view.problems.map(change => describeChange(change, details)),
    );
  return lines.join('\n') || '未发现可展示的项目';
}

/** 解析当前连接模式 */
export function effectiveConnection(values: Readonly<Record<string, string>>, facts: readonly Change[]) {
  return values.mode === 'api' || (values.mode !== 'official' && facts.some(fact => fact.code === 'api-configured'))
    ? 'api'
    : 'official';
}

/** 显示配置方式，不推断账号登录状态 */
function connectionLabel(values: Readonly<Record<string, string>>, facts: readonly Change[]) {
  if (effectiveConnection(values, facts) === 'api') return '第三方 API';
  return values.mode === 'official' ? '官方模式' : '未配置';
}

const PREPARATION_LABELS = {
  inspect: '正在检查',
  metadata: '正在查询版本',
  download: '正在下载',
  source: '正在获取技能文件',
} as const;

/** 生成准备进度提示 */
export function describePreparation(event: PreparationProgress) {
  return PREPARATION_LABELS[event.stage] + ' · ' + contentName(event);
}

/** 统计可执行的套件和独立技能 */
function planGroupHeading(group: string, items: readonly PlanItem[]) {
  const heading = '── ' + group;
  if (group !== GROUPS.skill) return heading;
  const skills = items.filter(item => !item.problem && item.action !== 'detach');
  const suiteCount = skills.filter(item => item.id.startsWith('skill-set:')).length;
  const memberCount = skills.reduce(
    (total, item) => total + item.changes.filter(change => change.code.startsWith('skill-preview-')).length,
    0,
  );
  if (!memberCount) return heading;
  return heading + ` · 共 ${memberCount} 个技能` + (suiteCount ? `（含 ${suiteCount} 套）` : '');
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
  if (code === 'login-browser') return '打开浏览器完成登录';
  if (
    code.startsWith('settings-field-') ||
    code.startsWith('plugin-preserve-') ||
    [
      'settings-current',
      'data-delete',
      'data-links-kept',
      'ccline-connect',
      'ccline-detach',
      'skill-install',
      'skill-current',
      'skill-revision',
      'skill-root',
      'restore-from',
      'restore-to',
      'skills-refresh',
      'unmatched-integration-kept',
      'preserved-at',
      'keep-plugin-files',
    ].includes(code) ||
    (action === 'uninstall' && code === 'entry-disable')
  )
    return describeChange(change);
}

/** 按计划顺序展示，只合并相邻的同类项目 */
export function describePlan(plan: Plan, details = false) {
  const counts = new Map<string, number>();
  const groups: { name: string; items: PlanItem[] }[] = [];
  let actionWidth = 0;
  let nameWidth = 0;
  for (const item of plan.items) {
    const verb = planVerb(item);
    const action = item.problem ? '不可执行' : verb;
    counts.set(action, (counts.get(action) ?? 0) + 1);
    actionWidth = Math.max(actionWidth, stringWidth(verb));
    nameWidth = Math.max(nameWidth, stringWidth(contentName(item)));
    const kind = kindOf(item.id);
    const name = kind === 'skill-set' ? GROUPS.skill : (catalogEntry(GROUPS, kind) ?? '其他');
    const last = groups.at(-1);
    if (last?.name === name) last.items.push(item);
    else groups.push({ name, items: [item] });
  }
  const lines = [
    '共 ' + plan.items.length + ' 项' + [...counts].map(([label, count]) => ` · ${label} ${count}`).join(''),
  ];
  const blocked = counts.get('不可执行') ?? 0;
  if (blocked > 0 && plan.items.some(item => !item.problem && item.action !== 'keep') && !plan.problem)
    lines.push(`确认后仅执行可用项目，其余 ${blocked} 项不会执行。`);
  const warnings: string[] = [];
  const sharedDefaults = new Set<string>();
  const settingsPaths = new Set<string>();
  const notices = new Set<string>();
  for (const { name, items } of groups) {
    lines.push('', planGroupHeading(name, items));
    const dataPaths = new Set<string>();
    const recoveryPaths: string[] = [];
    const defaults: string[] = [];
    for (const item of items) {
      lines.push(planItemLine(item, actionWidth, nameWidth));
      if (item.problem) {
        if (item.problem === 'local-edits-preserved' && skillInstallOptionFor(item.id) && item.action === 'install')
          notices.add(item.problem);
        if (details) lines.push('    ' + describeChange({ code: item.problem }, true).replaceAll('\n', '\n    '));
        continue;
      }
      const skillActions = new Map<string, string[]>();
      const file = item.changes.find(change => change.code === 'settings-edit')?.detail;
      for (const change of item.changes) {
        const { code, detail } = change;
        if (code === 'skill-preview-copy' || code === 'restore-from') notices.add(code);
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
        if (code.startsWith('skill-preview-') && detail) appendGroup(skillActions, code, detail);
        else if (code === 'skill-recovery-location' && detail) recoveryPaths.push(detail);
        else if (code === 'data-root' && detail) dataPaths.add(detail);
        else if ((code === 'settings-edit' || code === 'settings-disconnect') && detail) settingsPaths.add(detail);
        else if (code === 'settings-field-default' && detail) defaults.push('      ' + safeText(detail));
        else {
          if (code !== 'keep-user-data' || item.action === 'uninstall') notices.add(code);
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
      if (defaults.length) lines.push('    同时补充以下缺失的设置', ...defaults);
      for (const directory of dataPaths) lines.push('  ' + describeChange({ code: 'data-root', detail: directory }));
    }
  }
  // 合并整份计划的配置路径和提示
  if (notices.has('restore-from')) lines.push('  恢复成功后清除对应的恢复记录。');
  if (notices.has('skill-preview-copy')) lines.push('  转换后，Claude 中的独立副本不再跟随共享目录更新。');
  if (notices.has('local-edits-preserved'))
    lines.push('  请先核对本地修改。需要重装时，可在“移除程序”中移出对应的单个技能，保留原文件。');
  if (notices.has('data-permanent')) lines.push('  永久删除所选数据，保留程序、配置与凭据');
  for (const file of settingsPaths) lines.push('  配置文件：' + safeText(file));
  if (notices.has('marketplace-add')) lines.push('  ' + reason('marketplace-add'));
  if (notices.has('new-session-required')) lines.push('  新会话或重新加载后生效');
  if (notices.has('keep-user-data')) lines.push('  保留会话记录和个人文件');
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
  const execution = new Map<string, ExecutionItem>();
  let titleWidth = 0;
  function measureTitle(item: PlanItem | ItemResult) {
    const title = contentName(item);
    titleWidth = Math.max(titleWidth, stringWidth(title));
    return title;
  }
  for (const item of plan.items) {
    execution.set(item.id, {
      id: item.id,
      title: measureTitle(item),
      actionLabel: planVerb(item),
      action: item.action,
      state: 'waiting',
      effects: [],
      skillNames: item.changes.flatMap(change =>
        change.code.startsWith('skill-preview-') && change.detail ? [change.detail] : [],
      ),
    });
  }
  function withResult(item: ItemResult): ExecutionItem {
    const previous = execution.get(item.id);
    return { ...previous, ...item, title: previous?.title ?? measureTitle(item) };
  }
  function view(title: string, phase: RunPhase, items = [...execution.values()]): RunView {
    if (phase === 'result') items.sort((left, right) => Number(left.state === 'done') - Number(right.state === 'done'));
    return {
      title,
      summary: executionSummary(items, phase),
      rows: items.map(item => executionRow(item, titleWidth, details)),
    };
  }
  return {
    /** 更新执行进度 */
    progress(event?: Progress): RunView {
      if (event?.kind === 'verifying') return view('正在复核', 'verifying');
      const item = event && execution.get(event.id);
      if (event && item) {
        if (event.kind === 'started') execution.set(item.id, { ...item, state: 'running' });
        else if (event.kind === 'effect') execution.set(item.id, { ...item, effects: [...item.effects, event.effect] });
        else execution.set(item.id, withResult(event.result));
      }
      return view('执行进度', 'running');
    },
    /** 合并执行结果 */
    result(result: RunResult): RunView {
      const pending = task === 'install' && result.items.some(skillRegistrationPending);
      const status =
        result.state === 'failed'
          ? failureLabel(task)
          : pending && result.state === 'done'
            ? '来源待登记'
            : INDICATORS[result.state].status;
      return view('运行结果 · ' + status, 'result', result.items.map(withResult));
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
  if (item.kind === 'ccline' && !item.problem)
    information.push(['状态栏', facts.some(fact => fact.code === 'connected') ? '已配置' : '未配置']);
  if (item.kind === 'settings' && !item.problem) {
    for (const { key, label } of MODEL_FIELDS) information.push([label, values[key]?.trim() || '未配置']);
    for (const [key, preference] of Object.entries(PREFERENCE_EDITORS)) {
      const value = values[key];
      if (value)
        information.push([preference.label, preference.choices.find(choice => choice.value === value)?.label ?? value]);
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

function skillWarnings(item: Item) {
  return item.facts.filter(fact =>
    ['skill-unregistered', 'skill-modified', 'skill-incomplete', 'integration-source-conflict'].includes(fact.code),
  );
}

/** 生成已有技能的检查操作 */
export function skillInspectionAction(item: Item) {
  const skill = skillInstallOptionFor(item.id);
  if (!skill || !item.canInstall || (item.facts.some(f => f.code === 'not-installed') && !item.problem)) return;
  const label = item.problem || skillWarnings(item).length ? '核对来源' : '检查更新';
  return { id: item.id, label: label + ' · ' + skill.label };
}

/** 提取条目状态 */
function shortStatus(item: Item) {
  if (item.problem) return reason(item.problem);
  if (item.launcherFor) return 'npm 启动脚本';
  const has = (code: string) => item.facts.some(fact => fact.code === code);
  if (has('inspection-incomplete')) return reason('inspection-incomplete');
  if (item.kind === 'data') return item.facts.find(fact => fact.code === 'data-size')?.detail ?? '暂无数据';
  if (has('program-missing')) return '程序入口缺失';
  if (item.kind === 'settings') return connectionLabel(item.values ?? {}, item.facts);
  if (has('mcp-registered')) return '已注册';
  if (item.kind === 'restore') {
    const date = item.facts.find(fact => fact.code === 'restore-date')?.detail;
    return date ? '移出于 ' + safeText(date) : '已移出 · 可预览恢复';
  }
  if (item.kind === 'skill') {
    const { facts } = item;
    const warnings = skillWarnings(item);
    if (warnings.length) {
      const count = facts.find(fact => fact.code === 'skill-members-present')?.detail;
      const prefix = has('entry-link') ? '链接入口 · ' : count ? '发现 ' + safeText(count) + ' 个入口 · ' : '';
      return prefix + warnings.map(fact => reason(fact.code)).join(' · ');
    }
    const verified = facts.find(fact => fact.code === 'skill-verified');
    if (verified) return reason(verified.code) + (verified.detail ? ' · ' + safeText(verified.detail) : '');
  }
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
  const members = item.facts.find(fact => fact.code === 'skill-members-present')?.detail;
  return members ? '已识别 ' + safeText(members) + ' 个技能' : '未安装';
}

/** 汇总执行状态 */
function executionSummary(items: readonly ExecutionItem[], phase: RunPhase) {
  const counts: Record<RunState, number> = {
    waiting: 0,
    running: 0,
    done: 0,
    failed: 0,
    partial: 0,
    skipped: 0,
    cancelled: 0,
  };
  for (const { state } of items) counts[state]++;
  const { waiting, running, done, partial, failed, skipped, cancelled } = counts;
  const heading =
    phase === 'running'
      ? `处理 ${items.length - waiting - running}/${items.length}`
      : phase === 'verifying'
        ? '初步结果'
        : `共 ${items.length} 项`;
  const summary = [heading, `完成 ${done}`];
  if (partial) summary.push(`部分完成 ${partial}`);
  if (failed || partial) summary.push(`失败 ${failed}`);
  if (skipped) summary.push(`跳过 ${skipped}`);
  if (cancelled) summary.push(`已停止 ${cancelled}`);
  return summary.join(' · ');
}

/** 文件已核验但来源记录未能确认 */
export function skillRegistrationPending(item: Pick<ExecutionItem, 'id' | 'effects' | 'state'>) {
  return (
    item.state === 'done' &&
    !!skillInstallOptionFor(item.id) &&
    item.effects.some(effect => effect.code === 'source-metadata-unavailable' && effect.state === 'kept')
  );
}

/** 对齐执行条目并显示失败原因 */
function executionRow(item: ExecutionItem, titleWidth: number, details: boolean): RunRow {
  const state = item.state;
  const indicator = INDICATORS[state];
  let problem: Effect | undefined;
  if (state === 'failed' || state === 'partial' || state === 'skipped') {
    for (const effect of item.effects) {
      if (effect.state === 'failed' || (!problem && effect.state === 'skipped')) problem = effect;
    }
  }
  let status =
    state === 'failed'
      ? (item.actionLabel ?? '操作') + '失败'
      : state === 'done' && item.id === 'settings' && !item.effects.length
        ? '已符合'
        : indicator.status;
  const notices: string[] = [];
  if (state === 'done' && item.skillNames?.length) {
    if (skillRegistrationPending(item)) status = '文件已核验 · 来源待登记';
    else if (item.action === 'keep') status = '无需变更';
    else if (item.action === 'register') status = '已补登记 · 保留现有文件';
    else status = '已核验 ' + item.skillNames.length + ' 个技能';
    const guide = skillSuiteFor(item.id)?.knownMembers;
    if (guide && item.action !== 'keep') {
      for (const [name, usage] of Object.entries(guide)) {
        if (item.skillNames.includes(name)) notices.push(name + ' · ' + usage);
      }
    }
  }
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
  let removedFiles = 0;
  let removedDirectories = 0;
  for (const effect of item.effects) {
    if (effect.state === 'done' && (effect.code === 'entry-restored' || effect.code === 'entry-disabled'))
      notices.push(describeChange(effect, details));
    if (state === 'partial' && effect.state === 'done') {
      if (effect.code === 'data-file-removed') removedFiles++;
      else if (effect.code === 'data-directory-removed') removedDirectories++;
      else if (effect.code === 'settings-saved') notices.push('已写入设置');
      else if (['marketplace-added', 'plugin-installed', 'plugin-updated'].includes(effect.code))
        notices.push(describeChange({ code: effect.code }, details));
      continue;
    }
    if (
      effect.state === 'kept' &&
      ['source-metadata-unavailable', 'skill-link-preserved-at', 'preserved-at', 'skill-recovery-unconfirmed'].includes(
        effect.code,
      )
    )
      notices.push(describeChange(effect, details));
    else if (
      (state === 'done' && effect.state === 'done' && effect.code.startsWith('plugin-preserved-')) ||
      (effect !== problem && effect.state === 'failed' && effect.code.startsWith('plugin-activation-'))
    )
      notices.push(describeChange({ code: effect.code }, details));
  }
  if (removedFiles || removedDirectories) {
    const removed = [];
    if (removedFiles) removed.push(removedFiles + ' 个文件');
    if (removedDirectories) removed.push(removedDirectories + ' 个目录');
    notices.push('已删除 ' + removed.join('、'));
  }
  return {
    title: item.title,
    titleWidth,
    ...indicator,
    status: problem ? `${status}：${describeChange({ code: problem.code }, details)}` : status,
    ...(notices.length ? { notice: notices.join('\n') } : {}),
  };
}

/** 格式化执行状态行 */
export function statusLine(row: RunRow) {
  const title = safeText(row.title).replaceAll('\n', ' ');
  const padding = Math.max(0, (row.titleWidth ?? 0) - stringWidth(title)) + 2;
  return (
    `${row.symbol} ${title}${' '.repeat(padding)}${row.status.replaceAll('\n', '\n  ')}` +
    (row.notice ? '\n  提示：' + row.notice.replaceAll('\n', '\n  ') : '')
  );
}

/** 格式化变更说明和诊断码 */
export function describeChange(change: Change, details = false) {
  const code = /^[a-zA-Z][a-zA-Z0-9-]{0,79}$/.test(change.code) ? change.code : 'operation-failed';
  const text = reason(code) + (change.detail ? '：' + safeText(change.detail) : '');
  return text + (details ? '\n代码：' + code : '');
}

/** 统一技能显示名，保留附带成员名的错误标题 */
function contentName(item: { readonly id?: string; readonly title: string }) {
  const skill = item.id && skillInstallOptionFor(item.id);
  return safeText(skill && item.title === skill.title ? skill.label : item.title);
}

/** 获取操作名称 */
function planVerb(item: PlanItem) {
  if (item.action === 'detach') {
    if (item.id === 'settings') return '移除连接';
    if (item.id.startsWith('plugin:')) return '停用';
    if (item.id.startsWith('mcp:')) return '移除注册';
    if (item.id.startsWith('skill:') || item.id.startsWith('skill-set:') || item.id.startsWith('command:'))
      return '移出';
  }
  return ACTION_NAMES[item.action];
}

/** 生成整批操作失败标题 */
function failureLabel(task?: Request['task']) {
  if (task === 'restore') return '恢复失败';
  if (task === 'clean') return '清理失败';
  if (task === 'uninstall') return '移除失败';
  return '操作失败';
}

/** 解析原因码文案 */
export function reason(code: string): string {
  return (Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : undefined) ?? '原因未知';
}

/** 移除换行以外的 ASCII 控制字符 */
export function safeText(text: string) {
  return text.replace(/[^\n\x20-\x7e\u0080-\uffff]/g, '');
}
