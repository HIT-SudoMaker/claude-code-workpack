import os from 'node:os';

import type { Ccw, Inspection, Item, Pick, Plan, Request } from './ccw.js';
import { errorCode } from './machine.js';
import { skillInstallOptionFor } from './management-catalog.js';
import { apiConfigurationProblem, MODEL_FIELDS } from './settings.js';
import {
  HOME_TITLE,
  BACK_TO_HOME,
  contentRow,
  describeInspection,
  describeChange,
  describePreparation,
  describeRun,
  describePlan,
  PREFERENCE_EDITORS,
  effectiveConnection,
  SETTINGS_EDITORS,
  settingsRow,
  reason,
  safeText,
  createRunPresentation,
  skillRegistrationPending,
  skillInspectionAction,
} from './render.js';
import type { MenuRow, RunView, SettingsEditor } from './render.js';

const EXIT_LABEL = '退出程序';
const INSTALL = {
  id: 'install',
  label: '安装配置',
  detail: '安装、更新或配置',
  scope: 'install',
  capability: 'canInstall',
  notice: '',
  empty: '没有可安装或配置的项目',
  confirm: '确认应用',
} as const;
const HOME_ACTIONS = [
  INSTALL,
  { id: 'inspect', label: '检查状态', detail: '只读查看工具配置', scope: 'contents' },
  {
    id: 'uninstall',
    label: '移除程序',
    detail: '保留会话和个人文件',
    scope: 'contents',
    capability: 'canUninstall',
    notice: '移除所选程序或停用相关功能，保留会话记录和个人文件',
    empty: '没有可移除项目',
    confirm: '确认移除',
  },
  {
    id: 'clean',
    label: '清理数据',
    detail: '永久删除所选数据',
    scope: 'data',
    capability: 'canClean',
    notice: '确认后永久删除所选数据，保留程序、配置与凭据',
    empty: '没有可清理数据',
    confirm: '确认永久删除',
  },
  { id: 'exit', label: EXIT_LABEL, detail: '返回终端' },
] as const;

const RESTORE = {
  id: 'restore',
  label: '恢复已移出项目',
  capability: 'canRestore',
  notice: '只恢复到原位置，保留现有入口。技能来源可在检查状态中核对。',
  empty: '没有可恢复项目',
  confirm: '确认恢复',
} as const;
type Task = Extract<(typeof HOME_ACTIONS)[number], { id: Request['task'] }> | typeof RESTORE;
type SettingsDraft = NonNullable<Pick['fields']>;

interface TerminalSession {
  readonly ccw: Ccw;
  readonly terminal: Terminal;
  readonly signal: AbortSignal | undefined;
  readonly details: boolean;
}

interface SelectionEntry {
  readonly item: Item;
  readonly key: string;
  readonly editor?: SettingsEditor;
  readonly suiteKey?: string;
  readonly row: MenuRow;
  draft?: SettingsDraft;
}

/** 多选页面快照 */
export interface SelectionPage {
  readonly title: string;
  readonly rows: readonly (MenuRow & {
    readonly checked: boolean;
    readonly editable?: boolean;
  })[];
  readonly submitLabel: string;
  readonly backLabel: string;
  readonly focus?: number;
}

/** 单行或整页勾选事件 */
export type SelectionChange = { readonly kind: 'toggle'; readonly index: number } | { readonly kind: 'all' };

/** 表单初值和显示属性 */
export interface FormField {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly secret?: boolean;
  readonly placeholder?: string;
}

/** 表单校验结果 */
export type FormProblem = { readonly message: string; readonly field: string } | null;

/** 管理终端输入和命令交接 */
export interface Terminal {
  /** 显示等待页并运行任务 */
  wait<T>(
    title: string,
    work: (signal: AbortSignal, update?: (message: string) => void) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | null>;
  /** 显示单选菜单 */
  choose(
    title: string,
    choices: readonly (string | MenuRow)[],
    defaultIndex?: number,
    options?: { readonly home?: boolean },
  ): Promise<number>;
  /** 编辑并校验表单 */
  form(
    title: string,
    fields: readonly FormField[],
    validate: (values: Readonly<Record<string, string>>) => FormProblem,
  ): Promise<Record<string, string> | null>;
  /** 将终端交给外部命令 */
  handoff<T>(work: () => Promise<T>): Promise<T>;
  /** 显示多选菜单 */
  select(
    page: SelectionPage,
    change: (event: SelectionChange) => SelectionPage,
  ): Promise<'submit' | 'cancel' | { readonly kind: 'edit'; readonly index: number }>;
  /** 更新执行视图，仅在执行阶段允许停止当前批次 */
  show(view: RunView, stopBatch?: () => void): void;
}

/** 运行终端交互流程 */
export async function runTerminal(ccw: Ccw, terminal: Terminal, signal?: AbortSignal, details = false) {
  const session = { ccw, terminal, signal, details };
  while (!signal?.aborted) {
    const choice = await terminal.choose(HOME_TITLE, HOME_ACTIONS, 0, { home: true });
    const action = HOME_ACTIONS[choice];
    if (!action || action.id === 'exit' || signal?.aborted) return;
    const isData = action.scope === 'data';
    let inspection: Inspection | null;
    try {
      inspection = await terminal.wait(
        isData ? '正在统计可清理的数据' : '正在检查本机配置',
        reading => ccw.inspect(reading, action.scope),
        signal,
      );
    } catch (error) {
      if (signal?.aborted) return;
      const title = isData ? '数据统计失败' : '检查失败';
      await terminal.choose(title + '\n' + describeChange({ code: errorCode(error) }, details), [BACK_TO_HOME]);
      continue;
    }
    if (!inspection || signal?.aborted) continue;
    if (action.id === 'inspect') await showInspection(session, inspection);
    else await runTask(session, action, inspection);
  }
}

/** 从检查页预览技能和恢复操作 */
async function showInspection(session: TerminalSession, inspection: Inspection) {
  const actions = inspection.items.map(skillInspectionAction).filter(action => action !== undefined);
  const backups = inspection.items.filter(item => item.canRestore);
  const choices = actions.map(action => action.label);
  if (backups.length) choices.push(RESTORE.label);
  const title = '检查状态\n' + describeSystemInspection(inspection, session.details);
  while (!session.signal?.aborted) {
    const index = await session.terminal.choose(title, [...choices, BACK_TO_HOME], choices.length);
    const selected = actions[index];
    if (!selected) {
      if (backups.length && index === actions.length) await runTask(session, RESTORE, { items: backups, problems: [] });
      return;
    }
    if (await previewAndApply(session, INSTALL, [{ id: selected.id }])) return;
  }
}

function describeSystemInspection(inspection: Inspection, details: boolean) {
  const system = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  const environment = `系统 ${system} (${os.arch()}) · Node ${process.version}`;
  const home = details ? '\n主目录 ' + safeText(os.homedir()).replaceAll('\n', ' ') : '';
  return `${environment}${home}\n\n${describeInspection(inspection, details)}`;
}

/** 展示可操作项目和检查失败原因 */
async function runTask(session: TerminalSession, task: Task, { items, problems }: Inspection) {
  const { terminal, signal, details } = session;
  const available: Item[] = [];
  const unavailable: Item[] = [];
  for (const item of items) {
    if (item[task.capability]) available.push(item);
    else if (item.problem) unavailable.push(item);
  }
  const warning =
    unavailable.length || problems.length ? describeInspection({ items: unavailable, problems }, details) : '';
  if (!available.length) {
    await terminal.choose(task.label + '\n' + (warning || task.empty), [BACK_TO_HOME]);
    return;
  }
  const title = [task.label, task.notice, unavailable.length && '以下项目暂不可操作', warning]
    .filter(Boolean)
    .join('\n');
  const menu = createTaskMenu(terminal, task.id, available, title);
  while (!signal?.aborted) {
    const response = await terminal.select(menu.page(), menu.change);
    if (response === 'cancel') return;
    if (typeof response === 'object') {
      await menu.edit(response.index);
      continue;
    }
    const selected = await menu.submit();
    if (!selected) continue;
    if (await previewAndApply(session, task, selected)) return;
  }
}

/** 管理任务菜单的勾选和编辑草稿 */
function createTaskMenu(terminal: Terminal, task: Request['task'], items: readonly Item[], title: string) {
  const entries = items.flatMap<SelectionEntry>(item => {
    if (task === 'install' && item.kind === 'settings')
      return SETTINGS_EDITORS.map(editor => ({
        item,
        editor,
        key: item.id + '/' + editor,
        row: settingsRow(item, editor),
      }));
    const suite = task === 'uninstall' && item.skillSet;
    return [{ item, key: item.id, row: contentRow(item, task), ...(suite ? { suiteKey: 'skill-set:' + suite } : {}) }];
  });
  const selected = new Map<string, SelectionEntry>();
  let shouldShowEmptyHint = false;
  let focus = 0;

  const isCovered = (entry: SelectionEntry) => entry.suiteKey !== undefined && selected.has(entry.suiteKey);

  function page(): SelectionPage {
    let count = 0;
    let suites = 0;
    let settings = 0;
    let hasDraft = false;
    const rows = entries.map(entry => {
      const { key, item, editor, draft } = entry;
      const isChecked = selected.has(key);
      if (draft) hasDraft = true;
      if (isChecked && !isCovered(entry)) {
        if (editor) settings++;
        else count++;
        if (task === 'install' && key.startsWith('skill-set:')) suites++;
      }
      const row = isChecked && editor && draft ? settingsRow(item, editor, draft) : entry.row;
      return { ...row, checked: isChecked, editable: editor !== undefined };
    });
    const submitLabel = shouldShowEmptyHint
      ? reason('empty-selection')
      : `查看变更 · ${count + (settings ? 1 : 0)} 项` +
        (suites ? ` · 含 ${suites} 套技能` : '') +
        (settings > 1 ? ` · ${settings} 项设置合并预览` : '');
    const backLabel = hasDraft
      ? '返回主菜单（放弃选择和草稿）'
      : selected.size
        ? '返回主菜单（放弃本次选择）'
        : BACK_TO_HOME;
    return { title, rows, submitLabel, backLabel, focus };
  }

  function setChecked(entry: SelectionEntry, isChecked: boolean) {
    shouldShowEmptyHint = false;
    if (isChecked) selected.set(entry.key, entry);
    else selected.delete(entry.key);
  }

  // 切换单项或整页选择
  function change(event: SelectionChange) {
    if (event.kind === 'all') {
      const shouldSelectAll = selected.size !== entries.length;
      for (const entry of entries) setChecked(entry, shouldSelectAll);
      return page();
    }
    const entry = entries[event.index];
    if (!entry) return page();
    focus = event.index;
    const isChecked = !selected.has(entry.key);
    setChecked(entry, isChecked);
    if (task === 'uninstall') {
      const suite = entry.suiteKey;
      if (suite && !isChecked) selected.delete(suite);
      if (entry.key.startsWith('skill-set:'))
        for (const member of entries) if (member.suiteKey === entry.key) setChecked(member, isChecked);
    }
    return page();
  }

  async function edit(index: number) {
    focus = index;
    const entry = entries[index];
    if (!entry?.editor) return;
    const draft = await configure(entry.item, entry.editor, terminal, entry.draft);
    if (draft) {
      entry.draft = draft;
      setChecked(entry, true);
    }
  }

  // 补齐设置并提交选择
  async function submit() {
    if (!selected.size) {
      shouldShowEmptyHint = true;
      return;
    }
    for (const entry of entries) {
      const { item, key, editor } = entry;
      if (!editor || entry.draft || !selected.has(key)) continue;
      const draft = savedSettings(item, editor) ?? (await configure(item, editor, terminal));
      if (!draft) return;
      entry.draft = draft;
    }
    const picks = new Map<string, Pick>();
    for (const entry of selected.values()) {
      if (isCovered(entry)) continue;
      const { id } = entry.item;
      const { draft } = entry;
      picks.set(id, draft ? { id, fields: { ...picks.get(id)?.fields, ...draft } } : { id });
    }
    return [...picks.values()];
  }
  return { page, change, edit, submit };
}

/** 复用已有连接和偏好设置 */
function savedSettings(item: Item, editor: SettingsEditor): SettingsDraft | undefined {
  const values = item.values ?? {};
  if (item.problem) return;
  if (editor !== 'connection') return { [editor]: values[editor] ?? PREFERENCE_EDITORS[editor].defaultValue };
  if (
    values.mode === 'official' ||
    (effectiveConnection(values, item.facts) === 'api' &&
      apiConfigurationProblem(values.baseUrl, item.hasCredential === true) === null)
  )
    return {};
}

/** 编辑设置草稿 */
async function configure(item: Item, editor: SettingsEditor, terminal: Terminal, prior?: SettingsDraft) {
  const values = { ...item.values, ...prior };
  if (editor !== 'connection') {
    const { label, choices, defaultValue } = PREFERENCE_EDITORS[editor];
    const current = choices.findIndex(choice => choice.value === (values[editor] ?? defaultValue));
    const index = await terminal.choose(label, [...choices.map(choice => choice.label), '返回'], Math.max(0, current));
    const choice = choices[index];
    return choice ? { [editor]: choice.value } : null;
  }
  const mode = await terminal.choose(
    '模型配置',
    ['官方登录', '第三方 API', '返回'],
    effectiveConnection(values, item.facts) === 'api' ? 1 : 0,
  );
  if (mode === 2) return null;
  if (mode === 0) return { mode: 'official', login: 'yes' };
  const hasSavedCredential = item.hasCredential === true;
  const fields = await terminal.form(
    '第三方 API',
    [
      { key: 'baseUrl', label: 'Base URL', value: values.baseUrl ?? '' },
      {
        key: 'secret',
        label: 'API Key',
        value: prior?.secret ?? '',
        secret: true,
        placeholder: hasSavedCredential ? '留空保留现有凭据' : '必填',
      },
      ...MODEL_FIELDS.map(({ key, label }) => ({
        key,
        label,
        value: values[key] ?? '',
        placeholder: '选填',
      })),
    ],
    value => {
      const problem = apiConfigurationProblem(value.baseUrl, Boolean(value.secret?.trim()) || hasSavedCredential);
      return problem
        ? { message: reason(problem), field: problem === 'credential-required' ? 'secret' : 'baseUrl' }
        : null;
    },
  );
  if (!fields) return null;
  const auth = fields.secret?.trim() ? 'key' : (item.values?.auth ?? 'key');
  return { ...fields, mode: 'api', auth };
}

/** 重新预览未完成的技能 */
async function previewAndApply(session: TerminalSession, task: Task, selected: readonly Pick[]) {
  let request: readonly Pick[] | undefined = selected;
  let applied = false;
  while (request && !session.signal?.aborted) {
    const plan = await confirmPlan(session, task, request);
    if (!plan) break;
    applied = true;
    request = await applyPlan(session, task.id, plan);
  }
  return applied;
}

/** 预览失败或返回修改时保留本次选择 */
async function confirmPlan(
  { ccw, terminal, signal, details }: TerminalSession,
  { id: task, label, confirm }: Task,
  selected: readonly Pick[],
) {
  let plan: Plan | null;
  try {
    plan = await terminal.wait(
      '正在准备变更预览',
      (reading, update) => ccw.plan({ task, selected }, reading, event => update?.(describePreparation(event))),
      signal,
    );
  } catch (error) {
    if (!signal?.aborted)
      await terminal.choose('预览失败 · 未执行变更\n' + describeChange({ code: errorCode(error) }, details), [
        '返回修改',
      ]);
    return;
  }
  if (!plan || signal?.aborted) return;
  const isBlocked = !!plan.problem || plan.items.every(item => item.problem !== null || item.action === 'keep');
  const submit = plan.items.every(item => item.problem || item.action === 'register' || item.action === 'keep')
    ? '确认补登记'
    : confirm;
  const confirmation = await terminal.choose(
    '变更预览 · ' + label + '\n' + describePlan(plan, details),
    isBlocked ? ['返回修改'] : [submit, '返回修改'],
    isBlocked ? 0 : 1,
  );
  if (!isBlocked && confirmation === 0 && !signal?.aborted) return plan;
}

/** 确认后可能已有写入，查看结果后结束本轮选择 */
async function applyPlan({ ccw, terminal, signal, details }: TerminalSession, task: Request['task'], plan: Plan) {
  const presentation = createRunPresentation(plan, task, details);
  const batch = new AbortController();
  const stopBatch = () => batch.abort();
  const execution = signal ? AbortSignal.any([signal, batch.signal]) : batch.signal;
  terminal.show(presentation.progress(), stopBatch);
  let report: string;
  const retry: Pick[] = [];
  try {
    const result = await ccw.apply(plan.id, execution, event => {
      // 批末统一绘制结果
      if (event.kind === 'finished' || (task === 'clean' && event.kind === 'effect')) return;
      terminal.show(presentation.progress(event), event.kind === 'verifying' ? undefined : stopBatch);
    });
    report = describeRun(presentation.result(result));
    if (task === 'install' && result.state !== 'cancelled') {
      for (const item of result.items)
        if (
          skillInstallOptionFor(item.id) &&
          (item.state === 'partial' || item.state === 'failed' || skillRegistrationPending(item))
        )
          retry.push({ id: item.id });
    }
  } catch (error) {
    const next = task === 'clean' ? '请重新进入“清理数据”核对剩余内容。' : '请先用“检查状态”核对已生效的变更。';
    report = '无法确认执行结果\n' + describeChange({ code: errorCode(error) }, details) + '\n' + next;
  }
  if (retry.length && !signal?.aborted) {
    if ((await terminal.choose(report, ['重新预览未完成的技能', BACK_TO_HOME], 1)) === 0) return retry;
  } else await terminal.choose(report, [signal?.aborted ? EXIT_LABEL : BACK_TO_HOME]);
}
