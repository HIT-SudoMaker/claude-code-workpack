# CCW 0.5.3 发布溯源与 0.5.4 发布验证

研究日期 2026-12-07（Asia/Shanghai）

## 0.5.3 的来源证据

npm 于 2026-11-24 10:18:34 UTC 发布 `@hit-sudomaker/ccw@0.5.3`。查询时 `latest` 指向 `0.5.3`，注册表未列出 `0.5.4`。0.5.3 的发布环境为 Node.js `24.11.0` 和 npm `11.6.1`。注册表提供包的校验值和注册表签名，版本记录中没有构建来源证明链接。 [npm 包记录](https://registry.npmjs.org/@hit-sudomaker%2Fccw) · [0.5.3 版本记录](https://registry.npmjs.org/@hit-sudomaker%2Fccw/0.5.3) · [npm 来源证明](https://docs.npmjs.com/generating-provenance-statements/)

注册表记录的 `gitHead` 为 `f194beb1ed386d4a9150dd143b220aa006564aa1`，即本地 `work/settle-transition` 的已提交基线。该提交的根清单和 workspace 清单均写着 `0.5.2`。将该提交独立检出并执行打包，得到 34 个文件的 0.5.2 归档，缺少 0.5.3 已发布的 `dist/local-entries.js`、`dist/mcp.js` 和 `dist/skill-install.js`。npm 11.6.1 从目录发布时读取本地 Git HEAD 得到 `gitHead`，这一步不检查工作树内容。以上证据支持发布时的工作树包含额外变更。 [npm 11.6.1 发布入口](https://github.com/npm/cli/blob/v11.6.1/lib/commands/publish.js#L248-L266) · [npm 11.6.1 读取 Git HEAD](https://github.com/npm/cli/blob/v11.6.1/node_modules/%40npmcli/package-json/lib/normalize.js#L492-L539)

`git ls-remote origin` 显示公开的 `main` 和 `integration/operation-state-machine` 均为 `69a1eb9ac6cfc34db0f2ec85c8dc52631b45e810`。本地 `v0.5.2` 指向同一提交。远程在检查时没有通告标签，公开提交 API 未找到 `f194beb`。本地分支、标签、reflog、stash 和 `git fsck` 列出的未引用提交里均未找到 0.5.3 源码快照。 [GitHub 远程](https://github.com/HIT-SudoMaker/ccw) · [Git 远程引用查询](https://git-scm.com/docs/git-ls-remote) · [Git 对象检查](https://git-scm.com/docs/git-fsck)

### 可恢复的发布内容

| 0.5.3 已发布归档 | 实测 |
| --- | --- |
| npm 文件数 | 37 |
| SHA-1 | `84d252e211eb9779714cc1045b679ba48b9217bd` |
| SHA-512 SRI | `sha512-nvOLAMwzfMyLDKWgo8G5lejih4Q9eZDnq4JoQv/93Aa0wJgY/Fexs5A+BHqD+og0uXl9FCvHQ0ZArEREug4XQw==` |
| 内容 | 32 个编译后的 JS 模块，两个资产文件，README、LICENSE 和包清单 |

直接下载的归档同时通过上述两项校验。将其解包后，用相同版本的 npm 执行 `npm pack <解包目录> --ignore-scripts`，重新得到相同的两项校验值。可据此保存或附上原始 0.5.3 npm 归档。归档只提供编译后的 JS 和随包文件，缺少原始 TypeScript、source map、测试和 workspace 锁文件。 [原始 tarball](https://registry.npmjs.org/@hit-sudomaker/ccw/-/ccw-0.5.3.tgz) · [npm pack](https://docs.npmjs.com/cli/v11/commands/npm-pack/) · [CCW 编译配置](../../packages/ccw/tsconfig.json) · [CCW npm 清单](../../packages/ccw/package.json)

调研时的工作树已包含后续 Skills 改动。0.5.3 注册表归档的包清单无 `skills` 依赖，也无 `dist/skill-source-worker.js`。其与工作树当时已有的构建产物相比，32 个已发 JS 模块中有 17 个字节不同。根 README 则相差一条 Skills 说明，注册表归档仍写明安装和更新使用 `skills@latest`。 [原始 tarball](https://registry.npmjs.org/@hit-sudomaker/ccw/-/ccw-0.5.3.tgz) · [Skills 实现](../../packages/ccw/src/skill-install.ts)

### Git 同步的边界

- 若找到发布时的工作树备份，先以 `f194beb` 为基线恢复，使用原工具链重新构建，比较归档校验值和文件清单。相同归档可确认发布载荷一致。提交信息还应说明备份来源以及测试、锁文件等未进入归档的内容从何恢复。 [Git 对象与引用](https://git-scm.com/docs/gitrevisions) · [npm publish 的完整性校验](https://docs.npmjs.com/cli/v11/commands/npm-publish/)
- 若只找到公开归档，可在 GitHub 留下按摘要验证的归档或回溯说明，注明其基线和工作树证据的缺口。给 `f194beb` 或当前工作树加上普通源码发布标签，会使 GitHub 的源码归档与 0.5.3 npm 发布内容错配。若另建归档标签，标签说明应清楚标记其对象为已发布产物。 [Git 标签](https://git-scm.com/docs/git-tag) · [GitHub 发布与标签](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)

## 0.5.4 的最短发布路径

1. 从待发布源码更新根清单和 workspace 清单，核对 `package-lock.json` 顶层、根包及 `packages/ccw` 三处版本后，将这份源码固定到可检出的提交。实测 `npm version 0.5.4 --no-git-tag-version --workspaces --include-workspace-root` 同步这五处版本。 [npm version](https://docs.npmjs.com/cli/v11/commands/npm-version/) · [workspace 锁文件](../../package-lock.json)
2. 在干净检出里运行 `npm ci` 和 `npm run check`，按本仓库要求单独验证运行目录。使用 `npm pack --workspace @hit-sudomaker/ccw --json --pack-destination <产物目录>` 打包一次。存下该文件的完整性摘要、提交 SHA 和文件清单。workspace 的 `prepack` 负责清空旧编译产物后构建并复制 README 和 LICENSE。 [开发与验证](../development.md) · [npm ci](https://docs.npmjs.com/cli/v11/commands/npm-ci/) · [打包生命周期](https://docs.npmjs.com/cli/v11/using-npm/scripts/) · [CCW 构建脚本](../../packages/ccw/build.mjs)
3. 在独立目录安装同一个归档，运行 `ccw --version` 和 `ccw --help`，核对版本、入口、依赖、资产和压缩包文件边界。将验过的归档作为 `npm publish <tgz> --access public` 的输入。npm 11.6.1 从归档读取包元数据，目录发布才有从检出环境补充 `gitHead` 的步骤。若需要可验证的来源链接，从准备好的 CI 发布环境提交同一归档并生成 npm provenance。 [npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish/) · [npm 11.6.1 发布实现](https://github.com/npm/cli/blob/v11.6.1/lib/commands/publish.js#L248-L266) · [npm 来源证明](https://docs.npmjs.com/generating-provenance-statements/)
4. 发布后按固定版本查询 `dist.tarball` 和 `dist.integrity`，下载并比较实际字节摘要，再检查预期 dist-tag 和固定版本安装。npm 版本一经发布即不可复用。 [npm 注册表元数据](https://github.com/npm/registry/blob/main/docs/responses/package-metadata.md) · [npm dist-tag](https://docs.npmjs.com/cli/v11/commands/npm-dist-tag/) · [npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish/)

在隔离副本中，0.5.4 版本同步、锁文件安装、workspace 打包、归档安装、`ccw --version` 和 `ccw --help` 均通过。测试归档含 38 个文件，比已发布的 0.5.3 多出 `dist/skill-source-worker.js`。该次打包的 SHA-1 是 `5bb927bb5a4fb1eae08a1d940a174c7b0e6db68c`，用于识别此次隔离实验的快照。正式发布时应以最终提交生成并验证的归档摘要为准。
