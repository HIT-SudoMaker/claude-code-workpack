import os from 'node:os';

import type { Ccw, Item, Pick, Request, SkillOptions } from './ccw.js';
import { skillSuiteFor } from './management-catalog.js';
import { errorCode } from './machine.js';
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
} from './render.js';
import type { MenuRow, RunView, SettingsEditor } from './render.js';

const HOME_ACTIONS = [
  { label: '安装配置', id: 'install', detail: '安装或更新工具，调整偏好' },
  { label: '检查状态', id: 'inspect', detail: '只读查看安装与配置' },
  { label: '移除程序', id: 'uninstall', detail: '保留会话记录和个人文件' },
  { label: '清理数据', id: 'clean', detail: '选择要删除的数据' },
  { label: '退出程序', id: 'exit', detail: '关闭 CCW' },
] as const;

const TASK_TEXT = {
  install: { title: '安装配置', empty: '没有可配置项目', confirm: '确认应用' },
  uninstall: {
    title: '移除程序\n保留会话记录和个人文件，移除所选接入配置',
    empty: '没有可移除项目',
    confirm: '确认移除',
  },
  clean: {
    title: '清理数据\n删除所选数据，保留程序、配置与凭据',
    empty: '没有可清理数据',
    confirm: '确认清理',
  },
} as const;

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
  readonly suiteLabel?: string;
}

interface SelectionDraft {
  readonly pick: Pick;
  readonly summary?: string;
  readonly hasEditedOther?: boolean;
}

/** 多选页面快照 */
export interface SelectionPage {
  readonly title: string;
  readonly rows: readonly (MenuRow & {
    readonly checked: boolean;
    readonly editable?: boolean;
    /** 按空格或 Enter 展开子页 */
    readonly openOnToggle?: boolean;
  })[];
  readonly submitLabel: string;
  readonly backLabel?: string;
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
  /** 更新执行视图 */
  show(view: RunView): void;
}

/** 运行终端交互流程 */
export async function runTerminal(ccw: Ccw, terminal: Terminal, signal?: AbortSignal, details = false) {
  const session = { ccw, terminal, signal, details };
  while (!signal?.aborted) {
    const choice = await terminal.choose(HOME_TITLE, HOME_ACTIONS, 0, { home: true });
    const action = HOME_ACTIONS[choice]?.id;
    if (action === undefined || action === 'exit' || signal?.aborted) return;
    const inspection = await terminal.wait(
      '检查状态',
      reading => ccw.inspect(reading, action === 'clean' ? 'data' : 'contents'),
      signal,
    );
    if (!inspection || signal?.aborted) continue;
    if (action === 'inspect') {
      const system = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
      const environment = `系统 ${system} (${os.arch()}) · Node ${process.version}`;
      const home = details ? '\n主目录 ' + safeText(os.homedir()).replaceAll('\n', ' ') : '';
      await terminal.choose(`检查状态\n${environment}${home}\n\n${describeInspection(inspection, details)}`, [
        BACK_TO_HOME,
      ]);
      continue;
    }
    const task: Request['task'] = action;
    const text = TASK_TEXT[task];
    const capability = task === 'install' ? 'canInstall' : task === 'clean' ? 'canClean' : 'canUninstall';
    const items = inspection.items.filter(item => item[capability] === true);
    const unavailable = {
      items: inspection.items.filter(item => item.problem && !items.includes(item)),
      problems: inspection.problems,
    };
    const inspectionNotice =
      unavailable.items.length || unavailable.problems.length
        ? '\n以下项目检查未完成或暂不可操作\n' + describeInspection(unavailable, details)
        : '';
    if (!items.length) {
      await terminal.choose(inspectionNotice || text.empty, [BACK_TO_HOME]);
      continue;
    }
    const menu = createTaskMenu(session, task, items, text.title + inspectionNotice);
    while (!signal?.aborted) {
      const response = await terminal.select(menu.page(), menu.change);
      if (response === 'cancel') break;
      if (typeof response === 'object') {
        await menu.edit(response.index);
        continue;
      }
      const selected = await menu.submit();
      if (selected && (await previewAndApply(session, task, selected))) break;
    }
  }
}

/** 管理任务菜单的勾选和编辑草稿 */
function createTaskMenu(
  { ccw, terminal, signal, details }: TerminalSession,
  task: Request['task'],
  items: readonly Item[],
  title: string,
) {
  const entries = items.flatMap<SelectionEntry>(item => {
    if (task === 'install' && item.kind === 'settings')
      return SETTINGS_EDITORS.map(editor => ({ item, editor, key: item.id + '/' + editor }));
    const suite = task === 'install' ? skillSuiteFor(item.id) : undefined;
    return [{ item, key: item.id, ...(suite?.group ? { suiteLabel: suite.label } : {}) }];
  });
  const selected = new Map<string, Pick>();
  const drafts = new Map<string, SelectionDraft>();
  const suiteByMember = new Map(
    entries.flatMap(({ key, item }) =>
      task === 'uninstall' && item.skillSet ? [[key, 'skill-set:' + item.skillSet] as const] : [],
    ),
  );
  const selectedPicks = () =>
    [...selected].flatMap(([key, pick]) => {
      const suite = suiteByMember.get(key);
      return suite && selected.has(suite) ? [] : [pick];
    });
  const remember = (key: string, draft: SelectionDraft) => {
    drafts.set(key, draft);
    selected.set(key, draft.pick);
  };

  let focus = 0;
  const page = (): SelectionPage => ({
    title,
    submitLabel: previewLabel(task, selectedPicks()),
    focus,
    rows: entries.map(entry => {
      const draft = drafts.get(entry.key);
      const row = entry.editor
        ? settingsRow(entry.item, entry.editor, draft?.pick.fields)
        : contentRow(entry.item, task);
      return {
        ...row,
        ...(draft?.summary && !entry.item.problem ? { detail: draft.summary } : {}),
        checked: selected.has(entry.key),
        editable: entry.editor !== undefined || entry.suiteLabel !== undefined,
      };
    }),
  });

  function setChecked(entry: SelectionEntry, isChecked: boolean) {
    if (!isChecked) {
      selected.delete(entry.key);
      return;
    }
    selected.set(entry.key, drafts.get(entry.key)?.pick ?? { id: entry.item.id });
  }

  // 切换单项或整页选择
  function change(event: SelectionChange) {
    if (event.kind === 'all') {
      const shouldSelectAll = entries.some(entry => !selected.has(entry.key));
      for (const entry of entries) {
        if (shouldSelectAll && entry.suiteLabel && !selected.has(entry.key)) drafts.delete(entry.key);
        setChecked(entry, shouldSelectAll);
      }
      return page();
    }
    const entry = entries[event.index];
    if (!entry) return page();
    const isChecked = !selected.has(entry.key);
    setChecked(entry, isChecked);
    if (task === 'uninstall') {
      const suite = suiteByMember.get(entry.key);
      if (suite && !isChecked) selected.delete(suite);
      if (entry.key.startsWith('skill-set:'))
        for (const member of entries) if (suiteByMember.get(member.key) === entry.key) setChecked(member, isChecked);
    }
    return page();
  }

  async function edit(index: number) {
    focus = index;
    const entry = entries[index];
    if (!entry) return;
    if (entry.editor) {
      const pick = await configure(entry.item, entry.editor, terminal, drafts.get(entry.key)?.pick);
      if (pick) remember(entry.key, { pick });
      return;
    }
    if (!entry.suiteLabel) return;
    let options: SkillOptions | null;
    try {
      options = await terminal.wait(
        '读取 ' + entry.suiteLabel + ' 技能分组',
        reading => ccw.skillOptions(entry.key, reading),
        signal,
      );
    } catch (error) {
      if (signal?.aborted) return;
      await terminal.choose('无法读取技能分组：' + describeChange({ code: errorCode(error) }, details), ['返回修改']);
      return;
    }
    if (!options || signal?.aborted) return;
    const draft = await editSkillGroups(terminal, entry.key, entry.suiteLabel, options, drafts.get(entry.key), signal);
    if (draft === null) return;
    if (draft === 'clear') {
      drafts.delete(entry.key);
      selected.delete(entry.key);
    } else remember(entry.key, draft);
  }

  // 补齐设置并提交选择
  async function submit() {
    if (!selected.size) return;
    for (const { item, key, editor } of entries) {
      if (!editor || !selected.has(key) || selected.get(key)?.fields) continue;
      const pick = savedSelection(item, editor) ?? (await configure(item, editor, terminal, drafts.get(key)?.pick));
      if (!pick) return;
      remember(key, { pick });
    }
    return selectedPicks();
  }
  return { page, change, edit, submit };
}

/** 预览并执行已确认的计划 */
async function previewAndApply(
  { ccw, terminal, signal, details }: TerminalSession,
  task: Request['task'],
  selected: readonly Pick[],
) {
  try {
    const picks = mergeSelections(selected);
    const plan = await terminal.wait(
      '准备变更',
      (reading, update) => ccw.plan({ task, selected: picks }, reading, event => update?.(describePreparation(event))),
      signal,
    );
    if (!plan) return false;
    const isBlocked = !!plan.problem || plan.items.every(item => item.problem !== null);
    const confirmation = await terminal.choose(
      '变更预览\n' + describePlan(plan, details),
      isBlocked ? ['返回修改'] : [TASK_TEXT[task].confirm, '返回修改'],
      isBlocked ? 0 : 1,
    );
    if (isBlocked || confirmation !== 0) return false;
    const presentation = createRunPresentation(plan, task, details);
    terminal.show(presentation.progress());
    const result = await ccw.apply(plan.id, signal, event => terminal.show(presentation.progress(event)));
    await terminal.choose(describeRun(presentation.result(result)), [BACK_TO_HOME]);
    return true;
  } catch (error) {
    if (signal?.aborted) return false;
    await terminal.choose('操作失败：' + describeChange({ code: errorCode(error) }, details), ['返回修改']);
  }
  return false;
}

/** 显示已选项目数和套件数 */
function previewLabel(task: Request['task'], selected: readonly Pick[]) {
  const count = task === 'install' ? selected.filter(pick => pick.id.startsWith('skill-set:')).length : 0;
  return `查看变更 · ${selected.length} 项` + (count ? ` · 含 ${count} 套技能` : '');
}

/** 编辑并确认技能分组 */
async function editSkillGroups(
  terminal: Terminal,
  id: string,
  label: string,
  options: SkillOptions,
  draft?: SelectionDraft,
  signal?: AbortSignal,
): Promise<SelectionDraft | 'clear' | null> {
  const prior = draft?.pick.skillSelection;
  const hasRevisionChanged = prior && prior.revision !== options.revision;
  const installedNames = options.other.filter(member => member.installed).map(member => member.name);
  let isMainSelected = prior?.main ?? true;
  // 保留用户主动清空的选择
  let other = draft?.hasEditedOther
    ? options.other.filter(member => prior?.other.includes(member.name)).map(member => member.name)
    : undefined;
  let focus = 0;
  const selectedCount = () => (isMainSelected ? options.main.length : 0) + (other?.length ?? 0);
  const page = (): SelectionPage => ({
    title: label + ' · 技能分组' + (hasRevisionChanged ? '\n来源版本已变化，请重新确认分组' : ''),
    focus,
    rows: [
      { label: '主组', detail: `${options.main.length} 个技能 · 整组选择`, checked: isMainSelected },
      ...(options.other.length
        ? [
            {
              label: '其他技能',
              detail: `已选 ${other?.length ?? 0} / ${options.other.length} · 在用 ${installedNames.length}`,
              checked: Boolean(other?.length),
              editable: true,
              openOnToggle: true,
            },
          ]
        : []),
    ],
    submitLabel: selectedCount() ? `确认选择 · ${selectedCount()} 个技能` : '取消选择此套件',
    backLabel: '放弃修改，返回安装配置',
  });
  while (!signal?.aborted) {
    const response = await terminal.select(page(), event => {
      if (event.kind === 'all' || event.index === 0) isMainSelected = !isMainSelected;
      return page();
    });
    if (response === 'cancel' || signal?.aborted) return null;
    if (response === 'submit') {
      if (!selectedCount()) return 'clear';
      const skillSelection = { revision: options.revision, main: isMainSelected, other: other ?? [] };
      return {
        pick: { id, skillSelection },
        summary: [
          isMainSelected ? `主组 ${options.main.length} 项` : '',
          other?.length ? `其他 ${other.length} 项` : '',
        ]
          .filter(Boolean)
          .join(' · '),
        hasEditedOther: other !== undefined,
      };
    }
    focus = response.index;
    const edited = await editOtherSkills(terminal, label, options.other, other ?? installedNames);
    if (edited !== null) other = edited;
  }
  return null;
}

/** 首次展开时预选已登记且在用的技能 */
async function editOtherSkills(
  terminal: Terminal,
  label: string,
  members: SkillOptions['other'],
  initial: readonly string[],
) {
  const names = members.map(member => member.name);
  let selected = new Set(initial);
  const page = (): SelectionPage => ({
    title: label + ' · 其他技能',
    rows: members.map(member => ({
      label: member.name,
      detail: member.installed ? '已登记且在用' : '可选',
      checked: selected.has(member.name),
    })),
    submitLabel: `确认其他技能 · ${selected.size} 项`,
    backLabel: '放弃修改，返回分组',
  });
  const response = await terminal.select(page(), event => {
    if (event.kind === 'all') selected = new Set(selected.size === names.length ? [] : names);
    else {
      const name = names[event.index];
      if (name !== undefined && !selected.delete(name)) selected.add(name);
    }
    return page();
  });
  return response === 'submit' ? names.filter(name => selected.has(name)) : null;
}

/** 复用已有连接和偏好设置 */
function savedSelection(item: Item, editor: SettingsEditor): Pick | undefined {
  const values = item.values ?? {};
  if (item.problem) return;
  if (editor !== 'connection')
    return { id: item.id, fields: { [editor]: values[editor] ?? PREFERENCE_EDITORS[editor].defaultValue } };
  if (
    values.mode === 'official' ||
    (effectiveConnection(values, item.facts) === 'api' &&
      apiConfigurationProblem(values.baseUrl, item.hasCredential === true) === null)
  )
    return { id: item.id, fields: {} };
}

/** 编辑设置草稿 */
async function configure(item: Item, editor: SettingsEditor, terminal: Terminal, prior?: Pick): Promise<Pick | null> {
  const values = { ...item.values, ...prior?.fields };
  if (editor !== 'connection') {
    const { label, choices, defaultValue } = PREFERENCE_EDITORS[editor];
    const current = values[editor] ?? defaultValue;
    const index = await terminal.choose(
      label,
      [...choices.map(choice => choice.label), '返回'],
      Math.max(
        0,
        choices.findIndex(choice => choice.value === current),
      ),
    );
    const choice = choices[index];
    return choice ? { id: item.id, fields: { [editor]: choice.value } } : null;
  }
  const mode = await terminal.choose(
    '模型配置',
    ['官方登录', '第三方 API', '返回'],
    effectiveConnection(values, item.facts) === 'api' ? 1 : 0,
  );
  if (mode === 2) return null;
  if (mode === 0)
    return {
      id: item.id,
      fields: {
        mode: 'official',
        login: 'yes',
      },
    };
  const hasSavedCredential = item.hasCredential === true;
  const fields = await terminal.form(
    '第三方 API',
    [
      { key: 'baseUrl', label: 'Base URL', value: values.baseUrl ?? '' },
      {
        key: 'secret',
        label: 'API Key',
        value: prior?.fields?.secret ?? '',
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
  return fields
    ? {
        id: item.id,
        fields: {
          ...fields,
          mode: 'api',
          auth: fields.secret?.trim() ? 'key' : (values.auth ?? 'key'),
        },
      }
    : null;
}

/** 按字段合并同一对象的草稿 */
function mergeSelections(selections: Iterable<Pick>): Pick[] {
  const merged = new Map<string, Pick>();
  for (const selection of selections) {
    const prior = merged.get(selection.id);
    merged.set(selection.id, {
      ...selection,
      ...(prior?.fields || selection.fields ? { fields: { ...prior?.fields, ...selection.fields } } : {}),
    });
  }
  return [...merged.values()];
}
