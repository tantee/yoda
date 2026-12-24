import { z } from 'zod'
import type { KnowledgeEntry } from './knowledge.js'

/**
 * Knowledge from code, on demand (1.118.0, docs/design/knowledge-refresh.md): what a person asks a read of the linked
 * repositories to look for, where each repository stands, and deciding many proposals at once.
 */

/** What a read looks for. To add one: a key here, its instructions in `KNOWLEDGE_TOPIC_GUIDE`, a label in the portal. */
export const KnowledgeTopic = z.enum(['overview', 'design', 'api', 'data', 'conventions'])
export type KnowledgeTopic = z.infer<typeof KnowledgeTopic>
export const KNOWLEDGE_TOPICS = KnowledgeTopic.options

/** What each topic asks of the agent (English: it goes to the agent). */
export const KNOWLEDGE_TOPIC_GUIDE: Record<KnowledgeTopic, string> = {
  overview:
    'Overview. What the system is and who uses it; architecture, modules and how they fit; key flows, entry points, APIs and the data model in outline; conventions (language and framework, coding style, folder layout, and rules in AGENTS.md, CLAUDE.md, README and docs); build, test and development commands; environment and configuration quirks (names only, never values); and important do and do-not rules the code enforces. At most 20 entries.',
  design: [
    'Design system. Write ONE document for the whole project with one write_knowledge call (type document) that carries `design`, the typed tokens. Yoda keeps one design document per project: when it already exists, the same call proposes its next version, so send the whole document again, keeping what is still true of apps you did not read.',
    'Look first for a DESIGN.md or similar (design-system.md, docs/design*, a style guide, Storybook docs, a tokens file). When there is one it is the main source: check each value in it against the code, use the value the code really has when they differ, and list every difference in the document. When there is none, derive everything from the real code: theme and framework configuration, CSS variables and style sheets, shared components, layouts and locale files.',
    'The body (Markdown) covers, in this order: where it comes from; colour; typography; spacing, radius and shadow; light and dark; component library and version; key components and their variants; the exact sizes and look of the controls and the shell (the kit below); layouts and navigation; form, table and dialog patterns; icons; wording and language (tone, terms, date and number formats). Give the source path next to every value. Mark anything the code does not state as a guess, in the text and with `guess: true`. Never invent a value to fill a gap: say it is missing.',
    'Do not put the JSON in the body: pass it as `design`. Shape: {"schema":1,"apps":[{"repo":"group/app","name":"Portal","designFile":"DESIGN.md"|null,"modes":["light","dark"],"library":{"name":"vuetify","version":"3.10.0","source":S,"guess":false}|null,"icons":(same as library)|null,"colors":[{"name":"primary","value":"#0b2545","dark":"#8fb3e0"|null,"role":R,"use":"buttons, links","source":S,"guess":false}],"typography":[{"name":"body","family":"IBM Plex Sans Thai","size":"16px","weight":"400","lineHeight":"1.6","letterSpacing":null,"use":"","source":S,"guess":false}],"spacing":[T],"radius":[T],"shadow":[T],"components":[{"name":"AppDialog","variants":["confirm","form"],"use":"","source":S,"guess":false}],"patterns":[{"kind":K,"name":"","description":"","source":S,"guess":false}],"wording":{"languages":["th","en"],"notes":"","source":S,"guess":false}|null,"primary":true,"kit":KIT}]}. `primary` marks the interface of the project: at most one app.',
    'KIT says how the real controls look, read from the theme, component defaults and layout files. Every group and every value may be left out; each group present needs source and guess. {"text":{"h1":{"size":"24px","weight":"600","lineHeight":"1.3"},"h2":…,"h3":…,"body":…,"small":…},"button":{"height":"40px","radius":"6px","padX":"16px","size":"14px","weight":"500","uppercase":false,"primary":B,"secondary":B},"field":{"height":"44px","radius":"6px","variant":"outlined|filled|underlined","label":"above|floating|left"},"table":{"rowHeight","headBg","headText","headWeight","lines":"rows|grid|none","striped":false},"card":{"radius","padding","border","shadow"},"alert":{"radius","variant":"tonal|solid|outline"},"choice":{"radius","height"},"chip":{"radius","height"},"tabs":{"radius","height"},"dialog":{"radius","height"},"shell":{"kind":"sidebar|topbar|both|none","navWidth","barHeight","itemRadius","navBg","navText","activeBg","activeText","barBg","barText","brand":"product name","menu":[{"label":"Home","icon":"mdi-home"|null}]},"content":{"maxWidth","density":"comfortable|compact"}}, each group with "source":S,"guess":false. B is solid, outline, tonal or text. When one field of a group comes from another file or is a guess and the rest are not, add "except":{"height":{"source":S,"guess":true}}. In the kit write real colours and lengths, resolved from the variables: not var() or calc(). The menu holds the labels of the main navigation as written in the code, never a person\'s name or data.',
    'S is {"repo":"group/app","path":"src/theme.ts","line":12} (line is optional) and is required on every item. T is {"name":"md","value":"16px","dark":null,"use":"","source":S,"guess":false}. R is one of background, surface, text, text-muted, primary, on-primary, secondary, accent, border, success, warning, error, info, other. K is one of layout, navigation, form, table, dialog, other. One app per user interface; a repository with no interface has none. Values are plain CSS values on one line. When no repository has a user interface, write no document and say so in the report.',
  ].join('\n'),
  api: 'API. The interfaces the code offers and the ones it calls: style (REST, GraphQL, gRPC, events), base paths and versioning, authentication and authorisation, error and paging conventions, and the operations grouped by resource (method and path or operation name, what it does, who may call it, the main request and response fields). One entry per resource group or external system, with the route or schema files as sources; at most 15.',
  data: 'Data model. From migrations, schema files, ORM entities or models: the main tables or collections, what one row means, keys and relations, states and what moves between them, constraints the database enforces, soft delete, retention and audit rules, and which columns hold personal or sensitive data (names of columns only, never values). One entry per area, with the schema files as sources; at most 15.',
  conventions:
    'Conventions. The rules a change has to follow, each with an example path: structure and naming, how a feature is laid out across files, error handling, validation, logging, tests (kinds, where they live, how to run them), formatting and lint rules, commit, branch and review rules, and what CI refuses. Prefer rules the repository states or enforces; mark a pattern you only observed as observed. At most 12 entries.',
}

/** A read takes at most this many repositories, and reviews at most this many entries (the rest wait for the next read). */
export const KNOWLEDGE_READ_MAX_REPOS = 10
export const KNOWLEDGE_REVIEW_MAX = 60

/** `POST /projects/:id/knowledge/onboarding`. An empty body reads every linked repository (at most ten), overview and review. */
export const KnowledgeReadRequest = z
  .object({
    repoIds: z.array(z.string().uuid()).min(1).max(KNOWLEDGE_READ_MAX_REPOS).optional(),
    topics: z.array(KnowledgeTopic).max(KNOWLEDGE_TOPICS.length).default(['overview']),
    /** Check the knowledge Yoda already has against the code. */
    review: z.boolean().default(true),
    note: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.review || v.topics.length > 0, { message: 'nothing to read for', path: ['topics'] })
export type KnowledgeReadRequest = z.infer<typeof KnowledgeReadRequest>

/**
 * The cost guide of one read in USD: $2, and $1 more for each topic past the first. The agent is told the amount; it does
 * not stop a run. A read has no time limit of its own (`AGENT_RUN_IDLE_MINUTES`, `AGENT_RUN_CEILING_MINUTES`).
 */
export function knowledgeReadCostGuide(topics: number): number {
  return 2 + Math.max(0, topics - 1)
}

/** Has the default branch moved since the last read? `unknown`: the code host or the commit read is not known. */
export const RepoReadState = z.enum(['never', 'current', 'moved', 'unknown'])
export type RepoReadState = z.infer<typeof RepoReadState>

/** `GET /projects/:id/knowledge/repos`: each linked repository and its last finished read. */
export const KnowledgeRepoStatus = z.object({
  repoId: z.string().uuid(),
  path: z.string(),
  webUrl: z.string(),
  branch: z.string().nullable(),
  state: RepoReadState,
  readAt: z.string().nullable(),
  /** The commit the last read worked from. */
  readCommit: z.string().nullable(),
  headCommit: z.string().nullable(),
  /** What the last read looked for (empty: it only checked existing knowledge). */
  topics: z.array(KnowledgeTopic),
  /** A read covering it is queued or running. */
  live: z.boolean(),
})
export type KnowledgeRepoStatus = z.infer<typeof KnowledgeRepoStatus>

/** What a waiting draft proposes: knowledge Yoda lacks, a new text for an entry in force, or that an entry is no longer true. */
export const KnowledgeProposalKind = z.enum(['new', 'changed', 'retired'])
export type KnowledgeProposalKind = z.infer<typeof KnowledgeProposalKind>

export function knowledgeProposalKind(e: Pick<KnowledgeEntry, 'status' | 'supersedesId' | 'supersededAt'> & { proposes?: string | null }): KnowledgeProposalKind | null {
  if (e.status !== 'draft' || e.supersededAt) return null
  if (!e.supersedesId) return 'new'
  return e.proposes === 'retire' ? 'retired' : 'changed'
}

/** At most this many entries in one call; the portal sends a larger selection in several. */
export const KNOWLEDGE_DECIDE_MAX = 100

/**
 * `POST /projects/:id/knowledge/decide`: confirm or discard drafts together, each as a person would alone. `kinds` names
 * the kinds the person chose to accept: a `changed` or `retired` proposal is skipped unless its kind is named, so a
 * stale page or script never replaces confirmed text by accident.
 */
export const KnowledgeDecide = z.object({
  action: z.enum(['confirm', 'discard']),
  ids: z.array(z.string().uuid()).min(1).max(KNOWLEDGE_DECIDE_MAX),
  kinds: z.array(KnowledgeProposalKind).default(['new']),
})
export type KnowledgeDecide = z.infer<typeof KnowledgeDecide>

/**
 * Why an entry was left as it is: decided before (`already`), rewritten since the person saw it (`changed`), the entry it
 * would replace changed since the proposal (`conflict`), its kind was not chosen, or the person may not decide it.
 */
export const DecideSkip = z.enum(['already', 'changed', 'conflict', 'not_chosen', 'not_allowed', 'not_found', 'refused'])
export type DecideSkip = z.infer<typeof DecideSkip>
export const KnowledgeDecideResult = z.object({
  done: z.array(z.string().uuid()),
  skipped: z.array(z.object({ id: z.string().uuid(), title: z.string(), reason: DecideSkip })),
})
export type KnowledgeDecideResult = z.infer<typeof KnowledgeDecideResult>
