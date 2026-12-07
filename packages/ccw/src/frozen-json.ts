import { createHash } from 'node:crypto';
import { json, object } from './model.js';
import type { Change, Context } from './model.js';
import { transition } from './transition.js';
import type { EffectWord } from './transition.js';
import type { Work } from './work.js';

/** 字段路径、原值摘要和待写入值，undefined 表示删除 */
interface FrozenJsonField {
  readonly path: readonly string[];
  readonly before: string;
  readonly value: unknown;
}

/**
 * 计算区分 undefined 与 null 的 JSON 摘要
 *
 * @param value - 可序列化配置值，undefined 表示缺失
 * @returns SHA-256 十六进制摘要，保留键顺序
 * @throws TypeError - 循环引用或 bigint 等不可序列化内容；访问器及 toJSON 异常原样传播
 */
export const jsonFingerprint = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify({ value })).digest('hex');

/**
 * 冻结字段并准备原子 JSON 编辑
 *
 * @param options - 文件、冻结字段、预览、效果和可选写前守卫
 * @returns 不公开字段值的延迟编辑步骤
 * @throws 无法克隆目标值或计算摘要时同步抛出
 * @remarks 复制字段路径和值，undefined 表示删除
 * 需要写入时才执行 beforeWrite，守卫拒绝时停止派发
 * 原子编辑回调内再次核对原值
 */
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

/**
 * 核对冻结摘要后原地修改指定 JSON 字段
 *
 * @param document - 原子编辑回调内的可变配置对象
 * @param fields - 字段路径、原值摘要及目标值；undefined 表示删除
 * @param problem - 原值漂移时抛出的问题码
 * @throws Error - 原值漂移、路径经过非对象值或字段路径为空；属性访问或摘要计算异常原样传播
 * @remarks 所有摘要先核对再赋值；文件持久化及原子性由调用方负责
 */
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

/**
 * 沿自有属性路径读取 JSON 字段
 *
 * @param document - 待读取的 JSON 对象
 * @param parts - 字段路径；空路径返回整个对象
 * @returns 字段值；路径缺失时返回 undefined
 * @throws Error - 已存在的中间值不是对象时抛出 invalid-settings
 */
export function jsonField(document: Readonly<Record<string, unknown>>, parts: readonly string[]): unknown {
  let current: unknown = document;
  for (const part of parts) {
    const parent = object(current);
    current = Object.hasOwn(parent, part) ? parent[part] : undefined;
  }
  return current;
}
