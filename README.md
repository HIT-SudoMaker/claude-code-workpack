# CCW

**先预览，再执行；集中管理 Claude Code 及其常用接入。**

CCW 在安装、更新、解除接入或清理数据前展示确切变更，确认后执行，并根据实际目标核验完成状态。

## 安装与启动

CCW 需要 Node.js 22.20 或更高版本，支持 Windows、macOS 和 Linux。安装程序与扩展时需要网络连接。

```bash
npm install -g @hit-sudomaker/ccw
ccw
```

上面的命令安装 npm 已发布版本。运行 `ccw --version` 可以查看当前版本；使用源码见[开发与文档](#开发与文档)。

## 工作方式

```text
检查当前状态 → 准备变更 → 用户确认 → 执行一次 → 根据实际状态核验
                               Ctrl+C 只停止后续写入，不回滚已发生效果
```

检查和计划准备不会写入受管目标。命令退出码不能单独证明完成；目标在预览后发生变化时，CCW 会停止对应步骤，不自动重发或换源重装。

## 使用菜单

| 菜单     | 用途                                   |
| -------- | -------------------------------------- |
| 安装配置 | 安装或更新所选项目，编辑模型和偏好设置 |
| 检查状态 | 查看安装状态、模型字段和配置路径       |
| 移除程序 | 移除受管程序或解除所选接入             |
| 清理数据 | 按类别清理 Claude 数据                 |
| 退出程序 | 关闭 CCW                               |

在“安装配置”中勾选已安装的项目，即可更新。已有的有效模型连接、语言和输出风格会直接复用；需要修改时，可以在列表中进入对应的设置项。检查状态是只读操作，会显示默认模型、Fable、Opus、Sonnet 和 Haiku，未设置的字段标为“未配置”。

方向键移动，空格勾选，`A` 全选或取消全选，`Enter` 确认，`Esc` 返回。长页面可用 `PgUp` 和 `PgDn` 翻页。

## 管理内容

- **Claude Code**：通过 npm 安装当次 `stable` 版本，并配置模型连接、语言和输出风格。
- **Plugins**：管理 Code Simplifier、Frontend Design、GitHub、Context7、MCP Server Dev、Skill Creator 和 Serena。
- **Skills**：Windows 先核验临时候选，再更新实际目录。Matt Pocock 套件只安装上游的 `Mattpocock Skills` 主组。另可安装 HIT-SudoMaker/SSRE2 和随包提供的 AMIRC Research Skill。
- **额外工具**：管理 OfficeCLI 及其配套 Skill，以及 CCometixLine 和主状态栏。

GitHub、Context7 和 Serena 使用 Claude 的插件安装流程，CCW 不要求填写插件访问令牌。Context7 和 Serena 的 MCP 配置由插件提供；Serena 通过插件声明的 `uvx` 启动。插件显示已安装只表示插件就绪，服务是否连接仍需在 Claude 中检查。

安装或更新 Claude Code 时，CCW 始终选择当次 `stable` 版本，即使已安装版本更高也不例外。CCW 会将自动更新通道设为 `stable`，并在缺少对应设置时补入 `bypassPermissions` 和 `skipDangerousModePermissionPrompt`。已有的明确权限选择会保留；API 密钥确认及其他首次使用提示仍由 Claude 处理。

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

## 信任边界

- 被取消或失败的操作不会自动回滚已经发生的效果，结果会保留已核验的完成部分
- 插件显示已安装只表示文件与启用声明就绪，不证明对应服务已经连接
- Skills 更新会核对来源和本地内容；来源冲突或本地修改会阻止自动替换
- Windows 终端交互经过 ConPTY 原生测试；macOS 和 Linux 目前主要通过平台模拟覆盖

## 开发与文档

在仓库根目录执行完整检查：

```bash
npm ci
npm run check
```

从[文档索引](docs/README.md)按任务进入详细资料。本地运行、打包和发布候选检查见[开发与验证](docs/development.md)；接入来源见[接入说明](docs/integrations.md)；产品行为见[产品与执行合同](docs/specs/operation-state-machine.md)；源码写法见 [CSU 编码规范](docs/standards/typescript-csu.md)。

交互设计参考了 [ZCF](https://github.com/UfoMiao/zcf)。本项目集成的工具与扩展归各自作者所有。

[MIT](LICENSE) © HIT-SudoMaker
