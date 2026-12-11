# 接入说明

本文记录 CCW 各项接入使用的来源、命令和第三方限制。界面操作见 [README](../README.md)，通用执行语义见[产品与执行合同](specs/operation-state-machine.md)，其他维护任务见[文档索引](README.md)。

## Claude Code

CCW 通过 npm 查询并安装当次 `@anthropic-ai/claude-code@stable`，根据包清单选择 JavaScript 或原生入口。准备计划时会固定 npm 的安装范围和程序身份，执行前再次核对。

npm 版本查询先读配置源，普通查询失败时可尝试不同地址的镜像。Claude 找不到有效版本时还可读取 npm 官方 `stable` 元数据。计划同时固定版本和提供该版本的注册表，安装沿用这份来源。

设置模块负责模型连接、语言、输出风格和官方登录。模型配置包含默认模型、Fable、Opus、Sonnet 和 Haiku。默认模型对应 `ANTHROPIC_MODEL`，其余四项对应各自的 Claude 模型别名环境变量。

程序安装核验后，设置模块将 `autoUpdatesChannel` 设为 `stable`。缺少 `permissions.defaultMode` 或 `skipDangerousModePermissionPrompt` 时，分别补为 `bypassPermissions` 和 `true`。危险模式确认使用 Claude 的[公开设置](https://code.claude.com/docs/en/settings-reference#skipdangerousmodepermissionprompt)。

## Plugins

插件统一使用 [Claude 官方插件命令](https://code.claude.com/docs/en/plugins/cli-reference)。安装、更新和启用时使用计划绑定的 Claude 入口；停用时只修改用户设置中的 `enabledPlugins`，保留插件文件和市场记录。插件清单见 [management-catalog.ts](../packages/ccw/src/management-catalog.ts)。

Context7 自带[远程 MCP 配置](https://github.com/anthropics/claude-plugins-official/blob/main/external_plugins/context7/.mcp.json)；Serena 的[插件配置](https://github.com/anthropics/claude-plugins-official/blob/main/external_plugins/serena/.mcp.json)使用 `uvx` 启动服务。CCW 不另行注册 MCP，也不检测或安装独立的 Serena 和 uvx。插件状态反映安装和启用情况，不表示 MCP 已连接；服务登录由 Claude 处理。

## Skills

### 登记来源

新增受管技能时，在[管理目录](../packages/ccw/src/management-catalog.ts)登记来源。随包技能登记在 `BUNDLED_SKILLS`，将 `SKILL.md` 和配套资源放进 `packages/ccw/assets/skills/`。GitHub 来源登记在 `SKILL_SUITES`，可指向一个技能目录或整个套件，`folder` 留空表示仓库根。仅接入某个 CLI 分组时填写 `group`。希望安装前就在检查页列出的成员可声明在套件的 `members` 中。

每个仓库使用一个套件条目，因为旧来源记录按仓库归属。声明的成员目录名在目录中应唯一。单独准备远程成员时，CCW 使用套件自身的来源范围，在 CLI 列表中匹配所选成员。

### 安装路径与隔离

Windows 使用锁定的 Skills `1.9.0` 结构化接口查询来源。预览固定远程提交、成员、目标和失败时的保留位置。确认后在独占临时目录生成候选，逐项核对实际文件树，再发布到 Claude 的技能目录。候选获取失败时，旧技能保持原样。已发布的文件和来源登记分别核验，失败时报告可恢复副本的路径。

macOS 和 Linux 目前使用 CLI 路径。同批预检、移除和安装共用本次查询的 `skills@latest` 确切版本及 npm 来源。两条路径都固定远程提交，随包 AMIRC Research Skill 使用本地资源。下列 CLI 示例中的 `NAMES` 是独立的技能名参数，`a` 是 `add` 的缩写。

```text
npm view skills@latest version --json
npm exec --yes --package=skills@VERSION -- skills a SOURCE --list
npm exec --yes --package=skills@VERSION -- skills remove NAMES --global --agent claude-code --yes
npm exec --yes --package=skills@VERSION -- skills a SOURCE --skill NAMES --agent claude-code --global --yes --copy --json
```

CLI 使用当前 `CLAUDE_CONFIG_DIR` 和 CCW 私有的 `XDG_STATE_HOME`。移除命令使用私有的 `HOME` 和 `USERPROFILE`，以保留用户目录中的共享源。Windows 候选进程使用独立的配置目录和临时目录。

### 套件选择与失败恢复

Matt Pocock 套件从仓库根目录发现成员，只选择 `Mattpocock Skills` 主组。交互界面的 `Other` 在 CLI 列表中叫 `General`。从旧版全量安装切换过来时，组外技能和原有登记保留，包括后来被上游移出主组的成员。要移出某个额外技能，可在“移除程序”中直接勾选它，手动安装的技能同样可选。整套移除按来源登记确定成员，并校验原内容。

SSRE2 按整个套件更新，已退出套件的受管成员会被清理。CLI 路径的 `NAMES` 使用字面量 `*`，Windows 暂存使用预览时选定的明确成员名单。刷新先核对来源和本地内容，再替换目标技能的整个目录。Windows 可在新计划中核对已落盘的文件并补记来源，只有实际文件与固定候选一致时才登记，否则保留内容。

CCW 将仓库、修订和文件树摘要记入 `~/.ccw/sources.json`，并通过读取实际目录确认安装状态。旧 CLI 锁可作为历史来源线索。CLI 回执缺失时，只有核对实际文件和本次来源后，才会登记已完成的成员。执行后新写入且与冻结来源匹配的私有锁记录可用于核实本次来源。

如果无法解析 CLI 版本或识别 Matt 主组，准备阶段会停止。成功准备的预览逐项列出将安装、替换或移除的技能。如果已有文件但来源仍待确认，可在“移除程序”中将技能移至保留位置，再重试安装。

## 本地接入

“移除程序”从当前 Claude 配置根目录读取 `skills/` 和 `commands/`。可单选含 `SKILL.md` 的技能目录、子目录中的 Markdown 命令和链接入口。预览会列出确切的保留位置。同一文件系统使用 `~/.ccw/disabled`，跨盘使用 Claude 配置根下的 `.ccw-disabled`。如果入口的父目录另有挂载，则就近使用该父目录下的 `.ccw-disabled`。移出后可将该文件、目录或链接放回原路径。

用户级 MCP 按当前 Claude 状态文件中顶层 `mcpServers` 的键列出。移除时删掉整条所选注册，包括写在该注册里的参数。用户级插件按启用声明和用户安装记录发现，停用时将用户设置中对应的 `enabledPlugins` 字段置为 `false`。这两项均可在本地完成。

## 额外工具

OfficeCLI 从 GitHub 发布获取标签、资产名称和校验清单。官方镜像只提供同一标签和文件名的备用下载，二进制须与发布摘要一致。配套 Skill 来自程序版本对应的 Git 提交。

CCometixLine 自行管理 npm 程序、主状态栏和首次外观配置。计划固定已解析的 npm 版本和来源，首次外观来自随包资源。已有外观和子代理状态栏会保留。
