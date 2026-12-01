import { z } from 'zod'

/**
 * Code host connections (docs/design/code-hosts-proposal.md §3.1). Phase 1: GitLab only; `github` is reserved in
 * the type so phase 2 needs no new column.
 */
export const CodeHostType = z.enum(['gitlab', 'github'])
export type CodeHostType = z.infer<typeof CodeHostType>

/** GitLab: a personal, group or project access token (all sent as `PRIVATE-TOKEN`). */
export const CodeHostCredentialType = z.enum(['access_token'])
export type CodeHostCredentialType = z.infer<typeof CodeHostCredentialType>

/** Who supplies git credentials for clone and push (§5.3). Phase 1: the runner machine. */
export const RunnerCredentials = z.enum(['runner'])
export type RunnerCredentials = z.infer<typeof RunnerCredentials>

export const CODE_HOST_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/

const slug = z.string().trim().toLowerCase().regex(CODE_HOST_SLUG, 'lowercase letters, digits and dashes, 1–40')
const name = z.string().trim().min(1).max(80)
const baseUrl = z.string().trim().url().max(500)
const scopeLabel = z.string().trim().max(120)
/** A write-only secret in a write: a string sets it, `null` clears it, absent keeps it. */
const secretWrite = z.string().trim().min(1).max(4096).nullable().optional()
const webhookSecretWrite = z.string().trim().min(16).max(256).nullable().optional()

/** What the API shows of a connection: never a secret, only whether one is set. */
export const CodeHostConnection = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  name: z.string(),
  type: CodeHostType,
  /** Null for the legacy connection while `gitlab.url` is not set. */
  baseUrl: z.string().nullable(),
  /** The origin connections on the same host share (webhooks of one serve repos of all). */
  host: z.string().nullable(),
  credentialType: CodeHostCredentialType,
  scopeLabel: z.string().nullable(),
  isDefault: z.boolean(),
  enabled: z.boolean(),
  /** Migrated from the single GitLab (1.8.x): its URL, token and secret are the `gitlab.*` settings. */
  legacy: z.boolean(),
  runnerCredentials: RunnerCredentials,
  tokenSet: z.boolean(),
  webhookSecretSet: z.boolean(),
  /** A stored secret the master key cannot open. */
  secretUnreadable: z.boolean(),
  /** Legacy only: the `gitlab.*` keys the environment sets (locked in the UI). */
  envLocked: z.array(z.string()),
  botLogin: z.string().nullable(),
  lastWebhookAt: z.string().nullable(),
  lastTestAt: z.string().nullable(),
  lastTestOk: z.boolean().nullable(),
  repoCount: z.number().int(),
  /** Path of this connection's webhook under the portal origin, e.g. `/api/webhooks/gitlab/<id>`. */
  webhookPath: z.string(),
  /** Legacy only: the 1.8.x webhook path that keeps working. */
  legacyWebhookPath: z.string().nullable(),
  version: z.number().int(),
  updatedAt: z.string(),
})
export type CodeHostConnection = z.infer<typeof CodeHostConnection>

export const CodeHostCreate = z.object({
  type: z.literal('gitlab'),
  name,
  slug,
  baseUrl,
  credentialType: CodeHostCredentialType.default('access_token'),
  scopeLabel: scopeLabel.nullable().optional(),
  token: z.string().trim().min(1).max(4096),
  webhookSecret: z.string().trim().min(16).max(256),
  isDefault: z.boolean().optional(),
})
export type CodeHostCreate = z.infer<typeof CodeHostCreate>

/** A change: the legacy connection takes only `name`, `scopeLabel`, `enabled` (its URL and secrets are settings). */
export const CodeHostPatch = z.object({
  version: z.number().int(),
  name: name.optional(),
  slug: slug.optional(),
  baseUrl: baseUrl.optional(),
  scopeLabel: scopeLabel.nullable().optional(),
  enabled: z.boolean().optional(),
  token: secretWrite,
  webhookSecret: webhookSecretWrite,
})
export type CodeHostPatch = z.infer<typeof CodeHostPatch>

/** Tests a draft (`baseUrl` + `token`) or a saved connection (`id`, optionally with a new `baseUrl`/`token`). */
export const CodeHostTestInput = z.object({
  id: z.string().uuid().optional(),
  type: z.literal('gitlab').default('gitlab'),
  baseUrl: baseUrl.optional(),
  token: z.string().trim().min(1).max(4096).optional(),
})
export type CodeHostTestInput = z.infer<typeof CodeHostTestInput>

export const CodeHostTestCheck = z.object({
  id: z.enum(['reach', 'user', 'scopes', 'expiry']),
  ok: z.boolean(),
  /** Set when not ok, or for a warning (`expires_soon`): a short code, never a server's text. */
  code: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()).nullable(),
  ms: z.number().int().nullable(),
})
export type CodeHostTestCheck = z.infer<typeof CodeHostTestCheck>

export const CodeHostTestResult = z.object({ ok: z.boolean(), checks: z.array(CodeHostTestCheck) })
export type CodeHostTestResult = z.infer<typeof CodeHostTestResult>

/** One repo a connection can see, for the picker. */
export const RepoSearchItem = z.object({
  externalId: z.number().int(),
  path: z.string(),
  webUrl: z.string(),
  defaultBranch: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
  /** Already linked to this portal project (through any connection on the same host). */
  linked: z.boolean(),
})
export type RepoSearchItem = z.infer<typeof RepoSearchItem>

export const RepoSearchResult = z.object({ items: z.array(RepoSearchItem), more: z.boolean() })
export type RepoSearchResult = z.infer<typeof RepoSearchResult>

/** The webhook path of a connection (core serves it at `/webhooks/<type>/<id>`, the portal under `/api`). */
export const codeHostWebhookPath = (type: CodeHostType, id: string) => `/api/webhooks/${type}/${id}`
export const LEGACY_GITLAB_WEBHOOK_PATH = '/api/gitlab/webhook'
