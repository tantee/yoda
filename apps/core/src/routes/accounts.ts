import {
  AccountCreateBody,
  AccountEnabledBody,
  AccountPasswordBody,
  failedPasswordRules,
  type AccountCreated,
  type AccountsView,
} from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError, notFound, requireAdmin } from '../auth/plugin.js'
import { orgUnits, people, staffProfiles } from '../db/schema.js'
import { AccountError, Accounts } from '../keycloak/accounts.js'
import { KeycloakError } from '../keycloak/admin.js'
import { syncSharedSpace } from '../projects/shared-space.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { audit as hrAudit, auditFields, hrAccess, linkSet, lockDirectory } from '../staff/service.js'
import { actorOf, recentlyAuthenticated } from './admin-settings.js'

/**
 * Admin → People: add people to the built-in Keycloak, turn accounts off and on, give a temporary password or the
 * email to set one (1.103.0; docs/operations.md, section 4c). The Keycloak admin console answers only from the
 * addresses in YODA_KEYCLOAK_ADMIN_ALLOW; this works wherever the portal does, through core's service account in the
 * `yoda` realm (never the master realm).
 *
 * - Yoda administrators only. An HR admin (the HR rights) does not add accounts: an account is sign-in to the IT
 *   department's system, a Yoda administrator's decision (D4 keeps the two apart). An administrator who is also an
 *   HR admin may make the person's HR staff record (employee ID, position, unit) in the same step.
 * - Every change needs a recent sign-in (8.6) and is rate-limited per administrator, like the other sign-in settings.
 * - Every change is in the settings audit log (Sign-in): who, whom, what; never a password. An HR record made here
 *   is also in the HR access history.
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
    const empty = { canCreate: false, blocked: null, directory: { connected: false, names: [] }, smtp: false, passwordPolicy: [], username: { min: 3, max: 64 }, staffGroup: app.deps.config.staffGroup, accounts: {} }
    if (!kc?.status().active) return { mode: 'external', reachable: false, error: null, ...empty }
    const a = accounts()
    try {
      const realm = await a.realm()
      const ids = (await app.deps.db.select({ sub: people.keycloakSub }).from(people)).map((r) => r.sub)
      const states = await a.states(ids)
      const dirs = realm.directory.filter((d) => d.enabled)
      const blocked = dirs.some((d) => d.writesNew) ? ('directory_writes' as const) : null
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
    limit(request, reply)
    const body = AccountCreateBody.parse(request.body)
    if (!recentlyAuthenticated(request)) throw reauth()
    const realm = await a.realm().catch(answer)
    if (realm.directory.some((d) => d.enabled && d.writesNew)) throw new HttpError(409, { error: 'invalid_state', reason: 'directory_writes' })
    if (body.username.length < realm.username.min || body.username.length > realm.username.max) throw failed('username_invalid')
    if (body.method === 'password') {
      const rules = failedPasswordRules(realm.passwordPolicy, body.password ?? '', { username: body.username, email: body.email })
      if (rules.length) throw failed('password_policy', { rules })
    }
    // The HR record: an administrator who is also an HR admin, with the staff module on; its checks before Keycloak.
    if (body.staffRecord) {
      const hr = await hrAccess(app.deps.db, request.me)
      if (!hr.module || !hr.hrAdmin) throw failed('staff_record_not_allowed')
      const [dup] = await app.deps.db.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.employeeId, body.staffRecord.employeeId))
      if (dup) throw failed('employee_id_taken')
      if (body.staffRecord.unitId) {
        const [u] = await app.deps.db.select({ id: orgUnits.id }).from(orgUnits).where(eq(orgUnits.id, body.staffRecord.unitId))
        if (!u) throw failed('unit_unknown')
      }
    }
    const displayName = `${body.firstName} ${body.lastName}`.trim()
    const what = {
      username: body.username,
      name: displayName,
      email: body.email,
      access: body.access,
      method: body.method,
      personRecord: body.personRecord,
      staffRecord: !!body.staffRecord,
    }
    let keycloakId: string
    try {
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
      await audit(request, 'account.create', what, err instanceof AccountError ? err.code : err instanceof KeycloakError ? `keycloak_${err.code}` : 'failed')
      answer(err)
    }
    // Yoda's own records, with the audit row, in one transaction; if it fails, the new account goes again.
    let personId: string | null = null
    let staffId: string | null = null
    try {
      await app.deps.db.transaction(async (tx) => {
        if (body.personRecord) {
          const [p] = await tx
            .insert(people)
            .values({
              keycloakSub: keycloakId,
              username: body.username,
              displayName,
              email: body.email,
              isAdmin: app.deps.config.bootstrapAdmins.includes(body.username),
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
      await a.remove(keycloakId).catch(() => {})
      await audit(request, 'account.create', what, 'yoda_record_failed')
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
    limit(request, reply)
    const { enabled } = AccountEnabledBody.parse(request.body)
    if (!recentlyAuthenticated(request)) throw reauth()
    const p = await personOf(request)
    // Never one's own: an administrator who turns themself off cannot turn themself on again.
    if (p.id === request.me.id) throw new HttpError(403, { error: 'forbidden', reason: 'self' })
    const what = { username: p.username, personId: p.id, keycloakId: p.keycloakSub }
    try {
      await a.setEnabled(p.keycloakSub, enabled)
    } catch (err) {
      await audit(request, enabled ? 'account.enable' : 'account.disable', what, err instanceof KeycloakError ? `keycloak_${err.code}` : 'failed')
      answer(err)
    }
    await audit(request, enabled ? 'account.enable' : 'account.disable', what, 'ok')
    return { enabled }
  })

  app.post('/admin/accounts/:personId/password', async (request, reply) => {
    requireAdmin(request)
    const a = accounts()
    limit(request, reply)
    const body = AccountPasswordBody.parse(request.body)
    if (!recentlyAuthenticated(request)) throw reauth()
    const p = await personOf(request)
    // One's own password is changed in Keycloak's account page, with the current one.
    if (p.id === request.me.id) throw new HttpError(403, { error: 'forbidden', reason: 'self' })
    const action = body.method === 'password' ? 'account.password_reset' : 'account.password_email'
    const what = { username: p.username, personId: p.id, keycloakId: p.keycloakSub }
    try {
      const user = await a.user(p.keycloakSub)
      // A directory account's password lives in AD/LDAP.
      if (user.federationLink) throw new AccountError('directory_account')
      if (body.method === 'password') {
        const realm = await a.realm()
        const rules = failedPasswordRules(realm.passwordPolicy, body.password ?? '', { username: user.username, email: user.email ?? null })
        if (rules.length) throw new AccountError('password_policy', { rules })
        await a.setPassword(p.keycloakSub, body.password ?? '')
      } else {
        const realm = await a.realm()
        if (!realm.smtp) throw new AccountError('smtp_off')
        if (!user.email) throw new AccountError('no_email')
        // Keycloak sends no email to an account that is off (the link would not work): turn it on first.
        if (user.enabled === false) throw new AccountError('account_off')
        await a.sendPasswordEmail(p.keycloakSub)
      }
      // Whoever holds a session now (the reason for a reset, often) is signed out.
      await a.logout(p.keycloakSub)
    } catch (err) {
      await audit(request, action, what, err instanceof AccountError ? err.code : err instanceof KeycloakError ? `keycloak_${err.code}` : 'failed')
      answer(err)
    }
    await audit(request, action, what, 'ok')
    return { method: body.method }
  })
}
