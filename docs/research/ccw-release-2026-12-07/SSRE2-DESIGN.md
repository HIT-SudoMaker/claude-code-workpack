# CCW 0.5.3 归档与 0.5.4 发布 · SSRE2 Design

| 运行记录 | 结果 |
| --- | --- |
| 模式与交付 | DESIGN · DELIVERED · ccw-release-2026-12-07 |
| Readiness | 整体 BLOCKED。历史 Git 同步依赖原源码证明或维护者采纳归档记录方案。候选包检查和期限修复可独立实施。 |
| 保证、前序与目标 | 未要求保证等级，实际 BOUNDED。[封存 Scope](SSRE2-SCOPE.md)所列 78 路径和 npm 0.5.3。根目录的既有文档设计继续保留。 |
| 执行者与运行环境 | Codex，Windows PowerShell，Node 24.11.0、npm 11.6.1、TypeScript 6.0.3，工作日期 2026-12-07。目标 READ_ONLY；编译与试装在临时目录。 |

## 设计框架

按用户给出的先后，先建立已发布 0.5.3 的基线，再给出 0.5.4 建议。权威依次为用户任务、注册表归档、Git 树、执行合同。当前工作区用于候选设计。版本采用精确字符串，载荷按字节比对，期限统一用基于单调时钟的毫秒。Scope 已定义 STA/TRN 对象与观察快照。本轮设计针对发布与核验，不新增接入种类。

| 对象关系与适用范围 | 预期、所有者与可执行挑战 |
| --- | --- |
| **COR-release-source** · STA-published ↔ STA-source · npm 0.5.3 和原发布工具 | 发布维护者负责。拿到历史源码后隔离重建，比较每个归档路径、内容、清单、资源和 README，并保存正式归档散列。EVD-historical-rebuild。UNK-original-tree 记录恢复缺口。 |
| **CLM-package-entry** · STA-installed · 真实 npm 归档与受支持 Node | 包维护者负责。从临时目录安装实际候选归档，用 npm bin 调 CLI，版本和帮助对齐清单，再跑最小只读检查。EVD-tarball-install。 |
| **CLM-verification-deadline** · TRN-verify · 已派发后本机与外部观察 | 内核维护者负责。用受控时钟改变早到、过期和晚到，验证期限失败和取消后只读复核。断言公开状态及已产生的效果。EVD-deadline-public-flow。 |
| **CLM-release-change** · TRN-pack-and-publish · 候选和正式发布 | 发布维护者负责。用脏树、清单漂移、tag 漂移、验收后替换归档挑战流程；正式发布后对比注册表回读 SRI。EVD-gate-negatives。 |

## 五项 Design Projections

| 维度 | 义务 |
| --- | --- |
| Sonnet (SON) | COR-release-source 与 CLM-release-change。顺序固定为提交、归档、验收、同归档发布。源代码来源和已发布字节要各有凭据。 |
| Simple (SIM) | CLM-release-change、CLM-verification-deadline。候选发布有一个检查入口，复用现有 prepack 与行为场景。统一期限语义归属读取作用域 Module。 |
| Reliable (REL) | CLM-verification-deadline、CLM-package-entry。区分命令失败、取消与核验超时。取消后保留已派发的可核验效果，迟到的结果不能覆盖已结束状态。发布前校验归档散列。 |
| Evidenced (EVI) | 四项主张分别由表中 EVD 挑战。注册表作为外部参照，受控慢读验证实际经过读取 Seam，发布链从最终归档真实安装。 |
| Evolvable (EVO) | CLM-release-change、CLM-verification-deadline。改变候选归档与增加本机慢读，检查影响是否分别局限于发布检查和读取作用域，而无需修改各领域 Module。 |

## 推荐路径

### 固定 0.5.3

1. npm 归档已核验散列并隔离试装。如果取得原发布目录或快照，先隔离重建比对载荷，相符再由维护者决定标注 Git 来源提交与 v0.5.3 tag。
2. 若原源码仍然缺失，建议 Git 发布记录直接指向官方归档并列明散列、gitHead 元数据及其与真实载荷的已知差异。需要可检出的历史制品时，可另外保留经验证的分发快照，并标明它的来源和形态。
3. 当前工作区纳入下一版候选。它已经有独立的 Skills worker 与依赖，归入旧版会混淆历史。

### 0.5.4 做一次可靠性小版本

1. **P0 发布检查。** 沿当前脚本复用 prepack，核对干净提交、根与子包版本、锁文件及候选 tag。生成实际归档，在独立前缀安装并检查 CLI 版本、帮助、只读入口和资源白名单。正式发布使用已验收的同一归档，并回读验证散列。保留发布提交、工具版本与制品摘要。npm 可发布已生成的归档，包名与版本组合一旦发布不可复用。[npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish/) · [npm pack](https://docs.npmjs.com/cli/v11/commands/npm-pack/)
2. **P0 核验预算。** 复用已有读取/效果能力及真实与测试 Machine Adapter。在读取作用域 Module 统一期限判定，保留已有 verification-timeout。用公开 Ccw Interface 覆盖调用前过期、调用中到期和取消后复核，明确被超时读取不会报告成功。
3. **P1 Skills 分阶段改动。** 建议先保留独立差分。若纳入，需使用真实 Windows 候选 npm 包验证替换失败后的恢复、已完成内容与来源登记分别呈现、重跑后补登记。插件更新及回执在下一份冻结候选上复查，再判断是否同版修复。

### Module Depth 与变更范围

- **发布检查 Module** 让本地验证与发布流程复用版本、归档和安装证据。删除它会让多个调用者分别推断版本与制品。先扩展已有打包流程，只有观察到第二个真实调用形态才考虑增加 Seam。
- **读取作用域 Module** 拥有单调期限、取消、嵌套作用域和到期语义。现有机器与测试机器是 Seam 上的两个 Adapter。删除守卫会把鉴别和计时逻辑推回各领域。优先打通已有 Module，通过公开 Interface 验证其 Leverage。
- **Skills 和 Work** 是后续架构探索对象。两种取得路径都有实际用途，深度来自集中成员效果和恢复判定。多阶段 Work 的局部成果结算也可增加 Locality。具体 Interface 留给维护者选定候选后的设计。

## 决策与验收停点

| 开放项 | 所有者、依赖和最短关闭路径 |
| --- | --- |
| UNK-original-tree / Decision-0.5.3-baseline | 维护者提供原发布快照并重建，或采纳可验证的归档记录方案。阻塞历史 Git 标记，可以在发布事实固定后独立推进候选验证。 |
| Decision-0.5.4-skills | 维护者决定新 Skills 分阶段实现是否纳入。建议先隔开。阻塞最终范围确认。 |
| UNK-full-flow-deadline、UNK-next-release-gate | 实现者对后继候选执行公开状态回归、发布检查负向用例和实际包烟测。阻塞 0.5.4 发布候选的批准。 |
| UNK-native-external | 平台维护者在冻结归档后补测。此次 Windows 试装只覆盖现有 npm 包的版本与帮助。 |

Wayfinder 当前路径是「历史来源能证到哪里」→「确认 0.5.4 范围」→「验收同一候选包」。仓库未提供 tracker 配置，采用本地决策表。需要持续 issue 跟踪时可先运行 /setup-matt-pocock-skills。

## Use Record 与 Federation

本设计用于选择版本同步、发布流程与核验可靠性的改动。已接受输入、适用条件与已核查证据见 Scope，候选接受计划见本设计各 EVD。维护者采纳后才形成规范，并负责正式发布和范围批准。获得历史快照或冻结候选后重新立项审查。[SSRE2 Review](SSRE2-REVIEW.md)的 Verdict 保留在各自范围。代码评审比较的是 v0.5.2 到已提交的 f194beb，不覆盖未提交代码。架构报告提供后续候选。所有修复均为 PROPOSED。

## 隔离打包实验

同运行时的独立研究副本已验证 0.5.4 版本同步、打包、局部安装、版本与帮助。它包含当前的 Skills worker，摘要只标识此次实验。判定正式候选是否有资格，还需维护者确定 Skills 范围及执行表中的 EVD。发布预打包文件时应独立记录 Git 提交与归档摘要，npm 的目录发布才会读取本地 Git HEAD。[发布溯源研究](../ccw-release-provenance.md)
