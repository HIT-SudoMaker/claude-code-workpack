/** 受管插件市场与仓库 */
export const PLUGIN_MARKETPLACE = {
  market: 'claude-plugins-official',
  repository: 'anthropics/claude-plugins-official',
  acceptedRepositories: ['anthropics/claude-plugins-official', 'anthropics/claude-plugins-public'],
} as const;

/** 插件标识与标题 */
export const PLUGIN_SPECS = {
  'code-simplifier@claude-plugins-official': {
    title: 'Code Simplifier',
  },
  'frontend-design@claude-plugins-official': {
    title: 'Frontend Design',
  },
  'github@claude-plugins-official': {
    title: 'GitHub',
  },
  'context7@claude-plugins-official': {
    title: 'Context7',
  },
  'mcp-server-dev@claude-plugins-official': {
    title: 'MCP Server Dev',
  },
  'skill-creator@claude-plugins-official': {
    title: 'Skill Creator',
  },
  'serena@claude-plugins-official': {
    title: 'Serena',
  },
} as const;

/** 技能入口文件名 */
export const SKILL_ENTRY = 'SKILL.md';

/** 套件来源与已知成员归属 */
export interface SkillSuite {
  readonly title: string;
  readonly label: string;
  readonly description: string;
  readonly repository: string;
  readonly folder: string;
  readonly knownMembers?: Readonly<Record<string, string>>;
}

/** 远程技能套件目录 */
export const SKILL_SUITES: Readonly<Record<string, SkillSuite>> = {
  mattpocock: {
    title: 'Matt Pocock/Skills',
    label: 'Matt Pocock',
    repository: 'https://github.com/mattpocock/skills',
    folder: '',
    description: '软件工程设计与开发',
  },
  ssre2: {
    title: 'HIT-SudoMaker/SSRE2',
    label: 'SSRE2',
    description: '科学软件设计与评审',
    repository: 'https://github.com/HIT-SudoMaker/ssre2-skills',
    folder: '.agents/skills',
    knownMembers: {
      'ssre2-design': '实现前设计科学模型和验证方案',
      'ssre2-review': '实现后评审科学方法与证据',
    },
  },
};

/** 随包技能资源和版本 */
export const BUNDLED_SKILLS = {
  'amirc-research': {
    title: 'AMIRC Research Skill',
    label: 'AMIRC',
    description: '学术调研',
    asset: 'skills/amirc-research/SKILL.md',
    repository: 'ccw:amirc-research',
    revision: 'bundled',
  },
} as const;

const suites = Object.entries(SKILL_SUITES).map(([id, suite]) => ({ ...suite, id }));

const suiteMembers = Object.fromEntries(
  suites.flatMap(suite => Object.keys(suite.knownMembers ?? {}).map(name => [name, { title: name, suite }] as const)),
);

/** 预定义技能目录名 */
export const CATALOG_SKILL_NAMES = [...Object.keys(suiteMembers), ...Object.keys(BUNDLED_SKILLS)];

/** 按条目标识查找技能套件 */
export function skillSuiteFor(id: string) {
  const prefix = 'skill-set:';
  return id.startsWith(prefix) ? catalogEntry(SKILL_SUITES, id.slice(prefix.length)) : undefined;
}

/** 读取安装页技能名称和用途 */
export function skillInstallOptionFor(id: string) {
  const prefix = 'skill:';
  return id.startsWith(prefix) ? catalogEntry(BUNDLED_SKILLS, id.slice(prefix.length)) : skillSuiteFor(id);
}

/** 解析技能来源 */
export function skillSourceFor(name: string, recordedRepository: unknown) {
  const bundled = catalogEntry(BUNDLED_SKILLS, name);
  if (bundled)
    return {
      kind: 'bundled',
      asset: bundled.asset,
      repository: bundled.repository,
      revision: bundled.revision,
    } as const;
  const suite =
    catalogEntry(suiteMembers, name)?.suite ?? suites.find(entry => entry.repository === recordedRepository);
  if (!suite) return;
  return {
    kind: 'suite',
    id: suite.id,
    repository: suite.repository,
  } as const;
}

/** OfficeCLI 上游仓库标识 */
export const OFFICECLI_REPO_SLUG = 'iOfficeAI/OfficeCLI';

/** OfficeCLI 更新、下载与技能配置 */
export const OFFICE_INTEGRATION = {
  suppressSelfUpdate: { OFFICECLI_NO_AUTO_INSTALL: '1', OFFICECLI_SKIP_UPDATE: '1' },
  releaseMirror: 'https://d.officecli.ai',
  skill: { repository: `https://github.com/${OFFICECLI_REPO_SLUG}`, folder: 'skills/officecli' },
} as const;

/** 生成带前缀的标题索引 */
const prefixedTitles = (
  prefix: string,
  specs: Readonly<Record<string, { readonly title: string }>>,
): Record<string, string> =>
  Object.fromEntries(Object.entries(specs).map(([name, spec]): [string, string] => [`${prefix}:${name}`, spec.title]));

/** 受管条目标题表 */
const KNOWN_TITLES: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  settings: '模型配置',
  ccline: 'CCometixLine',
  officecli: 'OfficeCLI',
  plan: '操作计划',
  'data:cache': '缓存与日志',
  'data:history': '会话与历史记录',
  'data:memory': '项目记忆',
  'data:backups': '备份文件',
  'data:runtime': '运行数据',
  ...prefixedTitles('plugin', PLUGIN_SPECS),
  ...prefixedTitles('skill-set', SKILL_SUITES),
  ...prefixedTitles('skill', { ...suiteMembers, ...BUNDLED_SKILLS }),
};

/** 读取条目标题 */
export function knownTitle(key: string, fallback = key): string {
  return catalogEntry(KNOWN_TITLES, key) ?? fallback;
}

/** 按自有键读取目录项 */
export function catalogEntry<T>(catalog: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(catalog, key) ? catalog[key] : undefined;
}
