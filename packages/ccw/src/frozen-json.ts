import { createHash } from 'node:crypto';
import { json, object } from './model.js';
import type { Change, Context } from './model.js';
import { transition } from './transition.js';
import type { EffectWord } from './transition.js';
import type { Work } from './work.js';

/** JSON 字段变更 */
interface FrozenJsonField {
  readonly path: readonly string[];
  readonly before: string;
  readonly value: unknown;
}

/** 计算区分 undefined 与 null 的 JSON 摘要 */
export const jsonFingerprint = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify({ value })).digest('hex');

/** 准备原子 JSON 编辑 */
export function frozenJsonWork(
  ctx: Context,
  options: {
    readonly file: string;
    readonly fields: readonly FrozenJsonField[];
    readonly changes: readonly Change[];
    readonly effect: EffectWord;
    readonly beforeWrite?: () => Promise<void>;
  },
): Work {
  const { file, changes, effect, beforeWrite } = options;
  const fields = options.fields.map(field => {
    const value: unknown = structuredClone(field.value);
    return { path: [...field.path], before: field.before, after: jsonFingerprint(value), value };
  });
  const matchesTarget = (current: readonly string[]) => fields.every((field, index) => current[index] === field.after);
  return transition({
    changes,
    observe: async () => {
      const document = await json(ctx.machine, file);
      return fields.map(field => jsonFingerprint(jsonField(document, field.path)));
    },
    satisfied: matchesTarget,
    intact: current => fields.every((field, index) => current[index] === field.before),
    done: matchesTarget,
    codes: { drift: 'target-changed', unconfirmed: 'target-changed' },
    effects: { done: effect, kept: effect },
    ...(beforeWrite ? { preflight: beforeWrite } : {}),
    write: () => ctx.effects.editJson(file, document => applyFrozenJson(document, fields)),
  });
}

/** 核对摘要并更新 JSON 字段 */
export function applyFrozenJson(
  document: Record<string, unknown>,
  fields: readonly FrozenJsonField[],
  problem = 'target-changed',
) {
  for (const field of fields)
    if (jsonFingerprint(jsonField(document, field.path)) !== field.before) throw new Error(problem);
  for (const field of fields) {
    let parent = document;
    for (const part of field.path.slice(0, -1)) {
      const child = object(Object.hasOwn(parent, part) ? parent[part] : undefined);
      Object.defineProperty(parent, part, { value: child, writable: true, enumerable: true, configurable: true });
      parent = child;
    }
    const key = field.path.at(-1);
    if (key === undefined) throw new Error('operation-record-invalid');
    if (field.value === undefined) delete parent[key];
    else
      Object.defineProperty(parent, key, { value: field.value, writable: true, enumerable: true, configurable: true });
  }
}

/** 按自有属性路径读取 JSON 字段 */
export function jsonField(document: Readonly<Record<string, unknown>>, parts: readonly string[]): unknown {
  let current: unknown = document;
  for (const part of parts) {
    const parent = object(current);
    current = Object.hasOwn(parent, part) ? parent[part] : undefined;
  }
  return current;
}
