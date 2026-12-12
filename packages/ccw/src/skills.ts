import path from 'node:path';
import {
  knownTitle,
  CATALOG_SKILL_NAMES,
  SKILL_ENTRY,
  SKILL_SUITES,
  skillSourceFor,
  skillSuiteFor,
} from './management-catalog.js';
import { isObject, errorCode } from './machine.js';
import type { FileEntry } from './machine.js';
import { kindOf, restOf, normalizePath, isReadStop } from './model.js';
import type { Context, Domain, Item, Pick, Prepared, SkillOptions } from './model.js';
import { disableSkillEntry, readSkillSources, verifySkillRoots } from './skill-files.js';
import { disableEntry } from './local-entries.js';
import { createSkillInstaller, groupedSkillSource } from './skill-install.js';
import { confirmation } from './transition.js';
import { sequence, work } from './work.js';

/** 管理技能检查、安装和移出 */
export function createSkillsDomain(ctx: Context): Domain {
  const installer = createSkillInstaller(ctx);
  return {
    inspect: () => inspectSkills(ctx),
    async prepare({ id, action, skillSelection }) {
      const name = restOf(id);
      if (!name) throw new Error('unknown-selection');
      await verifySkillRoots(ctx);
      if (kindOf(id) === 'skill-set') {
        const suite = skillSuiteFor(id);
        if (!suite) throw new Error('unknown-selection');
        return action === 'detach' ? detachSkillSuite(ctx, suite.repository) : installer.suite(suite, skillSelection);
      }
      return action === 'detach' ? detachSkill(ctx, name) : installer.member(name);
    },
  };
}

/** 合并已选齐的必选成员 */
export function combineRequiredSkills(selected: readonly Pick[]) {
  let picks = selected;
  for (const [name, suite] of Object.entries(SKILL_SUITES)) {
    if (!suite.members) continue;
    const id = 'skill-set:' + name;
    const members = new Set(Object.keys(suite.members).map(member => 'skill:' + member));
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

/** 读取技能分组和预选状态 */
export async function readSkillOptions(ctx: Context, id: string): Promise<SkillOptions> {
  const suite = skillSuiteFor(id);
  if (!suite) throw new Error('unknown-selection');
  const { revision, main, other } = await groupedSkillSource(ctx, suite);
  const records = await readSkillSources(ctx);
  const root = path.join(ctx.claudeRoot, 'skills');
  return {
    revision,
    main,
    other: await Promise.all(
      other.map(async name => {
        const record = records[path.join(root, name)];
        const isInstalled =
          isObject(record) &&
          record.repository === suite.repository &&
          skillSourceFor(name, record.repository)?.repository === suite.repository &&
          (await isSkillUsable(ctx, name));
        return { name, installed: isInstalled };
      }),
    ),
  };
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
    const manifest = (await ctx.machine.entries(location)).find(file => file.name === SKILL_ENTRY);
    return manifest?.kind === 'file' && !!(await ctx.machine.read(path.join(location, SKILL_ENTRY)))?.trim();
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
  const items: Item[] = [];
  for (const name of new Set([...catalogNames, ...entries.keys()])) {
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
      if (!kind && !catalogNames.has(name)) continue;
      item.canUninstall = kind !== undefined;
      const isPresent =
        kind === 'link'
          ? !suite || (await isSkillUsable(ctx, name))
          : kind === 'file' && !!(await ctx.machine.read(path.join(directory, SKILL_ENTRY)))?.trim();
      const issue = problem ?? (entry && !isPresent ? 'skill-entry-missing' : undefined);
      items.push({
        ...item,
        facts: [{ code: !isPresent ? 'not-installed' : kind === 'link' ? 'entry-link' : 'entry-exists' }],
        ...(issue ? { problem: issue } : {}),
      });
    } catch (error) {
      items.push({ ...item, facts: [], problem: errorCode(error) });
    }
  }
  for (const [name, suite] of Object.entries(SKILL_SUITES)) {
    const members = items.filter(item => item.skillSet === name);
    const count = members.filter(item =>
      item.facts.some(fact => fact.code === 'entry-exists' || fact.code === 'entry-link'),
    ).length;
    const issue = problem ?? members.find(item => item.problem)?.problem;
    items.push({
      id: 'skill-set:' + name,
      title: suite.title,
      kind: 'skill',
      location: path.join(ctx.claudeRoot, 'skills'),
      canInstall: true,
      canUninstall: members.some(item => item.canUninstall),
      facts: count ? [{ code: 'skill-members-present', detail: String(count) }] : [{ code: 'not-installed' }],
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
  const manifest = (await ctx.machine.entries(directory)).find(child => child.name === SKILL_ENTRY);
  return manifest?.kind === 'directory' ? undefined : manifest?.kind;
}

/** 准备移出指定技能 */
async function detachSkill(ctx: Context, name: string): Promise<Prepared> {
  const root = path.join(ctx.claudeRoot, 'skills');
  const entry = (await ctx.machine.entries(root)).find(
    candidate => candidate.name === name && isSkillCandidate(candidate),
  );
  if (!entry) throw new Error('no-connection');
  const directory = path.join(root, entry.name);
  const before = await ctx.machine.treeStamp(directory);
  if (before === null) throw new Error('no-connection');
  if (!(await skillEntryKind(ctx, directory, entry))) throw new Error('no-connection');
  try {
    return disableSkillEntry(ctx, directory, before, (await readSkillSources(ctx))[directory], entry.kind);
  } catch (error) {
    if (errorCode(error) !== 'source-metadata-unavailable') throw error;
    const move = await disableEntry(ctx, directory, before, { kind: entry.kind });
    const warning = { code: 'source-metadata-unavailable' };
    return {
      ...sequence([move, confirmation([warning], () => Promise.resolve([{ ...warning, state: 'kept' }]))]),
      skillDirectories: [directory],
    };
  }
}

/** 仅移出来源和摘要匹配的套件成员 */
async function detachSkillSuite(ctx: Context, repository: string): Promise<Prepared> {
  const records = await readSkillSources(ctx);
  const children = [];
  for (const [directory, record] of Object.entries(records)) {
    if (
      path.dirname(directory) !== path.join(ctx.claudeRoot, 'skills') ||
      !isObject(record) ||
      record.repository !== repository ||
      skillSourceFor(path.basename(directory), record.repository)?.repository !== repository
    )
      continue;
    const stamp = await ctx.machine.treeStamp(directory);
    if (stamp === null) continue;
    if (stamp !== record.stamp) throw new Error('local-edits-preserved');
    children.push(await disableSkillEntry(ctx, directory, stamp, record));
  }
  if (!children.length) throw new Error('no-connection');
  return { ...work(children), skillDirectories: children.flatMap(child => child.skillDirectories ?? []) };
}
