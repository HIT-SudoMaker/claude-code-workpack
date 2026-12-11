# CCW 发布基线与核验合同 · SSRE2 Review

| 运行记录 | 结果 |
| --- | --- |
| 模式与交付 | REVIEW · DELIVERED |
| 目标 | npm 0.5.3 归档，与 HEAD f194beb 和含未提交内容的 78 路径工作区快照对照 |
| Scope 与 SHA-256 | [SSRE2-SCOPE.md](SSRE2-SCOPE.md) · 615908b761316fbac27785269daadcda56ff8c826c341a2b0603424685eefe81 |
| 执行与保证 | Codex · 未指定保证覆盖级别 · BOUNDED，五项各自从同一份已封存证据校准 |
| 前序与目标状态 | 前序为聊天中的版本比对，未封存。目标 READ_ONLY，修复为 PROPOSED。 |

## 五项审查

| 维度 | Verdict | 观察与依据 |
| --- | --- | --- |
| Sonnet (SON) | FAIL | **SON-1** · COR-release-source · EVD-artifact-comparison。若以 gitHead 作为可检出的原版发布点，三个已打包运行模块在该 Git 树缺失，且提交版本为 0.5.2。归档散列和源码来源声明需要各自取证。 |
| Simple (SIM) | UNPROVEN | **SIM-1** · CLM-release-change · EVD-local-workflow。组独立运行目录与发布 npm 归档各有实际职责。现有流程还没有一个发布检查入口。删掉独立运行包会损失现有行为验证。保留该场景，并用 UNK-next-release-gate 验证新入口的 Leverage。 |
| Reliable (REL) | FAIL | **REL-1** · CLM-verification-deadline · EVD-expired-deadline。相同的过期作用域中，本地 treeStamp 返回摘要，npm 观察报超时。本机事实可能在核验超时后继续参与结算。让本机与外部读取沿同一期限语义，超时使用现有问题码。[读取 Module](../../../packages/ccw/src/read-machine.ts#L43) |
| Evidenced (EVI) | UNPROVEN | **EVI-1** · EVD-artifact-comparison 与 EVD-cli-smoke 有实际发布包参照。109 个测试通过覆盖相应断言。原始源码、公开 Interface 的超时全流程与真实接入仍分别依赖 UNK-original-tree、UNK-full-flow-deadline、UNK-native-external。 |
| Evolvable (EVO) | UNPROVEN | **EVO-1** · CLM-release-change、CLM-verification-deadline。已观察到 npm 与本机读两种路径，以及 npm 包与独立运行目录两种产物。后续用一次故意替换候选归档和一次新加的慢本机读取，验证影响范围能在各自 Module 收束。仍有 UNK-next-release-gate 与 UNK-full-flow-deadline。 |

## 建议顺序

1. 保存发布归档的来源、散列、已知差异与入口验证。如果找到历史源码，先逐文件比对重建载荷，再确定 Git 来源。只有重建材料时，在发布记录中标示其实际来源。
2. 修复期限前后本地读的判定，补上慢读取、嵌套作用域、取消后只读复核三条场景。通过公开 Interface 检查已派发结果和最终诊断码。
3. 从干净提交打包并隔离安装实际 npm 归档，验证与发布使用同一文件。

## Use Record

- **intended_use** 评估发布来源、入口、期限和后继发布检查。具体第三方接入与未指定平台超出本轮验证。
- **accepted_inputs** 封存 Scope、正式 npm 归档、工作区及提交对照。**supported_setting** 采用 Scope 中标注的工具版本与适用条件。
- **reference_evidence** Scope 所列五条 EVD。真实注册表与试装结果独立于测试 Adapter。
- **known_limits** Scope 的四个 UNK；原始源码未知阻止历史 tag 背书，公开 Interface 期限全流程和候选验收由后续实现负责。
- **human_responsibility** 发布维护者决定历史来源和新版范围。内核维护者负责验证超时的可观察状态。
- **lifecycle_monitoring** 找到历史源码、冻结 0.5.4 或取得平台证据，创建后继 Scope。运行时出处记录在 Scope。

## Federation

双轴代码评审的基点与 Git 对照一致，目标只含提交 f194beb。SSRE2 还含当前工作区和 npm 归档。两个结果都观察到本机读取期限问题，各自依据自己的目标。后续设计仍为 PROPOSED，条款经维护者采纳才成为后续规范。
