# 开发与验证

[文档索引](README.md) · [选择测试](#按改动选择测试) · [准备发布](#发布候选检查)

## 环境

在仓库根目录使用 Node.js 22.20 及以上版本。[远程技能](integrations.md#安装路径与隔离)需要 Git。

## 使用当前源码

```bash
npm ci          # 首次安装锁定依赖
npm run build   # 清空 dist 并重新编译
npm start       # 运行当前构建
```

## 常用命令

提交前运行 **`npm run check`**，依次执行下表前四项。修改打包、资源、依赖、入口或平台行为后，再运行 **`npm run test:runtime`**。

| 命令 | 用途 |
| --- | --- |
| `npm run typecheck` | 检查类型，不生成文件 |
| `npm run lint` | 检查代码，警告也算失败 |
| `npm run format:check` | 检查格式，不改写文件 |
| `npm test` | 重建并运行全部包内测试 |
| `npm run test:runtime` | 用现有 `dist` 在临时目录组装运行包，移动后验证，结束时清除 |
| `npm run package:runtime` | 需要保留独立运行包时使用，重建后输出到 `.scratch/runtime-*` |

两项运行包命令均从本地 npm 缓存离线安装生产依赖。

## 按改动选择测试

专项测试读取已编译的 `dist`。修改源码后先构建，再按下表选择文件。以下命令覆盖菜单、技能和恢复流程。

```bash
npm run build
node --test --test-timeout=120000 packages/ccw/test/terminal-flow.test.mjs packages/ccw/test/suite-menu.test.mjs
node --test --test-timeout=120000 packages/ccw/test/skills.test.mjs packages/ccw/test/skills-recovery.test.mjs packages/ccw/test/local-detach.test.mjs
```

| 改动 | 测试 |
| --- | --- |
| 单实例与启动提示 | [进程互斥和崩溃恢复](../packages/ccw/test/startup-instance.test.mjs) · [参数和诊断](../packages/ccw/test/startup-details.test.mjs) |
| 设置 | [字段写入](../packages/ccw/test/settings-order.test.mjs) · [确认与取消](../packages/ccw/test/terminal-flow.test.mjs) · [预览脱敏](../packages/ccw/test/feedback.test.mjs) |
| 插件与接入 | [启用状态](../packages/ccw/test/plugin-stages.test.mjs) · [移出、恢复与残留记录](../packages/ccw/test/local-detach.test.mjs) |
| 技能与 OfficeCLI | [套件选择和补登记](../packages/ccw/test/suite-menu.test.mjs) · [来源中断与目录冲突](../packages/ccw/test/skills.test.mjs) |
| 技能重装 | [暂存与取消](../packages/ccw/test/skills-staging.test.mjs) · [链接、登记与恢复](../packages/ccw/test/skills-recovery.test.mjs) |
| [执行流程](specs/operation-state-machine.md#执行架构) | [准备](../packages/ccw/test/preparation.test.mjs) · [计划失效](../packages/ccw/test/state-lifecycle.test.mjs) · [回执丢失](../packages/ccw/test/transition.test.mjs) · [结果判定](../packages/ccw/test/settle.test.mjs) |
| 数据清理 | [删除范围与链接保护](../packages/ccw/test/cleanup.test.mjs) |
| 并发读取与目录核验 | [补位、顺序与失败](../packages/ccw/test/concurrent-reads.test.mjs) · [文件树摘要](../packages/ccw/test/machine-binary.test.mjs) |
| 组合与平台 | [同批依赖与失败隔离](../packages/ccw/test/full-flow.test.mjs) · [终端交互](../packages/ccw/test/terminal-conpty.test.mjs) |

## 测试边界

- **行为测试** 用 [createTestEnvironment](../packages/ccw/test/test-environment.mjs) 隔离配置和文件，模拟外部命令。用[技能来源夹具](../packages/ccw/test/skill-source-fixture.mjs)控制候选内容。外部服务需另行验证。
- **终端测试** 用 [runMenu](../packages/ccw/test/terminal-session.mjs) 按操作顺序检查选择、表单和预览。用 Windows ConPTY 验证真实按键与布局。
- **运行包测试** 移动到含中文和空格的目录，核对入口、依赖和许可证。验证启动、设置、全部随包技能、CCometixLine 和 OfficeCLI。

**macOS 和 Linux 尚未原生验证技能重装与恢复。** 原生验收时检查真实挂载点、链接和跨卷操作。

1. 隔离用户主目录、Claude 配置根和共享目录。
2. 比对预览名单和实际写入的成员。
3. 模拟第二个成员移出后失败或取消，再单独模拟登记未落盘。
4. 核对恢复位置，确认未选成员、共享文件和锁保持原样。

## 验证文档

[Prettier](../.prettierignore) 排除 Markdown，需单独检查。

- 从[根 README](../README.md) 打开新页面，检查路径大小写、锚点、表格和代码块。
- 用“动作＋对象”写步骤，同一规则只写全一次。核对命令、路径和状态，同步[执行规则](specs/operation-state-machine.md)与测试。
- 维护当前行为和可复现的验证步骤。将旧版研究资料、发布记录和测试日志单独归档。

## 验证全局安装

**以下命令会替换全局 CCW，不发布版本。**

```powershell
New-Item -ItemType Directory -Force .scratch | Out-Null
$archive = npm pack ./packages/ccw --pack-destination .scratch | Select-Object -Last 1
pnpm add --global --force (Join-Path .scratch $archive)
```

使用 npm 时，最后一行换成 `npm install --global --force (Join-Path .scratch $archive)`。关闭旧窗口，重新运行 `ccw`。

## 发布候选检查

1. 同步根包、CCW 包和 `package-lock.json` 的版本。
2. 完成[代码与运行包检查](#常用命令)、[作者核验](standards/typescript-csu.md#7-作者核验)和[文档检查](#验证文档)。排查失败与意外跳过，列明未实测的平台和接入。
3. 从干净提交运行 `npm pack --workspace @hit-sudomaker/ccw --pack-destination <产物目录>`。核对 `dist`、`assets`、README、LICENSE 和包清单，记录提交与 SHA-512 SRI。
4. 在独立目录安装该归档，完成[启动验收](#启动验收)。检查包内 README 的文档链接是否指向 GitHub。
5. 发布已验证的同一归档。比对固定版本的 `dist.integrity` 和记录的 SRI，确认 `latest` 指向预期版本。

### 启动验收

从 0.6.0 升级前[退出旧实例](../README.md#安装与启动)。分别记录 Windows、macOS 和 Linux 的原生验证结果。

1. 运行单实例与启动提示测试，覆盖端口冲突、禁用监听、并发启动、异常退出接管和诊断脱敏。
2. 用 `ccw --version` 核对版本，运行 `ccw` 打开菜单。第二个终端执行 `ccw --inspect --details` 应报告 `instance-already-running`，`ccw --help` 仍可用。退出菜单后重试检查。
3. 运行 `ccw start`，应提示直接运行 `ccw`，退出码为 1。
