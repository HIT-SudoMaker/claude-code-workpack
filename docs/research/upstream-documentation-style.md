# CCW 上游文档结构与写作约定研究

研究日期：2026-11-24（Asia/Shanghai）

## 结论

CCW 当前采用“面向用户的短 README + 接入说明 + 产品合同 + 编码规范”的分层，方向正确。最值得从 CSU 借鉴的不是目录名称或篇幅，而是给每份文档指定唯一问题、用任务式索引导航、将规则、理由、当前实现和验证证据分开维护；最值得从 SSRE2 借鉴的是入口/产物对照、稳定术语和按触发条件加载专项协议。依据分别见 [CSU 文档索引](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/README.md#L1-L34)与 [SSRE2 入口和流程](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md#L28-L56)。

当前最小改进应是以后新增 `docs/README.md` 作为任务索引，并把 README 的仓库内导航改为相对链接。现有三份文档不需要因为上游结构而立即拆得更细。CCW 的 [README](../../README.md)、[接入说明](../integrations.md)、[产品与执行合同](../specs/operation-state-machine.md)和 [TypeScript 编码规范](../standards/typescript-csu.md)已经分别覆盖用户操作、外部接入、产品行为和作者规则；缺少的是总入口及“同一含义只由一处负责”的维护约定。

README 不应按上游平均行数扩写。当前 CCW README 为 94 行、5,602 bytes，已经足以让安装、菜单、危险操作、命令行和本地构建处于首层。CSU README 为 [167 行、6,876 bytes](https://raw.githubusercontent.com/HIT-SudoMaker/code-style-unifier/963bb84e9e9d5015a458ea2016d83de0db2f458e/README.md)，SSRE2 README 为 [256 行、13,404 bytes](https://raw.githubusercontent.com/HIT-SudoMaker/ssre2-skills/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md)；两者较长是因为各自承担了 CSU 模型或 SSRE2 科学合同的产品解释，并不是 CCW 的篇幅目标。

## 研究范围与方法

- 上游“当前版本”按研究当日 GitHub 默认分支解析。CSU 为 `main` 的 [`963bb84e9e9d5015a458ea2016d83de0db2f458e`](https://github.com/HIT-SudoMaker/code-style-unifier/commit/963bb84e9e9d5015a458ea2016d83de0db2f458e)，SSRE2 为 `main` 的 [`17e0388127eaafe23419f5ae14df2b3b26cbbd99`](https://github.com/HIT-SudoMaker/ssre2-skills/commit/17e0388127eaafe23419f5ae14df2b3b26cbbd99)。提交、目录和原始内容只取自 GitHub 仓库、GitHub API 与 `raw.githubusercontent.com`。
- CCW 以研究时的本地工作区为准，包括尚未提交的文档内容；因此 CCW 事实链接到本仓库文件，而不以远端 `main` 代替。[README](../../README.md) · [接入说明](../integrations.md) · [产品与执行合同](../specs/operation-state-machine.md) · [编码规范](../standards/typescript-csu.md)
- README 行数包含空行但不把末尾换行计作额外一行；bytes 为 UTF-8 原始内容大小。词项会混入 Markdown、命令和表格标记，且不利于比较中英文，因此只将行数和 bytes 用作规模背景，不把它们当作质量指标。

## 三个仓库的信息层级

| 仓库 | 第一层 | 第二层 | 专项或证据层 | 观察 |
| --- | --- | --- | --- | --- |
| CCW 当前工作区 | 94 行的用户 README | `integrations.md`、产品合同、TypeScript 规范 | 测试与源码，没有文档总索引 | 分工已出现，导航仍依赖 README 尾部一行链接 |
| CSU | 167 行的产品 README | `docs/README.md` 加使用、规范、设计、技术参考四页 | `verification/`、`tests/`、Agent skill references | 任务索引明确每页只回答一个问题 |
| SSRE2 | 256 行的产品与概念 README | 根 `GLOSSARY.md`、两个薄 `SKILL.md`、共同 Kernel 和模式方法 | `dev/validation/` 及条件式 Federation/Reflexive 说明 | 没有 `docs/`；运行时说明本身就是产品主体 |

CCW 的目录事实来自当前 [README](../../README.md)和 [`docs/`](../)；CSU 的固定提交 [`docs/` 目录](https://github.com/HIT-SudoMaker/code-style-unifier/tree/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs)恰有索引、使用、编码规范、设计和技术参考五个文件；SSRE2 的[递归 tree API](https://api.github.com/repos/HIT-SudoMaker/ssre2-skills/git/trees/e9df28c241fb0b69bf2641842cff66ce1dacd7ab?recursive=1)显示它没有 `docs/`，说明分布在根目录、`.agents/skills` 和 `dev/validation`。

### CSU：按读者任务给文档分配所有权

CSU 根 README 的顺序是定位与问题、reviewer/skill 职责、相邻通道、安装、最小使用、核心模型、证据和边界、兼容与开发；读者可以先完成首次调用，再按需要下钻。[README 定位与职责](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/README.md#L1-L56) · [安装与使用](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/README.md#L58-L98)

`docs/README.md` 不是内容摘要，而是“任务｜文档｜负责回答”的路由表。它明确规定：

- 使用说明拥有输入、命令和结果处理；
- 编码规范拥有必须遵守的规则；
- 设计原理拥有方案理由和取舍；
- 技术参考拥有当前输入、观察、判断、身份和输出的连接；
- 验证材料保留在源码仓库的验证目录，不冒充用户文档或当前候选的验收结果。

这些分工和证据边界均由 [CSU 文档索引](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/README.md#L1-L34)直接声明。编码规范又把 README、规范/设计/技术文档、实验记录、原生接口文档和代码旁注释的职责分别列出，说明“信息放在哪里”本身是一项规则。[CSU 规范 §2.3](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/coding_standards.md#L89-L106)

CSU 的规范、设计和技术参考不是同一内容的三种说法：规范定义权威优先级与规范词，[设计原理](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/design.md#L74-L101)解释为何保持规则与展示、判断与证据之间的边界，[技术参考](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/technical.md#L120-L176)记录终态、摘要绑定和实现位置。设计与实现不能反过来增减规范规则，这是它避免文档漂移的关键。

### SSRE2：根 README 承担产品合同，技能入口保持薄

SSRE2 先用表格列出两个技能的调用时机、产物和只读边界，再解释两条流程为何必须分开；随后定义身份、状态、五个维度、Run Summary、Use Record、Open Items 与条件分支，安装和具体调用从第 160 行附近才开始。[入口与职责](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md#L28-L56) · [身份、状态和输出](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md#L58-L158) · [安装与使用](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md#L160-L211)

两个 `SKILL.md` 只声明入口、目标只读、必读共同语义、必读模式方法和返回结果；共同不变量与状态放在 Kernel，Design 与 Review 的步骤分别放在各自 method，Federation 只在配对工作流触发时读取。[Design 入口](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/.agents/skills/ssre2-design/SKILL.md#L6-L15) · [共同 Kernel](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/.agents/skills/ssre2-design/references/scientific-kernel.md#L1-L52) · [Design method](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/.agents/skills/ssre2-design/references/method.md#L1-L36) · [Review method](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/.agents/skills/ssre2-review/references/method.md#L1-L47)

根 [GLOSSARY](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/GLOSSARY.md#L1-L26)规定标准术语、身份前缀和应避免的近义称呼。验证说明则区分结构检查、安装检查和独立行为证据，并在结尾限制能声称的结论。[验证类型](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/dev/validation/README.md#L1-L27) · [验证边界](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/dev/validation/README.md#L81-L89)

## CCW 当前文档评估

### 已经做对的部分

- README 先给安装，再给菜单、管理对象、移除/清理后果、命令行和本地构建，符合终端应用的首次使用路径；危险的永久清理也在用户层明确提示。[CCW README](../../README.md)
- 接入说明开头明确“记录来源和命令”，并把界面操作和执行流程交回 README 与产品合同；这是清楚的文档边界。[接入说明](../integrations.md)
- 产品合同开头明确拥有操作流程、模块职责和执行边界，并把来源/命令、编码规则交给相邻文档。[产品与执行合同](../specs/operation-state-machine.md)
- 编码规范明确声明自身面向 TypeScript 作者，而且直接写出“README 说明使用和更新，接入说明记录来源与命令，产品合同定义行为”。这已经是单一所有权原则的雏形。[TypeScript 编码规范](../standards/typescript-csu.md#4-接口文档)
- 三份开发文档规模仍可控：接入说明 46 行，产品合同 72 行，编码规范 137 行。此时新增设计原理或技术参考会增加导航成本，尚无须为对齐 CSU 而拆分。

### 主要缺口

1. **研究时缺少文档总入口。** 当时 README 尾部直接列出开发链接，缺少按任务选择文档的说明。改版后的开发入口链接到任务索引。[CCW README 的开发资料](../../README.md#开发与文档) · [CSU 的任务式索引](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/README.md#L1-L19)
2. **根 README 的仓库内链接绑定远端 `main`。** 本地分支、旧版本、fork 和未提交工作区打开这些链接时会离开当前内容；CCW 各 docs 之间已经使用相对链接，上游 CSU 和 SSRE2 的仓库内导航也使用相对路径。[CCW README](../../README.md) · [CSU README 内部链接](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/README.md#L20-L56) · [SSRE2 README 内部链接](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md#L146-L158)
3. **同一事实的摘要与权威版本尚未正式标记。** Skills 更新、插件状态、本地移除等内容会同时出现在 README、接入说明和产品合同。用户摘要可以重复，但应由总索引声明哪一页是规则所有者；否则后续变更容易只更新其中一处。[README 管理内容](../../README.md#管理内容) · [接入说明的 Skills](../integrations.md#skills) · [产品合同的数据与凭据](../specs/operation-state-machine.md#数据与凭据)
4. **产品合同同时含产品不变量和当前模块清单。** 目前 72 行时这很实用；如果模块表、输入形状或实现位置继续增长，应再评估是否把“为什么”与“当前实现位置”拆为设计/技术参考，而不是现在预先照搬 CSU。[CCW 产品合同](../specs/operation-state-machine.md)与 [CSU 设计/技术分工](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/README.md#L5-L14)
5. **术语靠上下文维持。** `安装`、`更新`、`移除`、`停用`、`解除接入`和`清理`已有不同后果；若后续仍频繁混用，可建立很短的术语表或在 docs 索引中定义，而不必复制 SSRE2 的身份系统。[CCW README 的移除与清理](../../README.md#移除与数据清理)可与 [SSRE2 术语控制](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/GLOSSARY.md#L1-L26)对照。

## 建议的文档分工

| 文档 | 主要读者 | 唯一负责 | 不负责 |
| --- | --- | --- | --- |
| `README.md` | 首次使用者、日常用户 | 产品一句话定位、安装、首个操作、常用菜单/命令、必要安全提示、开发入口 | 完整状态机、每个外部命令、模块实现清单、编码规则 |
| `docs/README.md`（建议新增） | 不确定该读哪页的人 | “任务｜文档｜负责回答”、术语入口、维护约定、证据资料入口 | 重写各页内容 |
| `docs/integrations.md` | 接入维护者 | 上游身份与来源、版本解析、实际命令、配置键、第三方边界、单项接入差异 | 跨接入通用的计划/执行/取消规则 |
| `docs/specs/operation-state-machine.md` | 产品和核心实现维护者 | 用户可观察行为、核心接口、计划生命周期、写入边界、取消/部分完成/失败语义、数据与凭据不变量 | 上游安装命令的逐项细节、代码风格 |
| `docs/standards/typescript-csu.md` | TypeScript 作者和审查者 | 命名、注释、TSDoc、类型、依赖、作者核验及规则优先级 | 产品功能定义、外部来源事实 |
| 未来的设计或技术参考 | 需要改架构或定位实现的人 | 只有当“为什么”和“当前怎么实现”已让产品合同明显难读时再分拆 | 不得新增或改变产品合同 |

这套分工直接采用 CSU “规范定规则、设计讲取舍、技术参考讲当前实现、使用文档持有命令”的所有权原则，但保留 CCW 独有的接入说明，因为 CCW 同时编排 npm、Claude 插件、Skills、本地文件和外部工具；这是从 [CSU 文档索引](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/README.md#L1-L19)与当前 [CCW 接入说明](../integrations.md)作出的项目内推导。

建议的目标导航如下；它是后续方案，不表示本研究已新增这些文件：

```text
README.md
└── docs/README.md                 # 按任务路由
    ├── integrations.md            # 外部来源与命令
    ├── specs/
    │   └── operation-state-machine.md  # 产品与执行合同
    ├── standards/
    │   └── typescript-csu.md      # 作者规则
    ├── glossary.md                # 仅在术语歧义值得独立维护时新增
    └── research/                  # 研究记录，不冒充用户合同
```

## README 篇幅和导航约定

### 篇幅

不建议设置机械行数上限。应使用内容准入规则：只有影响安装、首次成功、日常操作、必要安全告知或开发入口的内容留在 README；来源命令进入接入说明，跨模块行为进入产品合同，作者要求进入编码规范。这个规则与 [CSU 对信息位置的规定](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/coding_standards.md#L100-L106)一致，也能让 CCW 继续保持当前 94 行左右的可扫描性。

SSRE2 不宜作为 CCW 篇幅模板。它的 README 在安装之前先定义大量身份、状态和运行记录，是因为两个技能共享同一科学合同；CCW 是常规终端应用，应保留当前“安装与启动”靠前的顺序。[SSRE2 README L58–182](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md#L58-L182) · [CCW README](../../README.md#安装与启动)

### 导航

- 仓库内链接使用相对路径，使分支、tag、fork 和本地预览停留在同一版本；研究证据或明确引用某版上游规则时才使用固定提交链接。上游两个 README 的仓库内导航均以相对路径为主。[CSU README](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/README.md#L20-L56) · [SSRE2 README](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md#L146-L158)
- 每页开头用一至两句声明“本文负责什么”，再链接相邻页面；CCW 的接入说明和产品合同已经这样写，应推广到 docs 索引和后续文档。[接入说明](../integrations.md) · [产品合同](../specs/operation-state-machine.md) · [CSU 表达与维护约定](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/README.md#L14-L19)
- 以读者任务命名链接，不只列文件名。例如“接入或升级外部工具”“核对产品执行语义”“编写或审查 TypeScript”。依据是 [CSU 任务式索引](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/README.md#L3-L12)。
- 把验证命令、测试范围和证据边界链接到实际记录，不把“有测试”写成产品行为已经被完整证明。CSU 与 SSRE2 都单独维护验证入口并限制其结论。[CSU 验证资料入口](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/README.md#L21-L34) · [SSRE2 验证边界](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/dev/validation/README.md#L81-L89)

## 可借鉴与不应照搬

| 上游做法 | CCW 决策 | 依据 |
| --- | --- | --- |
| CSU 的“任务｜文档｜负责回答”索引 | **直接借鉴**，以后新增 `docs/README.md` | [CSU docs 索引](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/README.md#L1-L19) |
| 同一含义由一份文档拥有，其他位置链接或只给用户摘要 | **直接借鉴**，用于约束 README、接入说明和产品合同的重复 | [CSU 表达与维护](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/README.md#L14-L19) |
| SSRE2 的“入口｜何时使用｜产物｜边界”表 | **按需借鉴**，可用于 CCW 菜单或核心接口，而不是复制科学字段 | [SSRE2 入口表](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md#L28-L36) |
| SSRE2 的共同合同 + 模式方法 + 条件式 Federation | **借鉴分层思想**，将通用执行合同与单项接入细节分开，专项协议只在真实触发时新增 | [Kernel 与条件分支](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md#L146-L158) |
| 固定术语并列出易混近义词 | **轻量借鉴**，只覆盖 `移除/停用/解除/清理` 等实际歧义 | [SSRE2 Language](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/GLOSSARY.md#L1-L26) |
| CSU 的完整四语言规范和 Authority/Seal/Terminal 术语 | **不照搬**；CCW 只保留已适配 TypeScript 和产品实际的规则 | [CSU 规范适用范围](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/coding_standards.md#L10-L54) · [CCW TypeScript 规范](../standards/typescript-csu.md) |
| SSRE2 的大写身份系统、五维审计和详细运行记录 | **不照搬**；它们服务于可证伪科学判断，不是通用 CLI 文档要求 | [SSRE2 身份与维度](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md#L58-L89) |
| SSRE2 为两个技能分别安装而镜像共同参考文件 | **不照搬**；CCW 文档随一个包和仓库交付，应保持单一副本 | [镜像一致性检查](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/dev/check.mjs#L215-L254) |
| SSRE2 把安装放在概念合同之后 | **不照搬**；CCW 首要读者需要先安装并启动 | [SSRE2 安装位置](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md#L160-L182) · [CCW 安装位置](../../README.md#安装与启动) |
| CSU 根 README 英文、docs 中文，SSRE2 运行时英文 | **不照搬语言组合**；CCW 应按自身读者保持当前中文一致性 | [CSU README](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/README.md) · [CSU docs 索引](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/README.md) · [SSRE2 README](https://github.com/HIT-SudoMaker/ssre2-skills/blob/17e0388127eaafe23419f5ae14df2b3b26cbbd99/README.md) |

## 建议的实施顺序

1. 新增 `docs/README.md`，只做任务路由、文档所有权和维护约定，不复制现有内容。依据为 [CSU 的短索引](https://github.com/HIT-SudoMaker/code-style-unifier/blob/963bb84e9e9d5015a458ea2016d83de0db2f458e/docs/README.md#L1-L19)。
2. 将根 README 的三个开发资料链接改为相对链接，并把 docs 索引作为总入口；保留当前直接链接也可以，但要给出读者任务。
3. 为 README、接入说明和产品合同中重复的 Skills、插件、本地移除事实逐项指定权威页；README 只保留用户必须知道的摘要。
4. 仅在术语已产生实际歧义时增加短 glossary；仅在产品合同因理由与实现细节膨胀时再拆设计或技术参考。
5. 文档变更评审时检查相对链接、单一所有权和证据边界；不要用 README 行数、通过测试或上游目录相似度代替内容审查。

以上顺序是对上游一手材料和 CCW 当前文档的推导，不表示上游对 CCW 的强制要求。
