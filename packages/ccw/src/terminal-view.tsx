import { Box, Text, render, useInput, usePaste, useWindowSize, useApp } from 'ink';
import type { Instance, SuspendTerminal } from 'ink';
import { useState, useRef, useLayoutEffect, useMemo } from 'react';
import type { ReactNode } from 'react';
import wrapAnsi from 'wrap-ansi';
import stringWidth from 'string-width';
import { BRAND, safeText, statusLine } from './render.js';
import type { MenuRow, RunView } from './render.js';
import type { SelectionPage, SelectionChange, FormField, FormProblem, Terminal } from './terminal.js';

type SelectionResult = Awaited<ReturnType<Terminal['select']>>;

type MenuResult = { readonly kind: 'confirm' | 'cancel'; readonly index: number } | Exclude<SelectionResult, string>;

const ACCENT = '#D97757';
const BANNER_WIDTH = 62;
const MAX_RENDER_FPS = 30;
const MINIMUM_DETAIL_COLUMNS = 8;
const MINIMUM_LIST_ROWS = 8;
const MENU_CURSOR_COLUMNS = 2;
const MENU_MARKER_COLUMNS = 4;
const MENU_COLUMN_GAP = 2;
const TITLE_PREFIX = 'CCW  ';
const HOME_VERSION = `v${BRAND.versionNumber}`;
const HOME_CAPTION = `${BRAND.title}  ${HOME_VERSION}`;
const minimumLogoColumns = Math.max(stringWidth(HOME_CAPTION), ...BRAND.logo.map(line => stringWidth(line)));
const compactTitleColumns = stringWidth(TITLE_PREFIX + HOME_CAPTION);
const FORM_DECORATION_COLUMNS = 5;

/** 创建 Ink 终端接口 */
export function createTerminal(interrupt: () => void = () => {}): Terminal & { close(): Promise<void> } {
  let instance: Instance | undefined;
  let suspension: SuspendTerminal | undefined;
  let rejectPending: ((error: Error) => void) | undefined;
  let isSuspended = false;
  let progressView: ReactNode;
  let isClosed = false;
  let sequence = 0;
  const ready = (suspend: SuspendTerminal) => {
    suspension = suspend;
  };
  const display = (view: ReactNode) => {
    if (isClosed) throw new Error('terminal-closed');
    const tree = <Host ready={ready}>{view}</Host>;
    if (instance) instance.rerender(tree);
    else {
      instance = render(tree, {
        alternateScreen: true,
        incrementalRendering: true,
        maxFps: MAX_RENDER_FPS,
        exitOnCtrlC: false,
        patchConsole: false,
      });
      void instance.waitUntilExit().then(
        () => {
          isClosed = true;
          rejectPending?.(new Error('terminal-closed'));
        },
        (error: unknown) => {
          isClosed = true;
          rejectPending?.(asError(error, 'terminal-failed'));
        },
      );
    }
  };
  const prompt = <T,>(view: (done: (result: T) => void) => ReactNode): Promise<T> => {
    if (rejectPending) return Promise.reject(new Error('terminal-prompt-in-progress'));
    progressView = undefined;
    return new Promise((resolve, reject) => {
      let isSettled = false;
      const settle =
        <Value,>(finish: (value: Value) => void) =>
        (value: Value) => {
          if (isSettled) return;
          isSettled = true;
          rejectPending = undefined;
          finish(value);
        };
      const fail = settle<Error>(reject);
      rejectPending = fail;
      const done = settle<T>(resolve);
      try {
        display(view(done));
      } catch (error) {
        fail(asError(error, 'terminal-failed'));
      }
    });
  };
  return {
    choose(title, choices, focus = 0, options) {
      return prompt<number>(done => (
        <Menu
          key={++sequence}
          title={title}
          choices={choices.map(row => (typeof row === 'string' ? { label: row } : row))}
          focus={focus}
          isHome={options?.home ?? false}
          interrupt={interrupt}
          done={result => done(result.kind === 'cancel' ? choices.length - 1 : result.index)}
        />
      ));
    },
    select(page, change) {
      return prompt<SelectionResult>(done => (
        <Menu
          key={++sequence}
          title={page.title}
          choices={[]}
          selection={page}
          change={change}
          focus={page.focus ?? 0}
          interrupt={interrupt}
          done={result => done(result.kind === 'edit' ? result : result.kind === 'cancel' ? 'cancel' : 'submit')}
        />
      ));
    },
    form(title, fields, validate) {
      return prompt<Record<string, string> | null>(done => (
        <InlineForm
          key={++sequence}
          title={title}
          fields={fields}
          validate={validate}
          interrupt={interrupt}
          done={done}
        />
      ));
    },
    async wait<T>(
      title: string,
      work: (signal: AbortSignal, update?: (message: string) => void) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T | null> {
      if (signal?.aborted) return null;
      const reading = new AbortController();
      let finish: (result: T | null) => void = () => {};
      const cancel = () => {
        reading.abort();
        finish(null);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      const key = ++sequence;
      const result = prompt<T | null>(done => {
        finish = done;
        return <Waiting key={key} title={title} cancel={cancel} interrupt={interrupt} />;
      });
      const update = (message: string) => {
        if (!reading.signal.aborted)
          display(<Waiting key={key} title={title} message={message} cancel={cancel} interrupt={interrupt} />);
      };
      void Promise.resolve()
        .then(() => work(reading.signal, update))
        .then(finish, (error: unknown) => {
          if (!reading.signal.aborted) rejectPending?.(asError(error, 'inspection-failed'));
        });
      try {
        return await result;
      } finally {
        reading.abort();
        signal?.removeEventListener('abort', cancel);
      }
    },
    async handoff<T>(work: () => Promise<T>): Promise<T> {
      await instance?.waitUntilRenderFlush();
      if (!suspension) return work();
      await pauseReading();
      const ownership = await suspension();
      isSuspended = true;
      try {
        return await work();
      } finally {
        isSuspended = false;
        await ownership.resume();
        // 恢复最近的执行视图
        if (progressView !== undefined) display(progressView);
        // 恢复终端输入监听
        process.stdin.read(0);
      }
    },
    show(view, stopBatch) {
      progressView = <RunScreen view={view} stopBatch={stopBatch} />;
      if (!isSuspended) display(progressView);
    },
    /** 终止输入并卸载界面 */
    async close() {
      isClosed = true;
      rejectPending?.(new Error('terminal-closed'));
      await pauseReading();
      if (instance) {
        instance.unmount();
        await instance.waitUntilExit();
        instance.cleanup();
      }
    },
  };
}

/** 传递终端暂停接口 */
function Host({
  children,
  ready,
}: {
  readonly children: ReactNode;
  readonly ready: (suspend: SuspendTerminal) => void;
}) {
  const { suspendTerminal } = useApp();
  useLayoutEffect(() => {
    ready(suspendTerminal);
  }, [ready, suspendTerminal]);
  return children;
}

/** 折行菜单标题与正文 */
function wrapMenuTitle(title: string, width: number) {
  if (!title) return { name: '', details: [] };
  const [heading = '', ...body] = safeText(title).split('\n');
  const [name = '', ...continuation] = wrapAnsi(heading, Math.max(1, width - TITLE_PREFIX.length), {
    hard: true,
  }).split('\n');
  return { name, details: [...continuation, ...body].flatMap(line => wrapLine(line, width)) };
}

/** 插入分组标题并计算菜单列宽 */
function layoutMenuRows(rows: readonly MenuRow[], columns: number, isHome: boolean) {
  const entries: { row: MenuRow; index: number | null }[] = [];
  const groups: number[] = [];
  const numbered = isHome && rows.every(row => stringWidth(row.label) + 3 <= columns);
  let labelColumns = MINIMUM_DETAIL_COLUMNS;
  let detailColumns = MINIMUM_DETAIL_COLUMNS;
  for (const [index, item] of rows.entries()) {
    if (item.group && item.group !== rows[index - 1]?.group) {
      groups.push(index);
      entries.push({ row: { label: groups.length + '  ' + item.group }, index: null });
    }
    const row = numbered ? { ...item, label: (index === rows.length - 1 ? 'Q' : index + 1) + '  ' + item.label } : item;
    entries.push({ row, index });
    labelColumns = Math.max(labelColumns, stringWidth(row.label));
    if (isHome) detailColumns = Math.max(detailColumns, stringWidth(row.detail ?? ''));
  }
  const available = columns - detailColumns - MENU_COLUMN_GAP;
  const canShowDetails = available >= (isHome ? labelColumns : MINIMUM_DETAIL_COLUMNS);
  return { entries, groups, labelWidth: canShowDetails ? Math.min(labelColumns, available) : 0 };
}

/** 在重绘前同步连续按键产生的输入 */
function useInputState<T>(initial: T | (() => T)) {
  const [value, setValue] = useState(initial);
  const current = useRef(value);
  function update(next: T) {
    current.current = next;
    setValue(next);
  }
  return [value, current, update] as const;
}

/** 处理菜单输入和分页 */
function Menu({
  title,
  choices,
  selection,
  change,
  focus,
  isHome = false,
  interrupt,
  done,
}: Readonly<{
  title: string;
  choices: readonly MenuRow[];
  selection?: SelectionPage;
  change?: (event: SelectionChange) => SelectionPage;
  focus: number;
  isHome?: boolean;
  interrupt: () => void;
  done: (result: MenuResult) => void;
}>) {
  const [page, setPage] = useState(selection);
  const rows = page?.rows ?? choices;
  const count = rows.length + (page ? 2 : 0);
  const [active, activeRef, move] = useInputState(Math.max(0, Math.min(focus, count - 1)));
  const [offset, setOffset] = useState(0);
  const layout = useLayout();
  const { width, height, gap } = layout;
  const menuTitle = isHome ? '' : (page?.title ?? title);
  const columns = width - MENU_CURSOR_COLUMNS - (page ? MENU_MARKER_COLUMNS : 0);
  const { name, details } = useMemo(() => wrapMenuTitle(menuTitle, width), [menuTitle, width]);
  const { entries, groups, labelWidth } = useMemo(() => layoutMenuRows(rows, columns, isHome), [rows, columns, isHome]);

  // 预留固定操作区
  const actionHeight = page ? 2 + gap : 0;
  const available = Math.max(1, height - actionHeight);
  const detailRoom = Math.max(2, available - Math.min(entries.length, MINIMUM_LIST_ROWS) - gap);
  const detailPages = paginate(details.length, detailRoom, offset);
  const listRoom = Math.max(1, available - (details.length ? detailPages.height + gap : 0));
  const isListPaged = entries.length > listRoom;
  const visible = Math.max(1, listRoom - (isListPaged ? 1 : 0));
  const current = active < rows.length ? entries.findIndex(entry => entry.index === active) : entries.length - 1;
  const start = Math.max(0, Math.min(current - Math.floor(visible / 2), entries.length - visible));
  const shown = entries.slice(start, start + visible);
  const indices = shown.flatMap(entry => (entry.index === null ? [] : [entry.index]));
  const groupGap = entries.length + groups.length - 1 <= visible ? gap : 0;
  const shouldScrollList = isListPaged || !detailPages.hasOverflow;
  const toggle = (event: SelectionChange) => {
    if (change) setPage(change(event));
  };

  useInput((input, key) => {
    const index = activeRef.current;
    const row = page?.rows[index];
    if (key.ctrl && input === 'c') {
      interrupt();
      done({ kind: 'cancel', index });
    } else if (key.escape) done({ kind: 'cancel', index });
    else if (key.ctrl || key.meta) return;
    else if (isHome && input.toLowerCase() === 'q') done({ kind: 'cancel', index });
    else if (/^[1-9]$/.test(input)) {
      const shortcut = Number(input) - 1;
      if (isHome && shortcut < rows.length - 1) done({ kind: 'confirm', index: shortcut });
      else if (page && groups[shortcut] !== undefined) move(groups[shortcut]);
    } else if (detailPages.hasOverflow && (key.leftArrow || key.rightArrow))
      setOffset(previous => detailPages.move(previous, key.leftArrow ? -1 : 1));
    else if (key.pageDown || key.pageUp) {
      const direction = key.pageUp ? -1 : 1;
      if (shouldScrollList) move(Math.max(0, Math.min(count - 1, index + direction * Math.max(1, indices.length))));
      else setOffset(previous => detailPages.move(previous, direction));
    } else if (key.home || key.end) {
      if (!page && detailPages.hasOverflow) setOffset(key.home ? 0 : detailPages.last);
      else move(key.home ? 0 : count - 1);
    } else if (key.upArrow) move((index + count - 1) % count);
    else if (key.downArrow) move((index + 1) % count);
    else if (page && input.toLowerCase() === 'p') done({ kind: 'confirm', index: rows.length });
    else if (page && input.toLowerCase() === 'a') toggle({ kind: 'all' });
    else if (row && (input === ' ' || key.return)) {
      if (key.return && row.editable) done({ kind: 'edit', index });
      else toggle({ kind: 'toggle', index });
    } else if (key.return) done({ kind: page && index === count - 1 ? 'cancel' : 'confirm', index });
  });

  return (
    <Frame
      layout={layout}
      title={name}
      homeRows={isHome ? entries.length : 0}
      footer={formatMenuHints(width, page, active, choices, isHome, groups.length)}
    >
      {details.length > 0 && (
        <Box flexDirection="column" height={page ? detailPages.height : undefined} marginBottom={gap}>
          <Report lines={details} pages={detailPages} width={width} keys={isListPaged ? '←→' : 'PgUp/PgDn'} />
        </Box>
      )}
      {shown.map(({ row, index }, position) =>
        index === null ? (
          <Box key={'group-' + position} marginTop={position ? groupGap : 0}>
            <Text bold dimColor wrap="truncate-end">
              {position === shown.length - 1 ? ' ' : '  ' + safeText(row.label)}
            </Text>
          </Box>
        ) : (
          <MenuLine key={index} row={row} isActive={active === index} isHome={isHome} labelWidth={labelWidth} />
        ),
      )}
      {isListPaged && listRoom > 1 && (
        <PageHint width={width} range={`${(indices[0] ?? 0) + 1}–${(indices.at(-1) ?? 0) + 1}/${rows.length}`} />
      )}
      {page && (
        <Box flexDirection="column" marginTop={gap}>
          <MenuLine row={{ label: page.submitLabel }} isActive={active === rows.length} />
          <MenuLine
            row={{ label: fitHint(width - MENU_CURSOR_COLUMNS, page.backLabel, '返回主菜单') }}
            isActive={active === rows.length + 1}
          />
        </Box>
      )}
    </Frame>
  );
}

/** 按列宽排列菜单名称和说明 */
function MenuLine({
  row,
  isActive,
  isHome = false,
  labelWidth = 0,
}: Readonly<{
  row: MenuRow & { readonly checked?: boolean };
  isActive: boolean;
  isHome?: boolean;
  labelWidth?: number;
}>) {
  const marker = row.checked === undefined ? '' : row.checked ? '[x] ' : '[ ] ';
  const label = safeText(row.label).replaceAll('\n', ' ');
  const detail = labelWidth > 0 && stringWidth(label) <= labelWidth ? row.detail : undefined;
  const emphasis = isActive ? { color: ACCENT, bold: true } : {};
  return (
    <Box height={1}>
      <Text {...emphasis}>
        {isActive ? '› ' : '  '}
        {marker}
      </Text>
      <Box
        width={detail ? labelWidth : undefined}
        flexShrink={detail ? 0 : 1}
        marginRight={detail ? MENU_COLUMN_GAP : 0}
      >
        <Text wrap="truncate-middle" {...emphasis}>
          {label}
        </Text>
      </Box>
      {detail && (
        <Text dimColor={isHome || !isActive} wrap="truncate-end">
          {safeText(detail).replaceAll('\n', ' ')}
        </Text>
      )}
    </Box>
  );
}

/** 生成当前菜单的按键提示 */
function formatMenuHints(
  width: number,
  page: SelectionPage | undefined,
  active: number,
  choices: readonly MenuRow[],
  isHome: boolean,
  groupCount: number,
) {
  if (isHome)
    return fitHint(
      width,
      '1–4 直达  ↑↓ 选择  Enter 确认  Esc 退出',
      '↑↓ 选择  Enter 确认  Esc 退出',
      '↑↓  Enter 确认  Esc 退出',
      '↑↓  Enter  Esc',
      'Enter Esc',
      'Esc',
    );
  if (!page) {
    const back = safeText(choices.at(-1)?.label ?? '返回');
    const keys = active === choices.length - 1 ? 'Enter / Esc ' + back : 'Enter 确认  Esc ' + back;
    if (choices.length === 1) return fitHint(width, keys, 'Enter / Esc');
    return fitHint(width, '↑↓ 移动  ' + keys, '↑↓  ' + keys, keys, '↑↓  Enter  Esc');
  }
  const row = page.rows[active];
  if (!row) {
    const keys = active === page.rows.length ? 'Enter / P 预览  Esc 返回主菜单' : 'P 预览  Enter / Esc 返回主菜单';
    return fitHint(width, '↑↓ 移动  ' + keys, keys, 'P 预览  Esc 返回');
  }
  const toggle = row.checked ? '取消勾选' : '勾选';
  const action = row.editable ? '空格 ' + toggle + '  Enter 编辑' : '空格/Enter ' + toggle;
  const all = page.rows.every(row => row.checked) ? 'A 取消全选' : 'A 全选';
  const keys = 'P 预览  Esc 返回主菜单';
  const compact = row.editable ? '空格切换 Enter 编辑' : action;
  const jump = groupCount > 1 ? `1–${groupCount} 跳组  ` : '';
  return fitHint(
    width,
    `${jump}↑↓ 移动  ${action}  ${all}  ${keys}`,
    `↑↓ 移动  ${action}  ${all}  ${keys}`,
    `${action}  ${keys}`,
    `${compact}  ${keys}`,
    keys,
  );
}

/** 编辑并校验表单 */
function InlineForm({
  title,
  fields,
  validate,
  interrupt,
  done,
}: Readonly<{
  title: string;
  fields: readonly FormField[];
  validate: (values: Readonly<Record<string, string>>) => FormProblem;
  interrupt: () => void;
  done: (result: Record<string, string> | null) => void;
}>) {
  const [values, valuesRef, setValues] = useInputState<Record<string, string>>(() =>
    Object.fromEntries(fields.map(field => [field.key, field.value])),
  );
  const [active, activeRef, setActive] = useInputState(0);
  const [cursor, cursorRef, position] = useInputState(() => Array.from(fields[0]?.value ?? '').length);
  const move = (index: number) => {
    setActive(index);
    position(Array.from(valuesRef.current[fields[index]?.key ?? ''] ?? '').length);
  };
  const [problem, setProblem] = useState<FormProblem>(null);
  const replace = (field: FormField, text: string, next: number) => {
    setValues({ ...valuesRef.current, [field.key]: text });
    position(next);
    setProblem(null);
  };
  const layout = useLayout();
  const labelWidth = useMemo(() => Math.max(0, ...fields.map(field => stringWidth(field.label))), [fields]);
  const available = Math.max(1, layout.width - labelWidth - FORM_DECORATION_COLUMNS);
  const append = (text: string) => {
    const field = fields[activeRef.current];
    if (field) {
      const characters = Array.from(valuesRef.current[field.key] ?? '');
      const inserted = Array.from(safeText(text).replace(/\r?\n/g, ' '));
      characters.splice(cursorRef.current, 0, ...inserted);
      replace(field, characters.join(''), cursorRef.current + inserted.length);
    }
  };
  usePaste(append);
  useInput((input, key) => {
    const index = activeRef.current;
    const field = fields[index];
    const characters = () => Array.from(valuesRef.current[field?.key ?? ''] ?? '');
    if (key.ctrl && input === 'c') {
      interrupt();
      done(null);
    } else if (key.escape) done(null);
    else if (key.upArrow || (key.tab && key.shift)) move(Math.max(0, index - 1));
    else if (key.downArrow || key.tab) move(Math.min(fields.length + 1, index + 1));
    else if (field && key.leftArrow) position(Math.max(0, cursorRef.current - 1));
    else if (field && key.rightArrow) position(Math.min(characters().length, cursorRef.current + 1));
    else if (field && key.home) position(0);
    else if (field && key.end) position(characters().length);
    else if (field && key.ctrl && input === 'u') replace(field, '', 0);
    else if (key.return) {
      if (index === fields.length + 1) done(null);
      else if (index < fields.length - 1) move(index + 1);
      else {
        const error = validate(valuesRef.current);
        if (error) {
          setProblem(error);
          move(
            Math.max(
              0,
              fields.findIndex(field => field.key === error.field),
            ),
          );
        } else done(valuesRef.current);
      }
    } else if (field && (key.backspace || key.delete)) {
      const next = Math.max(0, cursorRef.current - (key.backspace ? 1 : 0));
      const text = characters();
      if (!key.backspace || cursorRef.current > 0) text.splice(next, 1);
      replace(field, text.join(''), next);
    } else if (!key.ctrl && !key.meta && input) append(input);
  });
  const problemLines = problem
    ? wrapAnsi(problem.message, layout.width, { hard: true })
        .split('\n')
        .slice(0, Math.max(1, layout.height - 3))
    : [];
  const visible = Math.max(1, layout.height - 2 - problemLines.length);
  const start = Math.max(0, Math.min(active - Math.floor(visible / 2), fields.length - visible));
  const action = active > fields.length ? '返回' : active >= fields.length - 1 ? '保存' : '继续';
  const keys = `Enter ${action}  Esc 取消`;
  const footer = fitHint(layout.width, 'Tab 切换  ←→ 编辑  Ctrl+U 清空  ' + keys, 'Tab 切换  ' + keys, keys);
  return (
    <Frame layout={layout} title={title} footer={footer}>
      {fields.slice(start, start + visible).map((field, offset) => {
        const index = start + offset;
        const characters = Array.from(values[field.key] ?? '');
        if (field.secret) characters.fill('•');
        const caret = index === active ? cursor : characters.length;
        let from = caret;
        while (from > 0 && stringWidth(characters.slice(from - 1, caret).join('')) < available) from--;
        let to = caret;
        while (to < characters.length && stringWidth(characters.slice(from, to + 1).join('')) < available) to++;
        return (
          <Text key={field.key} wrap="truncate-end" {...(index === active ? { color: ACCENT } : {})}>
            {index === active ? '› ' : '  '}
            {field.label}
            {' '.repeat(labelWidth - stringWidth(field.label))}：{safeText(characters.slice(from, caret).join(''))}
            {index === active && <Text inverse>{characters[caret] ?? ' '}</Text>}
            {safeText(characters.slice(caret + (index === active ? 1 : 0), to).join(''))}
            {!values[field.key] && field.placeholder ? ' ' + field.placeholder : ''}
          </Text>
        );
      })}
      <Text {...(active === fields.length ? { color: ACCENT } : {})}>{active === fields.length ? '› ' : '  '}保存</Text>
      <Text {...(active === fields.length + 1 ? { color: ACCENT } : {})}>
        {active === fields.length + 1 ? '› ' : '  '}返回
      </Text>
      {problem && <Text color="red">{problemLines.join('\n')}</Text>}
    </Frame>
  );
}

/** 显示等待进度并响应取消 */
function Waiting({
  title,
  message,
  cancel,
  interrupt,
}: Readonly<{
  title: string;
  message?: string;
  cancel: () => void;
  interrupt: () => void;
}>) {
  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      interrupt();
      cancel();
    } else if (key.escape) cancel();
  });
  const layout = useLayout();
  return (
    <Frame layout={layout} title={title} footer="Esc 取消">
      <Text>{message ?? '请稍候…'}</Text>
    </Frame>
  );
}

/** 显示执行进度并响应 Ctrl+C */
function RunScreen({ view, stopBatch }: Readonly<{ view: RunView; stopBatch: (() => void) | undefined }>) {
  const [page, setPage] = useState(0);
  const [stopping, setStopping] = useState(false);
  const layout = useLayout();
  const { width, height } = layout;
  const summary = wrapAnsi(view.summary, width, { hard: true })
    .split('\n')
    .slice(0, Math.max(1, height - 2));
  const lines = view.rows.flatMap(row => wrapLine(statusLine(row), width));
  const pages = paginate(lines.length, height - summary.length, page);
  useInput((input, key) => {
    if (key.ctrl && input === 'c' && stopBatch && !stopping) {
      setStopping(true);
      stopBatch();
    } else if (key.home || key.end) setPage(key.home ? 0 : pages.last);
    else if (key.pageDown || key.pageUp) setPage(previous => pages.move(previous, key.pageUp ? -1 : 1));
  });
  const footer = !stopBatch ? '复核结束后显示最终结果' : stopping ? '正在停止后续操作，请稍候…' : 'Ctrl+C 停止后续操作';
  return (
    <Frame layout={layout} title={view.title} footer={footer}>
      <Text dimColor>{summary.join('\n')}</Text>
      <Report lines={lines} pages={pages} width={width} />
    </Frame>
  );
}

/** 计算终端页面布局 */
function useLayout() {
  const { columns, rows } = useWindowSize();
  const gap = rows >= 14 ? 1 : 0;
  return { width: Math.max(1, columns - 2), height: Math.max(1, rows - 3 - 2 * gap), gap };
}

/** 按可用宽度选择按键提示 */
function fitHint(width: number, ...hints: string[]) {
  return hints.find(hint => stringWidth(hint) <= width) ?? hints.at(-1) ?? '';
}

/** 计算分页范围和提示行数 */
function paginate(length: number, room: number, page: number) {
  const hasOverflow = length > room;
  const shouldShowRange = hasOverflow && room > 1;
  const visible = Math.max(1, room - (shouldShowRange ? 1 : 0));
  const last = Math.max(0, Math.ceil(length / visible) - 1);
  const start = Math.min(page, last) * visible;
  return {
    hasOverflow,
    shouldShowRange,
    last,
    start,
    end: Math.min(length, start + visible),
    height: Math.min(visible, length) + (shouldShowRange ? 1 : 0),
    move: (previous: number, direction: number) => Math.max(0, Math.min(last, Math.min(last, previous) + direction)),
  };
}

/** 折行并保留状态高亮 */
function wrapLine(line: string, width: number) {
  const color = line.startsWith('✕ ')
    ? 'red'
    : line.startsWith('! ')
      ? 'yellow'
      : line.startsWith('── ')
        ? ACCENT
        : undefined;
  return wrapAnsi(line, width, { hard: true })
    .split('\n')
    .map(text => ({ text, color }));
}

/** 显示当前页和翻页键 */
function Report({
  lines,
  pages,
  width,
  keys = 'PgUp/PgDn',
}: Readonly<{
  lines: ReturnType<typeof wrapLine>;
  pages: ReturnType<typeof paginate>;
  width: number;
  keys?: string;
}>) {
  return (
    <>
      {lines.slice(pages.start, pages.end).map(({ text, color }, index) => (
        <Text key={index} wrap="truncate-end" {...(color ? { color, bold: true } : {})}>
          {text || ' '}
        </Text>
      ))}
      {pages.shouldShowRange && (
        <PageHint width={width} keys={keys} range={`${pages.start + 1}–${pages.end}/${lines.length}`} />
      )}
    </>
  );
}

/** 显示可见条目范围 */
function PageHint({ width, range, keys = 'PgUp/PgDn' }: Readonly<{ width: number; range: string; keys?: string }>) {
  const hint = `${range}  ${keys} 翻页`;
  return (
    <Text dimColor wrap="truncate-end">
      {keys === '←→' ? hint : fitHint(width, hint + '  Home/End 首尾', hint, range)}
    </Text>
  );
}

/** 渲染页面标题、正文和按键提示 */
function Frame({
  layout,
  title,
  footer,
  homeRows = 0,
  children,
}: Readonly<{
  layout: ReturnType<typeof useLayout>;
  title: string;
  footer: string;
  homeRows?: number;
  children: ReactNode;
}>) {
  const { width, height, gap } = layout;
  const isHome = homeRows > 0;
  // 按菜单剩余行数调整首页标识
  const spare = height - homeRows;
  const framed = isHome && spare >= 2;
  const inset = framed && spare >= 4 ? 1 : 0;
  const canShowLogo = framed && width >= minimumLogoColumns && spare >= 4 + BRAND.logo.length + gap;
  const rule = framed && <Text color={ACCENT}>{'═'.repeat(Math.min(BANNER_WIDTH, width))}</Text>;
  const canShowTitle = canShowLogo || width >= compactTitleColumns;
  const color = title.includes('失败') ? 'red' : title.includes('部分完成') ? 'yellow' : ACCENT;
  return (
    <Box flexDirection="column" width={width} marginLeft={1}>
      {rule}
      <Box flexDirection="column" marginY={inset}>
        {canShowLogo && (
          <Box flexDirection="column" marginBottom={gap}>
            {BRAND.logo.map(line => (
              <Text key={line} color={ACCENT}>
                {line}
              </Text>
            ))}
          </Box>
        )}
        <Text bold={!isHome} wrap="truncate-end">
          {!canShowLogo && <Text color={ACCENT}>{TITLE_PREFIX}</Text>}
          {isHome ? (
            canShowTitle ? (
              <Text bold>
                {BRAND.title}
                {'  '}
                <Text dimColor>{HOME_VERSION}</Text>
              </Text>
            ) : (
              <Text dimColor>{HOME_VERSION}</Text>
            )
          ) : (
            <Text color={color}>{title}</Text>
          )}
        </Text>
      </Box>
      {rule}
      <Box flexDirection="column" marginY={gap}>
        {children}
      </Box>
      <Text dimColor wrap="truncate-end">
        {footer}
      </Text>
    </Box>
  );
}

/** 暂停终端输入 */
async function pauseReading() {
  process.stdin.pause();
  process.stdin.emit('pause');
  await new Promise<void>(resolve => process.nextTick(resolve));
}

/** 规范化终端错误 */
function asError(error: unknown, fallback: string) {
  return error instanceof Error ? error : new Error(fallback);
}
