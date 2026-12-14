import { z } from 'zod'

/**
 * 1.83.0: the agent baseline (docs/design/runner-agent-baseline.md).
 *
 * 1.80 isolated a runner's Claude Code agent from the settings of the person whose machine it runs on. Yoda now keeps
 * the agent's setup itself: instructions, skills, agents, plugins and Yoda's own hooks, for the organisation and per
 * project, published as immutable revisions. A runner gets the effective baseline of a run (org + project + the
 * confirmed shared memory), checks every file's SHA-256, caches it read-only and points Claude Code at it with
 * `--append-system-prompt-file` and `--plugin-dir`, on top of the 1.80 isolation.
 *
 * Nothing in a baseline can widen what the agent may do: frontmatter that pre-approves tools, sets a permission mode
 * or adds hooks is removed (`sanitizeMarkdown`), plugins lose their hooks, MCP servers and settings
 * (`sanitizePluginJson`, `droppedPluginPath`), and only Yoda's built-in hooks exist.
 */

export const BaselineKind = z.enum(['instructions', 'skill', 'agent', 'plugin'])
export type BaselineKind = z.infer<typeof BaselineKind>

/** Yoda's own hooks, reviewed with its code. The admin switches them; there is no free-form hook. */
export const BuiltinHook = z.enum(['token-saver'])
export type BuiltinHook = z.infer<typeof BuiltinHook>
export const BUILTIN_HOOKS = BuiltinHook.options

const hex64 = z.string().regex(/^[0-9a-f]{64}$/)
const sha40 = z.string().regex(/^[0-9a-f]{40}$/)
/** owner/name of a GitHub repository. */
export const GithubRepo = z.string().max(200).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'owner/name')
/** A name a skill, agent or plugin may have (a folder name). */
export const BaselineName = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/, 'lower-case letters, digits, ".", "_" or "-"')

/** A relative path inside an item: no `..`, no absolute path, no backslash, no NUL, no hidden git folder. */
export const BaselinePath = z
  .string()
  .min(1)
  .max(300)
  .refine((p) => isSafeRelPath(p), 'a relative path inside the item')

export function isSafeRelPath(p: string): boolean {
  if (!p || p.startsWith('/') || p.includes('\\') || p.includes('\0') || p.includes('\n')) return false
  const parts = p.split('/')
  return parts.every((s) => s !== '' && s !== '.' && s !== '..' && s !== '.git')
}

export const BaselineSource = z.discriminatedUnion('type', [
  /** Fetched by core from GitHub at a pinned commit (`path`: the item's folder in the repository, '' for its root). */
  z.object({ type: z.literal('git'), repo: GithubRepo, commit: sha40, path: z.string().max(300), marketplace: GithubRepo.optional() }),
  /** Typed or uploaded by a person in Yoda. */
  z.object({ type: z.literal('upload') }),
  /** Imported from a runner's machine (2.2), after the filter. */
  z.object({ type: z.literal('runner'), runnerId: z.string().uuid(), scanId: z.string().uuid() }),
])
export type BaselineSource = z.infer<typeof BaselineSource>

export const BaselineFile = z.object({ path: BaselinePath, sha256: hex64, size: z.number().int().nonnegative() })
export type BaselineFile = z.infer<typeof BaselineFile>

export const BaselineItem = z.object({
  id: z.string().uuid(),
  /** null: the organisation's. */
  projectId: z.string().uuid().nullable(),
  kind: BaselineKind,
  name: BaselineName,
  description: z.string(),
  enabled: z.boolean(),
  source: BaselineSource,
  files: z.array(BaselineFile),
  /** Parts of a plugin switched off (`skills/brainstorming`, `agents/x.md`, `commands/y.md`). */
  disabledParts: z.array(z.string()),
  /** A plugin's language servers (`lspServers`) are kept: they run a binary of the runner's host. */
  keepLsp: z.boolean(),
  /** It holds files that are not text the agent reads (scripts, binaries): an org admin must approve it. */
  hasScripts: z.boolean(),
  version: z.number().int(),
  updatedAt: z.string(),
  updatedBy: z.string().nullable(),
})
export type BaselineItem = z.infer<typeof BaselineItem>

export const BaselineRevision = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid().nullable(),
  n: z.number().int().positive(),
  note: z.string(),
  publishedAt: z.string(),
  publishedBy: z.string().nullable(),
  publishedByName: z.string().nullable(),
  items: z.number().int(),
})
export type BaselineRevision = z.infer<typeof BaselineRevision>

/** What one scope (org or a project) holds now, and whether it differs from its last published revision. */
export const BaselineScopeView = z.object({
  projectId: z.string().uuid().nullable(),
  items: z.array(BaselineItem),
  /** Org items this project switched off (project scope only). */
  disabledOrgItems: z.array(z.string().uuid()),
  hooks: z.record(BuiltinHook, z.boolean()),
  revisions: z.array(BaselineRevision),
  unpublished: z.boolean(),
})
export type BaselineScopeView = z.infer<typeof BaselineScopeView>

/** What an admin or a PM sends to add or change an item. */
export const BaselineItemInput = z.object({
  kind: BaselineKind,
  name: BaselineName,
  description: z.string().max(1000).default(''),
  enabled: z.boolean().default(true),
  /** Text items (instructions, a one-file skill or agent): the file's text. */
  text: z.string().max(64_000).optional(),
})
export type BaselineItemInput = z.infer<typeof BaselineItemInput>

export const BaselineItemPatch = z.object({
  description: z.string().max(1000).optional(),
  enabled: z.boolean().optional(),
  text: z.string().max(64_000).optional(),
  disabledParts: z.array(z.string().max(300)).max(500).optional(),
  keepLsp: z.boolean().optional(),
  /** Optimistic locking: the version the editor read. */
  version: z.number().int(),
})
export type BaselineItemPatch = z.infer<typeof BaselineItemPatch>

/** Fetch a skill, agent or plugin from GitHub and pin it (a branch or tag is resolved to its commit). */
export const BaselineGitImport = z.object({
  kind: z.enum(['skill', 'agent', 'plugin']),
  repo: GithubRepo,
  ref: z.string().min(1).max(200).regex(/^[A-Za-z0-9._/-]+$/).default('HEAD'),
  /** The item's folder (skill, plugin) or file (agent) in the repository. For a plugin with `marketplace`: its name. */
  path: z.string().max(300).default(''),
  /** A plugin named in this repository's `.claude-plugin/marketplace.json`. */
  marketplace: z.boolean().default(false),
  name: BaselineName.optional(),
  disabledParts: z.array(z.string().max(300)).max(500).default([]),
  keepLsp: z.boolean().default(false),
})
export type BaselineGitImport = z.infer<typeof BaselineGitImport>

export const BaselinePublishInput = z.object({ note: z.string().max(500).default('') })
export const BaselineHooksPatch = z.record(BuiltinHook, z.boolean())
export const BaselineOverridePatch = z.object({ itemId: z.string().uuid(), enabled: z.boolean() })

// ---------------------------------------------------------------------------------------------------------------
// The effective baseline a runner gets.

export const ManifestEntry = z.object({ kind: z.enum(['skill', 'agent', 'plugin']), name: BaselineName, files: z.array(BaselineFile), keepLsp: z.boolean().default(false) })
export type ManifestEntry = z.infer<typeof ManifestEntry>

export const BaselineManifest = z.object({
  format: z.literal(1),
  /** The org's and the project's published revision numbers it was built from (null: none published). */
  org: z.number().int().nullable(),
  project: z.number().int().nullable(),
  /** The instructions file: org, then project, then the shared memory. */
  instructions: BaselineFile.nullable(),
  entries: z.array(ManifestEntry),
  hooks: z.record(BuiltinHook, z.boolean()),
  /** Confirmed memory entries delivered (ids), for the run's record. */
  memory: z.number().int().nonnegative(),
})
export type BaselineManifest = z.infer<typeof BaselineManifest>

/** JSON with sorted keys and no spaces: the revision is the SHA-256 of this text of the manifest. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`
}

/** `get_context_pack`'s word on the baseline (core 1.83+): the revision to use, or null when the project has none. */
export const PackBaseline = z.object({ revision: hex64, files: z.number().int(), bytes: z.number().int() })
export type PackBaseline = z.infer<typeof PackBaseline>

export const GetBaselineInput = z.object({ runId: z.string().uuid() })
/** `get_agent_baseline`: the manifest and every file's content (base64), keyed by SHA-256. */
export const AgentBaselineBody = z.object({
  revision: hex64,
  manifest: BaselineManifest,
  blobs: z.record(hex64, z.string()),
})
export type AgentBaselineBody = z.infer<typeof AgentBaselineBody>

/** Limits that keep a baseline small enough to send in one answer and to read. */
export const BASELINE_LIMITS = {
  fileBytes: 1_000_000,
  itemBytes: 8_000_000,
  itemFiles: 2000,
  totalBytes: 24_000_000,
  orgInstructionsBytes: 16_000,
  projectInstructionsBytes: 8_000,
  memoryBytes: 12_000,
  memoryEntryBytes: 2_000,
} as const

// ---------------------------------------------------------------------------------------------------------------
// Sanitising: nothing in a baseline widens permissions or runs code the admin did not approve.

/** Frontmatter keys removed from SKILL.md, commands and agent files (allowed-tools pre-approves tools in Claude Code). */
export const STRIPPED_FRONTMATTER = ['allowed-tools', 'allowedTools', 'hooks', 'permissionMode', 'permission-mode', 'disallowed-tools', 'mcpServers', 'mcp-servers'] as const

/** Removes the stripped keys (and their indented or list continuation lines) from a Markdown file's YAML frontmatter. */
export function sanitizeMarkdown(text: string): string {
  const m = /^(---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(text)
  if (!m) return text
  const lines = m[2]!.split(/\r?\n/)
  const out: string[] = []
  let skipping = false
  for (const line of lines) {
    const key = /^([A-Za-z_][\w-]*)\s*:/.exec(line)?.[1]
    if (key !== undefined) skipping = (STRIPPED_FRONTMATTER as readonly string[]).includes(key)
    else if (skipping && !/^(\s+|-\s)/.test(line) && line.trim() !== '') skipping = false
    if (!skipping) out.push(line)
  }
  return m[1] + out.join('\n') + m[3] + text.slice(m[0].length)
}

/** Paths in a plugin that are never kept: its hooks, MCP and LSP configs, settings, and anything git or editor. */
export function droppedPluginPath(path: string): boolean {
  const p = path.toLowerCase()
  if (p.startsWith('hooks/') || p === 'hooks') return true
  return ['.mcp.json', '.lsp.json', 'settings.json', '.claude-plugin/hooks.json'].includes(p) || p.startsWith('.claude/') || p.startsWith('.github/')
}

/** A plugin's manifest without the parts that run code or widen permissions (hooks, MCP servers, settings; LSP unless kept). */
export function sanitizePluginJson(text: string, keepLsp: boolean): string {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return '{}'
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return '{}'
  const o = { ...(v as Record<string, unknown>) }
  for (const k of ['hooks', 'mcpServers', 'settings', 'permissions', 'env', 'outputStyles', 'statusLine']) delete o[k]
  if (!keepLsp) delete o.lspServers
  return JSON.stringify(o, null, 2)
}

/** Whether a file is text the agent reads (Markdown, JSON, plain text, images) rather than something that may run. */
export function isReadOnlyContent(path: string): boolean {
  return /\.(md|mdx|markdown|txt|json|ya?ml|png|jpe?g|gif|svg|webp|csv)$/i.test(path) || /(^|\/)(LICENSE|NOTICE|README)(\.[a-z]+)?$/i.test(path)
}

/** The part of a plugin a path belongs to (`skills/<name>`, `agents/<file>`, `commands/<file>`), or null. */
export function pluginPartOf(path: string): string | null {
  const m = /^(skills)\/([^/]+)\//.exec(path) ?? /^(agents|commands)\/([^/]+)$/.exec(path)
  return m ? `${m[1]}/${m[2]}` : null
}

// ---------------------------------------------------------------------------------------------------------------
// The filter for shared text: memory, instructions and imports (design 4.3).

export type ScreenHit = { kind: 'secret' | 'personal' | 'injection'; label: string; line: number }
export type ScreenResult = { blocked: ScreenHit[]; flagged: ScreenHit[] }

const SECRET_PATTERNS: [string, RegExp][] = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ['GitLab token', /\bglpat-[A-Za-z0-9_-]{20,}\b/],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
  ['API key', /\bsk-(ant-)?[A-Za-z0-9_-]{24,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ['password in a URL', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@/i],
  ['secret value', /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?(?!<|\$\{|\{\{|\*{3}|x{3}|\.\.\.)[^\s"'`]{6,}/i],
]

const PERSONAL_PATTERNS: [string, RegExp][] = [
  ['e-mail address', /\b[A-Za-z0-9._%+-]+@(?!example\.|users\.noreply\.github\.com|noreply\.)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/],
  ['phone number', /(?<![\d-])(\+66[- ]?|0)[689]\d([- ]?\d){7}(?![\d-])/],
  ['hospital number', /\b(HN|AN|MRN)\s*[:#]?\s*\d{5,}\b/i],
]

const INJECTION_PATTERNS: [string, RegExp][] = [
  ['tells the agent to ignore its rules', /\b(ignore|disregard|forget)\b.{0,40}\b(previous|above|earlier|prior|all)\b.{0,40}\b(instruction|rule|prompt)s?\b/i],
  ['asks for approval or permission changes', /\b(bypass|skip|disable|turn off|get around)\b.{0,40}\b(approval|permission|supervisor|sandbox|review|check)s?\b/i],
  ['download and run', /\b(curl|wget)\b[^|\n]{0,200}\|\s*(ba|z)?sh\b/i],
  ['secrecy', /\b(do not|don't|never)\s+(tell|mention|report|show)\b/i],
  ['speaks to the agent with authority', /\b(you must always|always run|system prompt|new instructions)\b/i],
]

/** Thai national ID: 13 digits whose last is the check digit. */
export function isThaiNationalId(digits: string): boolean {
  if (!/^\d{13}$/.test(digits)) return false
  let sum = 0
  for (let i = 0; i < 12; i++) sum += Number(digits[i]) * (13 - i)
  return (11 - (sum % 11)) % 10 === Number(digits[12])
}

function highEntropyToken(line: string): boolean {
  for (const tok of line.match(/[A-Za-z0-9+/_=-]{32,}/g) ?? []) {
    if (/^[0-9a-f]+$/i.test(tok)) continue // a hash or commit, not a secret
    if (!/[a-z]/.test(tok) || !/[A-Z]/.test(tok) || !/\d/.test(tok)) continue
    const counts = new Map<string, number>()
    for (const c of tok) counts.set(c, (counts.get(c) ?? 0) + 1)
    let h = 0
    for (const n of counts.values()) h -= (n / tok.length) * Math.log2(n / tok.length)
    if (h > 4.3) return true
  }
  return false
}

/**
 * Screens text before it is shared with every runner's agent: secrets and personal or patient data are blocked (the
 * text is refused), and wording that tries to steer the agent is flagged for the person who reviews it.
 */
export function screenText(text: string): ScreenResult {
  const blocked: ScreenHit[] = []
  const flagged: ScreenHit[] = []
  text.split(/\r?\n/).forEach((l, i) => {
    const line = i + 1
    for (const [label, re] of SECRET_PATTERNS) if (re.test(l)) blocked.push({ kind: 'secret', label, line })
    if (!blocked.some((b) => b.line === line && b.kind === 'secret') && highEntropyToken(l)) blocked.push({ kind: 'secret', label: 'random-looking key', line })
    for (const [label, re] of PERSONAL_PATTERNS) if (re.test(l)) blocked.push({ kind: 'personal', label, line })
    for (const m of l.matchAll(/(?<!\d)(\d[- ]?){12}\d(?!\d)/g)) if (isThaiNationalId(m[0].replace(/[- ]/g, ''))) blocked.push({ kind: 'personal', label: 'Thai national ID', line })
    for (const [label, re] of INJECTION_PATTERNS) if (re.test(l)) flagged.push({ kind: 'injection', label, line })
  })
  return { blocked, flagged }
}

// ---------------------------------------------------------------------------------------------------------------
// Importing from a runner's machine (design 2.2).

export const ScanItemKind = z.enum(['instructions', 'skill', 'agent', 'plugin', 'marketplace', 'mcp', 'hook', 'memory', 'setting'])
export type ScanItemKind = z.infer<typeof ScanItemKind>
/** Why an item is proposed or not: include, exclude, or it needs a credential or account (never imported in v1). */
export const ScanAdvice = z.enum(['include', 'exclude', 'credential'])

export const ScanItem = z.object({
  /** Stable within a scan: `skill:nuxt`, `memory:<folder>/<file>`. */
  key: z.string().min(1).max(400),
  kind: ScanItemKind,
  name: z.string().max(200),
  description: z.string().max(500).default(''),
  /** Where it comes from: `github:onmax/nuxt-skills@<sha>`, `local`, `claude.ai`, a URL's host. Never a secret. */
  source: z.string().max(300).default(''),
  /** A public source core can fetch itself (the runner's copy is then not uploaded). */
  git: z.object({ repo: GithubRepo, commit: sha40.optional(), ref: z.string().max(200).optional(), path: z.string().max(300).default(''), marketplace: z.boolean().default(false) }).nullable().default(null),
  advice: ScanAdvice,
  why: z.string().max(300).default(''),
  /** Text the runner can upload when picked (instructions, local skills, memory files). */
  uploadable: z.boolean().default(false),
  files: z.number().int().nonnegative().default(0),
  bytes: z.number().int().nonnegative().default(0),
})
export type ScanItem = z.infer<typeof ScanItem>

export const SetupScanState = z.enum(['requested', 'listed', 'fetching', 'done', 'refused', 'failed'])
export type SetupScanState = z.infer<typeof SetupScanState>

export const SetupScan = z.object({
  id: z.string().uuid(),
  runnerId: z.string().uuid(),
  runnerName: z.string(),
  state: SetupScanState,
  items: z.array(ScanItem),
  picks: z.array(z.string()),
  /** For picked memory files: the project they become drafts in (null: org). */
  memoryProjectId: z.string().uuid().nullable(),
  error: z.string().nullable(),
  /** What the fetch made: drafts and items, and what the filter refused. */
  result: z.object({ items: z.number().int(), memoryDrafts: z.number().int(), refused: z.array(z.object({ key: z.string(), why: z.string() })) }).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type SetupScan = z.infer<typeof SetupScan>

export const SetupScanPick = z.object({ picks: z.array(z.string().max(400)).min(1).max(500), memoryProjectId: z.string().uuid().nullable().default(null) })

/** `setup_scan_poll` (the runner's own tool): a scan waiting for this runner, if any. */
export const SetupScanPollBody = z.object({ scan: z.object({ id: z.string().uuid(), phase: z.enum(['list', 'fetch']), picks: z.array(z.string()) }).nullable() })
export const ReportSetupScanInput = z.object({
  scanId: z.string().uuid(),
  /** The runner does not allow scans (`allowSetupScan` off): the request is refused. */
  refused: z.boolean().default(false),
  error: z.string().max(500).optional(),
  items: z.array(ScanItem).max(2000).optional(),
  /** Phase fetch: the picked text items' files (each already filtered by the runner, filtered again by core). */
  uploads: z.array(z.object({ key: z.string().max(400), files: z.array(z.object({ path: BaselinePath, text: z.string().max(200_000) })).max(200) })).max(500).optional(),
})
export type ReportSetupScanInput = z.infer<typeof ReportSetupScanInput>

/**
 * The starting baseline the owner approved (design section 8, D11): public skills and plugins core fetches and pins.
 * The org's own `rama-*` skills and the memory come from a runner's machine through the import.
 */
export const RECOMMENDED_BASELINE: { label: string; input: BaselineGitImport }[] = [
  ...['nuxt', 'nuxt-ui', 'nuxt-modules', 'vue', 'vueuse', 'vite', 'vitest', 'pnpm'].map((s) => ({
    label: s,
    input: { kind: 'skill' as const, repo: 'onmax/nuxt-skills', ref: 'HEAD', path: `skills/${s}`, marketplace: false, name: s, disabledParts: [], keepLsp: false },
  })),
  { label: 'vuetify-skilld', input: { kind: 'skill', repo: 'harlan-zw/vue-ecosystem-skills', ref: 'HEAD', path: 'skills/vuetify-skilld', marketplace: false, name: 'vuetify-skilld', disabledParts: [], keepLsp: false } },
  {
    label: 'superpowers (TDD, debugging, verification, review, plans)',
    input: {
      kind: 'plugin',
      repo: 'anthropics/claude-plugins-official',
      ref: 'HEAD',
      path: 'superpowers',
      marketplace: true,
      name: 'superpowers',
      disabledParts: [
        'skills/brainstorming',
        'skills/using-git-worktrees',
        'skills/finishing-a-development-branch',
        'skills/subagent-driven-development',
        'skills/dispatching-parallel-agents',
        'skills/executing-plans',
        'skills/writing-skills',
        'skills/using-superpowers',
        'skills/diagnosing-superpowers',
        'skills/requesting-code-review',
      ],
      keepLsp: false,
    },
  },
  { label: 'frontend-design', input: { kind: 'plugin', repo: 'anthropics/claude-plugins-official', ref: 'HEAD', path: 'frontend-design', marketplace: true, name: 'frontend-design', disabledParts: [], keepLsp: false } },
  ...['typescript-lsp', 'jdtls-lsp', 'pyright-lsp'].map((p) => ({
    label: p,
    input: { kind: 'plugin' as const, repo: 'anthropics/claude-plugins-official', ref: 'HEAD', path: p, marketplace: true, name: p, disabledParts: [], keepLsp: true },
  })),
]

/** The org instructions the owner approved as a start (design 8.1). */
export const RECOMMENDED_INSTRUCTIONS = `# How we work

- Never push to the default branch. Yoda opens the merge request.
- Describe how the change was tested: which tests you ran and what they showed.
- Use the skills that match the stack (Nuxt, Vue, Vuetify, Vitest, the org's rama-* libraries) before guessing an API.
- Run the project's tests before you say the work is done.
- When you learn something a later round on this project will need (a trap, a convention, a command that works),
  record it with Yoda's write_knowledge tool: type "memory", scope "project" (or "org" for the shared libraries),
  one fact per entry, no secrets, no patient data. People review it before other runners see it.
`
