import type { Ccw, Item, Pick, Request } from './ccw.js';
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
  createRunPresentation,
} from './render.js';
import type { MenuRow, RunView, SettingsEditor } from './render.js';

const HOME_ACTIONS = [
  { label: '安装配置', id: 'install' },
  { label: '检查状态', id: 'inspect' },
  { label: '移除程序', id: 'uninstall' },
  { label: '清理数据', id: 'clean' },
  { label: '退出程序', id: 'exit' },
] as const;

const TASK_TEXT = {
  install: { title: '安装配置', empty: '没有可配置项目', confirm: '确认安装' },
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

interface SelectionEntry {
  readonly item: Item;
  readonly key: string;
  readonly editor?: SettingsEditor;
}

/** 多选页面的显示快照，勾选状态由调用方维护 */
export interface SelectionPage {
  readonly title: string;
  readonly rows: readonly (MenuRow & {
    readonly checked: boolean;
    readonly editable?: boolean;
  })[];
  readonly submitLabel: string;
  readonly focus?: number;
}

/** 切换单行或整页勾选状态的事件 */
export type SelectionChange = { readonly kind: 'toggle'; readonly index: number } | { readonly kind: 'all' };

/** 表单字段的初始值和显示属性，secret 仅控制屏幕遮蔽 */
export interface FormField {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly secret?: boolean;
  readonly placeholder?: string;
}

/** 表单校验结果，null 表示通过，field 定位未通过的字段 */
export type FormProblem = { readonly message: string; readonly field: string } | null;

/**
 * 管理交互页面、输入和外部命令交接
 *
 * @remarks 按顺序等待页面输入
 * 终端关闭、渲染失败或重复等待输入会拒绝 Promise
 */
export interface Terminal {
  /**
   * 运行等待页任务
   *
   * @param work - 接收页面取消信号和可选的进度更新函数
   * @param signal - 外部取消信号，已取消时不启动任务
   * @returns 任务结果，Esc 或信号取消时返回 null
   * @throws Error - 未取消时任务失败会拒绝 Promise
   * @remarks 取消时发出停止信号并忽略迟到结果，不等待任务结束或回滚已有效果
   */
  wait<T>(
    title: string,
    work: (signal: AbortSignal, update?: (message: string) => void) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | null>;
  /**
   * 显示单选菜单
   *
   * @param choices - 至少包含一个选项
   * @param defaultIndex - 初始焦点，省略时为首项
   * @param options - 显式选择首页布局，不从标题文案推断
   * @returns 确认项的索引，取消时返回最后一项
   */
  choose(
    title: string,
    choices: readonly (string | MenuRow)[],
    defaultIndex?: number,
    options?: { readonly home?: boolean },
  ): Promise<number>;
  /**
   * 编辑表单字段
   *
   * @param validate - 提交时校验当前字段，返回 null 才交付结果
   * @returns 通过校验的字段值，取消时返回 null
   * @remarks 校验失败时保留输入并定位字段
   * secret 字段仅在屏幕上遮蔽，调用方须避免将原文写入公开结果或日志
   */
  form(
    title: string,
    fields: readonly FormField[],
    validate: (values: Readonly<Record<string, string>>) => FormProblem,
  ): Promise<Record<string, string> | null>;
  /**
   * 将终端交给外部交互命令
   *
   * @returns work 的结果
   * @throws Error - work 或界面恢复失败时拒绝 Promise
   * @remarks 仅在执行屏活动且无待决输入时交接，交接期间用 show 缓存进度
   * work 结束后恢复界面，不回滚命令效果
   */
  handoff<T>(work: () => Promise<T>): Promise<T>;
  /**
   * 显示多选页面
   *
   * @param change - 更新调用方草稿并同步返回新页面
   * @returns 提交、取消，或带行索引的编辑请求
   * @remarks 默认聚焦首项，可通过 page.focus 恢复编辑前的焦点
   */
  select(
    page: SelectionPage,
    change: (event: SelectionChange) => SelectionPage,
  ): Promise<'submit' | 'cancel' | { readonly kind: 'edit'; readonly index: number }>;
  /**
   * 更新执行视图
   *
   * @remarks 仅在没有待决输入时更新，交接期间缓存到界面恢复时显示
   */
  show(view: RunView): void;
}

/**
 * 运行终端工作流
 *
 * @param signal - 传递给检查、计划准备与执行；取消不会唤醒正在等待输入的菜单或表单
 * @param details - 在检查、预览、执行结果和操作失败说明中附带原因码
 * @remarks 仅在用户确认预览后执行变更，取消不回滚已执行变更
 * 调用方负责关闭终端
 * @throws Error - 未在操作页处理的终端或检查失败会拒绝 Promise
 */
export async function runTerminal(ccw: Ccw, terminal: Terminal, signal?: AbortSignal, details = false) {
  while (!signal?.aborted) {
    const choice = await terminal.choose(
      HOME_TITLE,
      HOME_ACTIONS.map(action => action.label),
      0,
      {
        home: true,
      },
    );
    const action = HOME_ACTIONS[choice]?.id;
    if (action === undefined || action === 'exit' || signal?.aborted) return;
    const inspection = await terminal.wait(
      '检查状态',
      reading => ccw.inspect(reading, action === 'clean' ? 'data' : 'contents'),
      signal,
    );
    if (!inspection || signal?.aborted) continue;
    if (action === 'inspect') {
      await terminal.choose('检查状态\n' + describeInspection(inspection, details), [BACK_TO_HOME]);
      continue;
    }
    const task: Request['task'] = action;
    const text = TASK_TEXT[task];
    const items = inspection.items.filter(item =>
      task === 'install'
        ? item.canInstall === true
        : task === 'clean'
          ? item.canClean === true
          : item.canUninstall === true,
    );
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
    const entries = items.flatMap<SelectionEntry>(item =>
      task === 'install' && item.kind === 'settings'
        ? SETTINGS_EDITORS.map(editor => ({ item, editor, key: item.id + '/' + editor }))
        : [{ item, key: item.id }],
    );
    const selected = new Map<string, Pick>();
    const drafts = new Map<string, Pick>();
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
    const remember = (key: string, pick: Pick) => {
      drafts.set(key, pick);
      selected.set(key, pick);
    };
    let focus = 0;
    let finished = false;
    while (!finished && !signal?.aborted) {
      const page = (): SelectionPage => ({
        title: text.title + inspectionNotice,
        submitLabel: '查看变更 · ' + selectedPicks().length + ' 项',
        focus,
        rows: entries.map(entry => {
          const draft = drafts.get(entry.key);
          const row = entry.editor ? settingsRow(entry.item, entry.editor, draft?.fields) : contentRow(entry.item);
          return {
            ...row,
            checked: selected.has(entry.key),
            editable: entry.editor !== undefined,
          };
        }),
      });
      const response = await terminal.select(page(), event => {
        const targets = (event.kind === 'all' ? entries : [entries[event.index]]).filter(entry => entry !== undefined);
        const selectAll = event.kind === 'all' && targets.some(entry => !selected.has(entry.key));
        for (const entry of targets) {
          const checked = event.kind === 'all' ? selectAll : !selected.has(entry.key);
          const mark = (row: SelectionEntry) => {
            if (checked) selected.set(row.key, drafts.get(row.key) ?? { id: row.item.id });
            else selected.delete(row.key);
          };
          mark(entry);
          if (task === 'uninstall' && event.kind === 'toggle') {
            const suite = suiteByMember.get(entry.key);
            if (suite && !checked) selected.delete(suite);
            if (entry.key.startsWith('skill-set:'))
              for (const member of entries) if (suiteByMember.get(member.key) === entry.key) mark(member);
          }
        }
        return page();
      });
      if (response === 'cancel') break;
      if (typeof response === 'object') {
        focus = response.index;
        const entry = entries[response.index];
        if (entry?.editor) {
          const pick = await configure(entry.item, entry.editor, terminal, drafts.get(entry.key));
          if (pick) remember(entry.key, pick);
        }
        continue;
      }
      if (!selected.size) continue;
      if (task === 'install') {
        let cancelled = false;
        for (const entry of entries.filter(entry => selected.has(entry.key))) {
          const { item, key, editor } = entry;
          if (editor && !selected.get(key)?.fields) {
            const pick = savedSelection(item, editor) ?? (await configure(item, editor, terminal, drafts.get(key)));
            if (!pick) {
              cancelled = true;
              break;
            }
            remember(key, pick);
          }
        }
        if (cancelled) continue;
      }
      try {
        const picks = mergeSelections(selectedPicks());
        const plan = await terminal.wait(
          '准备变更',
          (reading, update) =>
            ccw.plan({ task, selected: picks }, reading, event => update?.(describePreparation(event))),
          signal,
        );
        if (!plan) continue;
        const blocked = !!plan.problem || plan.items.every(item => item.problem !== null);
        const confirm = await terminal.choose(
          '变更预览\n' + describePlan(plan, details),
          blocked ? ['返回修改'] : [text.confirm, '返回修改'],
          blocked ? 0 : 1,
        );
        if (blocked || confirm !== 0) continue;
        const presentation = createRunPresentation(plan, task, details);
        terminal.show(presentation.progress());
        const result = await ccw.apply(plan.id, signal, event => terminal.show(presentation.progress(event)));
        await terminal.choose(describeRun(presentation.result(result)), [BACK_TO_HOME]);
        finished = true;
      } catch (error) {
        if (signal?.aborted) return;
        await terminal.choose('操作失败：' + describeChange({ code: errorCode(error) }, details), ['返回修改']);
      }
    }
  }
}

/** 复用有效连接、已有偏好或默认偏好生成选择，需要用户编辑时返回 undefined */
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

/** 用已有设置和草稿初始化编辑器，返回用户选择的配置，取消时返回 null */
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

/** 合并同一对象的多份编辑草稿，后出现的字段覆盖先前值 */
function mergeSelections(selections: Iterable<Pick>): Pick[] {
  const merged = new Map<string, Pick>();
  for (const selection of selections) {
    const prior = merged.get(selection.id);
    merged.set(selection.id, {
      id: selection.id,
      ...(prior?.fields || selection.fields ? { fields: { ...prior?.fields, ...selection.fields } } : {}),
    });
  }
  return [...merged.values()];
}
