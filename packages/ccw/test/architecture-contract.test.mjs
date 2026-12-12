import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { test } from 'node:test';

test('直接 step 只属于执行引擎和需要渐进效果或相位状态的流程', async () => {
  const sourceDirectory = new URL('../src/', import.meta.url);
  const files = (await fs.readdir(sourceDirectory)).filter(file => /\.tsx?$/.test(file)).sort();
  const directStepModules = [];
  for (const file of files) {
    const source = await fs.readFile(new URL(file, sourceDirectory), 'utf8');
    if (/import\s+\{[^}]*\bstep\b[^}]*\}\s+from\s+'\.\/work\.js';/.test(source)) directStepModules.push(file);
  }
  assert.deepEqual(directStepModules, [
    'cleanup.ts',
    'plugins.ts',
    'settings.ts',
    'skill-files.ts',
    'skill-install.ts',
    'transition.ts',
  ]);
});
