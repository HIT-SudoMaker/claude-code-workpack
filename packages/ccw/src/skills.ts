import path from 'node:path';
import {
  BUNDLED_SKILLS,
  knownTitle,
  CATALOG_SKILL_NAMES,
  SKILL_ENTRY,
  SKILL_SUITES,
  skillSourceFor,
  skillSuiteFor,
} from './management-catalog.js';
import { isObject, isGitRevision, errorCode } from './machine.js';
import type { FileEntry } from './machine.js';
import { mapReads } from './concurrent-reads.js';
import { kindOf, restOf, normalizePath, isReadStop } from './model.js';
import type { Change, Context, Domain, Inspection, Item, Pick, Prepared } from './model.js';
import { disableSkillEntry, readSkillSources, verifySkillRoots, REVISION_DISPLAY_LENGTH } from './skill-files.js';
import { createEntryLookup, disableEntry } from './local-entries.js';
import { prepareSkillInstall } from './skill-install.js';
import { confirmation } from './transition.js';
import { sequence, work } from './work.js';

/** 列出技能安装选项 */
function listSkillInstallOptions(): Inspection {
  const items = [
    ...Object.entries(BUNDLED_SKILLS).map(([name, skill]) => ({ id: 'skill:' + name, title: skill.title })),
    ...Object.entries(SKILL_SUITES).map(([name, suite]) => ({ id: 'skill-set:' + name, title: suite.title })),
  ];
  return { items: items.map(item => ({ ...item, kind: 'skill', facts: [], canInstall: true })), problems: [] };
}

/** 管理技能检查、安装和移出 */
export function createSkillsDomain(ctx: Context): Domain {
  const findEntry = createEntryLookup(ctx);
  let sources: ReturnType<typeof readSkillSources> | undefined;
  const readPreviewSources = () => (sources ??= readSkillSources(ctx));
  let rootCheck: Promise<void> | undefined;
  return {
    inspect: async scope => (scope === 'install' ? listSkillInstallOptions() : inspectSkills(ctx)),
    async prepare({ id, action }) {
      const name = restOf(id);
      if (!name) throw new Error('unknown-selection');
      await (rootCheck ??= verifySkillRoots(ctx));
      if (kindOf(id) === 'skill-set') {
        const suite = skillSuiteFor(id);
        if (!suite) throw new Error('unknown-selection');
        return action === 'detach'
          ? detachSkillSuite(ctx, suite.repository, await readPreviewSources())
          : prepareSkillInstall(ctx, suite, readPreviewSources);
      }
      if (action !== 'detach') return prepareSkillInstall(ctx, name, readPreviewSources);
      const entry = await findEntry(path.join(ctx.claudeRoot, 'skills'), name);
      if (!entry || !isSkillCandidate(entry)) throw new Error('no-connection');
      return detachSkill(ctx, entry, readPreviewSources);
    },
  };
}

/** 合并已选齐的套件成员 */
export function combineSuiteMembers(selected: readonly Pick[]) {
  let picks = selected;
  for (const [name, suite] of Object.entries(SKILL_SUITES)) {
    if (!suite.knownMembers) continue;
    const id = 'skill-set:' + name;
    const members = new Set(Object.keys(suite.knownMembers).map(member => 'skill:' + member));
    const matching = picks.filter(pick => members.has(pick.id));
    const first = matching[0];
    if (!first || matching.length !== members.size || picks.some(pick => pick.id === id)) continue;
    picks = picks.flatMap(pick => {
      if (!members.has(pick.id)) return [pick];
      return pick === first ? [{ id }] : [];
    });
  }
  return picks;
}

/** 检查允许路径内的技能入口 */
async function isSkillUsable(ctx: Context, name: string) {
  const directory = path.join(ctx.claudeRoot, 'skills', name);
  try {
    const location = await ctx.machine.realpath(directory);
    if (
      !location ||
      ![directory, path.join(ctx.home, '.agents', 'skills', name)].some(
        allowed => normalizePath(ctx.platform, allowed) === normalizePath(ctx.platform, location),
      )
    )
      return false;
    const manifest = path.join(location, SKILL_ENTRY);
    return (
      (await ctx.machine.readEntryKind(manifest, 'exact-name')) === 'file' &&
      !!(await ctx.machine.read(manifest))?.trim()
    );
  } catch (error) {
    if (isReadStop(errorCode(error))) throw error;
    return false;
  }
}

/** 汇总本地技能和套件登记 */
async function inspectSkills(ctx: Context) {
  const root = path.join(ctx.claudeRoot, 'skills');
  const entries = new Map((await ctx.machine.entries(root)).filter(isSkillCandidate).map(entry => [entry.name, entry]));
  let records: Readonly<Record<string, unknown>> = {};
  let problem: string | undefined;
  try {
    records = await readSkillSources(ctx);
  } catch (error) {
    problem = errorCode(error);
  }
  const catalogNames = new Set(CATALOG_SKILL_NAMES);
  for (const [directory, record] of Object.entries(records)) {
    if (path.dirname(directory) !== root || !isObject(record)) continue;
    const name = path.basename(directory);
    if (skillSourceFor(name, record.repository)) catalogNames.add(name);
  }
  const names = [...new Set([...catalogNames, ...entries.keys()])];
  const inspected = await mapReads(names, async (name): Promise<Item | undefined> => {
    const directory = path.join(root, name);
    const record = records[directory];
    const repository = isObject(record) ? record.repository : undefined;
    const origin = skillSourceFor(name, repository);
    const suite = origin?.kind === 'suite' && origin.repository === repository ? origin.id : undefined;
    const item = {
      id: 'skill:' + name,
      title: knownTitle('skill:' + name, name),
      kind: 'skill' as const,
      location: directory,
      ...(suite ? { skillSet: suite } : {}),
      canInstall: origin?.kind === 'bundled',
      canUninstall: false,
    };
    try {
      const entry = entries.get(name);
      const kind = await skillEntryKind(ctx, directory, entry);
      if (!kind && !catalogNames.has(name)) return;
      item.canUninstall = kind !== undefined;
      const isPresent =
        kind === 'link'
          ? !origin || (await isSkillUsable(ctx, name))
          : kind === 'file' && !!(await ctx.machine.read(path.join(directory, SKILL_ENTRY)))?.trim();
      const issue = problem ?? (entry && !isPresent ? 'skill-entry-missing' : undefined);
      const facts: Change[] = [
        { code: !isPresent ? 'not-installed' : kind === 'link' ? 'entry-link' : 'entry-exists' },
      ];
      if (origin && !issue && isPresent) {
        if (record === undefined) facts.push({ code: 'skill-unregistered' });
        else if (!isObject(record) || record.repository !== origin.repository)
          facts.push({ code: 'integration-source-conflict' });
        else if (kind === 'file') {
          const stamp = await ctx.machine.treeStamp(directory);
          if (!stamp || stamp !== record.stamp) facts.push({ code: 'skill-modified' });
          else {
            const revision = record.revision;
            facts.push({
              code: 'skill-verified',
              ...(typeof revision === 'string' && isGitRevision(revision)
                ? { detail: revision.slice(0, REVISION_DISPLAY_LENGTH) }
                : {}),
            });
          }
        }
      }
      return { ...item, facts, ...(issue ? { problem: issue } : {}) };
    } catch (error) {
      return { ...item, facts: [], problem: errorCode(error) };
    }
  });
  const items = inspected.filter(item => item !== undefined);
  for (const [name, suite] of Object.entries(SKILL_SUITES)) {
    // 汇总登记成员和已知名称对应的本机入口
    const members = items.filter(
      item =>
        item.skillSet === name || (suite.knownMembers && Object.hasOwn(suite.knownMembers, restOf(item.id) ?? '')),
    );
    const count = members.filter(item =>
      item.facts.some(fact => fact.code === 'entry-exists' || fact.code === 'entry-link'),
    ).length;
    const issue = problem ?? members.find(item => item.problem)?.problem;
    const facts: Change[] = count
      ? [{ code: 'skill-members-present', detail: String(count) }]
      : [{ code: 'not-installed' }];
    for (const code of ['skill-unregistered', 'skill-modified', 'integration-source-conflict']) {
      const affected = members.filter(item => item.facts.some(fact => fact.code === code));
      if (affected.length) facts.push({ code, detail: affected.map(item => item.title).join('、') });
    }
    if (count && members.some(item => item.skillSet === name && item.facts.some(fact => fact.code === 'not-installed')))
      facts.push({ code: 'skill-incomplete' });
    items.push({
      id: 'skill-set:' + name,
      title: suite.title,
      kind: 'skill',
      location: path.join(ctx.claudeRoot, 'skills'),
      canInstall: true,
      canUninstall: members.some(item => item.skillSet === name && item.canUninstall),
      facts,
      ...(issue ? { problem: issue } : {}),
    });
  }
  return { items, problems: [] };
}

/** 筛选可见目录和链接 */
function isSkillCandidate(entry: FileEntry) {
  return !entry.name.startsWith('.') && (entry.kind === 'directory' || entry.kind === 'link');
}

/** 识别链接或含 SKILL.md 的技能目录 */
async function skillEntryKind(ctx: Context, directory: string, entry: FileEntry | undefined) {
  if (!entry) return undefined;
  if (entry.kind === 'link') return 'link';
  const kind = await ctx.machine.readEntryKind(path.join(directory, SKILL_ENTRY), 'exact-name');
  return kind === 'directory' ? undefined : kind;
}

/** 准备移出指定技能 */
async function detachSkill(
  ctx: Context,
  entry: FileEntry,
  readPreviewSources: () => ReturnType<typeof readSkillSources>,
): Promise<Prepared> {
  const directory = path.join(ctx.claudeRoot, 'skills', entry.name);
  const before = await ctx.machine.treeStamp(directory);
  if (before === null) throw new Error('no-connection');
  if (!(await skillEntryKind(ctx, directory, entry))) throw new Error('no-connection');
  try {
    return disableSkillEntry(ctx, directory, before, (await readPreviewSources())[directory], entry.kind);
  } catch (error) {
    if (errorCode(error) !== 'source-metadata-unavailable') throw error;
    const move = await disableEntry(ctx, directory, before, { kind: entry.kind });
    const warning = { code: 'source-metadata-unavailable' };
    return {
      ...sequence([move, confirmation([warning], () => Promise.resolve([{ ...warning, state: 'kept' }]))]),
      entryPaths: [directory],
    };
  }
}

/** 仅移出来源和摘要匹配的套件成员 */
async function detachSkillSuite(
  ctx: Context,
  repository: string,
  records: Readonly<Record<string, unknown>>,
): Promise<Prepared> {
  const root = path.join(ctx.claudeRoot, 'skills');
  const members = Object.entries(records).flatMap(([directory, record]) =>
    path.dirname(directory) === root &&
    isObject(record) &&
    record.repository === repository &&
    skillSourceFor(path.basename(directory), repository)?.repository === repository
      ? [{ directory, record }]
      : [],
  );
  const prepared = await mapReads(members, async ({ directory, record }) => {
    const stamp = await ctx.machine.treeStamp(directory);
    if (stamp === null) return;
    if (stamp !== record.stamp) throw new Error('local-edits-preserved');
    return disableSkillEntry(ctx, directory, stamp, record);
  });
  const children = prepared.filter(child => child !== undefined);
  if (!children.length) throw new Error('no-connection');
  return { ...work(children), entryPaths: children.flatMap(child => child.entryPaths ?? []) };
}
