# 开发与验证

本文记录 CCW 的本地构建、检查、打包和验证方式。产品行为见[产品与执行合同](specs/operation-state-machine.md)，接入来源见[接入说明](integrations.md)，TypeScript 写法见 [CSU 规范](standards/typescript-csu.md)。

## 环境

CCW 需要 Node.js 22.20 或更高版本。仓库使用 npm workspaces；首次检出后在仓库根目录安装锁定依赖：

```bash
npm ci
```

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run build` | 编译全部 workspace，并清空旧的 `dist` |
| `npm start` | 从当前 `dist` 启动 CCW；修改源码后先构建 |
| `npm run typecheck` | 检查 TypeScript 类型，不生成文件 |
| `npm run lint` | 执行 ESLint，并将 warning 视为失败 |
| `npm run format:check` | 检查 Prettier 格式，不修改文件 |
| `npm test` | 重新构建并运行包内行为测试 |
| `npm run check` | 依次执行类型、Lint、格式和全部包内测试 |
| `npm run package:runtime` | 重新编译并在 `.scratch` 组装独立运行目录 |
| `npm run test:runtime` | 使用已编译的 `dist` 验证独立运行包的依赖、资源、许可和真实启动场景 |

普通改动至少运行 `npm run check`。修改打包、资源、依赖、入口或平台行为时，再运行：

```bash
npm run package:runtime
npm run test:runtime
```

组装独立运行目录时，脚本从本地 npm 缓存离线安装生产依赖。首次验证前先在仓库根目录运行 `npm ci`。

## 使用当前源码

开发时可以直接运行：

```bash
npm run build
npm start
```

需要验证全局安装行为时，可在 PowerShell 中打包当前源码并安装生成的归档：

```powershell
New-Item -ItemType Directory -Force .scratch | Out-Null
$archive = npm pack ./packages/ccw --pack-destination .scratch | Select-Object -Last 1
pnpm add --global --force (Join-Path .scratch $archive)
```

使用 npm 全局安装时，将最后一行替换为：

```powershell
npm install --global --force (Join-Path .scratch $archive)
```

打包和本地安装不会发布版本。重新安装后关闭旧 CCW 窗口，再运行 `ccw`。

## 测试边界

- 行为测试通过 `Ccw` Interface、Machine 测试 Adapter 和少量纯 Module 测试覆盖正常流程、取消、漂移、回执丢失与失败隔离
- Windows 终端交互使用 ConPTY 做原生验证
- macOS 和 Linux 的程序路径与安装流程目前主要通过平台模拟覆盖，不能代替原生环境验收
- 独立运行包测试排除开发依赖，核对生产资源与许可证，并运行 CCometixLine、设置、随包 Skill 和 OfficeCLI 场景
- 测试通过证明相应场景与断言成立，不自动证明第三方服务可用、所有平台等价或上游行为未变化

## 发布候选检查

准备新版本时按以下顺序核对：

1. 根包、CCW 包和 `package-lock.json` 中的版本一致
2. 核对运行产物的 `ccw --version` 和 `ccw --help`。版本应与产物的包清单一致
3. `npm run check` 通过，且没有被忽略的失败或意外跳过
4. `npm run package:runtime` 与 `npm run test:runtime` 通过
5. 从干净提交运行 `npm pack --workspace @hit-sudomaker/ccw --pack-destination <产物目录>`，核对实际归档中只有预期的 `dist`、`assets`、README、LICENSE 和包清单，记录提交与 SHA-512 SRI
6. 将该归档安装到独立目录，通过安装后的 `ccw --version` 和 `ccw --help` 核对入口与版本。发布这份通过验证的归档，再回读固定版本的 `dist.integrity` 并比对
7. 文档中的仓库内链接保持相对，来源事实和产品行为各自更新在权威页面
8. 平台或外部接入缺少真实验收时，在发布说明中明确限制

本地检查通过不等于上游 CSU 已对 TypeScript 给出 `Clean`。作者仍需按 [TypeScript CSU 规范](standards/typescript-csu.md)人工核对名称含义、注释、Interface 合同和证据边界。
