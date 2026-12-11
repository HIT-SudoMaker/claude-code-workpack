# CCW 提交差分双轴审查

已提交目标 f194beb，比较点 v0.5.2 解引用至 69a1eb9。命令为 git diff v0.5.2...HEAD。两轮分别使用独立上下文，工作区未提交内容不在此评审内。下列代码行号对应 f194beb。

## Standards

1. **§6 保留失败原因。** 命令失败后，若成员回执解析或成员核验抛错，会覆盖原始 skill-command-failed。现有处理仅保护取消。skills.ts 第 373–412 行。
2. **§5 表达互斥状态。** CommandResult 允许成功标志与 cancelled 原因共存。machine.ts 第 11–16 行。
3. **§4 准确说明限制。** SharedReads 承诺耗尽预算拒绝，但普通文件读取及指纹的路径只检查取消。machine.ts 第 300–305 行，read-machine.ts 第 42–52 行。
4. **§4 准确说明职责及失败条件。** 免写完成后的复核还能调用 require，注释只描述派发前。compareVersions 的异常条件容易让人理解为只接受三段纯数字。complete 与 effectOf 缺少职责摘要。transition.ts 第 26、131、171、175 行，npm-registry.ts 第 130 行。
5. **§5 按调用需要导出。** TransitionBase、SharedReads、ContextBase 与 ItemFacts 无具名跨文件调用者。transition.ts 第 22 行，machine.ts 第 298 行，model.ts 第 126 行，settle.ts 第 5 行。
6. **§3.2 名称说明含义。** keptOnly 为真时省略 kept 效果。transition.test.mjs 第 47 行。
7. **判断项 · Duplicated Code。** 相邻两条相同的捕获守卫，后者不可达。transition.ts 第 139–140 行。

## Spec

1. **P1 · 同字节 Claude 入口漂移。** 已安装入口从 a.js 改到同字节 b.js 后，核验仍完成并绑定 b.js。合同第 36、38 行要求“目标发生变化时停止当前步骤”“插件安装、更新和登录使用计划绑定的 Claude 入口”。program-operations.ts 第 124–136 行，claude.ts 第 135–138 行。当前工作区已加入路径比较，后继候选须重新验证。
2. **P1 · 插件更新证据不足。** 模拟文件未变、命令退出 0，结果仍是 plugin-ready。反过来，实际内容改变但回执丢失时未记录效果。合同第 36 行要求“命令退出码不足以证明完成；回执丢失时仍要检查结果”。plugins.ts 第 79–82、118–131 行。当前工作区的插件合同另行明确要求更新正常回执。
3. **P2 · 单项核验期限未覆盖本机读取。** 对同一已过期作用域，命令拒绝，本机指纹读取返回成功。合同第 40 行要求“执行后的单项核验各有三十秒预算”。ccw.ts 第 130–138 行，read-machine.ts 第 43–54、67–86、99–103 行。工作区对应只读 Seam 也独立复现。
4. **P2 · Skills 回执丢失漏报目录。** 模拟先写入，再丢失回执或以空输出失败退出，两个路径均未保留已出现目录的效果；以取消结束则报告了该目录。合同第 36 行要求“回执丢失时仍要检查结果”。skills.ts 第 369–413 行。
5. **P3 · 版本语法变化需要确认意图。** 完整 SemVer 的预发布和构建元数据策略扩展了行为。合同第 36 行只提出“执行后核对实际效果”。npm-registry.ts 第 31、46、133 行，program-channels.ts 第 99 行。这是范围判断。

Standards 共 7 项，其中直接违反 6 项，影响最大的是后续异常覆盖原失败原因。Spec 共 5 项，优先复核计划外 Claude 入口和插件更新证据。
