import { ProxyHttpsBody, type ProxyHttpsResult, type ProxyStatus } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { HttpError, notFound } from '../auth/plugin.js'
import { proxyStatus } from '../proxy-status.js'
import type { ProxyManager } from '../proxy/manager.js'
import type { SettingActor, SettingsStore } from '../settings/store.js'
import { applyError } from './admin-settings.js'

/**
 * The built-in proxy's Network/HTTPS form (docs/operations.md, section 4b), shared by the setup wizard
 * (`/setup/proxy*`, the setup session) and System settings (`/admin/proxy*`, a portal admin with a recent sign-in
 * for the apply). The routes themselves sit with their siblings (setup-wizard.ts, admin-settings.ts); this file
 * holds what they share, and the internal CA's public root for the staff PCs.
 */

const proxyOff = () => new HttpError(409, { error: 'invalid_state', reason: 'proxy_off' })

export function managerOf(app: FastifyInstance): ProxyManager {
  const m = app.deps.proxyManager
  if (!app.deps.config.proxy || !m) throw proxyOff()
  return m
}

export function statusOf(app: FastifyInstance, store: SettingsStore): Promise<ProxyStatus> {
  return proxyStatus(app.deps.config, { store, manager: app.deps.proxyManager ?? null, ...(app.deps.proxyProbe ? { probe: app.deps.proxyProbe } : {}) })
}

const firstFailure = (r: { checks: { ok: boolean; code?: string }[] }) => r.checks.find((c) => !c.ok)?.code ?? 'failed'

/** The form's values checked; nothing changes. */
export async function proxyTest(app: FastifyInstance, store: SettingsStore, rawBody: unknown, actor: SettingActor): Promise<ProxyHttpsResult> {
  const m = managerOf(app)
  const body = ProxyHttpsBody.parse(rawBody ?? {})
  const c = await m.check(store, body)
  await store.recordTest('network', 'proxy.test', c.ok ? 'ok' : firstFailure(c), actor)
  return { ok: c.ok, applied: false, rolledBack: false, checks: c.checks, certificate: c.certificate, status: null }
}

/** Checked, applied through Caddy, verified, saved; rolled back on any failure. */
export async function proxyApply(app: FastifyInstance, store: SettingsStore, rawBody: unknown, actor: SettingActor): Promise<ProxyHttpsResult> {
  const m = managerOf(app)
  const body = ProxyHttpsBody.parse(rawBody ?? {})
  let r: Awaited<ReturnType<ProxyManager['apply']>>
  try {
    r = await m.apply(store, body, actor)
  } catch (err) {
    applyError(err)
  }
  await store.recordTest('network', 'proxy.apply', r.ok ? 'ok' : r.rolledBack ? `rolled_back:${firstFailure(r)}` : firstFailure(r), actor)
  return { ...r, status: await statusOf(app, store) }
}

export function proxyRoutes(app: FastifyInstance): void {
  /**
   * The internal CA's root certificate (public: no key), for staff to download and trust: the browser warning on
   * https://<server address> goes away once it is in the PC's trust store. 404 while the proxy is off or has made
   * no CA yet.
   */
  app.get('/proxy/root.crt', { config: { public: true, setupMode: true } }, async (_request, reply) => {
    const m = app.deps.proxyManager
    if (!app.deps.config.proxy || !m) throw notFound()
    const pem = await m.rootCertificate()
    if (!pem) throw notFound()
    reply.header('content-type', 'application/x-x509-ca-cert')
    reply.header('content-disposition', 'attachment; filename="yoda-root-ca.crt"')
    reply.header('cache-control', 'no-cache')
    reply.header('x-content-type-options', 'nosniff')
    return pem
  })
}
