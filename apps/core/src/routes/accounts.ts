import {
  AccountCreateBody,
  AccountEnabledBody,
  AccountPasswordBody,
  failedPasswordRules,
  type AccountCreated,
  type AccountGuard,
  type AccountsView,
  type Me,
} from '@yoda/shared'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError, notFound, requireAdmin } from '../auth/plugin.js'
import { accountCredentialSets, calendarFeeds, extensionGrants, hrGrants, orgUnits, people, staffProfiles } from '../db/schema.js'
import { revokePersonHandoffs, revokePersonOutsideLinks } from '../handoffs/service.js'
import { AccountError, Accounts, withAccountLock } from '../keycloak/accounts.js'
import { KeycloakError } from '../keycloak/admin.js'
import { syncSharedSpace } from '../projects/shared-space.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { audit as hrAudit, auditFields, hrAccess, linkSet, lockDirectory } from '../staff/service.js'
import { runWork } from '../work/context.js'
import { actorOf, recentlyAuthenticated } from './admin-settings.js'

/**
 * Admin → People: add people to the built-in Keycloak, turn accounts off and on, give a temporary password or the
 * email to set one (1.105.0; docs/operations.md, section 4c). The Keycloak admin console answers only from the
 * addresses in YODA_KEYCLOAK_ADMIN_ALLOW; this works wherever the portal does, through core's service account in the
 * `yoda` realm (never the master realm).
 *
 * - Yoda administrators only. An HR admin (the HR rights) does not add accounts: an account is sign-in to the IT
 *   department's system, a Yoda administrator's decision (D4 keeps the two apart). An administrator who is also an
 *   HR admin may make the person's HR staff record (employee ID, position, unit) in the same step.
 * - Every change needs a recent sign-in (8.6) and is rate-limited per administrator, like the other sign-in settings.
 * - Every change is in the settings audit log (Sign-in): who, whom, what; never a password. So is a refusal after
 *   the administrator check (stale sign-in, rate limit, policy, permission). An HR record made here is also in the
 *   HR access history.
 * - Never against a privileged account (security review B1): an administrator may not turn off, or type a password
 *   for, another Yoda administrator, nor a person with HR rights unless they are an HR admin themself (D4), nor
 *   themself. The email to set a password goes to the person's own address, so it stays possible.
 * - Turning an account off is Yoda's too (M2): `people.account_disabled_at` refuses the person's tokens, Yoda
 *   Reporter, calendar feeds, runners, chat and handoffs, and the grants, feed links and live handoffs end (R1).
 *   Yoda's side commits first, then Keycloak (R2): if Keycloak fails, the person is still refused everywhere in Yoda,
 *   the page shows the account as off in Yoda only, and turning it off again finishes it. Turning on goes the other
 *   way round (Keycloak first), so a failure leaves the account off, never on in one place only.
 * - A pre-granted username (/recovery, BOOTSTRAP_ADMINS) is never added here (R3). Every account added here, and
 *   every password typed here, is recorded (`account_credential_sets`): for ACCOUNT_SET_COOLING_DAYS it does not
 *   count as a production approver (R4, infra D7).
 * - With an organisation's own Keycloak (not built in) there is nothing here: 409, and the page shows a note.
 */

const PersonParams = z.object({ personId: z.string().uuid() })
const reauth = () => new HttpError(401, { error: 'reauth_required' })
const off = () => new HttpError(409, { error: 'invalid_state', reason: 'builtin_keycloak_off' })
const failed = (reason: string, extra: { rules?: string[]; detail?: string } = {}) => new HttpError(422, { error: 'account_failed', reason, ...extra })

export function accountRoutes(app: FastifyInstance): void {
  // Per admin: 20 changes a minute, 200 an hour.
  const changeLimit = new RateLimiter([
    { max: 20, windowMs: 60_000 },
    { max: 200, windowMs: 3_600_000 },
  ])

  function accounts(): Accounts {
    const kc = app.deps.keycloak
    if (!kc?.status().active) throw off()
    return new Accounts(kc.admin, () => app.deps.config.staffGroup, () => app.deps.config.portalUrl)
  }

  function limit(request: FastifyRequest, reply: FastifyReply) {
    const r = changeLimit.take(request.me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
    }
  }

  /**
   * Admin id → until when its rate-limit refusals are no longer audited (R8): the first refusal of a window is in the
   * settings audit log, the rest only in the server log, so a loop of refused calls cannot flood the audit.
   */
  const rateAudited = new Map<string, number>()
  function rateAuditDue(request: FastifyRequest, err: unknown): boolean {
    if (!(err instanceof HttpError) || err.statusCode !== 429) return true
    const now = Date.now()
    for (const [id, until] of rateAudited) if (until <= now) rateAudited.delete(id)
    if ((rateAudited.get(request.me.id) ?? 0) > now) return false
    const retryAfter = Number((err.body as { retryAfter?: unknown }).retryAfter) || 60
    rateAudited.set(request.me.id, now + retryAfter * 1000)
    return true
  }

  /** A refusal as the API's answer; Keycloak's own reason is logged (never a credential: there is none in it). */
  function answer(err: unknown): never {
    if (err instanceof AccountError) throw failed(err.code, err.extra)
    if (err instanceof KeycloakError) {
      if (err.code === 'not_found') throw notFound()
      app.log.warn({ keycloak: err.code, detail: err.detail?.slice(0, 300) }, 'accounts: Keycloak refused')
      throw failed(err.code === 'unreachable' ? 'keycloak_unreachable' : 'keycloak_failed', err.detail ? { detail: err.detail.slice(0, 300) } : {})
    }
    throw err
  }

  const audit = (request: FastifyRequest, action: string, value: object, result: string) =>
    app.deps.settings?.audit({ action, actor: actorOf(request), newValue: { category: 'signin', ...value }, result }) ?? Promise.resolve()

  /** The audit result of a refusal or failure: the account code, Keycloak's, or the API's reason. */
  function resultOf(err: unknown): string {
    if (err instanceof AccountError) return err.code
    if (err instanceof KeycloakError) return `keycloak_${err.code}`
    if (err instanceof HttpError) return String((err.body as { reason?: unknown }).reason ?? err.body.error)
    return 'failed'
  }

  /** Audits a refusal or failure (never throws itself: the refusal is the answer). */
  async function auditRefusal(request: FastifyRequest, action: string, value: object, err: unknown): Promise<void> {
    if (!rateAuditDue(request, err)) {
      app.log.warn({ action, actor: request.me.id, ...value }, 'accounts: rate limited again (audited once per window)')
      return
    }
    await audit(request, action, value, resultOf(err)).catch((e) => app.log.error({ err: e, action, ...value }, 'accounts: audit of a refusal failed'))
  }

  /** The success row after a change that has happened: if it cannot be written, the change is still in the log. */
  async function auditDone(request: FastifyRequest, action: string, value: object): Promise<void> {
    await audit(request, action, value, 'ok').catch((err) =>
      app.log.error({ err, action, actor: request.me.id, ...value }, 'accounts: the change was made but its audit row was not written'),
    )
  }

  /**
   * Why `actor` may not turn off, or type a password for, these people (B1): another Yoda administrator, or a person
   * with any active HR right while the actor is no HR admin (D4: a Yoda administrator is no HR admin by being one).
   */
  async function guardsFor(actor: Me, targets: readonly { id: string; isAdmin: boolean }[]): Promise<Record<string, AccountGuard>> {
    const out: Record<string, AccountGuard> = {}
    if (!targets.length) return out
    const rows = await app.deps.db
      .select({ personId: hrGrants.personId, grant: hrGrants.grant })
      .from(hrGrants)
      .where(and(isNull(hrGrants.revokedAt), inArray(hrGrants.personId, [...new Set([actor.id, ...targets.map((t) => t.id)])])))
    const actorHrAdmin = rows.some((r) => r.personId === actor.id && r.grant === 'hr_admin')
    const hrPeople = new Set(rows.map((r) => r.personId))
    for (const t of targets) {
      if (t.id === actor.id) continue
      if (t.isAdmin) out[t.id] = 'admin'
      else if (hrPeople.has(t.id) && !actorHrAdmin) out[t.id] = 'hr_rights'
    }
    return out
  }

  async function refuseGuarded(request: FastifyRequest, target: { id: string; isAdmin: boolean }): Promise<void> {
    const guard = (await guardsFor(request.me, [target]))[target.id]
    if (guard) throw new HttpError(403, { error: 'forbidden', reason: guard === 'admin' ? 'admin_account' : 'hr_rights' })
  }

  /**
   * A typed password is never for another HR admin, whatever the actor holds (1.105.0 re-review 2, N1): two HR admins
   * are the HR four eyes (1.75.0), and an HR admin who typed the other's password could be both. The email stays.
   */
  async function refuseHrAdminPassword(request: FastifyRequest, target: { id: string }): Promise<void> {
    if (target.id === request.me.id) return
    const [g] = await app.deps.db
      .select({ id: hrGrants.id })
      .from(hrGrants)
      .where(and(eq(hrGrants.personId, target.id), eq(hrGrants.grant, 'hr_admin'), isNull(hrGrants.revokedAt)))
      .limit(1)
    if (g) throw new HttpError(403, { error: 'forbidden', reason: 'hr_rights' })
  }

  /** The person and their Keycloak account (the token's `sub`, stored at the first sign-in or when added here). */
  async function personOf(request: FastifyRequest) {
    const { personId } = PersonParams.parse(request.params)
    const [p] = await app.deps.db.select().from(people).where(eq(people.id, personId))
    if (!p) throw notFound()
    return p
  }

  app.get('/admin/accounts', async (request): Promise<AccountsView> => {
    requireAdmin(request)
    const kc = app.deps.keycloak
    const empty = { canCreate: false, blocked: null, directory: { connected: false, names: [] }, smtp: false, passwordPolicy: [], username: { min: 3, max: 64 }, staffGroup: app.deps.config.staffGroup, accounts: {}, guarded: {} }
    if (!kc?.status().active) return { mode: 'external', reachable: false, error: null, ...empty }
    const a = accounts()
    try {
      const realm = await a.realm()
      const rows = await app.deps.db.select({ id: people.id, sub: people.keycloakSub, isAdmin: people.isAdmin, off: people.accountDisabledAt }).from(people)
      const states = await a.states(rows.map((r) => r.sub))
      // Turned off in Yoda (M2) counts as off here; `partial` when Keycloak still has it on (R2: turning off did not
      // reach Keycloak, or its console turned it on again). Turning it off again finishes it; turning on clears both.
      for (const r of rows) {
        if (!r.off) continue
        const kc = states[r.sub]
        states[r.sub] = { enabled: false, directory: kc?.directory ?? false, ...(kc?.enabled === false ? {} : { partial: true }) }
      }
      // Only `admin` (R5): who holds HR rights is not every administrator's to see; the action itself refuses them.
      const guards = await guardsFor(request.me, rows)
      const guarded = Object.fromEntries(Object.entries(guards).filter(([, g]) => g === 'admin'))
      const dirs = realm.directory.filter((d) => d.enabled)
      const blocked = dirs.some((d) => d.writesNew) ? ('directory_writes' as const) : realm.directory.some((d) => !d.enabled) ? ('directory_off' as const) : null
      return {
        mode: 'builtin',
        reachable: true,
        error: null,
        canCreate: !blocked,
        blocked,
        directory: { connected: dirs.length > 0, names: dirs.map((d) => d.name) },
        smtp: realm.smtp,
        passwordPolicy: realm.passwordPolicy,
        username: realm.username,
        staffGroup: app.deps.config.staffGroup,
        accounts: states,
        guarded,
      }
    } catch (err) {
      if (!(err instanceof KeycloakError)) throw err
      app.log.warn({ keycloak: err.code }, 'accounts: Keycloak did not answer')
      return { mode: 'builtin', reachable: false, error: err.code, ...empty }
    }
  })

  app.post('/admin/accounts', async (request, reply) => {
    requireAdmin(request)
    const a = accounts()
    const body = AccountCreateBody.parse(request.body)
    const displayName = `${body.firstName} ${body.lastName}`.trim()
    const what = {
      username: body.username,
      name: displayName,
      email: body.email,
      access: body.access,
      method: body.method,
      personRecord: body.personRecord,
      staffRecord: !!body.staffRecord,
      // Never an administrator from here (M1): a pre-granted username becomes one at its own first sign-in.
      isAdmin: false,
    }
    let keycloakId: string
    try {
      limit(request, reply)
      if (!recentlyAuthenticated(request)) throw reauth()
      const realm = await a.realm()
      if (realm.directory.some((d) => d.enabled && d.writesNew)) throw new HttpError(409, { error: 'invalid_state', reason: 'directory_writes' })
      // A directory that is set up but off: Keycloak cannot see its usernames, so a local account could take one (L1).
      if (realm.directory.some((d) => !d.enabled)) throw new HttpError(409, { error: 'invalid_state', reason: 'directory_off' })
      if (body.username.length < realm.username.min || body.username.length > realm.username.max) throw new AccountError('username_invalid')
      if (body.method === 'password') {
        const rules = failedPasswordRules(realm.passwordPolicy, body.password ?? '', { username: body.username, email: body.email })
        if (rules.length) throw new AccountError('password_policy', { rules })
      }
      // A pre-granted username (/recovery, or BOOTSTRAP_ADMINS) is never added here, with or without a Yoda record
      // (R3): its first sign-in uses the pre-grant up, and whoever knows the first password (this administrator, or
      // the inbox they typed) would be the one to sign in. Made with a record, the pre-grant would stay (M1).
      if (app.deps.config.bootstrapAdmins.includes(body.username)) throw new AccountError('pregrant_pending')
      // A former person's row with this username, with or without a record now (R9): two rows would share
      // /recovery's grant by username (L4), and the first sign-in would find the old row's name.
      const [same] = await app.deps.db.select({ id: people.id }).from(people).where(eq(people.username, body.username)).limit(1)
      if (same) throw new AccountError('username_in_yoda')
      // The HR record: an administrator who is also an HR admin, with the staff module on; its checks before Keycloak.
      if (body.staffRecord) {
        const hr = await hrAccess(app.deps.db, request.me)
        if (!hr.module || !hr.hrAdmin) throw new AccountError('staff_record_not_allowed')
        const [dup] = await app.deps.db.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.employeeId, body.staffRecord.employeeId))
        if (dup) throw new AccountError('employee_id_taken')
        if (body.staffRecord.unitId) {
          const [u] = await app.deps.db.select({ id: orgUnits.id }).from(orgUnits).where(eq(orgUnits.id, body.staffRecord.unitId))
          if (!u) throw new AccountError('unit_unknown')
        }
      }
      keycloakId = await a.create(
        {
          username: body.username,
          firstName: body.firstName,
          lastName: body.lastName,
          email: body.email,
          access: body.access,
          method: body.method,
          ...(body.method === 'password' ? { password: body.password! } : {}),
          employeeId: body.staffRecord?.employeeId ?? null,
        },
        realm,
      )
    } catch (err) {
      await auditRefusal(request, 'account.create', what, err)
      answer(err)
    }
    // Yoda's own records, with the audit row, in one transaction; if it fails, the new account goes again.
    let personId: string | null = null
    let staffId: string | null = null
    try {
      // Not an approver (nor the HR four eyes) for ACCOUNT_SET_COOLING_DAYS (R4): this administrator chose its first
      // sign-in. Its own statement, before Yoda's records (re-review 2, N4): if those roll back and removing the
      // account fails too, the account left in Keycloak is still cooling.
      await app.deps.db.insert(accountCredentialSets).values({ keycloakSub: keycloakId, username: body.username, kind: 'created', setBy: request.me.id })
      await app.deps.db.transaction(async (tx) => {
        if (body.personRecord) {
          const [p] = await tx
            .insert(people)
            .values({
              keycloakSub: keycloakId,
              username: body.username,
              displayName,
              email: body.email,
              isAdmin: false,
              lastSeenStaff: body.access === 'staff',
              firstSignInAt: null,
              addedBy: request.me.id,
            })
            .returning({ id: people.id })
          personId = p!.id
        }
        if (body.staffRecord && personId) {
          await lockDirectory(tx)
          const [r] = await tx
            .insert(staffProfiles)
            .values({
              employeeId: body.staffRecord.employeeId,
              displayName,
              position: body.staffRecord.position,
              orgUnitId: body.staffRecord.unitId,
              ...linkSet(personId, 'hr'),
              source: 'manual',
              createdBy: request.me.id,
            })
            .returning()
          staffId = r!.id
          await hrAudit(tx, {
            actorId: request.me.id,
            action: 'create',
            objectKind: 'staff',
            objectId: r!.id,
            subjectStaffId: r!.id,
            subjectPersonId: personId,
            subjectName: r!.displayName,
            reason: 'added with the account (Admin → People)',
            after: auditFields(r!),
          })
        }
        await app.deps.settings?.audit({ action: 'account.create', actor: actorOf(request), newValue: { category: 'signin', ...what, keycloakId, personId, staffId }, result: 'ok' }, tx)
      })
    } catch (err) {
      await a.remove(keycloakId).catch((e) => app.log.error({ err: e, keycloakId, username: body.username }, 'accounts: Yoda records failed and the new account could not be removed: remove it in the Keycloak console'))
      await audit(request, 'account.create', what, 'yoda_record_failed').catch((e) => app.log.error({ err: e, ...what }, 'accounts: audit of a failed add'))
      // Another add of the same employee ID won the race since the check above.
      if ((err as { code?: string; cause?: { code?: string } })?.code === '23505' || (err as { cause?: { code?: string } })?.cause?.code === '23505') throw failed('employee_id_taken')
      throw err
    }
    if (personId) await syncSharedSpace(app.deps, personId).catch((err) => app.log.warn({ err }, 'shared space membership sync'))
    const created: AccountCreated = { keycloakId, username: body.username, personId, staffId, method: body.method, access: body.access }
    return reply.status(201).send(created)
  })

  app.post('/admin/accounts/:personId/enabled', async (request, reply) => {
    requireAdmin(request)
    const a = accounts()
    const { enabled } = AccountEnabledBody.parse(request.body)
    const p = await personOf(request)
    const action = enabled ? 'account.enable' : 'account.disable'
    const what = { username: p.username, personId: p.id, keycloakId: p.keycloakSub }
    let done = { grants: 0, feeds: 0, handoffs: 0, logoutFailed: false }
    try {
      limit(request, reply)
      if (!recentlyAuthenticated(request)) throw reauth()
      // Never one's own: an administrator who turns themself off cannot turn themself on again.
      if (p.id === request.me.id) throw new HttpError(403, { error: 'forbidden', reason: 'self' })
      // Turning another administrator or an HR right holder off is not this page's (B1); nor turning on such an
      // account that something else turned off (R7: Keycloak's console, or a directory, may have had its reason).
      if (!enabled) await refuseGuarded(request, p)
      else if (!p.accountDisabledAt && (await guardsFor(request.me, [p]))[p.id]) throw new HttpError(403, { error: 'forbidden', reason: 'off_elsewhere' })
      done = await withAccountLock(p.keycloakSub, () => (enabled ? turnOn(a, p) : turnOff(request, a, p, done)))
    } catch (err) {
      // A partial turn-off (R2) says what Yoda's side ended; its result is `keycloak_partial`.
      await auditRefusal(request, action, enabled ? what : { ...what, grantsRevoked: done.grants, feedsRemoved: done.feeds, handoffsEnded: done.handoffs }, err)
      answer(err)
    }
    await auditDone(request, action, enabled ? what : { ...what, grantsRevoked: done.grants, feedsRemoved: done.feeds, handoffsEnded: done.handoffs, ...(done.logoutFailed ? { warning: 'logout_failed' } : {}) })
    return { enabled }
  })

  type Person = typeof people.$inferSelect

  /** Keycloak first, then Yoda's flag (R2): a failure leaves the account off, in Yoda at least. */
  async function turnOn(a: Accounts, p: Person) {
    await a.setEnabled(p.keycloakSub, true)
    await app.deps.db.update(people).set({ accountDisabledAt: null }).where(eq(people.id, p.id))
    return { grants: 0, feeds: 0, handoffs: 0, logoutFailed: false }
  }

  /**
   * Yoda first, committed on its own (R2): the flag, the grants, the feed links and the live handoffs. Then Keycloak;
   * if it fails, Yoda still refuses the person (the page shows "off in Yoda only") and the answer is 502
   * `keycloak_partial`; turning off again (the flag is kept, its time too) finishes it. Signing the sessions out is
   * last: a failure there is a warning in the audit, the account is off either way.
   */
  async function turnOff(request: FastifyRequest, a: Accounts, p: Person, out: { grants: number; feeds: number; handoffs: number; logoutFailed: boolean }) {
    const ended = await runWork(app.deps, { id: request.me.id, kind: 'person' }, async (ctx) => {
      const { tx } = ctx
      await tx.update(people).set({ accountDisabledAt: new Date() }).where(and(eq(people.id, p.id), isNull(people.accountDisabledAt)))
      // Yoda's own credentials of the person (M2, R1): Yoda Reporter grants revoked, calendar feed links removed,
      // live handoff tokens (yoda_ht_, up to 7 days) ended.
      const grants = (
        await tx
          .update(extensionGrants)
          .set({ revokedAt: new Date(), revokedBy: request.me.id, revokeReason: 'account_disabled' })
          .where(and(eq(extensionGrants.personId, p.id), isNull(extensionGrants.revokedAt)))
          .returning({ id: extensionGrants.id })
      ).length
      const feeds = (await tx.delete(calendarFeeds).where(eq(calendarFeeds.personId, p.id)).returning({ id: calendarFeeds.id })).length
      const handoffs = await revokePersonHandoffs(ctx, p.id, 'account_disabled', request.me.id)
      // 1.117.11: the person's public hand-back links stop working at once too.
      await revokePersonOutsideLinks(ctx, p.id, 'account_disabled', request.me.id)
      return { grants, feeds, handoffs }
    })
    Object.assign(out, ended)
    try {
      await a.setEnabled(p.keycloakSub, false)
    } catch (err) {
      if (err instanceof KeycloakError && err.code === 'not_found') throw err
      app.log.warn({ err, personId: p.id }, 'accounts: turned off in Yoda, Keycloak did not take it')
      throw new HttpError(502, { error: 'account_failed', reason: 'keycloak_partial' })
    }
    let logoutFailed = false
    try {
      await a.logout(p.keycloakSub)
    } catch (err) {
      logoutFailed = true
      app.log.warn({ err, personId: p.id }, 'accounts: turned off, but its Keycloak sessions were not signed out')
    }
    return { ...ended, logoutFailed }
  }

  app.post('/admin/accounts/:personId/password', async (request, reply) => {
    requireAdmin(request)
    const a = accounts()
    const body = AccountPasswordBody.parse(request.body)
    const p = await personOf(request)
    const action = body.method === 'password' ? 'account.password_reset' : 'account.password_email'
    const what = { username: p.username, personId: p.id, keycloakId: p.keycloakSub }
    try {
      limit(request, reply)
      if (!recentlyAuthenticated(request)) throw reauth()
      // One's own password is changed in Keycloak's account page, with the current one.
      if (p.id === request.me.id) throw new HttpError(403, { error: 'forbidden', reason: 'self' })
      // A password the administrator typed would let them sign in as the person (B1); the email goes to the person.
      if (body.method === 'password') {
        await refuseGuarded(request, p)
        await refuseHrAdminPassword(request, p)
      }
      await withAccountLock(p.keycloakSub, async () => {
        const user = await a.user(p.keycloakSub)
        // A directory account's password lives in AD/LDAP.
        if (user.federationLink) throw new AccountError('directory_account')
        if (body.method === 'password') {
          const realm = await a.realm()
          const rules = failedPasswordRules(realm.passwordPolicy, body.password ?? '', { username: user.username, email: user.email ?? null })
          if (rules.length) throw new AccountError('password_policy', { rules })
          // Recorded before Keycloak (R4): not a production approver for ACCOUNT_SET_COOLING_DAYS. If Keycloak then
          // refuses, the extra row only makes the rule stricter.
          await app.deps.db.insert(accountCredentialSets).values({ keycloakSub: p.keycloakSub, username: p.username, kind: 'password', setBy: request.me.id })
          await a.setPassword(p.keycloakSub, body.password ?? '')
          // Whoever holds a session now (the reason for a reset, often) is signed out.
          await a.logout(p.keycloakSub)
        } else {
          const realm = await a.realm()
          if (!realm.smtp) throw new AccountError('smtp_off')
          if (!user.email) throw new AccountError('no_email')
          // Keycloak sends no email to an account that is off (the link would not work): turn it on first.
          if (user.enabled === false || p.accountDisabledAt) throw new AccountError('account_off')
          // No sign-out (R6): the email goes to the person's own address and changes nothing until they use it, so it
          // signs nobody out (any administrator could otherwise end another's sessions at will, a guarded one too).
          await a.sendPasswordEmail(p.keycloakSub)
        }
      })
    } catch (err) {
      await auditRefusal(request, action, what, err)
      answer(err)
    }
    await auditDone(request, action, what)
    return { method: body.method }
  })
}
