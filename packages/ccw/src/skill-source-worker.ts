import { installSkills, resolveSource } from 'skills';

// Machine 提供独占临时目录，标准输出只返回成员清单或问题码
const [operation, address, revision, folder, ...selected] = process.argv.slice(2);
try {
  if (!address || (operation !== 'inspect' && operation !== 'stage') || (operation === 'stage' && !selected.length))
    throw new Error('invalid-source');
  const cwd = process.cwd();
  const source = await resolveSource(address, { cwd, ...(revision ? { ref: revision } : {}) });
  try {
    if (revision && (source.source.commit !== revision || (source.source.subpath ?? '') !== folder))
      throw new Error('target-changed');
    const members = source.skills.map(skill => ({
      name: skill.name,
      path: skill.path,
      group: skill.pluginName,
      hasDuplicates: Boolean(skill.duplicates?.length),
    }));
    if (operation === 'stage') {
      const result = await installSkills(source, {
        cwd,
        scope: 'project',
        agents: ['universal'],
        mode: 'copy',
        lockfile: false,
        telemetry: false,
        duplicates: 'error',
        symlinks: 'reject',
        skills: selected,
      });
      if (result.failed.length || result.skipped.length || result.installed.length !== selected.length)
        throw new Error('skill-command-failed');
    }
    await source.dispose();
    process.stdout.write(JSON.stringify({ members }));
  } catch (error) {
    await source.dispose().catch(() => undefined);
    throw error;
  }
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  process.stdout.write(
    JSON.stringify({
      problem: ['target-changed', 'skill-command-failed'].includes(message) ? message : 'skill-source-unavailable',
    }),
  );
  process.exitCode = 1;
}
