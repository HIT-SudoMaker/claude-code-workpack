# CCW README 与文档架构设计

- 状态 `IMPLEMENTED`
- 模式 `DESIGN`
- 目标为设计时 `work/settle-transition` 工作区中的 README、文档与执行内核

本方案已落实到 README 与 `docs/`。本页保存设计过程，当前行为与维护规则见[文档索引](../README.md)。

## 1. Run Summary

| 字段 | 结果 |
| --- | --- |
| Run result | `DELIVERED` |
| Design readiness | `READY` |
| Requested assurance | 未指定 |
| Actual assurance | `BOUNDED`：固定工作区内容、固定上游提交、一轮独立架构扫描 |
| Scope digest | `sha256:10fca5f0b32bf69cbf3e74c40f07824b5bbcce6b51bbcff17ed653dd4d75a141` |
| Design artifact | `SSRE2-DESIGN.md` |
| Research artifact | `docs/research/upstream-documentation-style.md` |
| Architecture report | 本地归档 `architecture-review-20261124-161031.html` |
| Implementation effect | 无；README、现有 docs、源码和测试均未因本设计修改 |

设计已具备实施所需的文档树、事实所有权、README 提纲、架构表达、迁移顺序和验收计划。没有阻断实施的 owner Decision。

## 2. Design Frame

### 2.1 请求与成功条件

本设计回答一个问题：如何参考 CSU 和 SSRE2 的文档风格，为 CCW 建立简洁、可靠且不随实现文件频繁漂移的 README 与文档架构。

成功条件：

1. 新用户先看到定位、安装、第一条操作路径和必要风险。
2. 每类长期事实只有一个权威文档，其他页面只给摘要与链接。
3. 架构说明解释稳定的 Module、Interface 和 Seam，不罗列会频繁变化的文件。
4. 分支、tag、fork 和本地工作区中的仓库内链接保持在同一内容版本。
5. 文档重构不改变运行时、TUI、安装语义或测试断言。

### 2.2 实际目标

设计观察了以下当前工作区文件，包括未提交内容：

- `README.md`
- `docs/integrations.md`
- `docs/specs/operation-state-machine.md`
- `docs/standards/typescript-csu.md`
- `packages/ccw/src/{ccw,model,planning,machine,read-machine,effect-machine,work,transition,settle}.ts`

Scope digest 由上述文件各自的 SHA-256 清单再次取 SHA-256 得到。它用于标识本次 Design Frame，不是发布包签名。

### 2.3 权威与参考

优先级从高到低：

1. 用户本次请求和此前确认的“简洁清爽”方向。
2. 当前工作区的产品行为、源码 Interface 和测试。
3. 当前仓库的 TypeScript CSU 规范。
4. 固定提交的一手上游材料：CSU `963bb84e9e9d5015a458ea2016d83de0db2f458e`，SSRE2 `17e0388127eaafe23419f5ae14df2b3b26cbbd99`。
5. 本次独立架构扫描与研究推导。

详细来源和固定链接见[上游文档结构研究](upstream-documentation-style.md)。

### 2.4 排除项

- 不在本设计中重写 README 或现有 docs 正文。
- 不改变 TUI、核心 Interface、Skills、Plugins、MCP 或清理行为。
- 不把 SSRE2 的科学身份系统、五维术语或镜像参考树复制到 CCW。
- 不为了目录对称预先创建独立设计文档、技术参考、GLOSSARY 或 ADR。
- 不以 README 行数、测试通过数或与上游目录相似度作为质量结论。

## 3. 从两个上游继承什么

### 3.1 直接继承

- CSU 的任务式文档索引：读者按“我要做什么”找到唯一负责的页面。
- CSU 的单一事实所有权：规范、理由、当前实现、验证材料分开维护。
- SSRE2 的小入口表：用很小的 Interface 说明入口、用途、结果和边界。
- 两个项目共同采用的相对仓库链接、清晰责任段和显式限制。
- SSRE2 的术语纪律，但只覆盖 CCW 已经存在的动作差异。

### 3.2 明确不继承

- 不把 README 扩写到 CSU 或 SSRE2 的篇幅。
- 不把安装放到长篇概念说明之后。
- 不建立 SSRE2 式 CLM/COR/EVD 用户术语；这些标识只用于本设计的可追踪性。
- 不复制多份共同参考文件；CCW 是一个仓库和一个交付树。
- 不照搬 CSU 的四语言 Authority、Seal 或 Terminal 模型。

## 4. 目标文档树

第一阶段目标保持六个面向维护者的入口，不继续拆分：

```text
README.md                              # 用户入口
docs/
├── README.md                          # 任务式文档路由与维护规则（新增）
├── development.md                     # 本地构建、检查、打包与平台验证（新增）
├── integrations.md                    # 外部来源、命令与单项接入差异
├── specs/
│   └── operation-state-machine.md     # 产品行为与稳定执行架构
├── standards/
│   └── typescript-csu.md              # TypeScript 作者规则
└── research/
    └── upstream-documentation-style.md # 研究记录，不是产品合同
```

`docs/design.md`、`GLOSSARY.md` 和 `docs/adr/` 暂不创建。只有现有权威页不能继续保持单一职责时才拆分。

## 5. 文档 Interface 与事实所有权

| 文档 Interface | 主要读者 | 唯一拥有 | 不拥有 |
| --- | --- | --- | --- |
| `README.md` | 首次和日常用户 | 产品定位、安装、首条路径、常用入口、必要风险、文档入口 | 完整状态机、外部命令细节、文件清单、编码规则 |
| `docs/README.md` | 不确定该读哪页的人 | 任务路由、事实所有权、术语入口、维护规则 | 重写其他文档的内容 |
| `docs/development.md` | 开发和发布维护者 | 构建、检查、源码运行、打包、运行时测试、平台验证边界 | 产品行为定义、编码规范全文 |
| `docs/integrations.md` | 接入维护者 | 上游身份、版本解析、实际命令、配置键、第三方边界、单项 Adapter 差异 | 跨接入通用的计划、取消和结算规则 |
| `operation-state-machine.md` | 产品与核心维护者 | 可观察行为、核心 Interface、计划生命周期、能力 Seam、状态和安全不变量 | 外部命令逐项细节、源代码样式 |
| `typescript-csu.md` | TypeScript 作者和审查者 | 命名、注释、TSDoc、类型、依赖与作者核验 | 产品功能和外部来源事实 |
| `docs/research/*` | 设计和审查人员 | 带来源的研究输入与推导 | 当前产品保证或规范要求 |

维护规则：一个页面可以给另一个权威事实写一句面向其读者的摘要，但必须链接权威页，不得复制完整条件、命令或状态分支。

## 6. README 设计

### 6.1 开头示例

```markdown
# CCW

**先预览，再执行；集中管理 Claude Code 及其常用接入。**

CCW 在安装、更新、解除接入或清理数据前展示确切变更，确认后执行，并根据实际结果核验完成状态。
```

H1 不包含 `0.5.2`。发布版本由 npm 元数据和 `ccw --version` 拥有，避免每次发布同时维护标题。

### 6.2 章节顺序

1. `安装与启动`：Node 版本、全局安装、`ccw`。
2. `CCW 如何工作`：一条五阶段流程和取消语义。
3. `管理内容`：按用户对象列 Claude、Plugins、Skills、额外工具。
4. `使用菜单`：菜单职责和键盘操作。
5. `解除接入与清理数据`：可恢复的 detach 与不可恢复的 clean 分开。
6. `命令行`：六个稳定命令。
7. `信任边界`：不回滚已发生效果；插件就绪不等于服务连接；平台验证范围。
8. `开发与文档`：链接 `docs/README.md` 和 `docs/development.md`。
9. `License`。

建议流程图：

```text
检查当前状态 → 准备变更 → 用户确认 → 执行一次 → 根据实际状态核验
                               Ctrl+C 只停止后续写入，不回滚已发生效果
```

### 6.3 内容准入

只有影响安装、首次成功、日常操作、必要安全告知或下钻入口的内容留在 README。

- Skills CLI 版本解析、参数和来源提交进入 `integrations.md`。
- `done/partial/failed/skipped/cancelled` 的完整条件进入产品合同。
- `npm ci`、`npm run check`、打包和运行时验证进入 `development.md`。
- 领域文件名和内部 helper 不进入 README。

这会缩短 README 的维护 Interface，但不要求机械行数上限。

## 7. docs/README.md 设计

索引只做路由，不做摘要仓库。建议结构：

```markdown
# CCW 文档

按你要完成的任务选择文档。同一事实只由一页负责；其他页面只给摘要并链接这里列出的权威页。

| 任务 | 文档 | 负责回答 |
| --- | --- | --- |
| 使用 CCW | ../README.md | 安装、菜单、风险和常用命令 |
| 接入或升级外部工具 | integrations.md | 来源、命令、版本与第三方边界 |
| 修改产品执行语义 | specs/operation-state-machine.md | 计划、执行、核验、取消和状态 |
| 构建和验证源码 | development.md | 构建、检查、打包与平台测试 |
| 编写或审查 TypeScript | standards/typescript-csu.md | 代码与接口文档规则 |
| 查看设计依据 | research/ | 带来源研究；不构成产品合同 |
```

同页增加短术语区，先只定义：

- `卸载 uninstall`：移除受管程序。
- `解除接入 detach`：取消 Claude 对内容或注册的使用，尽量保留可恢复材料。
- `清理 clean`：永久删除所选数据类别。
- `计划 Plan`：用户确认前冻结的公开预览与内部执行项。
- `效果 Effect`：已经观察到的具体变化。
- `核验 Verification`：执行后再次读取事实，不以退出码单独证明完成。

当术语需要独立示例、反例或跨文档大量链接时，再迁移到 `GLOSSARY.md`。

## 8. 产品合同中的执行架构脊柱

当前“模块职责”表按文件列举，删除后几乎不会丢失独有架构知识；它是浅 Interface。应改写为以下稳定结构：

```text
Terminal Adapter
└── Ccw Interface: inspect / plan / apply
    ├── Planner Module
    │   └── Domain Adapters: inspect / prepare
    │       └── Prepared / Work
    │           ├── transition / confirmation
    │           └── read/effect Machine capability Seam
    └── settle Module
        └── public ItemResult / RunResult
```

### 8.1 Module 职责

| Module / Seam | 稳定职责 | 不应泄漏的细节 |
| --- | --- | --- |
| `Ccw` Interface | 检查、准备一次性计划、消费计划并结算 | 单项接入命令 |
| Planner Module | 验证请求、冻结输入、组织 Domain Adapter、保留公开计划与内部 Work 的对应 | TUI 选择状态 |
| Domain Interface | 把某类对象转换为状态与 Prepared Work | 跨域调度和最终状态推导 |
| Work Interface | 表达预览、检查、至多一次写入和复核 | 用户展示文案 |
| `transition` Module | 独占冻结目标单次转换的派发守卫、回执、漂移、证明和效果归属 | 具体文件或命令形态 |
| Machine capability Seam | 将只读能力与效果能力分开；核验作用域拒绝写入 | 产品状态文案 |
| `settle` Module | 从事实统一推导 item/run 结果 | Domain 的安装细节 |
| Terminal Adapter | 把核心状态投影为 TUI，不自行推断完成状态 | 执行内核状态机 |

领域列表不再充当架构。产品合同只需链接 `planning.ts` 中的注册表或列举用户对象；增加一个 Domain Adapter 不应迫使执行架构章节改写。

### 8.2 Deletion test

- 删除当前“文件名 → 职责”表，核心架构复杂度不会重现，说明它不够深。
- 删除上述架构脊柱，维护者必须跨 `ccw/planning/model/machine/read/effect/work/transition/settle` 重建执行模型，复杂度会散回源码。
- 因此架构脊柱具有更高 Depth、Leverage 和 Locality。

## 9. 写作与链接规则

1. 中文保持为 CCW 的主要文档语言；代码标识保留英文原名。
2. 每页开头一至两句声明“本文负责什么”，并链接相邻权威页。
3. 仓库内导航使用相对链接；固定提交 URL 只用于研究证据或明确的版本事实。
4. 标题描述任务或结论，不使用模糊的“其他”“更多”。
5. 表格用于责任、入口和状态的精确映射；流程只画真实时序。
6. 用户页先写可观察结果，再写内部名词。
7. 规范词只出现在拥有该规则的页面；研究页使用“观察、推导、建议”。
8. 测试范围与测试能证明的结论分开写，避免“全绿”等同于所有平台均已验证。

## 10. Trace Map

### 10.1 Claims

| Identity | Claim | State | Closing evidence |
| --- | --- | --- | --- |
| `CLM-DOC-001` | README 让首次用户在架构细节之前看到安装、启动和第一条路径 | `PROPOSED` | `EVD-DOC-001` |
| `CLM-DOC-002` | 每类长期事实有且只有一个权威文档 | `PROPOSED` | `EVD-DOC-002` |
| `CLM-DOC-003` | 执行架构章节与当前稳定 Interface/Seam 对应，而不依赖领域文件清单 | `PROPOSED` | `EVD-DOC-003` |
| `CLM-DOC-004` | 仓库内相对链接在分支、tag、fork 和本地阅读中保持版本上下文 | `PROPOSED` | `EVD-DOC-004` |
| `CLM-DOC-005` | 本次文档实施不会改变源码、TUI 或运行时行为 | `PROPOSED` | `EVD-DOC-005` |
| `CLM-DOC-006` | README 不再由硬编码发布版本或包文件名产生发布漂移 | `PROPOSED` | `EVD-DOC-006` |

### 10.2 Correspondences

| Identity | Correspondence | Evidence |
| --- | --- | --- |
| `COR-DOC-001` | README 的用户入口 ↔ TUI 菜单和 CLI 公开入口 | `EVD-DOC-001` |
| `COR-DOC-002` | 产品合同的执行骨架 ↔ `Ccw`、`Domain`、`Work`、Machine、`transition`、`settle` | `EVD-DOC-003` |
| `COR-DOC-003` | 接入说明的来源/命令 ↔ 各 Domain Adapter 和 catalog | `EVD-DOC-002` |
| `COR-DOC-004` | 开发说明的验证声明 ↔ package scripts 和实际测试范围 | `EVD-DOC-007` |

### 10.3 Evidence plan

| Identity | 能挑战什么 | 方法与区分结果 | 通过条件 |
| --- | --- | --- | --- |
| `EVD-DOC-001` | README 是否真能支持首次成功 | 从空白上下文执行“确认前置条件 → 安装 → 启动 → 找到更新和退出”；记录必须回读其他文档的步骤 | 首次路径只依赖 README，危险操作有明确后果 |
| `EVD-DOC-002` | 单一所有权是否只是口号 | 对 Skills、Plugins、本地接入、取消、状态、构建命令做事实清单；标注 owner 和所有重复位置 | 每项恰有一个 owner；重复位置是摘要加链接 |
| `EVD-DOC-003` | 架构图是否与实现漂移 | 从公开 Interface 和注册表反向核对每条边，并与架构合同测试交叉检查 | 每个节点有源码依据；没有文档虚构的调用边 |
| `EVD-DOC-004` | 相对链接是否可导航 | 在工作区运行 Markdown link checker，并在非 `main` 分支检查所有仓库内目标 | 无断链；仓库内目标不强制跳到远端 `main` |
| `EVD-DOC-005` | 文档重构是否夹带运行时变化 | 检查实施 diff 的路径集合，再运行 `npm run check` 和 runtime tests | 目标 diff 仅含文档；既有检查通过 |
| `EVD-DOC-006` | 发布版本是否仍散落 | 搜索 H1、归档文件名和本地安装示例中的精确版本 | README 标题和打包路径不依赖当前版本号 |
| `EVD-DOC-007` | 开发页是否夸大证据 | 对照 `package.json` scripts、ConPTY 测试和平台模拟说明 | 每条验证声明指向真实命令，并写明平台限制 |

所有 `CLM` 和 `COR` 均落到能使其失败的 `EVD`，Trace closure 完成。

## 11. Five Projections

### SON — faithful correspondence

- 用户操作、文档入口和代码 Interface 分层对应，不把实现文件直接冒充产品模型。
- README 摘要与权威合同显式非对称：摘要服务用户，合同拥有完整条件。
- `COR-DOC-001..004` 定义了实现时必须保持的对应关系。

### SIM — deep Modules

- README 是小的用户 Interface，隐藏外部命令与执行状态机。
- `docs/README.md` 只路由，不成为第二份事实表。
- 产品合同用七个稳定 Module/Seam 取代不断增长的文件清单。
- 独立架构扫描的 deletion test 支持该深化方向。

### REL — explicit contracts

- 每页有唯一职责和不负责项。
- 解除接入、卸载和清理的失败后果不混用。
- 取消、不回滚、核验和平台验证边界仍由权威页明确表达。
- 文档实施被限制为 doc-only diff，不得借机改变产品行为。

### EVI — challenging evidence

- 证据计划包含新用户走查、事实 owner 清单、源码反向核对、断链检查、diff 路径检查和发布漂移搜索。
- 测试通过只支持相应实现检查，不自动证明文档可理解或多平台行为。
- 上游风格结论绑定固定提交，不依赖研究日之后的远端漂移。

### EVO — bounded evolution

真实变化轴与传播范围：

| 变化轴 | 只需更新 | 不应更新 |
| --- | --- | --- |
| 新增用户管理对象 | README 对象摘要、integrations、Domain 注册 | 执行架构脊柱 |
| 外部 CLI 参数或来源 | integrations | 产品合同和 README 流程 |
| 取消或结果语义变化 | 产品合同、对应测试、README 必要风险摘要 | integrations 来源表 |
| 构建或发布命令变化 | development | README 用户安装步骤以外内容 |
| 新增稳定执行 Module | 产品合同架构章节 | 无关接入说明 |
| 术语解释变复杂 | 从 docs 索引拆出 glossary | README 主路径 |

该传播表把变化限制在真实轴上，避免每次功能变更同时修改所有文档。

## 12. 实施顺序

### Phase 1 — 建立路由和所有权

1. 新增 `docs/README.md`。
2. 新增 `docs/development.md`，迁移本地构建、打包和验证细节。
3. 将 README 的开发资料改为相对链接，并以 docs 索引作为总入口。

### Phase 2 — 重写 README

1. H1 去版本号。
2. 增加一句价值承诺和五阶段流程。
3. 合并重复的 Plugins/Skills 技术细节，只保留用户需要的结果。
4. 明确 detach 与永久 clean 的差异。
5. 加入信任边界，删除远端 `main` 的仓库内链接。

### Phase 3 — 深化产品合同

1. 用稳定执行架构脊柱替换文件职责清单。
2. 保留用户可观察状态与不变量。
3. 接入细节改为链接 `integrations.md`，不在合同中复制命令。

### Phase 4 — 证据与收尾

1. 执行 `EVD-DOC-001..007`。
2. 运行 Markdown link checker、`git diff --check`、`npm run check` 和 runtime tests。
3. 对照 docs 索引逐项确认事实 owner。
4. 仅当术语或决策说明已经超出索引/合同职责时，创建后续 glossary 或 ADR。

## 13. Open Items

| Identity | Kind | Affects | Delivery blocking | Implementation blocking | Cheapest closing path |
| --- | --- | --- | --- | --- | --- |
| `UNK-DOC-001` | Evolution trigger | 是否拆出 `GLOSSARY.md` | no | no | 先在 docs 索引维护短术语；出现需要独立示例或大量交叉链接时由维护者拆分 |
| `UNK-DOC-002` | Evolution trigger | 是否建立 ADR | no | no | 第一次需要解释“为何不采用另一架构”且产品合同无法承载时，记录单项 ADR |
| `UNK-DOC-003` | Validation | 新 README 的首次用户可用性 | no | no | 实施后由未参与改写的人执行 `EVD-DOC-001` 走查 |

- 缺失前置条件和不可用来源或工具均无
- 实现后证据 `EVD-DOC-001..007` 属于实施验收条件。设计时目标文档保持只读，这些检查留待实施后执行

## 14. Use Record

| 字段 | 记录 |
| --- | --- |
| intended_use | 为 CCW 的 README 与文档重构提供可实施设计；包括用户入口、事实所有权、执行架构和验收；不实现正文 |
| accepted_inputs | 当前 dirty worktree、用户请求、现有 CSU 规范、两个固定提交的上游 README/docs、独立架构扫描 |
| supported_setting | 中文为主的单仓库 Node/TypeScript CLI 文档；不声称适用于多包公共 API 文档或科学软件合同 |
| reference_evidence | `docs/research/upstream-documentation-style.md` 中的固定提交链接；当前源码 Interface 和 Git 历史 |
| known_limits | 尚未对未来正文做新用户走查、断链检查或 doc-only diff 验证；它们已登记为实施证据 |
| human_responsibility | 项目维护者决定未来何时拆 glossary/ADR，并审阅用户措辞是否符合发布意图 |
| lifecycle_monitoring | README 入口、核心 Interface、动作词义、外部安装流程或发布方式变化时重开相应 Claim 与 Evidence |

## 15. Runtime provenance

- 日期：2026-11-24，Asia/Shanghai
- 环境：Windows，PowerShell，CCW 仓库工作区
- 分支：`work/settle-transition`
- 设计执行：Codex 会话
- 独立工作：一项上游一手资料研究，一项 fresh-context 架构扫描
- 联邦输入：`codebase-design` 的 Module/Interface/Seam 结论作为 SIM/EVO 输入；研究记录作为参考证据。各通道判断保持独立，本设计不把结构审查冒充产品或科学证明。
