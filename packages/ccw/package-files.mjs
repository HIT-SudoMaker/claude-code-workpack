import fs from 'node:fs';
import manifest from './package.json' with { type: 'json' };

const action = process.argv[2];
if (!['prepare', 'clean'].includes(action)) throw new Error('unknown-package-files-action');

// 补全 npm 页面中的仓库链接
const base = manifest.homepage.split('#')[0] + '/blob/main/';
const readme = fs
  .readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  .replaceAll('](docs/', `](${base}docs/`)
  .replaceAll('](LICENSE)', `](${base}LICENSE)`);
const files = new Map([
  [new URL('./README.md', import.meta.url), readme],
  [new URL('./LICENSE', import.meta.url), fs.readFileSync(new URL('../../LICENSE', import.meta.url), 'utf8')],
]);

// 检查同名文件
for (const [file, content] of files) {
  if (fs.existsSync(file) && (action === 'prepare' || fs.readFileSync(file, 'utf8') !== content))
    throw new Error(`package-file-conflict: ${file.pathname}`);
}
for (const [file, content] of files) {
  if (action === 'prepare') fs.writeFileSync(file, content, { flag: 'wx' });
  else fs.rmSync(file, { force: true });
}
