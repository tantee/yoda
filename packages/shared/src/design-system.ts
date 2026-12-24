import { z } from 'zod'

/**
 * A project's design system (1.118.0, docs/design/design-system-structure.md): the typed half of the project's one
 * DESIGN.md document. The document is a knowledge entry (`topic: 'design'`): Markdown for people, ending in one fenced
 * block (```json design-system) that holds this structure. The Markdown is the only copy, so a person who edits it edits
 * the tokens too and the two never disagree. Read it with `splitDesignDoc`; write it with `joinDesignDoc`.
 */
export const DESIGN_SYSTEM_SCHEMA = 1

export const DESIGN_SYSTEM_LIMITS = { apps: 5, colors: 80, typography: 30, scale: 40, components: 80, variants: 30, patterns: 40, menu: 40 } as const

const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\r\n]*$/)
const text = (max: number) => z.string().trim().max(max)

/** A repository path without a leading `./` or `/`, and never one that climbs out of the repository. */
const RepoPath = z
  .string()
  .trim()
  .max(1000)
  .transform((p) => p.replace(/^\.?\/+/, ''))
  .pipe(z.string().min(1).regex(/^[^\r\n]*$/).refine((p) => !p.split('/').includes('..'), 'path leaves the repository'))

/** The file a value was read from. */
export const DesignSource = z.object({
  repo: line(300),
  path: RepoPath,
  line: z.number().int().min(1).max(10_000_000).optional(),
})
export type DesignSource = z.infer<typeof DesignSource>

/** Every value names its source; `guess: true` marks one the code does not state (read off usage, a default, a likeness). */
const sourced = { source: DesignSource, guess: z.boolean().default(false) }

/** Do the brackets nest and the quotes close? An open one would swallow the rules after the value. */
export function closesItself(value: string): boolean {
  const open: string[] = []
  let quote = ''
  for (const c of value) {
    if (quote) quote = c === quote ? '' : quote
    else if (c === '"' || c === "'") quote = c
    else if (c === '(' || c === '[') open.push(c === '(' ? ')' : ']')
    else if ((c === ')' || c === ']') && open.pop() !== c) return false
  }
  return !quote && !open.length
}

/**
 * A CSS value as the code has it (`#0b2545`, `rgb(11 37 69)`, `0.5rem`, `0 1px 2px rgba(0,0,0,.1)`). One line that can
 * not close a declaration or a tag, leave a bracket or quote open, nor load anything. It may still mean nothing outside
 * the project (`var(--x)`, `calc()`): a consumer that needs a colour or a length parses it again. A number is read as text.
 */
export const DesignValue = z
  .preprocess((v) => (typeof v === 'number' ? String(v) : v), z.string().trim().min(1).max(200).regex(/^[^;{}<>\\\r\n]*$/, 'not a single CSS value'))
  .refine(closesItself, 'an open bracket or quote')
  .refine((v) => !/url\s*\(|expression\s*\(|\/\*|\*\/|@import|javascript:/i.test(v), 'not a plain CSS value')

/** What a colour is for, so a consumer finds "the primary colour" whatever the project calls it. */
export const DESIGN_COLOR_ROLES = ['background', 'surface', 'text', 'text-muted', 'primary', 'on-primary', 'secondary', 'accent', 'border', 'success', 'warning', 'error', 'info', 'other'] as const

export const DesignColor = z.object({
  name: line(80),
  value: DesignValue,
  /** The value in dark mode; null when the app has none or it is the same. */
  dark: DesignValue.nullable().default(null),
  role: z.enum(DESIGN_COLOR_ROLES).default('other'),
  use: text(300).default(''),
  ...sourced,
})
export const DesignScale = z.object({
  name: line(80),
  value: DesignValue,
  dark: DesignValue.nullable().default(null),
  use: text(300).default(''),
  ...sourced,
})
export const DesignType = z.object({
  name: line(80),
  family: DesignValue.nullable().default(null),
  size: DesignValue.nullable().default(null),
  weight: DesignValue.nullable().default(null),
  lineHeight: DesignValue.nullable().default(null),
  letterSpacing: DesignValue.nullable().default(null),
  use: text(300).default(''),
  ...sourced,
})
export const DesignPackage = z.object({ name: line(120), version: text(60).default(''), ...sourced })
export const DesignComponent = z.object({
  name: line(120),
  variants: z.array(line(120)).max(DESIGN_SYSTEM_LIMITS.variants).default([]),
  use: text(500).default(''),
  ...sourced,
})
export const DESIGN_PATTERN_KINDS = ['layout', 'navigation', 'form', 'table', 'dialog', 'other'] as const
export const DesignPattern = z.object({
  kind: z.enum(DESIGN_PATTERN_KINDS).default('other'),
  name: line(120),
  description: text(1000).default(''),
  ...sourced,
})

const value = DesignValue.optional()
/**
 * A group of the kit: its values, the file they were read from, and whether they are a guess. `except` names the fields
 * read from another file or guessed when the rest are not, so every value has a source (`kitSource`).
 */
const kitGroup = <T extends z.ZodRawShape>(shape: T) =>
  z.object({
    ...shape,
    ...sourced,
    except: z.record(z.string().max(40), z.object({ source: DesignSource.optional(), guess: z.boolean().optional() })).optional(),
  })
const KitText = z.object({ size: value, weight: value, lineHeight: value })
const KIT_BUTTON = ['solid', 'outline', 'tonal', 'text'] as const

/**
 * What a drawn screen needs beyond named scales: the sizes and look of the real controls and the shell around a page
 * (docs/design/design-system-structure.md). Every group and every value is optional.
 */
export const DesignKit = z.object({
  text: kitGroup({ h1: KitText.optional(), h2: KitText.optional(), h3: KitText.optional(), body: KitText.optional(), small: KitText.optional() }).optional(),
  button: kitGroup({
    height: value, radius: value, padX: value, size: value, weight: value,
    uppercase: z.boolean().optional(),
    primary: z.enum(KIT_BUTTON).optional(),
    secondary: z.enum(KIT_BUTTON).optional(),
  }).optional(),
  field: kitGroup({ height: value, radius: value, variant: z.enum(['outlined', 'filled', 'underlined']).optional(), label: z.enum(['above', 'floating', 'left']).optional() }).optional(),
  table: kitGroup({ rowHeight: value, headBg: value, headText: value, headWeight: value, lines: z.enum(['rows', 'grid', 'none']).optional(), striped: z.boolean().optional() }).optional(),
  card: kitGroup({ radius: value, padding: value, border: value, shadow: value }).optional(),
  alert: kitGroup({ radius: value, variant: z.enum(['tonal', 'solid', 'outline']).optional() }).optional(),
  /** Checkboxes and radio buttons. */
  choice: kitGroup({ radius: value, height: value }).optional(),
  chip: kitGroup({ radius: value, height: value }).optional(),
  tabs: kitGroup({ radius: value, height: value }).optional(),
  dialog: kitGroup({ radius: value, height: value }).optional(),
  shell: kitGroup({
    kind: z.enum(['sidebar', 'topbar', 'both', 'none']).optional(),
    navWidth: value, barHeight: value, itemRadius: value,
    navBg: value, navText: value, activeBg: value, activeText: value, barBg: value, barText: value,
    /** The product's name as the interface shows it, and the main menu: text for people, not values. */
    brand: text(80).optional(),
    menu: z.array(z.object({ label: line(60), icon: line(80).nullable().default(null) })).max(DESIGN_SYSTEM_LIMITS.menu).optional(),
  }).optional(),
  content: kitGroup({ maxWidth: value, density: z.enum(['comfortable', 'compact']).optional() }).optional(),
})
export type DesignKit = z.infer<typeof DesignKit>
export type DesignKitGroup = keyof DesignKit

/** Where one value of a kit group was read, and whether it is a guess. */
export function kitSource(group: { source: DesignSource; guess: boolean; except?: Record<string, { source?: DesignSource; guess?: boolean }> }, field: string): { source: DesignSource; guess: boolean } {
  const own = group.except?.[field]
  return { source: own?.source ?? group.source, guess: own?.guess ?? group.guess }
}

/** One user interface of the project (a repository may hold more than one). */
export const DesignApp = z.object({
  /** `group/app`, as the project links it. */
  repo: line(300),
  name: line(120),
  /** The project's main interface, the one a new screen belongs to unless said otherwise: at most one app. */
  primary: z.boolean().default(false),
  /** The design file it was read from first (a DESIGN.md or similar); null when derived from the code alone. */
  designFile: RepoPath.nullable().default(null),
  modes: z.array(z.enum(['light', 'dark'])).min(1).max(2).default(['light']),
  library: DesignPackage.nullable().default(null),
  icons: DesignPackage.nullable().default(null),
  colors: z.array(DesignColor).max(DESIGN_SYSTEM_LIMITS.colors).default([]),
  typography: z.array(DesignType).max(DESIGN_SYSTEM_LIMITS.typography).default([]),
  spacing: z.array(DesignScale).max(DESIGN_SYSTEM_LIMITS.scale).default([]),
  radius: z.array(DesignScale).max(DESIGN_SYSTEM_LIMITS.scale).default([]),
  shadow: z.array(DesignScale).max(DESIGN_SYSTEM_LIMITS.scale).default([]),
  components: z.array(DesignComponent).max(DESIGN_SYSTEM_LIMITS.components).default([]),
  patterns: z.array(DesignPattern).max(DESIGN_SYSTEM_LIMITS.patterns).default([]),
  /** The languages the interface is written in, first the main one, and how it words things. */
  wording: z.object({ languages: z.array(line(20)).max(10).default([]), notes: text(1000).default(''), ...sourced }).nullable().default(null),
  kit: DesignKit.optional(),
})
export type DesignApp = z.infer<typeof DesignApp>

export const DesignSystem = z.object({
  schema: z.literal(DESIGN_SYSTEM_SCHEMA).default(DESIGN_SYSTEM_SCHEMA),
  apps: z
    .array(DesignApp)
    .min(1)
    .max(DESIGN_SYSTEM_LIMITS.apps)
    .refine((apps) => apps.filter((a) => a.primary).length <= 1, 'more than one app is primary'),
})
export type DesignSystem = z.infer<typeof DesignSystem>

const HEADING = '## Design tokens'
/** The tokens block: a fence of its own at the start of a line, closed by the first bare fence after it. */
const BLOCK = /(?:^|\n)(?:## Design tokens[ \t]*\n+)?```json design-system[ \t]*\n([\s\S]*?)\n```[ \t]*(?=\n|$)/g

export type DesignDoc = {
  /** The Markdown without the tokens block. */
  prose: string
  design: DesignSystem | null
  /** Why there is no `design`: `missing` (no block), or what is wrong with it. */
  error: string | null
}

/** The first problems of a zod error in one line (`apps.0.colors.2.value: not a single CSS value`). */
export const designIssues = (e: z.ZodError, max = 5): string =>
  e.issues.slice(0, max).map((i) => `${i.path.join('.') || 'design'}: ${i.message}`).join('; ')

/** Splits the document into its prose and its typed tokens. Never throws. */
export function splitDesignDoc(markdown: string): DesignDoc {
  const md = markdown.replace(/\r\n/g, '\n')
  const blocks = [...md.matchAll(BLOCK)]
  const prose = md.replace(BLOCK, '').trim()
  const last = blocks.at(-1)
  if (!last) return { prose, design: null, error: 'missing' }
  let raw: unknown
  try {
    raw = JSON.parse(last[1]!)
  } catch (e) {
    return { prose, design: null, error: e instanceof Error ? e.message : 'not JSON' }
  }
  const p = DesignSystem.safeParse(raw)
  return p.success ? { prose, design: p.data, error: null } : { prose, design: null, error: designIssues(p.error) }
}

/** The document as it is stored and downloaded: the prose, then the tokens block (any block already in the prose is dropped). */
export function joinDesignDoc(prose: string, design: DesignSystem): string {
  return `${splitDesignDoc(prose).prose}\n\n${HEADING}\n\n\`\`\`json design-system\n${JSON.stringify(design, null, 2)}\n\`\`\`\n`
}

/** The files the tokens were read from, once each, the ones cited most first (they become the entry's sources). */
export function designSources(design: DesignSystem): { repo: string; path: string }[] {
  const count = new Map<string, { repo: string; path: string; n: number }>()
  const add = (repo: string, path: string) => {
    const key = `${repo.toLowerCase()}:${path}`
    const at = count.get(key)
    if (at) at.n++
    else count.set(key, { repo, path, n: 1 })
  }
  for (const a of design.apps) {
    if (a.designFile) add(a.repo, a.designFile)
    const items = [a.library, a.icons, a.wording, ...a.colors, ...a.typography, ...a.spacing, ...a.radius, ...a.shadow, ...a.components, ...a.patterns]
    for (const i of items) if (i) add(i.source.repo, i.source.path)
    for (const g of Object.values(a.kit ?? {})) {
      add(g.source.repo, g.source.path)
      for (const x of Object.values(g.except ?? {})) if (x.source) add(x.source.repo, x.source.path)
    }
  }
  return [...count.values()].sort((a, b) => b.n - a.n).map(({ repo, path }) => ({ repo, path }))
}

/** `GET /projects/:id/design-system`: the project's design document in force, or its first draft while none is confirmed. */
export const ProjectDesignSystem = z.object({
  entryId: z.string().uuid(),
  version: z.number().int(),
  status: z.enum(['draft', 'confirmed']),
  title: z.string(),
  /** The whole document (what "download DESIGN.md" saves). */
  markdown: z.string(),
  /** Null when the block in the document can not be read. */
  design: DesignSystem.nullable(),
  updatedAt: z.string(),
  /** Marked "do not send to AI": an AI feature must not read it. */
  noAi: z.boolean(),
  /** A proposed new version waiting for a person. */
  proposalId: z.string().uuid().nullable(),
})
export type ProjectDesignSystem = z.infer<typeof ProjectDesignSystem>
