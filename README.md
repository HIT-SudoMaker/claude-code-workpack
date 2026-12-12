# CCW

在终端管理 Claude Code、插件、技能和本地接入。每次变更先预览，确认后执行并核验。

## 安装与启动

支持 Windows、macOS 和 Linux，需 Node.js 22.20 及以上版本。安装程序和扩展需联网，远程技能还需 Git。

```bash
npm install -g @hit-sudomaker/ccw
ccw
```

首次运行可选 **检查状态**，只读查看工具、模型和配置路径。

## 使用菜单

| 任务 | 操作 |
| --- | --- |
| 安装或更新 | “安装配置”中按空格勾选，按 `P` 预览，核对后选“确认应用” |
| 修改模型、语言或输出风格 | “安装配置”中按 `Enter` 编辑，`Tab` 切换字段 |
| 卸载程序或停用接入 | 在“移除程序”中勾选项目 |
| 永久删除数据 | 关闭 Claude Code，进入“清理数据”，核对[删除范围](#移除与数据清理) |

`↑↓` 移动，`A` 全选或取消全选，`Esc` 返回。长预览用 `PgUp` 和 `PgDn` 翻页。预览默认选中“返回修改”。

**只改语言或输出风格也可能改变权限。** 安装、更新 Claude Code 或编辑设置时，CCW 会切换到 `stable` 通道，保留已有权限值。若权限字段缺失，补入的默认值会跳过大多数权限询问和危险模式确认。请核对预览顶部的[权限影响](docs/integrations.md#设置与默认值)。

## 管理内容

- **Claude Code** 安装 npm 的 `stable` 版本，可能覆盖本机更高版本。
- **插件** Code Simplifier、Frontend Design、GitHub、Context7、MCP Server Dev、Skill Creator、Serena。
- **技能** Matt Pocock、HIT-SudoMaker/SSRE2、随包的 AMIRC Research。
- **附加工具** OfficeCLI 及配套技能、CCometixLine 及主状态栏。

## 选择技能

**SSRE2** 整套安装 Design 和 Review。**Matt Pocock** 默认只装主组。安装页全选也不会加入其他成员。

1. 选中 Matt Pocock，按 `Enter` 打开分组。
2. 展开“其他技能”，按空格调整成员。首次只预选已登记且在用的成员。只装其他技能时，取消主组。
3. 按 `P` 逐层确认，`Esc` 放弃当前页修改。清空后确认会取消勾选 Matt。
4. 回到安装页，按 `P` 核对套件数、成员名单和每项操作。

已核实归属的入口即使版本相同，也会先移出再安装。保留未选成员、手写技能、本地改动和共享目录。遇到问题时可[恢复旧版或补登记](docs/integrations.md#套件选择与失败恢复)。

## 工作方式

- **保护凭据** 预览只显示操作。首次登录和 API 密钥确认由 Claude 处理。
- **更新插件** 保留原启用状态。若状态改变，显示“部分完成”和前后状态，由你决定是否恢复。登录和服务连接请在 Claude 中检查。
- **停止操作** 遇到冲突时停止相关步骤。执行中按 `Ctrl+C` 停止后续写入，已完成的变更不会回滚。

## 移除与数据清理

**移除程序** 保留会话和个人文件，也可单独解除接入。

| 选中项 | 确认后 |
| --- | --- |
| 技能或自定义命令 | 移到预览中的[保留位置](docs/integrations.md#本地接入)，通常为 `~/.ccw/disabled/`。链接只移动入口 |
| 用户级 MCP | 删除整条注册，保留项目级注册和服务程序 |
| 插件 | 停用，保留文件和市场记录 |
| 模型连接 | 删除连接字段、凭据和凭据助手 |

**清理数据会永久删除所选内容。** 确认前核对路径、数量和大小。可清理缓存与日志、会话与历史记录、项目记忆、备份文件和运行数据。保留程序、配置、凭据、插件和技能。

## 命令行

```bash
ccw                     # 打开菜单
ccw --inspect           # 只读检查
ccw --details           # 显示诊断码和检查页主目录
ccw --inspect --details # 显示检查明细
ccw --version           # 查看版本
ccw --help              # 查看帮助
```

## 开发与文档

[文档索引](docs/README.md) · [设计原则](docs/README.md#设计原则) · [运行源码](docs/development.md#使用当前源码) · [执行架构](docs/specs/operation-state-machine.md#执行架构) · [新增接入](docs/integrations.md#选择接入方式)

交互设计参考 [ZCF](https://github.com/UfoMiao/zcf)。集成的工具与扩展归各自作者所有。

[MIT](LICENSE) © HIT-SudoMaker
