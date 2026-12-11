import path from 'node:path';
import {
  knownTitle,
  catalogEntry,
  CATALOG_SKILL_NAMES,
  SKILL_ENTRY,
  SKILL_SUITES,
  skillSourceFor,
} from './management-catalog.js';
import { isObject, errorCode } from './machine.js';
import type { FileEntry } from './machine.js';
import { kindOf, restOf } from './model.js';
import type { Context, Domain, Item, Prepared } from './model.js';
import { disableSkillEntry, readSkillSources } from './skill-files.js';
import { disableEntry } from './local-entries.js';
import { createSkillInstaller } from './skill-install.js';
import { confirmation } from './transition.js';
import { sequence, work } from './work.js';

/** 发现 Claude 的技能入口，按计划准备安装或移出所选条目 */
export function createSkillsDomain(ctx: Context): Domain {
  const installer = createSkillInstaller(ctx);
  return {
    inspect: () => inspectSkills(ctx),
    prepare({ id, action }) {
      const name = restOf(id);
      if (!name) throw new Error('unknown-selection');
      if (kindOf(id) === 'skill-set') {
        const suite = catalogEntry(SKILL_SUITES, name);
        if (!suite) throw new Error('unknown-selection');
        return action === 'detach' ? detachSkillSuite(ctx, suite.repository) : installer.suite(suite);
      }
      return action === 'detach' ? detachSkill(ctx, name) : installer.member(name);
    },
  };
}

/** 合并实际入口、目录项及套件登记，单项检查失败仍返回其余条目 */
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
      const present =
        kind === 'link' || (kind === 'file' && !!(await ctx.machine.read(path.join(directory, SKILL_ENTRY)))?.trim());
      const issue = problem ?? (entry && !present ? 'skill-entry-missing' : undefined);
      items.push({
        ...item,
        facts: [{ code: kind === 'link' ? 'entry-link' : present ? 'entry-exists' : 'not-installed' }],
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

/** 只接受非隐藏目录或链接，清单验证留给入口检查 */
function isSkillCandidate(entry: FileEntry) {
  return !entry.name.startsWith('.') && (entry.kind === 'directory' || entry.kind === 'link');
}

/** 链接本身就是入口，普通目录须含 SKILL.md，避免移出同级的杂项目录 */
async function skillEntryKind(ctx: Context, directory: string, entry: FileEntry | undefined) {
  if (!entry) return undefined;
  if (entry.kind === 'link') return 'link';
  const manifest = (await ctx.machine.entries(directory)).find(child => child.name === SKILL_ENTRY);
  return manifest?.kind === 'directory' ? undefined : manifest?.kind;
}

/** 按用户选中的实际入口准备停用，允许单独移出没有来源登记的技能 */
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

/** 仅移出归属本套件且仍匹配来源摘要的成员 */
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
