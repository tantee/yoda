import { codeHostRoutes } from './routes/code-hosts.js'
import { githubRoutes } from './routes/github.js'
import multipart from '@fastify/multipart'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyServerOptions } from 'fastify'
import type { JWTVerifyGetKey } from 'jose'
import { randomUUID } from 'node:crypto'
import { maskFeedToken } from '@yoda/shared'
import { ZodError } from 'zod'
import { recordAiFailure } from './ai/failures.js'
import { ResponseShapeError } from './response-shape.js'
import { HttpError, registerAuth } from './auth/plugin.js'
import { MAX_UPLOAD_BYTES } from './attachments/service.js'
import type { Config } from './config.js'
import type { Db } from './db/client.js'
import type { LiveBus } from './live/bus.js'
import type { AiGateway } from './ai/gateway.js'
import type { AttachmentStoredHook } from './attachments/service.js'
import type { JobQueue } from './jobs/queue.js'
import type { GitLabClient } from './gitlab/client.js'
import type { MailTransport } from './notifications/channels/email.js'
import type { SettingsStore } from './settings/store.js'
import { isInternalAddress, type OutboundPolicy } from './settings/outbound.js'
import { SCREEN_DEBOUNCE_SECONDS } from './knowledge/screen-queue.js'
import { knowledgeRoutes } from './routes/knowledge.js'
import { aiRoutes } from './routes/ai.js'
import { attachmentRoutes } from './routes/attachments.js'
import { fileTemplateRoutes } from './routes/file-templates.js'
import { workflowRoutes } from './routes/workflows.js'
import type { Storage } from './storage/s3.js'
import type { SourceDeps } from './agent-baseline/source.js'
import { agentBaselineRoutes } from './routes/agent-baseline.js'
import { peopleRoutes } from './routes/people.js'
import { projectRoutes } from './routes/projects.js'
import { bulletinRoutes } from './routes/bulletins.js'
import { meRoutes } from './routes/me.js'
import { streamRoutes } from './routes/stream.js'
import { workRoutes } from './routes/work.js'
import { stepRoutes } from './routes/steps.js'
import { phaseRoutes } from './routes/phases.js'
import { coordinatorRoutes } from './routes/coordinator.js'
import { projectBotRoutes } from './routes/project-bots.js'
import { requestRoutes } from './routes/requests.js'
import { inboxRoutes } from './routes/inbox.js'
import { chatRoutes } from './routes/chat.js'
import { proposalRoutes } from './routes/proposals.js'
import { discussionRoutes } from './routes/discussions.js'
import { agendaItemRoutes, decisionRecordRoutes, topicActionRoutes } from './routes/agenda-items.js'
import { streamReleaseRoutes } from './routes/streams-releases.js'
import { branchImportRoutes } from './routes/branch-imports.js'
import { agentTaskRoutes } from './routes/agent-tasks.js'
import { notificationRoutes } from './routes/notifications.js'
import { adminRoutes } from './routes/admin.js'
import { motivationRoutes } from './routes/motivation.js'
import { toolApprovalRoutes } from './routes/tool-approvals.js'
import { meetingRoutes } from './routes/meetings.js'
import { planningRoutes } from './routes/planning.js'
import { personalCalendarRoutes } from './routes/personal-calendar.js'
import { timesheetRoutes } from './routes/timesheet.js'
import { staffRoutes } from './routes/staff.js'
import { competencyRoutes } from './routes/competency.js'
import { staffPlanningRoutes } from './routes/staff-planning.js'
import { staffPortfolioRoutes } from './routes/staff-portfolio.js'
import { staffAssessmentRoutes } from './routes/staff-assessment.js'
import { adminSettingsRoutes } from './routes/admin-settings.js'
import { keycloakDirectoryRoutes } from './routes/keycloak-directory.js'
import { accountRoutes } from './routes/accounts.js'
import { gitlabRoutes } from './routes/gitlab.js'
import { runnerRoutes } from './routes/runners.js'
import { runSessionRoutes } from './routes/run-sessions.js'
import { statusRoutes } from './routes/status.js'
import { shellRoutes } from './routes/shell.js'
import { mcpRoutes } from './routes/mcp.js'
import { handoffRoutes } from './routes/handoffs.js'
import { presentationRoutes } from './routes/presentations.js'
import { workspaceRoutes } from './routes/workspaces.js'
import { notificationChannelRoutes } from './routes/notification-channels.js'
import { channelWebhookRoutes } from './routes/channel-webhooks.js'
import { publicConfigRoutes } from './routes/public-config.js'
import { setupRoutes } from './routes/setup.js'
import { setupWizardRoutes } from './routes/setup-wizard.js'
import { recoveryRoutes } from './routes/recovery.js'
import { extensionRoutes } from './routes/extension.js'
import { testEnvironmentRoutes } from './routes/test-environments.js'
import { relationRoutes } from './routes/relations.js'
import { xpTalkRoutes } from './routes/xp-talk.js'
import { xpRoutes } from './routes/xp.js'
import { infraRoutes } from './routes/infra.js'
import { infraChangeRoutes } from './routes/infra-changes.js'
import { infraSshRoutes } from './routes/infra-ssh.js'
import { infraOpsRoutes } from './routes/infra-ops.js'
import { setupScriptRoutes } from './routes/setup-script.js'
import type { ProxyProbe } from './proxy-status.js'
import type { ProxyManager } from './proxy/manager.js'
import type { KeycloakSync } from './keycloak/sync.js'
import { proxyRoutes } from './routes/proxy.js'
import { readiness } from './readiness.js'
import { VERSION } from './version.js'

export type AppDeps = {
  /**
   * The current settings, typed as Config. In server.ts this is a getter over the live snapshot (settings/live.ts),
   * as are `jwks`, `gitlab` and `mailTransport`: read each once at the start of a call and keep the reference.
   */
  config: Config
  db: Db
  jwks: JWTVerifyGetKey
  bus: LiveBus
  storage: Storage
  ai: AiGateway
  jobs: JobQueue
  /** Null when GITLAB_URL / GITLAB_TOKEN are not both set. */
  gitlab: GitLabClient | null
  /** SMTP transport for the email channel (server.ts builds it when SMTP is configured; tests inject a fake). */
  mailTransport?: MailTransport
  /**
   * Settings resolved env > database > default, with encrypted secrets (server.ts opens it at boot); `config` is
   * its snapshot. Optional so tests without it are unchanged.
   */
  settings?: SettingsStore
  /** The settings tests' outbound rules (`safeOutbound`); server.ts allows loopback outside production (dev fakes). */
  outbound?: OutboundPolicy
  /** 1.83.0: where the agent baseline fetches skills and plugins (GitHub); tests inject a fake. */
  baselineSource?: SourceDeps
  /** Replaces `https://api.github.com` for GitHub connections; tests point it at a fake GitHub. */
  githubApiUrl?: string
  /** The Anthropic API base for the AI settings test; tests point it at a fake. */
  anthropicUrl?: string
  /** The TLS handshake behind the built-in proxy's status and apply checks (proxy-status.ts); tests inject a fake. */
  proxyProbe?: ProxyProbe
  /** Applies the Network/HTTPS settings to the built-in proxy (proxy/manager.ts); null or unset while it is off. */
  proxyManager?: ProxyManager | null
  /** The built-in Keycloak (keycloak/sync.ts): null or unset when it is off or core cannot reach its secret. */
  keycloak?: KeycloakSync | null
  /** The clock (tests move it); defaults to the system time. */
  now?: () => Date
  /** Where the setup token is written (0600, the core-only bootstrap directory); null or unset: log only. */
  setupTokenFile?: string | null
  /** Replaces the default upload hook (queue the project's file screening); tests use it to observe calls. */
  onAttachmentStored?: AttachmentStoredHook
}

/**
 * Pino options. Request logs carry no headers today; credentials are redacted anyway, should a serializer or a
 * log call ever include them (Keycloak and runner bearer tokens, the GitLab and Telegram webhook secrets, the
 * LINE signature, cookies).
 */
export const LOGGER_OPTIONS = {
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-gitlab-token"]',
      'req.headers["x-telegram-bot-api-secret-token"]',
      'req.headers["x-line-signature"]',
      'req.headers.cookie',
      'req.headers["x-yoda-csrf"]',
      'headers.authorization',
      'headers["x-gitlab-token"]',
      'headers["x-telegram-bot-api-secret-token"]',
      'headers["x-line-signature"]',
      'headers.cookie',
      'headers["x-yoda-csrf"]',
      // Settings saves and tests carry secrets in their bodies; bodies are not logged, and never should be.
      'req.body',
      'body.changes',
      'body.values',
      // Yoda Reporter: refresh tokens, codes and PKCE verifiers in /extension/token bodies; the idempotency key.
      'body.refreshToken',
      'body.code',
      'body.codeVerifier',
      // The organisation's private key (Network/HTTPS).
      'body.keyPem',
      // Admin → People: the temporary password (1.105.0), and any other password field a body may carry.
      'body.password',
      '*.password',
      'req.headers["idempotency-key"]',
      'headers["idempotency-key"]',
    ],
    censor: '[redacted]',
  },
  serializers: {
    // Fastify's request line, with the secret tokens that are part of an address masked.
    req: (req: { method?: string; url?: string; host?: string; ip?: string; socket?: { remotePort?: number } }) => ({
      method: req.method,
      url: maskFeedToken(req.url ?? ''),
      host: req.host,
      remoteAddress: req.ip,
      remotePort: req.socket?.remotePort,
    }),
  },
} satisfies Exclude<FastifyServerOptions['logger'], boolean | undefined>

/**
 * Fastify's own answers to an address it cannot read (a bad escape: 400; a part over 100 characters: 414), which come
 * before any route and by default quote the address. One fixed text: these addresses may be piped into a shell
 * (`/s/<token>`), where a quoted `$(…)` would run.
 */
export function unreadableAddress(err: { statusCode?: number }, _request: unknown, reply: FastifyReply): void {
  void reply
    .status(err.statusCode ?? 400)
    .headers({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    .send("# Yoda\necho 'Yoda: this address is not valid.' >&2\nexit 1\n")
}

/**
 * The client address and scheme come from X-Forwarded-For / -Proto only when the direct peer is internal (the
 * portal's /api proxy on the compose network, or loopback), and only `hops` entries deep
 * (YODA_TRUSTED_PROXY_HOPS): each trusted proxy appends the address it saw, so with 1 (the portal alone) the
 * address the portal saw counts, with 2 (a reverse proxy in front of the portal) the one the reverse proxy saw.
 * Entries further left are the client's own and never believed, so it cannot choose its address for the rate
 * limits, the audit log and the alerts.
 */
export function trustProxy(hops = 1): (address: string, hop: number) => boolean {
  return (address, hop) => (hop === 0 ? isInternalAddress(address) : hop < hops)
}

/**
 * A proxy in front of the portal while YODA_TRUSTED_PROXY_HOPS is 1: the request came from the portal (an internal
 * peer) with more than one X-Forwarded-For entry, so something before the portal added one (or a browser sent its
 * own). Core then sees every client as the reverse proxy's address; the admin should set the variable to 2.
 */
export function outerProxyHint(peer: string, forwardedFor: string | string[] | undefined, hops: number): boolean {
  if (hops !== 1 || !isInternalAddress(peer)) return false
  const xff = Array.isArray(forwardedFor) ? forwardedFor.join(',') : (forwardedFor ?? '')
  return xff.split(',').filter((e) => e.trim()).length > 1
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const hops = deps.config.trustedProxyHops ?? 1
  // Request ids are UUIDs: an unexpected error's id is also its row id in the admin error log (`requestId` in the 500).
  const app = Fastify({ logger: process.env.VITEST ? false : LOGGER_OPTIONS, trustProxy: trustProxy(hops), genReqId: () => randomUUID(), frameworkErrors: unreadableAddress })
  app.decorate('deps', deps)
  let proxyWarned = false
  app.addHook('onRequest', async (request) => {
    if (proxyWarned || !outerProxyHint(request.socket.remoteAddress ?? '', request.headers['x-forwarded-for'], hops)) return
    proxyWarned = true
    request.log.warn(
      'requests arrive through a proxy in front of the portal (more than one X-Forwarded-For entry) while YODA_TRUSTED_PROXY_HOPS=1: client addresses show as the proxy. Set YODA_TRUSTED_PROXY_HOPS=2 (docs/operations.md, upgrade notes).',
    )
  })

  app.setErrorHandler(async (err, request, reply) => {
    if (err instanceof HttpError) {
      // A refusal that says when to come back (429, 503) carries it as the Retry-After header too.
      if (err.body.retryAfter && !reply.hasHeader('retry-after')) reply.header('retry-after', String(err.body.retryAfter))
      return reply.status(err.statusCode).send(err.body)
    }
    if (err instanceof ZodError) {
      // Logged (warn, with the request id) so a 400 is never silent: field paths and codes only, never the values.
      request.log.warn({ requestId: String(request.id), issues: err.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), code: i.code })) }, 'request failed validation')
      return reply.status(400).send({ error: 'validation', issues: err.issues })
    }
    // Fastify-generated client errors (bad JSON, 404-ish, etc.) keep their status; no internals leak.
    const status = (err as { statusCode?: number }).statusCode
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ error: (err as { code?: string }).code ?? 'bad_request' })
    }
    // Unexpected (a bug, or a response that does not fit its schema): logged with the request id, and written to the
    // admin error log (ผู้ดูแล → AI → บันทึกข้อผิดพลาด, feature `api`) under that id, which the 500 carries so the
    // portal can show it to admins. Never the stack or the message to the caller.
    const requestId = String(request.id)
    request.log.error({ err, requestId, ...(err instanceof ResponseShapeError ? { schema: err.schema, issues: err.issues } : {}) }, 'unexpected error')
    await recordAiFailure(
      app.deps.db,
      { id: requestId, feature: 'api', job: `${request.method} ${request.routeOptions?.url ?? request.url.split('?')[0]}` },
      { errorClass: 'internal', message: err instanceof Error ? `${err.name}: ${err.message}` : String(err) },
    )
    return reply.status(500).header('x-request-id', requestId).send({ error: 'internal', requestId })
  })

  // Fastify's own text quotes the method and the address (see unreadableAddress).
  app.setNotFoundHandler(async (_request, reply) => reply.status(404).send({ error: 'not_found' }))

  registerAuth(app)
  await app.register(multipart, {
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
    throwFileSizeLimit: true,
    // Not in the plugin's typings, but forwarded to busboy: keeps UTF-8 (Thai) file names intact.
    ...({ defParamCharset: 'utf8' } as object),
  })

  // Liveness: the process answers. Readiness: its database, storage and queue answer too (load balancers, compose).
  // With the settings store, health also shows the master key state, so a wrong or missing key is visible.
  app.get('/health', { config: { public: true, setupMode: true } }, async () => ({
    status: 'ok',
    version: VERSION,
    ...(deps.settings ? { settings: { secrets: deps.settings.keyStatus, recovery: deps.settings.recovery } } : {}),
  }))
  app.get('/ready', { config: { public: true, setupMode: true } }, async (_req, reply) => {
    const r = await readiness(app.deps)
    return reply.status(r.ok ? 200 : 503).send({ status: r.ok ? 'ok' : 'unavailable', checks: r.checks })
  })
  publicConfigRoutes(app)
  setupRoutes(app)
  setupWizardRoutes(app)
  recoveryRoutes(app)
  meRoutes(app)
  peopleRoutes(app)
  projectRoutes(app)
  bulletinRoutes(app)
  workRoutes(app)
  stepRoutes(app)
  phaseRoutes(app)
  coordinatorRoutes(app)
  projectBotRoutes(app)
  requestRoutes(app)
  inboxRoutes(app)
  chatRoutes(app)
  proposalRoutes(app)
  discussionRoutes(app)
  agendaItemRoutes(app)
  topicActionRoutes(app)
  decisionRecordRoutes(app)
  streamReleaseRoutes(app)
  branchImportRoutes(app)
  agentTaskRoutes(app)
  agentBaselineRoutes(app)
  fileTemplateRoutes(app)
  workflowRoutes(app)
  notificationRoutes(app)
  notificationChannelRoutes(app)
  channelWebhookRoutes(app)
  adminRoutes(app)
  motivationRoutes(app)
  toolApprovalRoutes(app)
  timesheetRoutes(app)
  staffRoutes(app)
  competencyRoutes(app)
  staffPlanningRoutes(app)
  staffPortfolioRoutes(app)
  staffAssessmentRoutes(app)
  meetingRoutes(app)
  planningRoutes(app)
  personalCalendarRoutes(app)
  adminSettingsRoutes(app)
  keycloakDirectoryRoutes(app)
  accountRoutes(app)
  gitlabRoutes(app)
  codeHostRoutes(app)
  await githubRoutes(app)
  runnerRoutes(app)
  runSessionRoutes(app)
  statusRoutes(app)
  shellRoutes(app)
  if (deps.config.mcpEnabled) mcpRoutes(app)
  handoffRoutes(app)
  workspaceRoutes(app)
  presentationRoutes(app)
  extensionRoutes(app)
  testEnvironmentRoutes(app)
  relationRoutes(app)
  xpRoutes(app)
  xpTalkRoutes(app)
  infraRoutes(app)
  infraChangeRoutes(app)
  infraSshRoutes(app)
  infraOpsRoutes(app)
  setupScriptRoutes(app)
  proxyRoutes(app)
  streamRoutes(app)
  // A text-bearing upload is screened soon (knowledge/screen.ts): it is never knowledge by itself. The attachment is
  // committed, so a failure here is logged rather than failing the upload (the screening sweep finds the file).
  const onStored: AttachmentStoredHook =
    deps.onAttachmentStored ??
    (async (row, text) => {
      try {
        if (text && row.projectId) await app.deps.jobs.send('knowledge-screen', { id: row.projectId }, { startAfterSeconds: SCREEN_DEBOUNCE_SECONDS })
      } catch (err) {
        app.log.error({ err, attachmentId: row.id }, 'file screening could not be queued')
      }
    })
  attachmentRoutes(app, { onStored })
  aiRoutes(app)
  knowledgeRoutes(app)

  return app
}

declare module 'fastify' {
  interface FastifyInstance {
    deps: AppDeps
  }
}
