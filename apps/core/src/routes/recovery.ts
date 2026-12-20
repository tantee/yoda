import {
  ACCOUNT_SET_COOLING_DAYS,
  OidcCallbackBody,
  OidcValues,
  PasswordChangeBody,
  RecoveryAdminBody,
  RecoveryCodesBody,
  RecoverySignInBody,
  TotpConfirmBody,
  passwordIssue,
  settingDef,
  type OidcCheckResult,
  type OidcPending,
  type OidcSignInStart,
  type RecoveryActivity,
  type RecoveryAdmins,
  type RecoveryCodesResult,
  type RecoverySession,
  type RecoveryStatus,
  type SettingKey,
  type TotpEnrolment,
} from '@yoda/shared'
import { and, desc, eq, gt, ne, sql } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { HttpError, invalidState, requireAdmin } from '../auth/plugin.js'
import { accountCredentialSets, departmentSettings, localAdmins, localSessions, people } from '../db/schema.js'
import { syncSharedSpace } from '../projects/shared-space.js'
import {
  adminById,
  adminView,
  changePassword,
  checkSecondFactor,
  clearFailures,
  lockedForMs,
  MasterKeyUnavailable,
  recordFailure,
  notifyAdmins,
  PENDING_TOTP_AAD,
  replaceRecoveryCodes,
  setTotp,
  signIn,
  totpRequired,
  UnknownUserGuard,
  type AdminRow,
} from '../local/break-glass.js'
import { invalidCode, invalidCredentials, localHost, nowOf, secondFactorRequired, secretsUnavailable, storeOf, takeLimit, weakPassword, whereFrom } from '../local/http.js'
import {
  applyPending,
  currentOidc,
  discardPending,
  envLockedOidc,
  finishTestSignIn,
  markTested,
  OidcChangeFailed,
  PendingChangedError,
  readOidcState,
  rollbackOidc,
  stagePending,
  startTestSignIn,
} from '../local/oidc-change.js'
import {
  clearSessionCookie,
  createSession,
  deleteSession,
  isHttps,
  requireSession,
  revokeSessions,
  SESSION_TTL,
  sessionView,
  setSessionCookie,
  updateSessionData,
  type ActiveSession,
  type SessionData,
} from '../local/session.js'
import { newTotpSecret, totpUri, verifyTotp } from '../local/totp.js'
import { RateLimiter } from '../settings/rate-limit.js'
import type { SettingActor, SettingsStore } from '../settings/store.js'
import { runSettingsTest } from '../settings/tests.js'
import { funMode } from './admin.js'
import { issuerIssue, setupState } from './public-config.js'

/**
 * The recovery API (installer proposal §7.2, §7.4, §8.3, §8.6, §11): the break-glass admin signs in with password
 * plus TOTP (or a recovery code) and gets a `yoda_bg` cookie session on /api/recovery (15 min idle, 1 h absolute,
 * CSRF header on every non-GET). It can see the install's state, change the sign-in settings through a staged and
 * tested change (with a 7-day rollback), switch fun mode off, and look after its own password, TOTP and recovery
 * codes. It never gets a portal session: these routes are the only ones its cookie opens. Every use is audited
 * and every portal admin is notified. Not served in setup mode (the break-glass admin uses /setup then).
 */

const PUBLIC = { config: { public: true } } as const
/** Wrong step-up codes one session may send before it is ended. */
export const STEP_UP_FAILURES_PER_SESSION = 5

type Signed = { session: ActiveSession; admin: AdminRow; store: SettingsStore; restricted: boolean; host: string; statusOnly: boolean }

const actorOf = (request: FastifyRequest, admin: AdminRow): SettingActor => ({
  personId: null,
  label: `break-glass:${admin.username}`,
  source: 'recovery',
  ...whereFrom(request),
})

/** A reset not finished, or (status-only) a master key that cannot open the second factor or seal a new one. */
const restrictedOf = (s: SettingsStore, admin: AdminRow, host: string) =>
  admin.mustChangePassword || (!admin.totpEnabled && totpRequired(s, host)) || s.secretsUnavailable

export function recoveryRoutes(app: FastifyInstance): void {
  // §8.4: 5 sign-ins per IP per 15 min (the per-account backoff is in break-glass.ts); tests 10 / min, 60 / hour.
  const signInLimit = new RateLimiter([{ max: 5, windowMs: 15 * 60_000 }])
  // Step-up checks (the current TOTP or a recovery code inside a session): 10 per account per 15 min.
  const stepUpLimit = new RateLimiter([{ max: 10, windowMs: 15 * 60_000 }])
  const testLimit = new RateLimiter([
    { max: 10, windowMs: 60_000 },
    { max: 60, windowMs: 3_600_000 },
  ])
  const unknownUsers = new UnknownUserGuard()
  const policy = () => app.deps.outbound ?? {}

  const publicUrl = (s: SettingsStore): string => s.get('org.publicUrl') ?? 'http://localhost:3000'

  /**
   * The recovery session and its admin; restricted sessions (a reset not finished) only reach `allowRestricted`
   * routes, and `statusOnly` ones too while the master key is unusable (7.4: the state can be seen, not changed).
   */
  async function signed(request: FastifyRequest, opts: { allowRestricted?: boolean; statusOnly?: boolean } = {}): Promise<Signed> {
    const store = storeOf(app)
    if (setupState(app.deps.config, store) === 'required') throw new HttpError(503, { error: 'setup_required' })
    const session = await requireSession(app.deps.db, request, 'recovery', { now: nowOf(app), publicUrl: publicUrl(store) })
    const admin = session.row.adminId ? await adminById(app.deps.db, session.row.adminId) : undefined
    if (!admin) throw new HttpError(401, { error: 'unauthorized', reason: 'session' })
    // A session opened with the password alone (no key to check the second factor) is status-only for life; once
    // the key works again it ends, and a full sign-in (with the second factor) is needed.
    const keyless = (session.row.data as SessionData).statusOnly === true
    if (keyless && !store.secretsUnavailable) {
      await deleteSession(app.deps.db, session.row.idHash)
      throw new HttpError(401, { error: 'unauthorized', reason: 'session' })
    }
    const statusOnly = keyless || store.secretsUnavailable
    const restricted = statusOnly || restrictedOf(store, admin, (localHost(app, request) ?? ''))
    if (restricted && !opts.allowRestricted && !(opts.statusOnly && statusOnly)) {
      throw new HttpError(403, { error: 'forbidden', reason: statusOnly ? 'secrets_unavailable' : 'enrolment_required' })
    }
    return { session, admin, store, restricted, host: (localHost(app, request) ?? ''), statusOnly }
  }

  async function sessionBody(request: FastifyRequest, s: Signed, recoveryCodes?: string[]): Promise<RecoverySession> {
    return {
      ...sessionView(s.session.row, s.session.value, 'recovery', !isHttps(request)),
      admin: await adminView(app.deps.db, s.store, s.admin, (localHost(app, request) ?? '')),
      restricted: s.restricted,
      statusOnly: s.statusOnly,
      ...(recoveryCodes ? { recoveryCodes } : {}),
    }
  }

  /** The account just locked after repeated failures: every portal admin is told. */
  async function notifyLocked(request: FastifyRequest, admin: AdminRow) {
    const at = nowOf(app)
    await notifyAdmins(app.deps, { what: 'ถูกล็อกชั่วคราวหลังใส่รหัสผิดหลายครั้ง', username: admin.username, ip: request.ip, at, key: `break_glass.locked:${request.id}:${at.getTime()}` })
  }

  /** Audited, and every portal admin is told (feed, and email when they have it). */
  async function used(request: FastifyRequest, admin: AdminRow, store: SettingsStore, action: string, what: string, newValue?: object) {
    const at = nowOf(app)
    await store.audit({ action, actor: actorOf(request, admin), result: 'ok', ...(newValue ? { newValue } : {}) })
    await notifyAdmins(app.deps, { what, username: admin.username, ip: request.ip, at, key: `${action}:${request.id}:${at.getTime()}` })
  }

  async function status(s: Signed): Promise<RecoveryStatus> {
    const { pending, rollback } = await readOidcState(app.deps.db)
    const now = nowOf(app)
    return {
      masterKey: { status: s.store.keyStatus, keyId: s.store.keyId, recovery: s.store.recovery },
      setup: setupState(app.deps.config, s.store),
      oidc: {
        current: currentOidc(app.deps.config, s.store),
        envLocked: envLockedOidc(s.store),
        pending,
        rollback: rollback && new Date(rollback.until) > now ? rollback : null,
      },
      funMode: await funMode(app.deps.db),
      breakGlass: await adminView(app.deps.db, s.store, s.admin, s.host),
    }
  }

  // ── Session ──────────────────────────────────────────────────────────────────────────────────────────────────

  app.post('/recovery/session', PUBLIC, async (request, reply): Promise<RecoverySession> => {
    const store = storeOf(app)
    if (setupState(app.deps.config, store) === 'required') throw new HttpError(503, { error: 'setup_required' })
    takeLimit(signInLimit, request.ip, reply)
    const body = RecoverySignInBody.parse(request.body)
    const now = nowOf(app)
    const r = await signIn({ db: app.deps.db, settings: store }, unknownUsers, { ...body, now })
    if (!r.ok) {
      if (r.lockedNow) await notifyLocked(request, r.lockedNow)
      await store.audit({ action: 'recovery.signin', actor: { label: `break-glass:${body.username.trim().toLowerCase().slice(0, 64)}`, source: 'recovery', ...whereFrom(request) }, result: r.code })
      if (r.code === 'locked') {
        reply.header('retry-after', String(r.retryAfter ?? 60))
        throw new HttpError(429, { error: 'rate_limited', reason: 'locked', retryAfter: r.retryAfter ?? 60 })
      }
      if (r.code === 'second_factor_required') throw secondFactorRequired()
      if (r.code === 'invalid_code') throw invalidCode()
      if (r.code === 'unavailable') throw secretsUnavailable()
      throw invalidCredentials()
    }
    const keyless = r.factor === 'password_keyless'
    const { value, row } = await createSession(app.deps.db, 'recovery', request, { adminId: r.admin.id, now, ...(keyless ? { data: { statusOnly: true } } : {}) })
    const secure = isHttps(request)
    if (!secure) request.log.warn('recovery: session over plain HTTP; the cookie is not Secure (D8)')
    setSessionCookie(reply, 'recovery', value, secure)
    await used(
      request,
      r.admin,
      store,
      'recovery.signin',
      r.factor === 'password_keyless' ? 'เข้าสู่ระบบหน้ากู้คืนด้วยรหัสผ่านอย่างเดียว (กุญแจหลักใช้ไม่ได้ ดูสถานะได้อย่างเดียว)' : 'เข้าสู่ระบบหน้ากู้คืน (/recovery)',
      { factor: r.factor },
    )
    return sessionBody(request, {
      session: { row, value },
      admin: r.admin,
      store,
      restricted: keyless || store.secretsUnavailable || restrictedOf(store, r.admin, (localHost(app, request) ?? '')),
      host: (localHost(app, request) ?? ''),
      statusOnly: keyless || store.secretsUnavailable,
    })
  })

  app.get('/recovery/session', PUBLIC, async (request, reply): Promise<RecoverySession> => {
    const s = await signed(request, { allowRestricted: true })
    reply.header('cache-control', 'no-store')
    return sessionBody(request, s)
  })

  app.delete('/recovery/session', PUBLIC, async (request, reply) => {
    const s = await signed(request, { allowRestricted: true })
    await deleteSession(app.deps.db, s.session.row.idHash)
    clearSessionCookie(reply, 'recovery', isHttps(request))
    await s.store.audit({ action: 'recovery.signout', actor: actorOf(request, s.admin), result: 'ok' })
    return reply.status(204).send()
  })

  // ── Status and fun mode ──────────────────────────────────────────────────────────────────────────────────────

  app.get('/recovery/status', PUBLIC, async (request, reply): Promise<RecoveryStatus> => {
    const s = await signed(request, { statusOnly: true })
    reply.header('cache-control', 'no-store')
    return status(s)
  })

  app.post('/recovery/fun-mode/off', PUBLIC, async (request): Promise<RecoveryStatus> => {
    const s = await signed(request)
    await app.deps.db
      .insert(departmentSettings)
      .values({ id: 1, funMode: false, updatedAt: sql`now()` })
      .onConflictDoUpdate({ target: departmentSettings.id, set: { funMode: false, updatedAt: sql`now()` } })
    await used(request, s.admin, s.store, 'recovery.fun_mode_off', 'ปิดโหมดสนุก')
    app.deps.keycloak?.kick()
    return status(s)
  })

  // ── OIDC change: stage, check, test sign-in, apply, rollback (8.6) ───────────────────────────────────────────

  async function pendingOrFail(): Promise<OidcPending> {
    const { pending } = await readOidcState(app.deps.db)
    if (!pending) throw invalidState('no_pending')
    return pending
  }

  app.put('/recovery/oidc/pending', PUBLIC, async (request): Promise<RecoveryStatus> => {
    const s = await signed(request)
    const values = OidcValues.parse(request.body)
    const issue = issuerIssue(values.issuer)
    if (issue) throw new HttpError(422, { error: 'invalid_settings', issues: [{ key: 'oidc.issuer', message: issue }] })
    const locked = envLockedOidc(s.store)
    if (locked.length) {
      const key = locked[0]!
      throw new HttpError(409, { error: 'setting_locked', key, reason: 'env', envName: settingDef(key as SettingKey).envName })
    }
    await stagePending(app.deps.db, values, `break-glass:${s.admin.username}`, nowOf(app))
    await s.store.audit({ action: 'oidc.stage', actor: actorOf(request, s.admin), newValue: { ...values } })
    return status(s)
  })

  app.delete('/recovery/oidc/pending', PUBLIC, async (request): Promise<RecoveryStatus> => {
    const s = await signed(request)
    await discardPending(app.deps.db)
    await s.store.audit({ action: 'oidc.discard_pending', actor: actorOf(request, s.admin) })
    return status(s)
  })

  /** Discovery, JWKS and client checks of the pending values (the settings test, with the pending values as draft). */
  app.post('/recovery/oidc/check', PUBLIC, async (request, reply): Promise<OidcCheckResult> => {
    const s = await signed(request)
    takeLimit(testLimit, s.admin.id, reply)
    const pending = await pendingOrFail()
    const draft: Partial<Record<SettingKey, unknown>> = {
      'oidc.issuer': pending.values.issuer,
      'oidc.clientId': pending.values.clientId,
      'oidc.jwksUrl': pending.values.jwksUrl ?? undefined,
    }
    const result = await runSettingsTest('oidc', {
      get: ((key: SettingKey) => (key in draft ? draft[key] : s.store.get(key))) as never,
      policy: policy(),
    })
    // A server the admin typed: codes and booleans only.
    const checks = result.checks.map(({ detail: _d, ...c }) => c)
    await s.store.recordTest('signin', 'oidc.pending', result.ok ? 'ok' : (checks.find((c) => !c.ok)?.code ?? 'failed'), actorOf(request, s.admin))
    return { ok: result.ok, checks }
  })

  /** Starts the test sign-in through the pending values; the browser goes to `authorizeUrl` and back to /recovery. */
  app.post('/recovery/oidc/signin', PUBLIC, async (request, reply): Promise<OidcSignInStart> => {
    const s = await signed(request)
    takeLimit(testLimit, s.admin.id, reply)
    const pending = await pendingOrFail()
    let started
    try {
      started = await startTestSignIn(pending, { publicUrl: publicUrl(s.store), policy: policy(), now: nowOf(app) })
    } catch (err) {
      if (err instanceof OidcChangeFailed) throw new HttpError(422, { error: 'bad_request', reason: err.code })
      throw err
    }
    await updateSessionData(app.deps.db, s.session.row.idHash, { ...(s.session.row.data as SessionData), oidc: started.data })
    return { authorizeUrl: started.authorizeUrl, redirectUri: started.redirectUri }
  })

  /** The identity provider's answer (code and state from the /recovery URL); marks the pending change tested. */
  app.post('/recovery/oidc/callback', PUBLIC, async (request, reply): Promise<OidcCheckResult & { pending: OidcPending | null }> => {
    const s = await signed(request)
    takeLimit(testLimit, s.admin.id, reply)
    const body = OidcCallbackBody.parse(request.body)
    const data = s.session.row.data as SessionData
    if (!data.oidc) throw invalidState('no_signin')
    // Single use: the flow is dropped before anything else.
    const { oidc: flow, ...rest } = data
    await updateSessionData(app.deps.db, s.session.row.idHash, rest)
    const pending = await pendingOrFail()
    // The sign-in tests the staging it started for: one restaged meanwhile (even with the same values, by this or
    // another session) is a different change and needs its own test.
    if (flow.stagedAt !== pending.stagedAt) throw invalidState('pending_changed')
    const now = nowOf(app)
    const r = await finishTestSignIn({ db: app.deps.db, policy: policy() }, pending, flow, { ...body, now }, { preGranted: s.store.get('oidc.bootstrapAdmins') ?? [] })
    const result = r.ok ? 'ok' : (r.checks.find((c) => !c.ok)?.code ?? 'failed')
    await s.store.recordTest('signin', 'oidc.signin', result, actorOf(request, s.admin))
    let next: OidcPending | null = pending
    if (r.ok && r.username) {
      try {
        next = await markTested(app.deps.db, pending, r.username, now)
      } catch (err) {
        if (err instanceof PendingChangedError) throw invalidState('pending_changed')
        throw err
      }
    }
    return { ok: r.ok, checks: r.checks, pending: next }
  })

  app.post('/recovery/oidc/apply', PUBLIC, async (request): Promise<RecoveryStatus> => {
    const s = await signed(request)
    const pending = await pendingOrFail()
    if (!pending.testedAt) throw invalidState('not_tested')
    if (envLockedOidc(s.store).length) throw new HttpError(409, { error: 'setting_locked', reason: 'env' })
    try {
      await applyPending({ db: app.deps.db, settings: s.store, config: app.deps.config }, pending, actorOf(request, s.admin), nowOf(app))
    } catch (err) {
      if (err instanceof PendingChangedError) throw invalidState('pending_changed')
      throw err
    }
    await notifyAdmins(app.deps, {
      what: `เปลี่ยนการตั้งค่าเข้าสู่ระบบ (OIDC) เป็น ${pending.values.issuer}`,
      username: s.admin.username,
      ip: request.ip,
      at: nowOf(app),
      key: `oidc.apply:${request.id}:${nowOf(app).getTime()}`,
    })
    return status(s)
  })

  app.post('/recovery/oidc/rollback', PUBLIC, async (request): Promise<RecoveryStatus> => {
    const s = await signed(request)
    const { rollback } = await readOidcState(app.deps.db)
    if (!rollback || new Date(rollback.until) <= nowOf(app)) throw invalidState('no_rollback')
    if (envLockedOidc(s.store).length) throw new HttpError(409, { error: 'setting_locked', reason: 'env' })
    await rollbackOidc({ db: app.deps.db, settings: s.store }, rollback, actorOf(request, s.admin))
    await notifyAdmins(app.deps, {
      what: 'ย้อนการตั้งค่าเข้าสู่ระบบ (OIDC) กลับเป็นค่าก่อนหน้า',
      username: s.admin.username,
      ip: request.ip,
      at: nowOf(app),
      key: `oidc.rollback:${request.id}:${nowOf(app).getTime()}`,
    })
    return status(s)
  })

  // ── Portal admins (T4, CARRY c): grant and revoke when sign-in changed or no admin is left ────────────────────

  async function adminsView(store: SettingsStore): Promise<RecoveryAdmins> {
    const rows = await app.deps.db
      .select({ username: people.username, displayName: people.displayName, lastSeenAt: people.lastSeenAt })
      .from(people)
      .where(eq(people.isAdmin, true))
      .orderBy(people.username)
    return {
      admins: rows.map((r) => ({ ...r, lastSeenAt: r.lastSeenAt.toISOString() })),
      preGranted: [...(store.get('oidc.bootstrapAdmins') ?? [])].sort(),
      preGrantLocked: !store.recoveryWritable('oidc.bootstrapAdmins'),
    }
  }

  app.get('/recovery/admins', PUBLIC, async (request, reply): Promise<RecoveryAdmins> => {
    const s = await signed(request)
    reply.header('cache-control', 'no-store')
    return adminsView(s.store)
  })

  /**
   * Makes a username a portal admin (step-up). People who have signed in with it are granted at once, and the
   * username is also pre-granted: the next new person with it (another identity provider, where the subject
   * differs even if the username is the same) is admin at their first sign-in, which uses the pre-grant up, and
   * the test sign-in of a pending change counts them as admin. With BOOTSTRAP_ADMINS in env there is no pre-grant
   * (only existing people are granted). Audited; every portal admin, the new one too, is told.
   */
  app.post('/recovery/admins', PUBLIC, async (request, reply): Promise<RecoveryAdmins> => {
    const s = await signed(request)
    const body = RecoveryAdminBody.parse(request.body)
    await secondFactor(request, reply, s, body)
    const username = body.username
    const preGrant = s.store.recoveryWritable('oidc.bootstrapAdmins')
    const [known] = await app.deps.db.select({ id: people.id }).from(people).where(eq(people.username, username)).limit(1)
    if (!known && !preGrant) throw new HttpError(409, { error: 'setting_locked', key: 'oidc.bootstrapAdmins', reason: 'env', envName: 'BOOTSTRAP_ADMINS' })
    // No pre-grant for a username Admin → People added, or typed a password for, within the cooling (1.105.0 re-review
    // 2, N5): its first sign-in would use the pre-grant up, and that sign-in is whoever knows the typed password. The
    // person signs in and sets their own password first; then the grant goes to their row at once. Also when a
    // person with the username exists already: the pre-grant still waits for the next new subject with it.
    if (preGrant) {
      const [recent] = await app.deps.db
        .select({ id: accountCredentialSets.id })
        .from(accountCredentialSets)
        // Stored lower-case (Admin → People's usernames are); a mixed-case input matches too (re-review 3).
        .where(and(eq(accountCredentialSets.username, username.toLowerCase()), sql`${accountCredentialSets.at} > now() - make_interval(days => ${ACCOUNT_SET_COOLING_DAYS})`))
        .limit(1)
      if (recent) throw new HttpError(409, { error: 'invalid_state', reason: 'account_set_recently' })
    }
    const granted = await app.deps.db.update(people).set({ isAdmin: true }).where(eq(people.username, username)).returning({ id: people.id })
    for (const g of granted) await syncSharedSpace(app.deps, g.id)
    if (preGrant) {
      const list = s.store.get('oidc.bootstrapAdmins') ?? []
      if (!list.includes(username)) await s.store.setFromRecovery('oidc.bootstrapAdmins', [...list, username], actorOf(request, s.admin))
    }
    await used(request, s.admin, s.store, 'recovery.admin_grant', `ให้สิทธิ์ผู้ดูแลพอร์ทัลแก่ ${username}${granted.length ? '' : ' (เมื่อเข้าสู่ระบบครั้งแรก)'}`, {
      username,
      existing: granted.length,
      preGranted: preGrant,
    })
    return adminsView(s.store)
  })

  /** Takes portal admin away from a username, and its pre-grant (step-up); audited, admins told. */
  app.post('/recovery/admins/revoke', PUBLIC, async (request, reply): Promise<RecoveryAdmins> => {
    const s = await signed(request)
    const body = RecoveryAdminBody.parse(request.body)
    await secondFactor(request, reply, s, body)
    const username = body.username
    const [r] = await app.deps.db.execute<{ others: number; mine: number }>(
      sql`select count(*) filter (where ${people.username} <> ${username})::int as others, count(*) filter (where ${people.username} = ${username})::int as mine
        from ${people} where ${people.isAdmin}`,
    )
    // Nobody left to administer the portal: only on purpose (the break-glass account can grant again).
    if ((r?.mine ?? 0) > 0 && (r?.others ?? 0) === 0 && !body.confirmLastAdmin) throw invalidState('last_admin')
    // Told before the change, so the person losing admin hears of it too.
    await used(request, s.admin, s.store, 'recovery.admin_revoke', `ถอนสิทธิ์ผู้ดูแลพอร์ทัลของ ${username}`, { username })
    const revoked = await app.deps.db.update(people).set({ isAdmin: false }).where(eq(people.username, username)).returning({ id: people.id })
    for (const g of revoked) await syncSharedSpace(app.deps, g.id)
    const list = s.store.get('oidc.bootstrapAdmins') ?? []
    if (list.includes(username) && s.store.recoveryWritable('oidc.bootstrapAdmins')) {
      await s.store.setFromRecovery('oidc.bootstrapAdmins', list.filter((u) => u !== username), actorOf(request, s.admin))
    }
    return adminsView(s.store)
  })

  /** For portal admins (bearer): a break-glass session is open now; the admin pages show a banner (7.4). */
  app.get('/admin/recovery-activity', async (request): Promise<RecoveryActivity> => {
    requireAdmin(request)
    const [row] = await app.deps.db
      .select({ username: localAdmins.username, since: localSessions.createdAt })
      .from(localSessions)
      .innerJoin(localAdmins, eq(localAdmins.id, localSessions.adminId))
      .where(
        and(
          eq(localSessions.kind, 'recovery'),
          gt(localSessions.expiresAt, nowOf(app)),
          gt(localSessions.lastSeen, new Date(nowOf(app).getTime() - SESSION_TTL.recovery.idleMs)),
        ),
      )
      .orderBy(desc(localSessions.createdAt))
      .limit(1)
    return { active: !!row, username: row?.username ?? null, since: row?.since.toISOString() ?? null }
  })

  // ── The break-glass account itself ───────────────────────────────────────────────────────────────────────────

  /**
   * Step-up: the current second factor, when TOTP is enrolled (otherwise nothing to check). A wrong code counts as
   * a failed sign-in of the account (failures, lockout with backoff, admins told when it locks) and against the
   * session: the fifth wrong code ends it. Rate limited per account; refused while the account is locked.
   */
  async function secondFactor(request: FastifyRequest, reply: FastifyReply, s: Signed, input: { totpCode?: string; recoveryCode?: string }): Promise<void> {
    if (!s.admin.totpEnabled) return
    takeLimit(stepUpLimit, s.admin.id, reply)
    const now = nowOf(app)
    const lockedMs = lockedForMs(s.admin, now)
    if (lockedMs > 0) {
      const retryAfter = Math.ceil(lockedMs / 1000)
      reply.header('retry-after', String(retryAfter))
      throw new HttpError(429, { error: 'rate_limited', reason: 'locked', retryAfter })
    }
    const r = await checkSecondFactor(app.deps.db, s.store, s.admin, input, now)
    if (r === 'ok') {
      if (s.admin.failedAttempts > 0) await clearFailures(app.deps.db, s.admin.id)
      return
    }
    if (r === 'missing') throw secondFactorRequired()
    if (r === 'unavailable') throw secretsUnavailable()
    const lockedNow = await recordFailure(app.deps.db, s.admin, now)
    await s.store.audit({ action: 'recovery.step_up', actor: actorOf(request, s.admin), result: 'invalid_code' })
    if (lockedNow) await notifyLocked(request, s.admin)
    const data = s.session.row.data as SessionData
    const failures = (data.stepUpFailures ?? 0) + 1
    if (failures >= STEP_UP_FAILURES_PER_SESSION) {
      await deleteSession(app.deps.db, s.session.row.idHash)
      clearSessionCookie(reply, 'recovery', isHttps(request))
      throw new HttpError(401, { error: 'unauthorized', reason: 'session' })
    }
    await updateSessionData(app.deps.db, s.session.row.idHash, { ...data, stepUpFailures: failures })
    throw invalidCode()
  }

  /** A reset from the host just finished (restricted → full): the old codes were dropped, so new ones come now. */
  async function codesIfResetFinished(before: Signed, after: Signed): Promise<string[] | undefined> {
    if (!before.restricted || after.restricted) return undefined
    try {
      return await replaceRecoveryCodes(app.deps.db, after.store, after.admin.id)
    } catch (err) {
      if (err instanceof MasterKeyUnavailable) return undefined
      throw err
    }
  }

  app.post('/recovery/recovery-codes', PUBLIC, async (request, reply): Promise<RecoveryCodesResult> => {
    const s = await signed(request)
    const body = RecoveryCodesBody.parse(request.body ?? {})
    await secondFactor(request, reply, s, body)
    let codes: string[]
    try {
      codes = await replaceRecoveryCodes(app.deps.db, s.store, s.admin.id)
    } catch (err) {
      if (err instanceof MasterKeyUnavailable) throw secretsUnavailable()
      throw err
    }
    await used(request, s.admin, s.store, 'break_glass.recovery_codes', 'สร้างรหัสกู้คืนชุดใหม่')
    reply.header('cache-control', 'no-store')
    return { recoveryCodes: codes }
  })

  /** A new password; needs the current second factor when TOTP is enrolled. Other sessions of the account end. */
  app.post('/recovery/password', PUBLIC, async (request, reply): Promise<RecoverySession> => {
    const s = await signed(request, { allowRestricted: true })
    const body = PasswordChangeBody.parse(request.body)
    const issue = passwordIssue(s.admin.username, body.newPassword)
    if (issue) throw weakPassword(issue)
    await secondFactor(request, reply, s, body)
    await changePassword(app.deps.db, s.admin.id, body.newPassword, nowOf(app))
    await app.deps.db
      .delete(localSessions)
      .where(and(eq(localSessions.adminId, s.admin.id), ne(localSessions.idHash, s.session.row.idHash)))
    await used(request, s.admin, s.store, 'break_glass.password', 'เปลี่ยนรหัสผ่านบัญชีฉุกเฉิน')
    const after = await signed(request, { allowRestricted: true })
    const codes = await codesIfResetFinished(s, after)
    if (codes) reply.header('cache-control', 'no-store')
    return sessionBody(request, after, codes)
  })

  const sealAad = (sess: ActiveSession) => `${PENDING_TOTP_AAD}:${sess.row.idHash.toString('hex')}`

  app.post('/recovery/totp/start', PUBLIC, async (request, reply): Promise<TotpEnrolment> => {
    const s = await signed(request, { allowRestricted: true })
    const secret = newTotpSecret()
    const sealed = s.store.seal(sealAad(s.session), secret)
    if (!sealed) throw secretsUnavailable()
    await updateSessionData(app.deps.db, s.session.row.idHash, {
      ...(s.session.row.data as SessionData),
      totpSeed: { blob: sealed.blob.toString('base64'), keyId: sealed.keyId },
    })
    reply.header('cache-control', 'no-store')
    return { uri: totpUri(secret, s.admin.username), secret }
  })

  /**
   * Switches to the new seed once a code of it verifies; replacing an enrolled seed needs the current factor. Every
   * session of the account ends and this browser gets a new one (rotation after the TOTP step, 8.3).
   */
  app.post('/recovery/totp/confirm', PUBLIC, async (request, reply): Promise<RecoverySession> => {
    const s = await signed(request, { allowRestricted: true })
    takeLimit(stepUpLimit, s.admin.id, reply)
    const body = TotpConfirmBody.parse(request.body)
    const data = s.session.row.data as SessionData
    const seed = data.totpSeed ? s.store.open(sealAad(s.session), Buffer.from(data.totpSeed.blob, 'base64'), data.totpSeed.keyId) : null
    if (!seed) throw invalidState('no_enrolment')
    const step = verifyTotp(seed, body.code, { now: nowOf(app).getTime() })
    if (step === null) throw invalidCode()
    await secondFactor(request, reply, s, { totpCode: body.currentTotpCode, recoveryCode: body.recoveryCode })
    try {
      await setTotp(app.deps.db, s.store, s.admin.id, seed, step)
    } catch (err) {
      if (err instanceof MasterKeyUnavailable) throw secretsUnavailable()
      throw err
    }
    await revokeSessions(app.deps.db, { adminId: s.admin.id })
    const { value, row } = await createSession(app.deps.db, 'recovery', request, { adminId: s.admin.id, now: nowOf(app) })
    setSessionCookie(reply, 'recovery', value, isHttps(request))
    await used(request, s.admin, s.store, 'break_glass.totp', 'ตั้งค่า TOTP ของบัญชีฉุกเฉินใหม่')
    const admin = (await adminById(app.deps.db, s.admin.id))!
    const after: Signed = { session: { row, value }, admin, store: s.store, restricted: restrictedOf(s.store, admin, (localHost(app, request) ?? '')), host: (localHost(app, request) ?? ''), statusOnly: false }
    return sessionBody(request, after, await codesIfResetFinished(s, after))
  })
}
