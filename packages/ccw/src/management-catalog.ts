// 目录只定义对象、来源与名称；各业务域负责安装、配置和依赖
/** 用本次计划解析的 CLI 版本构造命令，安装和只读白名单共用 */
export function skillsCliArgs(version: string) {
  return ['exec', '--yes', '--package=skills@' + version, '--', 'skills'] as const;
}

/** 受管插件市场及允许识别为同一来源的仓库 */
export const PLUGIN_MARKETPLACE = {
  market: 'claude-plugins-official',
  repository: 'anthropics/claude-plugins-official',
  acceptedRepositories: ['anthropics/claude-plugins-official', 'anthropics/claude-plugins-public'],
} as const;

/** 可管理插件的协议标识与显示标题 */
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

/** 技能入口文件名：载荷校验、套件成员发现与随包技能读取共用 */
export const SKILL_ENTRY = 'SKILL.md';

/** 技能套件的来源范围和可提前列出的成员，分组与上游发现结果匹配 */
export interface SkillSuite {
  readonly title: string;
  readonly repository: string;
  readonly folder: string;
  readonly group?: string;
  readonly members?: Readonly<Record<string, string>>;
}

/** 远程套件目录，已安装的其他成员通过来源记录识别 */
export const SKILL_SUITES: Readonly<Record<string, SkillSuite>> = {
  mattpocock: {
    title: 'Matt Pocock/Skills',
    repository: 'https://github.com/mattpocock/skills',
    folder: '',
    group: 'Mattpocock Skills',
  },
  ssre2: {
    title: 'HIT-SudoMaker/SSRE2',
    repository: 'https://github.com/HIT-SudoMaker/ssre2-skills',
    folder: '.agents/skills',
    members: {
      'ssre2-design': 'ssre2-design',
      'ssre2-review': 'ssre2-review',
    },
  },
};

/** 随包技能的资源位置、来源标识和版本 */
export const BUNDLED_SKILLS = {
  'amirc-research': {
    title: 'AMIRC Research Skill',
    asset: 'skills/amirc-research/SKILL.md',
    repository: 'ccw:amirc-research',
    revision: 'bundled',
  },
} as const;

const suites = Object.entries(SKILL_SUITES).map(([id, suite]) => ({ ...suite, id }));
const suiteMembers = Object.fromEntries(
  suites.flatMap(suite =>
    Object.entries(suite.members ?? {}).map(([name, title]) => [name, { title, suite }] as const),
  ),
);

/** 检查时可提前列出的技能目录名，包括随包技能和已声明成员 */
export const CATALOG_SKILL_NAMES = [...Object.keys(suiteMembers), ...Object.keys(BUNDLED_SKILLS)];

/**
 * 解析成员的预期来源，供安装、检查和移除共用
 *
 * @remarks 优先使用随包声明或成员声明，其余成员通过已登记的仓库识别
 * 解析出的来源用于定位，覆盖和移除仍须核验来源记录与文件内容
 */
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
  return suite && ({ kind: 'suite', id: suite.id, repository: suite.repository, folder: suite.folder } as const);
}

/** OfficeCLI 上游仓库标识：目录登记、发布/标签 API 与下载 URL 派生共用 */
export const OFFICECLI_REPO_SLUG = 'iOfficeAI/OfficeCLI';

/** OfficeCLI 的自动更新抑制、下载镜像和技能来源配置 */
export const OFFICE_INTEGRATION = {
  suppressSelfUpdate: { OFFICECLI_NO_AUTO_INSTALL: '1', OFFICECLI_SKIP_UPDATE: '1' },
  releaseMirror: 'https://d.officecli.ai',
  skill: { repository: `https://github.com/${OFFICECLI_REPO_SLUG}`, folder: 'skills/officecli' },
} as const;

/** 将分类目录映射为带前缀的标题索引 */
const prefixedTitles = (
  prefix: string,
  specs: Readonly<Record<string, { readonly title: string }>>,
): Record<string, string> =>
  Object.fromEntries(Object.entries(specs).map(([name, spec]): [string, string] => [`${prefix}:${name}`, spec.title]));

/** 已登记条目的显示标题表 */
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

/**
 * 读取已登记条目的显示标题
 *
 * @param fallback - 未登记时返回的文案，省略时使用原始键
 * @remarks 标题匹配不证明来源身份，也不授予修改资格
 */
export function knownTitle(key: string, fallback = key): string {
  return catalogEntry(KNOWN_TITLES, key) ?? fallback;
}

/** 按自有键读取目录项，不接管原型链上的同名属性 */
export function catalogEntry<T>(catalog: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(catalog, key) ? catalog[key] : undefined;
}
