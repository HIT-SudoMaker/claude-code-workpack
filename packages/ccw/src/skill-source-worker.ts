import { installSkills, resolveSource } from 'skills';

// 在独立目录暂存全部技能
const [address, revision, folder] = process.argv.slice(2);
try {
  if (!address) throw new Error('invalid-source');
  const cwd = process.cwd();
  const source = await resolveSource(address, { cwd, ...(revision ? { ref: revision } : {}) });
  try {
    if (revision && (source.source.commit !== revision || (source.source.subpath ?? '') !== folder))
      throw new Error('target-changed');
    const members = source.skills.map(skill => ({
      name: skill.name,
      path: skill.path,
      hasDuplicates: Boolean(skill.duplicates?.length),
    }));
    if (members.length) {
      const result = await installSkills(source, {
        cwd,
        scope: 'project',
        agents: ['universal'],
        mode: 'copy',
        lockfile: false,
        telemetry: false,
        duplicates: 'error',
        symlinks: 'reject',
        skills: members.map(member => member.name),
      });
      if (result.failed.length || result.skipped.length || result.installed.length !== members.length)
        throw new Error('skill-command-failed');
    }
    const commit = source.source.commit;
    await source.dispose();
    process.stdout.write(JSON.stringify({ members, revision: commit }));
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
