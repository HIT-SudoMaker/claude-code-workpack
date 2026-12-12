# CCW TypeScript 编码规范

[文档索引](../README.md) · [接口文档](#4-接口文档) · [作者核验](#7-作者核验)

本规范将[上游 CSU](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/coding_standards.md) 的约定用于 TypeScript。JavaScript 脚本和测试沿用命名与表达规则。

## 1. 规则依据

按优先级采用用户明确要求、[执行规则](../specs/operation-state-machine.md)与公开接口、本规范、当前实现、工具默认值。

## 2. 源码结构与注释

### 2.1 注释布局

注释独占一行，紧贴代码上方。工具指令沿用原语法。公开接口使用 [TSDoc](#4-接口文档)。

### 2.2 表达方式

- 注释、docstring 和 TSDoc 用“行为＋对象”，如“核验技能来源”。类型和字段用名词短语。
- 一行一件事。省略理由、历史和代码已说明的细节。删除重复或失效的注释。
- 句末不加句号。保留路径、版本和标识符中的点号。按需用括号。Markdown 正文正常使用标点。

## 3. 语义命名

### 3.1 名称形式

| 对象 | 形式 | 示例 |
| --- | --- | --- |
| 变量、参数、函数、方法、内部属性 | `camelCase` | `planId`、`readSettings` |
| 类型、接口、类、枚举、React 组件 | `PascalCase` | `ReadMachine`、`RunScreen` |
| React Hook | `useCamelCase` | `useSelection` |
| 固定策略和配置常量 | `UPPER_SNAKE_CASE` | `READ_COMMAND_TIMEOUT_MS` |
| 源文件、测试文件、错误码、事件码 | `kebab-case` | `read-machine.ts`、`full-flow.test.mjs`、`target-changed` |

局部计算结果用小驼峰。内部标识符不用 `snake_case`，接口不加 `I` 前缀，私有成员不加前后下划线。

### 3.2 名称含义

- 同一概念同名。函数用“行为＋对象”，如 `verifyInstallation`。
- 布尔值按含义加前缀。状态用 `is`，持有用 `has`，能力用 `can`，策略用 `should`，需求用 `needs`。
- 区间端点用 `lower`、`upper`，实测或计算极值用 `minimum`、`maximum`。
- 写全含义不明的缩写，如 `workspace`、`scenario`、`testContext`。可保留泛型 `T`、索引 `i`。
- 内部名称不用 `legacy`、`new`、`V1`、`V2` 区分新旧。保留真实版本号。

### 3.3 单位与外部名称

名称标明单位或编码，如 `sizeBytes`、`textUtf8`。校验数值范围并转换单位。

| 时间量 | 含义 |
| --- | --- |
| `deadlineMs` | 基于 `performance.now()` 的截止时间 |
| `timeoutMs` | 可等待的时长 |
| `remainingMs` | 截止时间减去同一时钟的当前值 |

保留协议字段、环境变量和第三方文件名的原拼写，如 `tag_name`、`enabledPlugins`、`CLAUDE_CONFIG_DIR`。内部映射后，写回时恢复原名。

## 4. 接口文档

公开或跨模块声明使用单行 TSDoc。内部函数名称和类型已说明职责时可省略注释。

```ts
/** 解析毫秒时限 */
export function parseTimeoutMs(value: string): number {
  const timeoutMs = Number(value);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('invalid-timeout');
  return timeoutMs;
}
```

## 5. 类型与依赖

- 启用 `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes` 和未使用声明检查。
- 用 `unknown` 接收外部数据，校验所需字段。用可辨识联合表达互斥状态，区分缺失、`undefined` 和 `null`。
- 只读输入用 `readonly`。优先用类型收窄、`satisfies` 和 `as const`。不得用 `any`、非空断言或双重断言绕过校验。
- 使用 ESM 和 NodeNext。本地导入带 `.js` 后缀，纯类型用 `import type`。直接从所属模块导入，保留初始化顺序和副作用。
- 复用现有依赖。按需引入参数、泛型、导出和公共抽象。合并代码前核对职责与前置条件。

## 6. 行为与测试

### 6.1 执行合同

风格调整保持行为不变。通过 `machine.ts` 访问文件和进程。检查和准备阶段只读受管目标。保留路径、版本、来源、字段核验及凭据保护。

同一作用域共用期限，派发前计算剩余时限。取消后核验已发生的效果。按接口约定保留失败原因和回退码。

### 6.2 行为对照

复用夹具的准备和清理步骤。每项测试写清场景、操作和断言。独立指定预期值，用测试名区分失败组合。

| 测试 | 核对内容 |
| --- | --- |
| 模块 | 用代表输入验证约束、返回值和失败方式 |
| 完整流程 | 核对组合状态、效果归属与跨项隔离 |
| 回执与结果 | 固定回执改变目标状态，再固定状态改变回执 |
| 核验失败 | 固定派发与目标状态，对比取证失败、核验超时和明确失败回执 |
| 取消与到期 | 暂停读取，在释放前断言已收到取消。另用真实计时验证到期 |

## 7. 作者核验

1. 运行[完整检查及适用的运行包测试](../development.md#常用命令)。核对 [TypeScript](../../packages/ccw/tsconfig.json)、[ESLint](../../eslint.config.mjs) 和 [Prettier](../../.prettierrc.json) 结果。
2. 复查命名、注释和接口。用[回归测试](../development.md#按改动选择测试)核对取消、来源与文件保护。单独[验证文档](../development.md#验证文档)。
3. 分列自动检查、人工审查和未覆盖范围。本地检查通过不能标记上游 CSU `Clean`。
