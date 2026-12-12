# 接入说明

[文档索引](README.md) · [配置路径](#配置路径) · [恢复技能](#套件选择与失败恢复) · [选择测试](development.md#按改动选择测试)

## 选择接入方式

先查[管理目录](../packages/ccw/src/management-catalog.ts)。

| 新增内容 | 操作 |
| --- | --- |
| 官方市场插件 | 在 `PLUGIN_SPECS` 登记 `名称@claude-plugins-official` 和标题。保留同名的用户级 MCP |
| GitHub 技能套件 | 在 `SKILL_SUITES` 登记仓库和[成员范围](#登记来源) |
| 随包技能 | 在 `BUNDLED_SKILLS` 登记来源和版本。将 `SKILL.md` 和配套文件放入[随包资源](../packages/ccw/assets/skills/) |
| 独立工具 | 实现 [Domain](../packages/ccw/src/model.ts)，在 [CONTENT_DOMAINS](../packages/ccw/src/planning.ts) 注册。组合项保留子步骤的目录和依赖 |

## 配置路径

| 用途 | [默认位置](../packages/ccw/src/main.ts) | 覆盖规则 |
| --- | --- | --- |
| Claude 配置 | `~/.claude/` 下的 `settings.json`、`plugins/`、`skills/`、`commands/` | 非空 `CLAUDE_CONFIG_DIR` 替换配置根 |
| 用户级 MCP | `~/.claude.json` 的 `mcpServers` | 指定配置根后读取根内的 `.claude.json` |
| CCW 来源与停用记录 | `~/.ccw/sources.json`、`~/.ccw/disabled/` | 独立于配置根。跨盘见[本地接入](#本地接入) |
| CCometixLine | `~/.claude/ccline/config.toml` | `CCLINE_HOME` 指向其他目录时保留外部安装 |

## Claude Code

查询 `@anthropic-ai/claude-code@stable`，失败时尝试镜像或 npm 官方源。按清单选择 JavaScript 或原生入口，执行前核对版本、来源、npm 范围和程序身份。

### 设置与默认值

Claude 安装或更新通过核验后，以及编辑连接、语言或输出风格时，应用[以下规则](../packages/ccw/src/settings.ts)。解除连接时不补默认值。

| 字段 | 写入规则 |
| --- | --- |
| `autoUpdatesChannel` | 设为 `stable`，包括从 `latest` 切换 |
| `permissions.defaultMode` | 缺失时补 `bypassPermissions`，跳过大多数权限询问 |
| `skipDangerousModePermissionPrompt` | 缺失时补 `true`，跳过[危险模式确认](https://code.claude.com/docs/en/settings-reference#skipdangerousmodepermissionprompt)。保留显式 `false` |
| `attribution` | 缺失且 `includeCoAuthoredBy` 不为 `true` 时，清空提交和 PR 署名，关闭会话链接 |
| `env` 默认项 | 只补缺失且未继承的字段。PowerShell 开关限 Windows，署名请求头开关限自定义网关 |

默认模型用 `ANTHROPIC_MODEL`。其余四项用 `ANTHROPIC_DEFAULT_<名称>_MODEL`，名称为 `FABLE`、`OPUS`、`SONNET` 或 `HAIKU`。

## Plugins

[插件模块](../packages/ccw/src/plugins.ts)通过绑定的 Claude 入口执行[插件命令](https://code.claude.com/docs/en/plugins/cli-reference)，作用于用户级 `--scope user`。

| 操作 | 执行方式 | 核对 |
| --- | --- | --- |
| 添加缺失市场 | `plugin marketplace add` | `plugins/known_marketplaces.json` 中的仓库 |
| 安装或更新 | `plugin install` 或 `plugin update` | `plugins/installed_plugins.json` 和安装目录 |
| 保留启用状态 | 更新不追加 `enable`，停用只写 `false` | `settings.json` 的 `enabledPlugins[完整 ID]`，见[状态判定](specs/operation-state-machine.md#插件安装与更新) |

Context7 自带[远程 MCP](https://github.com/anthropics/claude-plugins-official/blob/main/external_plugins/context7/.mcp.json)。[Serena](https://github.com/anthropics/claude-plugins-official/blob/main/external_plugins/serena/.mcp.json) 用 `uvx` 启动。CCW 不重复注册 MCP，也不检测或安装独立的 Serena 和 `uvx`。

## Skills

### 登记来源

每个仓库在 [`SKILL_SUITES`](../packages/ccw/src/management-catalog.ts) 登记一次。`folder` 留空表示仓库根。规范化后的目录名须唯一。

用 `label` 设置菜单名称。分组套件填 `group`，整套安装填 `members` 和 `contents`。菜单和[安装请求](specs/operation-state-machine.md#技能套件)共用这份声明。

| 套件 | 读取范围 | 停止条件 |
| --- | --- | --- |
| Matt Pocock | `group` 指定 `Mattpocock Skills` 主组。无分组或 `General` 成员归入“其他技能”，忽略未知组 | 缺少主组 |
| SSRE2 | 从 `.agents/skills` 读取 `members` 中的 `ssre2-design` 和 `ssre2-review`，忽略新增成员 | 同一提交中必选成员缺失或重名 |

Matt 仅[预选](../packages/ccw/src/skills.ts)同源登记且在用的成员。真实路径须为 Claude 技能目录或 `~/.agents/skills/` 下的同名入口，根部 `SKILL.md` 须为可读、非空的普通文件。

### 安装路径与隔离

各平台共用[随包的 `skills@1.9.0`](../packages/ccw/package.json)。见[原生验证范围](development.md#测试边界)。

1. 用 `git ls-remote` 固定远程提交。随包技能读取本地资源。
2. [来源进程](../packages/ccw/src/skill-source-worker.ts)在[独立临时目录](../packages/ccw/src/machine.ts)按名单复制文件，禁写锁文件，拒绝树内链接。
3. [安装模块](../packages/ccw/src/skill-install.ts)按入口路径核对仓库、版本和摘要。目录取文件树摘要，链接取指向文本摘要。仓库冲突时停止。

| 入口 | 处理方式 |
| --- | --- |
| 目录与同源登记摘要一致 | 将旧目录移到同卷备份位置，完整重装，同版也替换 |
| 目录缺少登记或同源摘要不符 | 与候选完全一致时只补登记，否则保留本地内容并停止 |
| 链接与同源登记摘要一致 | 核实真实指向，允许原有非标准路径。仅替换 Claude 入口 |
| 链接有同源登记，摘要不符 | 核验共享路径和锁，且共享内容须匹配原登记或本次候选 |
| 链接无登记 | 核验共享路径、锁和共享目录内容后再替换 |

后两类链接须指向 `~/.agents/skills/<名称>`，`~/.agents/.skill-lock.json` 须有唯一同名记录且 GitHub 仓库一致。拒绝越界路径和树内链接。需比对候选内容时，预览前固定摘要，写入前复核。

**共享目录和锁只读。** 链接仅在 Claude 目录转为独立副本。Claude 技能目录与共享目录重叠时禁止安装和移出。

### 套件选择与失败恢复

只处理[本次选择](../README.md#选择技能)，保留未选和已退出分组的入口。普通预览合并同类操作和恢复目录，`--details` 展开逐项路径。

| 遇到的情况 | 下一步 |
| --- | --- |
| 准备失败或来源变化 | 重新读取名单并预览。该套入口未动，其他已完成套件保留结果 |
| 移出后失败或取消 | 核对结果页的已核验成员、待登记项和恢复路径。标有“无法核实旧副本”的路径须先检查内容 |
| 文件生效，登记待确认 | 重新预览。显示“核对并登记现有技能，保留文件”时仅补登记。内容不同则先核对本地改动 |
| 需要恢复旧版 | 保存本地改动，再将副本放回原路径。链接备份只保存入口，不含共享内容 |

## 本地接入

“移除程序”可单选含 `SKILL.md` 的目录、子目录中的 Markdown 命令或链接。链接只移动入口。用户级 MCP 按键删除整条注册及参数。

恢复时将保留项放回原路径。

| 位置 | 停用目录 |
| --- | --- |
| 与 CCW 存储目录同卷 | `~/.ccw/disabled/` |
| 跨卷 | Claude 配置根下的 `.ccw-disabled/` |
| 父目录独立挂载 | 入口父目录下的 `.ccw-disabled/` |

## 额外工具

- [OfficeCLI](../packages/ccw/src/officecli.ts) 核对 GitHub 发布标签、文件名和摘要。备用镜像沿用相同要求。配套技能取对应提交，参与[目录冲突检查](specs/operation-state-machine.md#技能目录冲突)。
- [CCometixLine](../packages/ccw/src/ccline.ts) 仅管理默认目录。固定 `@cometix/ccline@latest` 的来源和版本，只接受 2.x，拒绝降级。首次使用随包外观，保留已有外观和子代理状态栏。
