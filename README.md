# CCW

CCW 集中管理 Claude Code 及其常用接入。安装、更新、移除或清理前先展示变更，确认后执行，再根据实际目标核验结果。

## 安装与启动

CCW 需要 Node.js 22.20 或更高版本，支持 Windows、macOS 和 Linux。安装程序与扩展时需要网络连接。

```bash
npm install -g @hit-sudomaker/ccw
ccw
```

运行 `ccw --version` 查看当前版本。使用源码时请参阅[开发与验证](docs/development.md#使用当前源码)。

## 工作方式

```text
检查当前状态 → 准备变更 → 用户确认 → 执行一次 → 根据实际状态核验
                               Ctrl+C 只停止后续写入，不回滚已发生效果
```

检查和计划准备只读取受管目标。CCW 根据目标状态核验结果。目标在预览后发生变化时，对应步骤会停止，已经发生的变更会保留。

## 使用菜单

| 菜单     | 用途                                   |
| -------- | -------------------------------------- |
| 安装配置 | 安装或更新所选项目，编辑模型和偏好设置 |
| 检查状态 | 查看安装状态、模型字段和配置路径       |
| 移除程序 | 移除受管程序或解除所选接入             |
| 清理数据 | 按类别清理 Claude 数据                 |
| 退出程序 | 关闭 CCW                               |

在“安装配置”中勾选需要更新的程序或扩展，再查看实际变更。已有的有效模型连接、语言和输出风格会直接复用，需要修改时可进入对应设置项。“检查状态”会显示默认模型、Fable、Opus、Sonnet 和 Haiku，未设置的字段标为“未配置”。

方向键移动，空格勾选，`A` 全选或取消全选，`Enter` 确认，`Esc` 返回。长页面可用 `PgUp` 和 `PgDn` 翻页。

## 管理内容

- **Claude Code**通过 npm 安装当次 `stable` 版本，即使已装版本更高。可配置模型连接、语言和输出风格。
- **Plugins**包括 Code Simplifier、Frontend Design、GitHub、Context7、MCP Server Dev、Skill Creator 和 Serena。
- **Skills**包括 Matt Pocock 主组、HIT-SudoMaker/SSRE2 和随包的 AMIRC Research Skill。
- **额外工具**包括 OfficeCLI 与配套 Skill，以及 CCometixLine 与主状态栏。

GitHub、Context7 和 Serena 通过 Claude 插件接入。服务连接与登录请在 Claude 中检查。上游来源、安装方式和配置位置见[接入说明](docs/integrations.md)。

安装或更新 Claude Code 后，CCW 将自动更新通道设为 `stable`，保留已有权限设置。缺失时会补入 `bypassPermissions` 和 `skipDangerousModePermissionPrompt`，分别绕过权限检查和跳过危险模式确认。API 密钥确认及其他首次使用提示由 Claude 处理。

## 移除与数据清理

“移除程序”可逐项解除当前用户的 Claude 接入，包括手写或通过其他工具安装的内容。

| 选中的接入 | 确认后的变化 |
| --- | --- |
| Skill 或自定义命令 | 将所选入口原样移至预览中的保留位置。默认在 `~/.ccw/disabled`，跨盘时使用配置所在磁盘的 `.ccw-disabled`，链接只移动链接本身 |
| 用户级 MCP | 删除用户配置中该名称的 `mcpServers` 注册，保留项目级配置和服务程序 |
| 用户级插件 | 在 `enabledPlugins` 中停用所选插件，保留安装文件和市场记录 |

解除模型连接时，相关的 API 凭据和凭据助手也会被移除。

更新 Skill 来源时，CCW 会先核对归属和内容，再替换该来源的旧入口。手写 Skills、其他来源和本地修改会保留。

“清理数据”可以选择缓存与日志、会话与历史记录、项目记忆、备份文件或运行数据。预览会列出路径、文件数、目录数和大小。**确认后，所选数据会被永久删除**；程序、配置、凭据、插件和 Skills 不在清理范围内。清理前请先关闭 Claude Code。

## 命令行

```bash
ccw                     # 打开菜单
ccw --inspect           # 检查状态
ccw --details           # 在菜单中显示诊断代码
ccw --inspect --details # 显示检查详情
ccw --version           # 查看 CCW 版本
ccw --help              # 查看帮助
```

## 开发与文档

在仓库根目录执行完整检查：

```bash
npm ci
npm run check
```

本地运行、打包与平台测试范围见[开发与验证](docs/development.md)。其他维护资料按任务收录于[文档索引](docs/README.md)。

交互设计参考了 [ZCF](https://github.com/UfoMiao/zcf)。本项目集成的工具与扩展归各自作者所有。

[MIT](LICENSE) © HIT-SudoMaker
