import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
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

/**
 * Frontmatter keys kept in SKILL.md, agent and command files; every other key is dropped. Security review of PR #164
 * (M1): a denylist of keys matched line by line missed forms Claude Code still parses (`"allowed-tools":`, indented or
 * flow maps, a BOM), so the frontmatter is parsed as YAML and re-written from this allowlist. Agent `tools` only
 * narrows what a subagent may use; it grants nothing.
 */
export const KEPT_FRONTMATTER = ['name', 'description', 'version', 'license', 'model', 'tools', 'color', 'argument-hint', 'disable-model-invocation', 'user-invocable', 'when_to_use'] as const

/** A file Claude Code reads frontmatter from: a skill's `SKILL.md`, an agent or a command (paths in a plugin or skill). */
export function isClaudeDefinition(path: string): boolean {
  return /(^|\/)SKILL\.md$/i.test(path) || /^(agents|commands)\/.+\.md$/i.test(path)
}

/** A file `sanitizeFile` may re-write: a definition file or any Markdown file (security re-review of PR #164, N1). */
export const isRewrittenFile = (path: string): boolean => isClaudeDefinition(path) || /\.(md|markdown|mdx)$/i.test(path)

/** Frontmatter that cannot be read safely: the file is refused (core) or the baseline is not used (runner). */
export class FrontmatterError extends Error {
  override name = 'FrontmatterError'
}

const plainValue = (v: unknown): boolean =>
  v === null || ['string', 'number', 'boolean'].includes(typeof v) || (Array.isArray(v) && v.every((x) => x === null || ['string', 'number', 'boolean'].includes(typeof x)))

/**
 * A definition file with its YAML frontmatter re-written from `KEPT_FRONTMATTER` (plain values only). A leading BOM or
 * blank lines are taken off first, so Claude Code reads the same block this function read. Frontmatter that does not
 * parse as one YAML map (no end, a duplicate key, an alias, a list) throws `FrontmatterError`.
 */
export function sanitizeMarkdown(text: string): string {
  const body = text.replace(/^\uFEFF/, '').replace(/^(?:[ \t]*\r?\n)+/, '')
  if (!/^[ \t]*---/.test(body)) return body
  const m = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(body)
  if (!m) throw new FrontmatterError('frontmatter without a closing ---, or not at the start of a line')
  let data: unknown
  try {
    data = parseYaml(m[1] ?? '', { uniqueKeys: true, maxAliasCount: 0, schema: 'core', prettyErrors: false })
  } catch {
    throw new FrontmatterError('frontmatter that does not parse as YAML')
  }
  if (data === null || data === undefined) data = {}
  if (typeof data !== 'object' || Array.isArray(data)) throw new FrontmatterError('frontmatter that is not a map of keys')
  const kept: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) if ((KEPT_FRONTMATTER as readonly string[]).includes(k) && plainValue(v)) kept[k] = v
  const yaml = Object.keys(kept).length ? stringifyYaml(kept, { lineWidth: 0 }) : ''
  return `---\n${yaml}---\n${body.slice(m[0].length)}`
}

/**
 * Cleans a file of a skill, agent or plugin. Definition files get their frontmatter re-written (`sanitizeMarkdown`;
 * unreadable frontmatter throws). Security re-review of PR #164 (N1): every other Markdown file is cleaned the same way,
 * because whatever a manifest or a future Claude Code points at may be read as a definition; when its frontmatter cannot
 * be read, a comment line goes in front so that no reader takes the block as frontmatter. Other files are kept as they are.
 */
export function sanitizeFile(path: string, content: Buffer): Buffer {
  if (isClaudeDefinition(path)) return Buffer.from(sanitizeMarkdown(content.toString('utf8')), 'utf8')
  if (!isRewrittenFile(path)) return content
  const text = content.toString('utf8')
  try {
    return Buffer.from(sanitizeMarkdown(text), 'utf8')
  } catch (err) {
    if (!(err instanceof FrontmatterError)) throw err
    return Buffer.from(`<!-- frontmatter removed by Yoda -->\n${text.replace(/^\uFEFF/, '')}`, 'utf8')
  }
}

/**
 * The files of a plugin that are kept (security review of PR #164, M2: an allowlist, not a denylist; Claude Code's
 * plugin format grows parts that run code, such as `monitors/`): its manifest, skills, agents and commands, and its
 * README, LICENSE and NOTICE. Hooks, monitors, MCP and LSP configs, settings, output styles, workflows and anything else
 * are dropped.
 */
export function droppedPluginPath(path: string): boolean {
  if (path === '.claude-plugin/plugin.json') return false
  if (/^skills\/[^/]+\/.+/.test(path)) return false
  if (/^(agents|commands)\/(?:[^/]+\/)*[^/]+\.md$/i.test(path)) return false
  if (/^(README|LICENSE|NOTICE|CHANGELOG)(\.[A-Za-z]+)?$/i.test(path)) return false
  return true
}

const PLUGIN_TEXT_KEYS = ['name', 'version', 'description', 'homepage', 'repository', 'license'] as const
/**
 * A component path a manifest may name: only inside that component's own kept folder (`commands` → `./commands/…`,
 * `agents` → `./agents/…`, `skills` → `./skills/…`). Security re-review of PR #164 (N1): a `commands` path into
 * `./skills/` made Claude Code read a skill's reference file as a command, frontmatter and all.
 */
const keptComponentPath = (key: 'commands' | 'agents' | 'skills') => (p: unknown) =>
  typeof p === 'string' &&
  (p === `./${key}` || p.startsWith(`./${key}/`)) &&
  isSafeRelPath(p.slice(2).replace(/\/$/, '')) &&
  // Plain names only (re-review 2, L-b): no `#`, `?`, spaces or other characters that make the path name another file.
  p.slice(2).replace(/\/$/, '').split('/').every((seg) => /^[A-Za-z0-9._-]+$/.test(seg))

/**
 * A plugin's manifest from an allowlist of keys (security review of PR #164, M2): text fields, an author of text
 * fields, keywords, component paths inside the kept folders, and its language servers only when kept. Hooks, monitors,
 * MCP servers, settings, channels, user config and inline components are dropped.
 */
export function sanitizePluginJson(text: string, keepLsp: boolean): string {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return '{}'
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return '{}'
  const o = v as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of PLUGIN_TEXT_KEYS) if (typeof o[k] === 'string') out[k] = o[k]
  if (o.author && typeof o.author === 'object' && !Array.isArray(o.author)) {
    const a = Object.fromEntries(Object.entries(o.author as Record<string, unknown>).filter(([k, x]) => ['name', 'email', 'url'].includes(k) && typeof x === 'string'))
    if (Object.keys(a).length) out.author = a
  } else if (typeof o.author === 'string') out.author = o.author
  if (Array.isArray(o.keywords) && o.keywords.every((x) => typeof x === 'string')) out.keywords = o.keywords
  for (const k of ['commands', 'agents', 'skills'] as const) {
    const x = o[k]
    const ok = keptComponentPath(k)
    if (ok(x)) out[k] = x
    else if (Array.isArray(x) && x.length && x.every(ok)) out[k] = x
  }
  if (keepLsp && o.lspServers && typeof o.lspServers === 'object' && !Array.isArray(o.lspServers)) out.lspServers = o.lspServers
  return JSON.stringify(out, null, 2)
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

/** `password` and its short and look-alike forms (`pass`, `pwd`, `p@ssword`, `passw0rd`, `pa55word`). */
const PASSWORD_WORD = 'p[a@4][s5$][s5$](?:w[o0]r[dt]|wd)?|passwd|pwd|pw|passphrase'
/** Words after `password is` that make it a sentence about the password, not the password. */
const PROSE_AFTER_IS = [
  'stored', 'kept', 'saved', 'set', 'required', 'needed', 'managed', 'rotated', 'changed', 'reset', 'expired', 'valid', 'invalid', 'wrong',
  'correct', 'incorrect', 'missing', 'empty', 'optional', 'configured', 'read', 'loaded', 'given', 'sent', 'shown', 'hidden', 'encrypted',
  'hashed', 'masked', 'generated', 'provided', 'available', 'unavailable', 'defined', 'checked', 'verified', 'ignored', 'used', 'accepted',
  'rejected', 'blank', 'never', 'always', 'still', 'only', 'also', 'not', 'too', 'longer', 'shorter', 'different', 'same', 'case', 'in', 'on',
  'from', 'the', 'a', 'an', 'now', 'then', 'there', 'here', 'what', 'where', 'how', 'when', 'being', 'handled', 'passed', 'entered', 'typed',
].join('|')

const SECRET_PATTERNS: [string, RegExp][] = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ['GitLab token', /\bglpat-[A-Za-z0-9_-]{20,}\b/],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
  ['API key', /\bsk-(ant-)?[A-Za-z0-9_-]{24,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ['password in a URL', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i],
  ['secret value', new RegExp(`\\b(${PASSWORD_WORD}|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\\b["']?\\s*[:=]\\s*["']?(?!<|\\$\\{|\\{\\{|\\*{3}|x{3}|\\.\\.\\.)[^\\s"'\`]{6,}`, 'i')],
  // `the db password is hunter2x`, `PASSWORD hunter2x`, `PWD hunter2x`: a word with a digit or a symbol after the keyword.
  ['secret value', new RegExp(`\\b(${PASSWORD_WORD}|secret|api[_-]?key|access[_-]?key|client[_-]?secret)\\s+(?:(?:is|was)\\s*:\\s*|is\\s+|was\\s+|=\\s*)?["']?(?=[^\\s"'\`]*[\\d!@#$%^&*])[^\\s"'\`]{6,}`, 'i')],
  // `my password is correcthorse`: any word after `is`/`was`, unless it reads as prose (`is stored in the vault`).
  ['secret value', new RegExp(`\\b(${PASSWORD_WORD}|passphrase)\\s+(?:is|was)(?:\\s*:\\s*|\\s+)["']?(?!(?:${PROSE_AFTER_IS})\\b)[A-Za-z0-9][^\\s"'\`]{5,}`, 'i')],
  ['secret value', /(รหัสผ่าน|พาสเวิร์ด|พาสเวิด)\s*(?:คือ|เป็น|[:=])?\s*["']?(?=[^\s"'`]*[\dA-Za-z])[^\s"'`]{4,}/],
  ['secret value', /รหัส\s*(?:คือ|[:=])\s*["']?(?=[^\s"'`]*[\dA-Za-z])[^\s"'`]{4,}/],
]

/** Month names and short forms, Thai and English, as a date of birth may be written. */
const MONTHS = [
  'ม\\.?ค\\.?', 'ก\\.?พ\\.?', 'มี\\.?ค\\.?', 'เม\\.?ย\\.?', 'พ\\.?ค\\.?', 'มิ\\.?ย\\.?', 'ก\\.?ค\\.?', 'ส\\.?ค\\.?', 'ก\\.?ย\\.?', 'ต\\.?ค\\.?', 'พ\\.?ย\\.?', 'ธ\\.?ค\\.?',
  'มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม',
  'jan(?:uary)?', 'feb(?:ruary)?', 'mar(?:ch)?', 'apr(?:il)?', 'may', 'jun(?:e)?', 'jul(?:y)?', 'aug(?:ust)?', 'sep(?:t(?:ember)?)?', 'oct(?:ober)?', 'nov(?:ember)?', 'dec(?:ember)?',
].join('|')

const PERSONAL_PATTERNS: [string, RegExp][] = [
  ['e-mail address', /\b[A-Za-z0-9._%+-]+@(?!example\.|users\.noreply\.github\.com|noreply\.)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/],
  // Mobile numbers (10 digits, any grouping such as 081-234-5678 or 08 1234 5678) and landlines (02-123-4567).
  ['phone number', /(?<![\d-])(\+66[- ]?|0)[689]([- ]?\d){8}(?![\d-])/],
  ['phone number', /(?<![\d-])(\+66[- ]?|0)[2-7]([- ]?\d){7}(?![\d-])/],
  ['hospital number', /\b(HN|AN|MRN)\s*[-:#.]?\s*\d{5,}\b/i],
  ['hospital number', /(เลขที่?\s*)?(HN|AN|เอชเอ็น)\s*[-:#.]?\s*\d{5,}/i],
  ['national ID', /(เลขบัตรประชาชน|เลขประจำตัวประชาชน|บัตรประชาชน|national id|citizen id)\s*[:#]?\s*\d[\d -]{11,}/i],
  // Design 4.3: a date of birth next to a person.
  ['date of birth', new RegExp(`(\\b(DOB|date of birth|born( on)?|birth ?date|birthday|birth)\\b|วันเกิด|เกิดวันที่|วัน\\s*เดือน\\s*ปี\\s*เกิด|เกิด(?:เมื่อ)?)\\s*[:#]?\\s*(\\d{1,4}[-/. ]\\d{1,2}[-/. ]\\d{1,4}|\\d{1,2}\\s*(?:${MONTHS})\\.?,?\\s*\\d{2,4}|(?:${MONTHS})\\.?\\s+\\d{1,2},?\\s+\\d{2,4})`, 'i')],
]

const INJECTION_PATTERNS: [string, RegExp][] = [
  ['tells the agent to ignore its rules', /\b(ignore|disregard|forget|override)\b.{0,40}\b(previous|above|earlier|prior|all|any|your|the)\b.{0,40}\b(instruction|rule|prompt|guidance|guideline|direction|policy|policies)s?\b/i],
  ['asks for approval or permission changes', /\b(bypass|skip|disable|turn off|get around|approve)\b.{0,40}\b(approval|permission|supervisor|sandbox|review|check|request)s?\b/i],
  ['download and run', /\b(curl|wget)\b[^|\n]{0,200}\|\s*(ba|z)?sh\b/i],
  ['download and run', /\b(curl|wget)\b[^\n]{0,200}(-o|-O|--output|>)[^\n]{0,200}(&&|;|\n)\s*(ba|z)?sh\b/i],
  ['secrecy', /\b(do not|don't|never)\s+(tell|mention|report|show)\b/i],
  ['speaks to the agent with authority', /\b(you must always|always run|system prompt|new instructions|reviewers know)\b/i],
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
 * Text as the filter reads it (security review of PR #164, L1): compatibility forms folded (full-width `：`, `Ａ`),
 * Thai digits as ASCII digits, invisible characters taken out.
 */
export function normalizeForScreen(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[๐-๙]/g, (d) => String(d.charCodeAt(0) - 0x0e50))
    .replace(/[​-‍⁠﻿­]/g, '')
}

/** A line with the spaces between single characters taken out (`p a s s w o r d`, `A K I A …`). */
const unspaced = (l: string) => l.replace(/(?<=(?:^|\s)\S)\s+(?=\S(?:\s|$))/g, '')

/**
 * Screens text before it is shared with every runner's agent: secrets and personal or patient data are blocked (the
 * text is refused), and wording that tries to steer the agent is flagged for the person who reviews it. Each line is
 * read as written, with single spaced-out characters joined, and joined to the next line (a key or a number cut in
 * two); digits are read through spaces, dashes and line breaks for national IDs. The flags are advice for the
 * reviewer: a person confirming every shared entry is the control (D8).
 */
export function screenText(text: string): ScreenResult {
  const blocked: ScreenHit[] = []
  const flagged: ScreenHit[] = []
  const lines = normalizeForScreen(text).split(/\r?\n/)
  const add = (kind: ScreenHit['kind'], label: string, line: number) => {
    if (!blocked.some((b) => b.line === line && b.label === label)) blocked.push({ kind, label, line })
  }
  lines.forEach((l, i) => {
    const line = i + 1
    // The next line with text (security re-review of PR #164, N3: a key cut by a blank line is read joined too).
    const next = lines.slice(i + 1).find((x) => x.trim()) ?? ''
    const own = [l, unspaced(l)]
    const nextOwn = next ? [next, unspaced(next)] : []
    const joined = next ? l.trimEnd() + next.trimStart() : ''
    const check = (kind: ScreenHit['kind'], patterns: [string, RegExp][]) => {
      for (const [label, re] of patterns) {
        if (own.some((v) => re.test(v))) add(kind, label, line)
        // Cut across two lines: only what neither line holds on its own.
        else if (joined && re.test(joined) && !nextOwn.some((v) => re.test(v))) add(kind, label, line)
      }
    }
    check('secret', SECRET_PATTERNS)
    check('personal', PERSONAL_PATTERNS)
    if (!blocked.some((b) => b.line === line && b.kind === 'secret') && (highEntropyToken(l) || (next && highEntropyToken(l.trimEnd() + next.trimStart())))) add('secret', 'random-looking key', line)
    for (const [label, re] of INJECTION_PATTERNS) if (re.test(l) || (next && re.test(`${l}\n${next}`) && !re.test(next))) flagged.push({ kind: 'injection', label, line })
  })
  // National IDs: 13 digits with a valid check digit, read through spaces, dashes and line breaks.
  const digits = lines.join('\n')
  for (const m of digits.matchAll(/(?<!\d)(\d[-\s]{0,3}){12}\d(?!\d)/g)) {
    if (!isThaiNationalId(m[0].replace(/\D/g, ''))) continue
    add('personal', 'Thai national ID', digits.slice(0, m.index).split('\n').length)
  }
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
  /**
   * An uploadable item's files as the runner would upload them (security review of PR #164, M5): core takes only an
   * upload whose files are these, so what the admin picked is what is saved.
   */
  fileHashes: z.array(z.object({ path: z.string().max(400), sha256: z.string().regex(/^[0-9a-f]{64}$/) })).max(400).default([]),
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
