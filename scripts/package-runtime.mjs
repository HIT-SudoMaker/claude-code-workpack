import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 组装独立运行包 */
export function packageRuntime(outputDirectory = path.join(source, '.scratch')) {
  fs.mkdirSync(outputDirectory, { recursive: true });
  const destination = fs.mkdtempSync(path.join(outputDirectory, 'runtime-'));
  for (const file of ['package.json', 'package-lock.json', 'LICENSE'])
    fs.copyFileSync(path.join(source, file), path.join(destination, file));
  const workspace = path.join(destination, 'packages/ccw');
  fs.mkdirSync(workspace, { recursive: true });
  for (const entry of ['dist', 'package.json', 'assets'])
    fs.cpSync(path.join(source, 'packages/ccw', entry), path.join(workspace, entry), { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(workspace, 'package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error('invalid-runtime-package');
  const npm = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  // 安装生产依赖
  execFileSync(
    process.execPath,
    [
      npm,
      'ci',
      '--omit=dev',
      '--omit=optional',
      '--no-bin-links',
      '--ignore-scripts',
      '--offline',
      '--no-audit',
      '--no-fund',
    ],
    { cwd: destination, windowsHide: true, stdio: 'pipe' },
  );
  // 移除工作区链接和开发命令
  fs.unlinkSync(path.join(destination, 'node_modules', manifest.name));
  const rootFile = path.join(destination, 'package.json');
  const root = JSON.parse(fs.readFileSync(rootFile, 'utf8'));
  root.scripts = { start: root.scripts.start };
  delete root.devDependencies;
  fs.writeFileSync(rootFile, `${JSON.stringify(root, null, 2)}\n`);
  manifest.private = true;
  for (const field of ['devDependencies', 'files', 'publishConfig', 'scripts']) delete manifest[field];
  fs.writeFileSync(path.join(workspace, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(
    path.join(destination, 'README.md'),
    `# CCW

在运行包根目录执行 \`node packages/ccw/dist/main.js\`。保留本目录和 Node.js 22.20 及以上版本。

## 使用菜单

- **1 安装配置** 安装、更新或编辑设置。确认前核对权限影响。缺失时补入 \`bypassPermissions\` 和跳过危险模式确认的设置，保留已有值。
- **2 检查状态** 只读查看本机状态，可继续检查技能更新、核对来源或恢复已移出的技能和命令。
- **3 移除程序** 保留会话和个人文件。移出技能或命令前请核对保留位置。
- **4 清理数据** 关闭 Claude Code，核对删除范围。**所选数据会永久删除。**
- **Q 退出程序** 返回终端。

用 \`↑↓\` 移动，空格勾选，\`A\` 全选或取消全选，\`Enter\` 编辑或确认。按 \`P\` 预览，\`PgUp\` 和 \`PgDn\` 翻页。预览页按 \`Esc\` 返回修改，选择页按 \`Esc\` 放弃草稿。

## 选择技能

技能默认未勾选。Matt Pocock 和 SSRE2 按整套安装为独立副本，成员以预览为准。内容一致时只补缺失或过期的来源登记，登记也一致时无需变更。

运行包包含生产依赖、CCometixLine 外观和 AMIRC Research 技能。安装程序和扩展需联网，远程技能还需 Git。Serena 通过官方插件安装，服务由 \`uvx\` 启动。
`,
  );
  return destination;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.stdout.write(`${packageRuntime()}\n`);
