# CCW 文档

[安装与使用](../README.md#安装与启动) · [运行源码](development.md#使用当前源码) · [执行架构](specs/operation-state-machine.md#执行架构)

## 设计原则

让用户在确认前看清变化，执行后知道结果，出错时能找到保留的文件。

- **先预览再写入。** 列全选中项和附带变更，单独提示权限影响与永久删除。目标变化时重新确认。
- **只改授权范围。** 保留未选成员、手写文件和共享目录。遇到归属冲突，停止相关步骤。
- **读回实际结果。** 区分已完成、未完成和无法核实的操作。部分完成时列出已生效的变更和恢复位置。
- **让规则只有一个来源。** 名称和成员范围放在接入目录，执行条件由领域模块检查，终端负责收集选择和展示结果。

## 按任务查找

| 任务 | 查看 |
| --- | --- |
| 修改配置 | [配置路径](integrations.md#配置路径) · [权限与默认值](integrations.md#设置与默认值) |
| 更新插件 | [安装命令](integrations.md#plugins) · [状态变化](specs/operation-state-machine.md#插件安装与更新) |
| 安装技能 | [选择分组](../README.md#选择技能) · [排查目录冲突](specs/operation-state-machine.md#技能目录冲突) · [恢复旧版](integrations.md#套件选择与失败恢复) |
| 移除接入 | [核对移除范围](../README.md#移除与数据清理) · [找回文件](integrations.md#本地接入) |
| 新增工具或扩展 | [选择接入方式](integrations.md#选择接入方式) · [回归测试](development.md#按改动选择测试) |
| 修改执行流程 | [计划](specs/operation-state-machine.md#检查和准备计划) · [取消与超时](specs/operation-state-machine.md#取消与超时) · [结果判定](specs/operation-state-machine.md#结果与进度) |
| 审查改动 | [编码规范](standards/typescript-csu.md) · [检查代码](development.md#常用命令) · [验证文档](development.md#验证文档) |
| 准备发布 | [测试边界](development.md#测试边界) · [发布清单](development.md#发布候选检查) |
