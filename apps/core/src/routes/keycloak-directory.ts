import {
  DirectoryCaBody,
  DirectoryOffBody,
  DirectorySaveBody,
  DirectorySyncBody,
  DirectoryTestBody,
  type DirectorySaveResult,
  type DirectorySyncResult,
  type DirectoryTestResult,
  type DirectoryView,
} from '@yoda/shared'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { HttpError, requireAdmin } from '../auth/plugin.js'
import { Directory, DirectoryError, urlTarget } from '../keycloak/directory.js'
import { dbDirectoryState } from '../keycloak/directory-state.js'
import { KeycloakError } from '../keycloak/admin.js'
import { RESTART_COMMAND, Truststore, TruststoreError } from '../keycloak/truststore.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { actorOf, applyError, recentlyAuthenticated } from './admin-settings.js'

/**
 * System settings → Sign-in → Directory (AD/LDAP) for the built-in Keycloak (docs/operations.md, section 4c;
 * keycloak/directory.ts). Admins only. Saving, turning it off and changing the CA need a recent sign-in, like the
 * other sign-in settings and secrets (8.6), and so does the Keycloak restart. Every change and test is in the settings audit log with names, codes
 * and counts only, never the bind password. With an organisation's own Keycloak the view says so and the rest is
 * 409 (the directory is set up there).
 */

const unavailable = () => new HttpError(409, { error: 'invalid_state', reason: 'builtin_keycloak_off' })
const reauth = () => new HttpError(401, { error: 'reauth_required' })
const failed = (code: string, detail?: string) => new HttpError(422, { error: 'directory_failed', reason: code, ...(detail ? { detail } : {}) })

export function keycloakDirectoryRoutes(app: FastifyInstance): void {
  // Per admin: tests and syncs reach the directory through Keycloak (10 / min, 60 / hour); changes 30 / min.
  const testLimit = new RateLimiter([
    { max: 10, windowMs: 60_000 },
    { max: 60, windowMs: 3_600_000 },
  ])
  const changeLimit = new RateLimiter([{ max: 30, windowMs: 60_000 }])

  const truststore = () => new Truststore(app.deps.config.keycloak?.truststoreDir ?? null)

  function directory(): Directory {
    const kc = app.deps.keycloak
    const store = app.deps.settings
    if (!kc || !store) throw unavailable()
    return new Directory({
      admin: kc.admin,
      store,
      policy: app.deps.outbound ?? {},
      truststore: truststore(),
      staffGroup: () => app.deps.config.staffGroup,
      state: dbDirectoryState(app.deps),
    })
  }

  function limit(l: RateLimiter, request: FastifyRequest, reply: FastifyReply) {
    const r = l.take(request.me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
    }
  }

  function needReauth(request: FastifyRequest) {
    if (!recentlyAuthenticated(request)) throw reauth()
  }

  /** A failure as the API's answer: a directory code is 422 `directory_failed` with the code as its reason. */
  function answer(err: unknown): never {
    if (err instanceof DirectoryError) throw err.status === 409 ? new HttpError(409, { error: 'invalid_state', reason: err.code }) : failed(err.code)
    if (err instanceof TruststoreError) {
      if (err.code === 'unavailable') throw new HttpError(409, { error: 'invalid_state', reason: 'truststore_unavailable' })
      if (err.code.startsWith('restart_')) throw new HttpError(409, { error: 'invalid_state', reason: err.code, ...(err.retryAfter ? { retryAfter: err.retryAfter } : {}) })
      throw failed(`ca_${err.code}`)
    }
    if (err instanceof KeycloakError) {
      // Keycloak's status and its own reason (its errorMessage: never a credential), logged and shown, so a refused
      // change is never only "Keycloak could not do it" (1.90.2).
      const detail = err.detail?.slice(0, 300)
      app.log.warn({ keycloak: err.code, detail }, 'directory: Keycloak refused')
      throw failed(err.code === 'unreachable' ? 'keycloak_unreachable' : `keycloak_${err.code}`, detail)
    }
    applyError(err)
  }

  const audit = (request: FastifyRequest, action: string, newValue: object, result: string) =>
    app.deps.settings!.audit({ action, actor: actorOf(request), newValue: { category: 'signin', ...newValue }, result })

  app.get('/admin/keycloak/directory', async (request): Promise<DirectoryView> => {
    requireAdmin(request)
    if (!app.deps.keycloak || !app.deps.settings) {
      return {
        available: false,
        reachable: false,
        error: null,
        provider: null,
        otherProviders: [],
        lastSync: null,
        staffGroup: app.deps.config.staffGroup,
        staffGroupLocked: false,
        defaultGroups: [],
        ca: { available: false, certs: [], restart: 'none', changedAt: null, requestedAt: null, command: RESTART_COMMAND },
        employeeIdLinks: 0,
        claimLinksHeldSince: null,
      }
    }
    return directory().view()
  })

  app.post('/admin/keycloak/directory/test', async (request, reply): Promise<DirectoryTestResult> => {
    requireAdmin(request)
    const d = directory()
    limit(testLimit, request, reply)
    const body = DirectoryTestBody.parse(request.body)
    const r = await d.test(body).catch(answer)
    await app.deps.settings!.recordTest('signin', `directory.${body.action}`, r.ok ? 'ok' : (r.code ?? 'failed'), actorOf(request), { target: urlTarget(body.connectionUrl), bindDn: body.bindDn })
    return r
  })

  app.put('/admin/keycloak/directory', async (request, reply): Promise<DirectorySaveResult> => {
    requireAdmin(request)
    const d = directory()
    limit(changeLimit, request, reply)
    const body = DirectorySaveBody.parse(request.body)
    needReauth(request)
    // Where the bind password and every directory password go: in the log, never the password (L4).
    const target = { target: urlTarget(body.connectionUrl), bindDn: body.bindDn }
    let r: Awaited<ReturnType<Directory['save']>>
    try {
      r = await d.save(body, actorOf(request))
    } catch (err) {
      await audit(request, 'directory.save', { vendor: body.vendor, ...target }, err instanceof DirectoryError ? err.code : err instanceof KeycloakError ? `keycloak_${err.code}` : 'failed')
      // The change of the employee-ID source needs the admin's confirmation, with what it puts in question (M2).
      if (err instanceof DirectoryError && err.code === 'employee_id_confirm') {
        throw new HttpError(409, { error: 'invalid_state', reason: 'employee_id_confirm', count: (await d.view()).employeeIdLinks })
      }
      answer(err)
    }
    await audit(
      request,
      'directory.save',
      {
        created: r.created,
        changed: r.changed,
        vendor: body.vendor,
        ...target,
        startTls: body.startTls,
        scope: body.searchScope,
        importOnSignIn: body.importOnSignIn || body.changedSyncMinutes <= 0,
        changedSyncMinutes: body.importOnSignIn ? 0 : body.changedSyncMinutes,
        staffByGroup: !!body.staffGroupDn,
        employeeIdAttribute: body.employeeIdAttribute || null,
        removeDefaultGroup: body.removeDefaultGroup,
        warnings: r.warnings,
      },
      'ok',
    )
    if (r.employeeId) await audit(request, 'directory.employee_id', { ...r.employeeId, target: target.target, held: !!r.employeeId.to }, 'ok')
    return { view: await d.view(), warnings: r.warnings }
  })

  app.post('/admin/keycloak/directory/sync', async (request, reply): Promise<DirectorySyncResult> => {
    requireAdmin(request)
    const d = directory()
    limit(testLimit, request, reply)
    const { kind } = DirectorySyncBody.parse(request.body)
    const r = await d.sync(kind).catch(answer)
    await audit(request, 'directory.sync', { kind, added: r.added, updated: r.updated, removed: r.removed, failed: r.failed }, r.ok ? 'ok' : (r.code ?? 'failed'))
    return r
  })

  app.post('/admin/keycloak/directory/state', async (request, reply): Promise<DirectorySaveResult> => {
    requireAdmin(request)
    const d = directory()
    limit(changeLimit, request, reply)
    const { mode } = DirectoryOffBody.parse(request.body)
    needReauth(request)
    const r = await d.off(mode, actorOf(request)).catch(answer)
    await audit(request, `directory.${mode}`, { mode, warnings: r.warnings }, 'ok')
    return { view: await d.view(), warnings: r.warnings }
  })

  app.post('/admin/keycloak/directory/ca', async (request, reply): Promise<DirectoryView> => {
    requireAdmin(request)
    const d = directory()
    limit(changeLimit, request, reply)
    const { pem } = DirectoryCaBody.parse(request.body)
    needReauth(request)
    try {
      const certs = truststore().replace(pem)
      await audit(request, 'directory.ca', { certs: certs.map((c) => ({ subject: c.subject, fingerprint256: c.fingerprint256, validTo: c.validTo })) }, 'ok')
    } catch (err) {
      if (err instanceof TruststoreError) await audit(request, 'directory.ca', {}, err.code)
      answer(err)
    }
    return d.view()
  })

  app.delete('/admin/keycloak/directory/ca', async (request, reply): Promise<DirectoryView> => {
    requireAdmin(request)
    const d = directory()
    limit(changeLimit, request, reply)
    needReauth(request)
    let removed = false
    try {
      removed = truststore().remove()
    } catch (err) {
      answer(err)
    }
    await audit(request, 'directory.ca_remove', { removed }, 'ok')
    return d.view()
  })

  /**
   * Asks the keycloak container to restart (sign-in pauses for about a minute); see ops/keycloak/start.sh. A recent
   * sign-in, only while a CA change waits for it, and once per 10 minutes whoever asks (Truststore.requestRestart).
   */
  app.post('/admin/keycloak/directory/restart', async (request, reply): Promise<DirectoryView> => {
    requireAdmin(request)
    const d = directory()
    limit(changeLimit, request, reply)
    needReauth(request)
    try {
      truststore().requestRestart()
    } catch (err) {
      if (err instanceof TruststoreError) {
        await audit(request, 'directory.restart', {}, err.code)
        if (err.retryAfter) reply.header('retry-after', String(err.retryAfter))
      }
      answer(err)
    }
    await audit(request, 'directory.restart', {}, 'requested')
    return d.view()
  })
}
