# CCW 发布基线与核验合同 · SSRE2 Scope

运行 `ccw-release-2026-12-07` · 模式 `REVIEW` · 目标 `READ_ONLY`。

## 目标、权威与范围

- 发布物是 npm `@hit-sudomaker/ccw@0.5.3`，SHA-256 为 `71060ab693cdf0d5c81ea1f1d523c0b6c534727f3ad2ba7f21d17f307e2bcf42`，并已核对注册表 SHA-512 SRI。[注册表元数据](https://registry.npmjs.org/@hit-sudomaker%2fccw/0.5.3) · [归档](https://registry.npmjs.org/@hit-sudomaker/ccw/-/ccw-0.5.3.tgz)
- 工作区对照以 `work/settle-transition` 的源码、测试、包清单、锁文件、打包脚本及在范围内的合同为准，含相关未提交与未跟踪文件，共 78 个路径。内容身份为排序的 `[路径, SHA-256]` 数组经紧凑 JSON 编码后的 SHA-256 `1696519f65ccec015531c002148d5b5092e7b0297cb5120f5742e44d0418851f`。[可复核清单](scope-manifest.json)
- Git 提交对照为完整 `f194beb1ed386d4a9150dd143b220aa006564aa1`，比较基点为本地 `v0.5.2^{commit}` 与远端 `main` 所指 `69a1eb9ac6cfc34db0f2ec85c8dc52631b45e810`。双轴代码评审单独使用 `git diff v0.5.2...HEAD`，含 12 个提交，工作区未提交的内容只进入本次 SSRE2 的上述快照。
- 用户任务限定在发布来源、版本同步和下一版的可靠性。发布身份以 npm 字节与 Git 树为准，核验期限以[工作区合同](../../specs/operation-state-machine.md#检查计划与执行)中“执行后的单项核验各有三十秒预算”为准。其他 CLI 功能留给各自合同，具体新产品功能由维护者采纳后进入后续范围。既有根目录设计是已实施的文档设计，作为保留记录。

## 对象、适用条件与追溯

| 身份 | 对象、关系及所有者 | 可证伪的预期及证据 |
| --- | --- | --- |
| COR-release-source | STA-published（已发布 tarball）与 STA-source（带版本的源码树）。适用于 npm 正式发布与 Git 历史归档，由 CCW 发布维护者维护。 | 归档若被指认为原版来源，固定编译工具后须可重建同名路径和运行文件字节，并匹配包清单及资源。以解包后的路径和字节为主要归一化，另校验注册表归档 SRI。EVD-artifact-comparison · UNK-original-tree。 |
| CLM-package-entry | STA-installed（从 tarball 隔离安装），由 CCW 包维护者维护。适用于 Node 24.11.0 / npm 11.6.1 / Windows 的检查。 | 安装实际归档后的 npm bin 入口应返回 `0.5.3`，帮助首行应显示同一版本。EVD-cli-smoke · UNK-native-external。 |
| CLM-verification-deadline | TRN-verify（已派发后的独立只读核验）。由执行内核维护者负责，适用于核验作用域中的本机读与外部读。 | 同一单调时钟期限耗尽后，观察应进入 `verification-timeout`。观察使用已经过期的期限来缩放 30 秒预算；输入不需要真实改写。EVD-expired-deadline · EVD-regression-checks · UNK-full-flow-deadline。 |
| CLM-release-change | TRN-pack-and-publish（提交、候选归档到正式发布的变更链），由发布维护者维护。 | 候选流程应能拒绝脏工作区、清单或 tag 的版本漂移、与通过安装验证不同的归档。当前仓库的独立运行包走单独组包流程。EVD-local-workflow · UNK-next-release-gate。 |

## 观察凭据

| 证据 | 条件、结果与独立性 |
| --- | --- |
| EVD-artifact-comparison | 使用 npm 返回的发布包作外部参照。在仓库外编译当前源码，Node 24.11.0 和 TypeScript 6.0.3。发布包 32 个运行文件，与当前构建 15 个完全相同、17 个字节不同，当前构建另外包含 `skill-source-worker.js`。发布清单缺少当前的 `skills@1.9.0`。npm 的 `gitHead` 等于提交对照，而该提交版本为 0.5.2，并缺少三个发布模块对应源码。比较使用原始字节，差异不能直接解读为 17 处行为变更。[明细](release-evidence.json) |
| EVD-cli-smoke | 在系统临时目录执行 `npm install --prefix <temp> --ignore-scripts <已校验 tarball>`，退出 0，安装 41 个包。运行安装所得的 `ccw.cmd --version` 退出 0 并输出 `0.5.3`，`--help` 退出 0 且首行为 `CCW 0.5.3`。使用实际安装入口，未调用真实第三方接入。 |
| EVD-expired-deadline | 临时构建的 `createReadMachine` 接受同一已过期单调时钟作用域。只读 Adapter 的 `treeStamp` 返回 `test-stamp`，而 `npm view` 返回 `verification-timeout`。可在 Windows / Node 24.11.0 重现。本地 Adapter 与内核代码分开，验证期限判定差异，未模拟真实 30 秒系统 I/O。[输出](deadline-repro.txt) · [实现](../../../packages/ccw/src/read-machine.ts#L43) |
| EVD-regression-checks | 在外置快照执行 transition、settle、skills-staging、plugin-stages、local-detach、read-capabilities 六个测试文件。109 通过，零跳过。共用仓库测试 Adapter，证据覆盖其测试断言。[输出](current-tests.txt) |
| EVD-local-workflow | [开发文档](../../development.md)列有类型、运行包和 npm pack dry-run 检查。[运行包脚本](../../../scripts/package-runtime.mjs)重写清单，以单独安装的生产依赖形成运行目录。文件检查未找到正式 npm tarball 的同件安装与发布流程。 |

## 未知与检查停点

- **UNK-original-tree** 指向 COR-release-source。已检查本仓库可达提交、reflog 与可枚举的不可达提交，147 个提交中没有 `packages/ccw/package.json` 为 0.5.3 的树。维护者若能提供发布时源码目录或快照，可在隔离目录重建并比对完整载荷。影响历史 Git 标记，报告可以交付。
- **UNK-native-external** 指向 CLM-package-entry。实际 Claude、OfficeCLI 或 Skills 接入以及 macOS/Linux 原生行为未由此次最小检查覆盖。需要发布候选与相关平台环境。
- **UNK-full-flow-deadline** 指向 CLM-verification-deadline。期限反例已在读取 Seam 复现，未运行真实 30 秒等待及 `Ccw.apply` 端到端状态检查。后续用早到、过期、取消后只读复核三条路径通过公开 Interface 验收。
- **UNK-next-release-gate** 指向 CLM-release-change。当前尚无 0.5.4 实现，发布编排应先用本地负向用例击穿各条件，再做实际候选包回读。没有配置远端发布权限或向远端测试写入。

执行者为 Codex，Windows PowerShell，Node.js 24.11.0、npm 11.6.1、TypeScript 6.0.3，工作日期 2026-12-07。执行环境允许本地读取和联网。源代码、清单、锁文件、依赖和 Git refs 保持只读，编译、检查与试装位于系统临时目录。
