import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileConpty, runConpty } from './conpty.mjs';
import { createTemporaryDirectory } from './test-environment.mjs';

test('验证 Windows 终端交互', { skip: process.platform !== 'win32' }, async testContext => {
  const root = await createTemporaryDirectory(testContext);
  const executable = compileConpty(root);
  const fixture = fileURLToPath(new URL('./terminal-fixture.mjs', import.meta.url));
  for (const scenario of [
    'home',
    'narrow',
    'compact',
    'tiny',
    'inspection',
    'selection',
    'settings',
    'groups',
    'notes',
    'progress',
    'form',
    'handoff',
    'cancel',
    'waiting',
  ]) {
    await testContext.test(scenario, () => {
      const output = runConpty(executable, fixture, scenario);
      assert.equal(output.trim(), `PASS: ${scenario}`);
    });
  }
});
