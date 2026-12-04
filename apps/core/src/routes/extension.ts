import {
  DEFECT_LIMITS,
  DEFECT_TYPES,
  EXTENSION_API_VERSION,
  OFFICIAL_EXTENSION_ID,
  ExtensionAuthorize,
  ExtensionMappings,
  ExtensionSession,
  ExtensionTokenRequest,
  type DefectKind,
} from '@yoda/shared'
import { and, asc, eq, inArray, ne } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError, notFound, requireAdmin, requireSignedIn } from '../auth/plugin.js'
import { extensionGrants, projectMembers, projectRepos, projects } from '../db/schema.js'
import { exchangeCode, GrantError, issueAuthCode, listGrants, refreshFamily, refreshGrant, revokeAllGrants, revokeGrant } from '../extension/grants.js'
import { extensionSetting, grantSettings } from '../extension/hook.js'
import { extensionLimits, type ExtensionLimits } from '../extension/limits.js'
import { memberProjectIds } from '../extension/mappings.js'
import { gitlabRules } from '../gitlab/environments.js'
import { appUrlRules } from '../projects/app-urls.js'
import { mergeTestRules, testEnvRules } from '../test-env/service.js'
import type { RateLimiter } from '../settings/rate-limit.js'
import { VERSION } from '../version.js'
import { DEFAULT_EXTENSION_DIRS, extensionUpdates, findExtensionFile, latestExtension, openExtensionFile } from '../extension/files.js'
import { extensionDefectRoutes } from './extension-defects.js'

/** Every kind a staff member may file; "bug-fix request" is optional for the tester (D1). */
const KINDS: DefectKind[] = ['defect', 'bug_fix_request']

const IdParams = z.object({ id: z.string().uuid() })
const AdminListQuery = z.object({ active: z.string().optional() })
const DownloadParams = z.object({ file: z.string().max(100) })

const rateLimited = (retryAfter: number) => new HttpError(429, { error: 'rate_limited', retryAfter })
const tokenRefused = (reason: GrantError['reason']) => new HttpError(401, { error: 'unauthorized', reason })

function take(limiter: RateLimiter, key: string): void {
  const r = limiter.take(key)
  if (!r.ok) throw rateLimited(r.retryAfter)
}
function check(limiter: RateLimiter, key: string): void {
  const r = limiter.check(key)
  if (!r.ok) throw rateLimited(r.retryAfter)
}

/**
 * Yoda Reporter routes (proposal §10.1, plan A3). Each route sets `config.extension`: the auth hook's extension gate
 * then answers 503 in forced recovery mode and 404 while `extension.enabled` is off, and `token` routes accept only
 * a `yoda_xt_` access token (`request.extension`). Lifecycle logs carry the grant and person ids only.
 */
export function extensionRoutes(app: FastifyInstance, limits: ExtensionLimits = extensionLimits()): void {
  const db = () => app.deps.db
  const now = () => app.deps.now?.() ?? new Date()
  const ext = (request: FastifyRequest) => {
    if (!request.extension) throw new HttpError(401, { error: 'unauthorized' })
    return request.extension
  }
  extensionDefectRoutes(app, limits)

  const dirs = () => app.deps.config.extensionDirs ?? DEFAULT_EXTENSION_DIRS
  const officialId = () => (app.deps.config.extensionOfficialId === undefined ? OFFICIAL_EXTENSION_ID : app.deps.config.extensionOfficialId)
  const latest = () => latestExtension(dirs(), VERSION, app.deps.config.portalUrl, officialId())

  // Downloads (plan A12): the zip for the Yoda Tester page, the signed CRX for managed installs. Public: the files are
  // the same for everyone and carry no secrets.
  app.get('/extension/latest', { config: { public: true, extension: 'public' } }, async () => latest())

  // Chrome's update manifest for managed installs (ExtensionSettings update_url): the signed CRX of this version.
  // 404 without one (a release made without EXTENSION_CRX_KEY) or without an official ID.
  app.get('/extension/updates.xml', { config: { public: true, extension: 'public' } }, async (_request, reply) => {
    const xml = await extensionUpdates(dirs(), VERSION, app.deps.config.portalUrl, officialId())
    if (!xml) throw notFound()
    return reply
      .header('Content-Type', 'application/xml; charset=utf-8')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'public, max-age=300')
      .send(xml)
  })

  app.get('/extension/download/:file', { config: { public: true, extension: 'public' } }, async (request, reply) => {
    const { file } = DownloadParams.parse(request.params)
    const found = await findExtensionFile(dirs(), file)
    if (!found) throw notFound()
    return reply
      .header('Content-Type', file.endsWith('.crx') ? 'application/x-chrome-extension' : 'application/zip')
      .header('Content-Length', String(found.size))
      .header('Content-Disposition', `attachment; filename="${file}"`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'public, max-age=300')
      .send(openExtensionFile(found.path))
  })

  /** Grants whose last refresh asked for a portal sign-in, to log the refresh that follows it. */
  const awaitingReauth = new Set<string>()

  app.post('/extension/authorize', { config: { extension: 'keycloak' } }, async (request) => {
    // A requester gets through to issueAuthCode, which refuses with reason `not_staff`.
    requireSignedIn(request)
    const body = ExtensionAuthorize.parse(request.body)
    take(limits.authorize, request.me.id)
    return issueAuthCode(db(), request.me, body, { allowedIds: grantSettings(app.deps.settings).allowedIds, now: now() })
  })

  app.post('/extension/token', { config: { public: true, extension: 'public' } }, async (request) => {
    const ip = request.ip
    take(limits.token, ip)
    const body = ExtensionTokenRequest.parse(request.body)
    const ctx = { now: now(), ip, ...grantSettings(app.deps.settings) }
    if (body.grantType === 'authorization_code') {
      check(limits.codeFailures, ip)
      try {
        const tokens = await exchangeCode(db(), body, ctx)
        request.log.info({ grantId: tokens.grantId, personId: tokens.person.id }, 'extension grant created')
        return tokens
      } catch (err) {
        if (!(err instanceof GrantError)) throw err
        limits.codeFailures.take(ip)
        throw tokenRefused(err.reason)
      }
    }
    const family = await refreshFamily(db(), body.refreshToken)
    if (family) check(limits.refreshFailures, family)
    try {
      const tokens = await refreshGrant(db(), body.refreshToken, ctx)
      if (awaitingReauth.delete(tokens.grantId)) request.log.info({ grantId: tokens.grantId, personId: tokens.person.id }, 'extension grant refreshed_after_reauth')
      return tokens
    } catch (err) {
      if (!(err instanceof GrantError)) throw err
      if (err.familyId) limits.refreshFailures.take(err.familyId)
      if (err.revoked) {
        request.log.warn({ grantId: err.revoked.grantId }, err.revoked.reason === 'reuse_detected' ? 'extension grant reuse_detected' : `extension grant revoked (${err.revoked.reason})`)
      }
      if (err.reason === 'reauth_required') {
        const grantId = await grantOfFamily(err.familyId)
        if (grantId) awaitingReauth.add(grantId)
      }
      throw tokenRefused(err.reason)
    }
  })

  /** The grant of a family (one family per grant). */
  async function grantOfFamily(familyId: string | null): Promise<string | null> {
    if (!familyId) return null
    const [g] = await db().select({ id: extensionGrants.id }).from(extensionGrants).where(eq(extensionGrants.familyId, familyId))
    return g?.id ?? null
  }

  app.post('/extension/revoke', { config: { public: true, extension: 'token' } }, async (request, reply: FastifyReply) => {
    const { grant, me } = ext(request)
    if (await revokeGrant(db(), grant.id, { personId: me.id, reason: 'user' })) {
      request.log.info({ grantId: grant.id, personId: me.id }, 'extension grant revoked (user)')
    }
    return reply.status(204).send()
  })

  app.get('/extension/session', { config: { public: true, extension: 'token' } }, async (request) => {
    const { grant, me } = ext(request)
    take(limits.session, grant.id)
    const s = app.deps.settings
    const name = s?.get('org.name') ?? null
    const nameEn = s?.get('org.nameEn') ?? null
    const member = await db()
      .select({ id: projects.id, name: projects.name, noAi: projects.noAi })
      .from(projectMembers)
      .innerJoin(projects, eq(projects.id, projectMembers.projectId))
      .where(and(eq(projectMembers.personId, me.id), ne(projects.status, 'archived')))
      .orderBy(asc(projects.name), asc(projects.id))
    const repos = member.length
      ? await db()
          .select({ projectId: projectRepos.projectId, path: projectRepos.pathWithNamespace })
          .from(projectRepos)
          .where(inArray(projectRepos.projectId, member.map((p) => p.id)))
          .orderBy(asc(projectRepos.pathWithNamespace))
      : []
    const perRole = DEFECT_LIMITS.perRole
    return ExtensionSession.parse({
      apiVersion: EXTENSION_API_VERSION,
      instance: { name: { th: name ?? 'Yoda', en: nameEn ?? name ?? 'Yoda' }, publicUrl: app.deps.config.portalUrl, version: VERSION },
      latestExtension: await latest(),
      person: { id: me.id, displayName: me.displayName, isStaff: me.isStaff },
      projects: member.map((p) => ({ ...p, kinds: KINDS, repos: repos.filter((r) => r.projectId === p.id).map((r) => r.path) })),
      limits: {
        maxFileBytes: Math.max(...Object.values(perRole)),
        maxReportBytes: DEFECT_LIMITS.maxReportBytes,
        maxFiles: DEFECT_LIMITS.maxFiles,
        maxMediaFiles: DEFECT_LIMITS.maxMediaFiles,
        maxCaptionChars: DEFECT_LIMITS.maxCaptionChars,
        compressImageAbove: DEFECT_LIMITS.compressImageAbove,
        maxVideoSeconds: extensionSetting(s, 'extension.maxVideoSeconds'),
        perRole,
        allowedTypes: DEFECT_TYPES,
      },
      policy: { videoOnProduction: false, logsOnProductionDefault: false, requireConfirm: true },
    })
  })

  // URL mapping rules of the person's member projects, matched in the extension (plan decision 3: the extension
  // never sends every visited URL to Yoda). Cached there for ttlSeconds.
  app.get('/extension/mappings', { config: { public: true, extension: 'token' } }, async (request) => {
    const { grant, me } = ext(request)
    take(limits.session, grant.id)
    const ids = await memberProjectIds(db(), me.id, { activeOnly: true })
    const rules = mergeTestRules(await appUrlRules(db(), ids), await testEnvRules(db(), ids))
    return ExtensionMappings.parse({ rules: [...rules, ...(await gitlabRules(db(), ids))], ttlSeconds: 600 })
  })

  // --- Connected browsers (plan A4): Keycloak routes, open while the extension is disabled so grants can still
  // be revoked.

  app.get('/me/extension-grants', async (request) => {
    requireSignedIn(request)
    return listGrants(db(), { personId: request.me.id, now: now() })
  })

  app.delete('/me/extension-grants/:id', async (request, reply) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const [g] = await db().select({ personId: extensionGrants.personId }).from(extensionGrants).where(eq(extensionGrants.id, id))
    if (!g || g.personId !== request.me.id) throw notFound()
    if (await revokeGrant(db(), id, { personId: request.me.id, reason: 'user' })) {
      request.log.info({ grantId: id, personId: request.me.id }, 'extension grant revoked (user)')
    }
    return reply.status(204).send()
  })

  app.get('/admin/extension-grants', async (request) => {
    requireAdmin(request)
    const { active } = AdminListQuery.parse(request.query)
    return listGrants(db(), { activeOnly: active === '1', now: now() })
  })

  app.delete('/admin/extension-grants/:id', async (request, reply) => {
    requireAdmin(request)
    const { id } = IdParams.parse(request.params)
    const [g] = await db().select({ personId: extensionGrants.personId }).from(extensionGrants).where(eq(extensionGrants.id, id))
    if (!g) throw notFound()
    if (await revokeGrant(db(), id, { personId: request.me.id, reason: 'admin' })) {
      request.log.info({ grantId: id, personId: g.personId }, 'extension grant revoked (admin)')
    }
    return reply.status(204).send()
  })

  app.post('/admin/extension-grants/revoke-all', async (request) => {
    requireAdmin(request)
    const revoked = await revokeAllGrants(db(), { personId: request.me.id, reason: 'admin_all' })
    request.log.info({ personId: request.me.id, revoked }, 'extension grants revoked (admin_all)')
    return { revoked }
  })
}
