import { z } from 'zod'

/** Code host connections (docs/design/code-hosts-proposal.md §3.1): GitLab (1.9) and GitHub (1.14). */
export const CodeHostType = z.enum(['gitlab', 'github'])
export type CodeHostType = z.infer<typeof CodeHostType>

/**
 * GitLab: `access_token` (a personal, group or project access token). GitHub: `app` (a GitHub App: private key,
 * installation tokens), `fine_grained_pat` or `classic_pat`.
 */
export const CodeHostCredentialType = z.enum(['access_token', 'app', 'fine_grained_pat', 'classic_pat'])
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
  /** GitHub App connections: the App's slug, and where it is installed. */
  appSlug: z.string().nullable(),
  installations: z.array(
    z.object({ id: z.number().int(), accountLogin: z.string(), accountType: z.string(), repositorySelection: z.string(), suspended: z.boolean() }),
  ),
  version: z.number().int(),
  updatedAt: z.string(),
})
export type CodeHostConnection = z.infer<typeof CodeHostConnection>

/** The only GitHub accepted in 1.14 (GitHub Enterprise Server is phase 4). */
export const GITHUB_COM = 'https://github.com'

/** A GitHub token's kind from its prefix: `github_pat_` fine-grained, `ghp_` classic. */
export const githubTokenKind = (token: string): 'fine_grained_pat' | 'classic_pat' => (token.startsWith('github_pat_') ? 'fine_grained_pat' : 'classic_pat')

const GitLabCreate = z.object({
  type: z.literal('gitlab'),
  name,
  slug,
  baseUrl,
  credentialType: z.literal('access_token').default('access_token'),
  scopeLabel: scopeLabel.nullable().optional(),
  token: z.string().trim().min(1).max(4096),
  webhookSecret: z.string().trim().min(16).max(256),
  isDefault: z.boolean().optional(),
})
/** A GitHub token connection (an App is made by the manifest flow instead). */
const GitHubTokenCreate = z.object({
  type: z.literal('github'),
  name,
  slug,
  baseUrl: z.literal(GITHUB_COM).default(GITHUB_COM),
  scopeLabel: scopeLabel.nullable().optional(),
  token: z.string().trim().min(1).max(4096),
  webhookSecret: z.string().trim().min(16).max(256),
  isDefault: z.boolean().optional(),
})
export const CodeHostCreate = z.discriminatedUnion('type', [GitLabCreate, GitHubTokenCreate])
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
  type: CodeHostType.default('gitlab'),
  baseUrl: baseUrl.optional(),
  token: z.string().trim().min(1).max(4096).optional(),
})
export type CodeHostTestInput = z.infer<typeof CodeHostTestInput>

/**
 * Starts the GitHub App manifest flow (§6.2): the App is created on GitHub under an organisation (`owner.login`) or
 * the admin's own account. Core answers with the form to post to GitHub.
 */
export const GitHubManifestStart = z.object({
  name,
  slug,
  appName: z.string().trim().min(1).max(34),
  owner: z.discriminatedUnion('type', [z.object({ type: z.literal('org'), login: z.string().trim().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/) }), z.object({ type: z.literal('user') })]),
})
export type GitHubManifestStart = z.infer<typeof GitHubManifestStart>

export const GitHubManifestForm = z.object({ action: z.string().url(), manifest: z.string(), state: z.string() })
export type GitHubManifestForm = z.infer<typeof GitHubManifestForm>

export const GitHubManifestComplete = z.object({ code: z.string().trim().regex(/^[A-Za-z0-9_-]{1,200}$/), state: z.string().trim().min(1).max(2000) })
export type GitHubManifestComplete = z.infer<typeof GitHubManifestComplete>

/** A connection as a project's managers see it, to link repos through. */
export const ProjectCodeHost = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  name: z.string(),
  type: CodeHostType,
  host: z.string().nullable(),
  baseUrl: z.string().nullable(),
  isDefault: z.boolean(),
  credentialType: CodeHostCredentialType,
  /** It can make calls now (URL and token set and readable). */
  connected: z.boolean(),
})
export type ProjectCodeHost = z.infer<typeof ProjectCodeHost>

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
