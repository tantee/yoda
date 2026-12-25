import {
  ADD_SERVER_RUNNER_VERSION,
  BOOTSTRAP_RUNNER_VERSION,
  BOOTSTRAP_TTL_MINUTES,
  KEY_WAIT_MINUTES,
  LOCK_WARNING_AFTER,
  OPS_USER,
  WRONG_PASSWORD_LIMIT,
  authorizedKeysLine,
  bootstrapSnippet,
  olderVersion,
  opsCommands,
  parsePublicKeyLine,
  publicKeyFingerprint,
  refusedServerAddress,
  type AddServerBootstrap,
  type AddServerCheck,
  type AddServerKey,
  type AddServerKeyWait,
  type AddServerProgress,
  type AddServerRetarget,
  type AddServerState,
  type AddServerStart,
  type AddServerStarted,
  type AddServerTrust,
  type Me,
  type ReportSshJobInput,
  type SshJob,
  type WizardSudoMode,
} from '@yoda/shared'
import { and, desc, eq, gt, gte, inArray, sql } from 'drizzle-orm'
import { HttpError, forbidden, notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { infraAssets, infraCredentialSeals, infraCredentials, infraHostKeys, infraOpsAudit, infraRunnerKeys, infraSites, infraSshHosts, infraSshJobs, people, runners } from '../../db/schema.js'
import { ONLINE_MS } from '../../runners/queue.js'
import type { RunnerCtx } from '../../runners/claims.js'
import type { WorkCtx } from '../../work/context.js'
import { canSeeAsset, createAsset, deleteAssetForever, restoreAsset } from '../service.js'
import { canManageCredentials, opsAudit } from './access.js'
import { hostRefused, markHostKeyChanged, pin, requestScan, setSshHost, bootstrapLive } from './hosts.js'
import { queueJob } from './jobs.js'
import { endSetupLink } from './setup-link.js'
import { checkSeals, generateCredential, sealKeys } from './vault.js'

/**
 * Servers → Add server (1.115.0, docs/design/2026-12-21-infra-easy-setup.md §4.4, E6–E9). Admins and infra operators
 * only. The flow: where (the asset is found or made, its host key scanned) → trust the host key (with "I compared it"
 * on production and patient-data hosts) → either an existing account's password, sealed in the browser to the site's
 * runners and used once by a runner to create `yoda-ops`, or a snippet the person runs → a fact run.
 *
 * The password lives only in the job's payload as seals core cannot open, and is wiped from there when the job ends,
 * expires or is cancelled (`infra.bootstrap.password_discarded`).
 */

type Conn = Db | Tx
type JobRow = typeof infraSshJobs.$inferSelect

export const refused = (reason: string) => new HttpError(422, { error: 'add_server_refused', reason })
export const actor = (ctx: WorkCtx) => ({ actorId: ctx.actorId, actorKind: (ctx.actorKind === 'person' ? 'person' : 'system') as 'person' | 'system' })

export async function requireManager(db: Conn, me: Me): Promise<void> {
  if (!(await canManageCredentials(db, me))) throw forbidden()
}

/**
 * Patient data: trusting the host key on first contact needs one click, "trust this server", with the key shown
 * (1.120.0; an acknowledgement, not a verification). Every other server's key is trusted as it first answers.
 */
export const compareRequired = (a: { environment: string; holdsPatientData: boolean }) => a.holdsPatientData

export async function hostOf(db: Conn, assetId: string) {
  const [r] = await db
    .select({ a: infraAssets, h: infraSshHosts, k: infraHostKeys })
    .from(infraAssets)
    .innerJoin(infraSshHosts, eq(infraSshHosts.assetId, infraAssets.id))
    .leftJoin(infraHostKeys, eq(infraHostKeys.assetId, infraAssets.id))
    .where(eq(infraAssets.id, assetId))
  if (!r) throw notFound()
  return r
}

/** Step 1: find the server by its address and port, or add it; scan its host key unless a vault manager pinned one. */
export async function startAddServer(ctx: WorkCtx, me: Me, input: AddServerStart): Promise<AddServerStarted> {
  await requireManager(ctx.tx, me)
  // Security review of #280, N1: never point a runner at itself or its link-local network.
  if (refusedServerAddress(input.address)) throw refused('address_not_allowed')
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, input.siteId))
  if (!site) throw notFound()
  // The new login's key is restricted by `from=`: the wizard never makes a key usable from anywhere.
  if (!site.fromAddresses.length) throw refused('no_from_addresses')
  if (!(await sealKeys(ctx.tx, site.id)).length) throw refused('no_runner_key')
  const [found] = await ctx.tx
    .select({ h: infraSshHosts, a: infraAssets })
    .from(infraSshHosts)
    .innerJoin(infraAssets, eq(infraAssets.id, infraSshHosts.assetId))
    .where(and(sql`lower(${infraSshHosts.address}) = ${input.address.toLowerCase()}`, eq(infraSshHosts.port, input.port)))
  let assetId: string
  let created = false
  let need: { environment: string; holdsPatientData: boolean }
  let restored = false
  // A server of another site is never restored, replaced or deleted from here (security review of #280, M7).
  if (found && found.h.siteId !== site.id) throw refused('other_site')
  // Starting again keeps what only an admin or an owner may turn off (M7): patient data and no AI carry over.
  let carried = { holdsPatientData: input.holdsPatientData, noAi: input.noAi }
  if (found && found.a.state !== 'active') {
    // 1.120.0: an address of a retired server is offered back: restore it, or delete it for good and start again.
    if (!input.retired) throw new HttpError(409, { error: 'add_server_refused', reason: 'retired', assetId: found.a.id, name: found.a.name, canOpen: await canSeeAsset(ctx.tx, me, found.a.id) })
    if (await bootstrapLive(ctx.tx, found.a.id)) throw new HttpError(409, { error: 'bootstrap_running' })
    if (input.retired === 'restore') {
      await restoreAsset(ctx, me, found.a.id)
      restored = true
    } else {
      carried = { holdsPatientData: input.holdsPatientData || found.a.holdsPatientData, noAi: input.noAi || found.a.noAi }
      await deleteAssetForever(ctx, me, found.a.id, { markCarried: found.a.holdsPatientData })
    }
  }
  // A removal of yoda-ops still queued for this address would take the login off the server being added (M4); one a
  // runner is doing now cannot be stopped, so the add waits for it (re-check A3).
  await cancelRemoveOps(ctx, { siteId: site.id, address: input.address, port: input.port }, restored ? 'restored' : 'added_again')
  if (await removeOpsRunning(ctx.tx, { siteId: site.id, address: input.address, port: input.port })) throw new HttpError(409, { error: 'remove_ops_running' })
  if (found && (restored || found.a.state === 'active')) {
    assetId = found.a.id
    need = found.a
  } else {
    assetId = await createAsset(ctx, me, {
      kind: 'host',
      name: input.name ?? input.address,
      title: null,
      environment: input.environment,
      criticality: input.criticality,
      holdsPatientData: carried.holdsPatientData,
      noAi: carried.noAi,
      owners: [],
      projects: [{ projectId: input.projectId, relation: 'owns' }],
      repos: [],
      attributes: {},
      secretRefs: [],
      notes: '',
    })
    created = true
    await setSshHost(ctx, me, assetId, { siteId: site.id, address: input.address, port: input.port, credentialId: null })
    need = { environment: input.environment, holdsPatientData: carried.holdsPatientData }
  }
  const [k] = await ctx.tx.select().from(infraHostKeys).where(eq(infraHostKeys.assetId, assetId))
  if (k?.status === 'changed') throw refused('host_key_changed')
  await endSetupLink(ctx.tx, assetId)
  // 1.120.0: always read the key and the login methods (a pinned key that differs stops the server).
  const scanJobId = await requestScan(ctx, me, [assetId], input.loginUser)
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.add_server.started', siteId: site.id, assetId, summary: `เพิ่มเครื่อง ${input.address}:${input.port}${created ? ' (เครื่องใหม่)' : ''}${restored ? ' (นำกลับมาใช้)' : ''}`, payload: { created, restored, address: input.address, port: input.port, loginUser: input.loginUser ?? null } })
  // An existing server keeps what Yoda has for it (review of #233, N3): the page shows these, not what was typed.
  const [a] = await ctx.tx.select().from(infraAssets).where(eq(infraAssets.id, assetId))
  const [h] = await ctx.tx.select({ credentialId: infraSshHosts.credentialId }).from(infraSshHosts).where(eq(infraSshHosts.assetId, assetId))
  const [cred] = h?.credentialId
    ? await ctx.tx
        .select({ id: infraCredentials.id, name: infraCredentials.name })
        .from(infraCredentials)
        .where(and(eq(infraCredentials.id, h.credentialId), sql`${infraCredentials.status} <> 'revoked'`))
    : []
  return {
    assetId,
    created,
    scanJobId,
    compareRequired: compareRequired(need),
    stored: { name: a!.name, environment: a!.environment as AddServerStarted['stored']['environment'], holdsPatientData: a!.holdsPatientData },
    credential: cred ?? null,
  }
}

/** How long a wizard run that created a server may still run its first facts outside the project rule. */
const WIZARD_RUN_MS = 2 * 3600_000

/**
 * Whether this is the first fact run of the wizard run that created the asset, asked by the person who started it
 * (re-review of #233, R3): the latest `infra.add_server.started` for the asset says `created: true`, is by `personId`,
 * is recent, and no wizard fact run exists for it yet. Anything else follows the project rule.
 */
export async function ownWizardRun(db: Conn, assetId: string, personId: string | null): Promise<boolean> {
  if (!personId) return false
  const [started] = await db
    .select({ actorId: infraOpsAudit.actorId, at: infraOpsAudit.at, payload: infraOpsAudit.payload })
    .from(infraOpsAudit)
    .where(and(eq(infraOpsAudit.assetId, assetId), eq(infraOpsAudit.action, 'infra.add_server.started')))
    .orderBy(desc(infraOpsAudit.at), desc(infraOpsAudit.id))
    .limit(1)
  if (!started || (started.payload as { created?: unknown }).created !== true || started.actorId !== personId) return false
  if (Date.now() - started.at.getTime() > WIZARD_RUN_MS) return false
  const [earlier] = await db
    .select({ id: infraSshJobs.id })
    .from(infraSshJobs)
    .where(and(eq(infraSshJobs.kind, 'facts'), sql`${assetId}::uuid = any(${infraSshJobs.assetIds})`, sql`${infraSshJobs.payload}->>'wizard' = 'true'`))
    .limit(1)
  return !earlier
}

/**
 * The login the host uses now, when it is another live one than `credentialId` (review of #233, M4): Add server
 * replaces it only when the person says so.
 */
export async function otherLogin(db: Conn, assetId: string, credentialId: string): Promise<{ id: string; name: string } | null> {
  const [h] = await db.select({ credentialId: infraSshHosts.credentialId }).from(infraSshHosts).where(eq(infraSshHosts.assetId, assetId))
  if (!h?.credentialId || h.credentialId === credentialId) return null
  const [c] = await db.select({ id: infraCredentials.id, name: infraCredentials.name, status: infraCredentials.status }).from(infraCredentials).where(eq(infraCredentials.id, h.credentialId))
  return c && c.status !== 'revoked' ? { id: c.id, name: c.name } : null
}

/**
 * On production and patient-data hosts the password goes only to a key someone compared (review of #233, L1): the
 * latest pin or confirmation of the current fingerprint must carry `compared: true`.
 */
export async function comparedNow(db: Conn, assetId: string, fingerprint: string): Promise<boolean> {
  const [r] = await db
    .select({ payload: infraOpsAudit.payload })
    .from(infraOpsAudit)
    .where(and(eq(infraOpsAudit.assetId, assetId), inArray(infraOpsAudit.action, ['infra.hostkey.pinned', 'infra.hostkey.compared']), sql`${infraOpsAudit.payload}->>'fingerprint' = ${fingerprint}`))
    .orderBy(desc(infraOpsAudit.at), desc(infraOpsAudit.id))
    .limit(1)
  const p = r?.payload as { compared?: unknown; acknowledged?: unknown } | undefined
  return p?.compared === true || p?.acknowledged === true
}

/**
 * Trust a fingerprint the site's runner read (pinned as a vault manager's) before any password is used: on first
 * contact as it answered (1.120.0), recorded in the audit with `firstContact`; on a patient-data server only after the
 * person's click (`acknowledged`). A key that differs from a pinned one is never trusted here.
 */
export async function trustHostKey(ctx: WorkCtx, me: Me, assetId: string, input: AddServerTrust): Promise<void> {
  await requireManager(ctx.tx, me)
  const { a, h, k } = await hostOf(ctx.tx, assetId)
  if (a.state !== 'active') throw hostRefused('retired')
  const required = compareRequired(a)
  if (required && !input.compared && !input.acknowledged) throw refused('compare_required')
  if (k?.status === 'changed') throw refused('host_key_changed')
  // A key a vault manager pinned before: the person confirms it here (and ticks "I compared it" where required); the
  // pin stays as it is and the confirmation is recorded (review of #233, L1).
  if (k?.status === 'confirmed' && k.confirmedByManager && k.fingerprint === input.fingerprint.trim()) {
    await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.hostkey.compared', siteId: h.siteId, assetId, summary: `${a.name}: ยืนยัน host key ที่ปักไว้${input.compared ? ' (เทียบแล้ว)' : input.acknowledged ? ' (รับทราบ)' : ''}`, payload: { fingerprint: k.fingerprint, compared: input.compared, acknowledged: input.acknowledged === true, compareRequired: required, via: 'wizard' } })
    return
  }
  const scanned = k?.scanned.find((s) => s.fingerprint === input.fingerprint.trim())
  if (!scanned) throw hostRefused('fingerprint_not_scanned')
  // The wizard pins a host once; replacing a confirmed key goes through the server page.
  if (k?.status === 'confirmed' && k.fingerprint !== scanned.fingerprint) throw refused('already_pinned')
  await pin(ctx, me, assetId, scanned, 'wizard', true, { compared: input.compared, acknowledged: input.acknowledged === true, firstContact: !input.compared, compareRequired: required })
}

const keyName = (mode: WizardSudoMode) => (mode === 'full' ? OPS_USER : `${OPS_USER} (no sudo)`)
const keySudo = (mode: WizardSudoMode) => (mode === 'full' ? 'nopasswd' : 'none')

/** The site's `yoda-ops` key for a sudo mode (one per site and mode, scope: the whole site); made on first use. */
export async function siteKey(ctx: WorkCtx, me: Me, siteId: string, mode: WizardSudoMode) {
  const rows = await ctx.tx
    .select()
    .from(infraCredentials)
    .where(
      and(
        eq(infraCredentials.siteId, siteId),
        eq(infraCredentials.kind, 'ssh_key'),
        eq(infraCredentials.origin, 'generated'),
        eq(infraCredentials.loginUser, OPS_USER),
        eq(infraCredentials.sudoMode, keySudo(mode)),
        inArray(infraCredentials.status, ['pending', 'active']),
        sql`${infraCredentials.scope}->>'kind' = 'site'`,
        // Only a key Add server asked for (re-review R2: made by a runner that records it), never another vault key.
        sql`exists (select 1 from ${infraSshJobs} where ${infraSshJobs.kind} = 'generate_key' and ${infraSshJobs.payload}->>'credentialId' = ${infraCredentials.id}::text and ${infraSshJobs.payload}->>'addServer' = 'true')`,
      ),
    )
    .orderBy(desc(infraCredentials.createdAt))
  if (rows[0]) return rows[0]
  const id = await generateCredential(ctx, me, { siteId, name: keyName(mode), scope: { kind: 'site' }, rotateDays: 365, loginUser: OPS_USER, sudoMode: keySudo(mode), allowAnyAddress: false })
  // The key's generate job: for a runner that records the keys it makes (1.115.0+; jobs.ts).
  await ctx.tx
    .update(infraSshJobs)
    .set({ payload: sql`${infraSshJobs.payload} || '{"addServer": true}'::jsonb` })
    .where(and(eq(infraSshJobs.kind, 'generate_key'), eq(infraSshJobs.status, 'queued'), sql`${infraSshJobs.payload}->>'credentialId' = ${id}`))
  const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, id))
  return c!
}

/** Step 3b ("I'll add it myself"): the key, its `authorized_keys` line and the snippet to run as root. */
export async function addServerKey(ctx: WorkCtx, me: Me, assetId: string, mode: WizardSudoMode): Promise<AddServerKey> {
  await requireManager(ctx.tx, me)
  const { h } = await hostOf(ctx.tx, assetId)
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, h.siteId))
  if (!site?.fromAddresses.length) throw refused('no_from_addresses')
  const c = await siteKey(ctx, me, h.siteId, mode)
  if (c.status !== 'active' || !c.publicKey) return { credentialId: c.id, status: 'pending', publicKey: null, fingerprint: null, fromAddresses: site.fromAddresses, authorizedKeysLine: null, snippet: null }
  const parsed = parsePublicKeyLine(c.publicKey)
  return {
    credentialId: c.id,
    status: 'active',
    publicKey: c.publicKey,
    fingerprint: parsed ? await publicKeyFingerprint(parsed) : null,
    fromAddresses: site.fromAddresses,
    authorizedKeysLine: authorizedKeysLine(c.publicKey, site.fromAddresses),
    snippet: bootstrapSnippet({ mode, fromAddresses: site.fromAddresses, publicKey: c.publicKey }),
  }
}

/** Step 3a: the one-time password, sealed in the browser. Needs a host key a vault manager pinned. */
export async function requestBootstrap(ctx: WorkCtx, me: Me, assetId: string, input: AddServerBootstrap): Promise<string> {
  await requireManager(ctx.tx, me)
  // Re-check of #233, N-B: the run would end the login it runs in.
  if (input.loginUser === OPS_USER) throw refused('login_is_ops')
  const { a, h, k } = await hostOf(ctx.tx, assetId)
  if (a.state !== 'active') throw hostRefused('retired')
  if (k?.status !== 'confirmed' || !k.confirmedByManager || !k.fingerprint) throw refused('host_key_unconfirmed')
  if (compareRequired(a) && !(await comparedNow(ctx.tx, assetId, k.fingerprint))) throw refused('compare_required')
  await checkSeals(ctx.tx, h.siteId, input.seals)
  if (input.sudoSeals.length) await checkSeals(ctx.tx, h.siteId, input.sudoSeals)
  // Security re-check of #280, A6: one request at a time for a server, so parallel tries cannot pass the live-job check
  // or the wrong-password limit (held to the end of this transaction).
  await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`yoda-bootstrap:${h.siteId}:${h.address.toLowerCase()}:${h.port}`}))`)
  const [live] = await ctx.tx
    .select({ id: infraSshJobs.id })
    .from(infraSshJobs)
    .where(and(eq(infraSshJobs.kind, 'bootstrap'), inArray(infraSshJobs.status, ['queued', 'running']), sql`${assetId}::uuid = any(${infraSshJobs.assetIds})`))
  if (live) throw new HttpError(409, { error: 'bootstrap_running' })
  // Security review of #280, S4: core stops the tries for an account, not only the page.
  const wrong = await wrongPasswords(ctx.tx, { siteId: h.siteId, address: h.address, port: h.port, loginUser: input.loginUser, assetId })
  if (wrong.retryAt) throw new HttpError(422, { error: 'add_server_refused', reason: 'too_many_wrong_passwords', retryAt: wrong.retryAt })
  const [used] = await ctx.tx.select({ id: infraSshJobs.id }).from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'bootstrap'), sql`${infraSshJobs.payload}->>'bootstrapId' = ${input.bootstrapId}`))
  if (used) throw refused('already_used')
  const c = await siteKey(ctx, me, h.siteId, input.sudoMode)
  // The browser seals the key's fingerprint with the password (review of #233, M2), so the key must exist first.
  if (c.status !== 'active' || !c.publicKey) throw refused('key_pending')
  const other = await otherLogin(ctx.tx, assetId, c.id)
  if (other && !input.replace) throw refused('credential_in_use')
  // The password way instead: the key-only command is no longer the one in use.
  await endSetupLink(ctx.tx, assetId)
  const expiresAt = new Date(Date.now() + BOOTSTRAP_TTL_MINUTES * 60_000).toISOString()
  const jobId = await queueJob(ctx, {
    kind: 'bootstrap',
    siteId: h.siteId,
    requestedBy: me.id,
    assetIds: [assetId],
    payload: { bootstrapId: input.bootstrapId, loginUser: input.loginUser, sudoMode: input.sudoMode, credentialId: c.id, seals: input.seals, sudoSeals: input.sudoSeals, expiresAt, replaces: other?.id ?? null, authMethod: input.authMethod ?? 'password', address: h.address, port: h.port },
  })
  // The runner keys the password was sealed to, by name, so they can be checked afterwards (1.120.0).
  const sealedTo = await sealedToNames(ctx.tx, input.seals.map((x) => x.fingerprint))
  await opsAudit(ctx.tx, {
    ...actor(ctx),
    action: 'infra.bootstrap.requested',
    siteId: h.siteId,
    assetId,
    jobId,
    credentialId: c.id,
    summary: `${a.name}: ใช้รหัสผ่านของ ${input.loginUser} ครั้งเดียวเพื่อสร้าง ${OPS_USER} (sudo ${input.sudoMode})`,
    payload: { loginUser: input.loginUser, sudoMode: input.sudoMode, sealedTo: input.seals.map((s) => s.fingerprint), sealedToRunners: sealedTo, sudoPassword: input.sudoSeals.length > 0, expiresAt, replaces: other?.id ?? null, authMethod: input.authMethod ?? 'password' },
  })
  return jobId
}

/**
 * Attach the site key to the host and queue the first fact run. `wizard` (a vault manager's request may run it without
 * being in the owning project) only for the first fact run of the wizard run that created the server, for the person
 * who started it (re-review of #233, R3); every other fact run follows the usual project rule. `replaced`: the login it
 * had before (the person asked for this).
 */
async function attachAndCheck(ctx: WorkCtx, assetId: string, credentialId: string, requestedBy: string | null, siteId: string, replaced: { id: string; name: string } | null): Promise<string> {
  const wizard = await ownWizardRun(ctx.tx, assetId, requestedBy)
  await ctx.tx.update(infraSshHosts).set({ credentialId, updatedBy: requestedBy, updatedAt: new Date() }).where(eq(infraSshHosts.assetId, assetId))
  await opsAudit(ctx.tx, {
    ...actor(ctx),
    action: 'infra.host.access_set',
    siteId,
    assetId,
    credentialId,
    summary: `ใช้บัญชี ${OPS_USER} เข้าเครื่อง${replaced ? ` แทน ${replaced.name}` : ''}`,
    payload: { credential: credentialId, via: 'add_server', replaced: replaced?.id ?? null },
  })
  return queueFirstFacts(ctx, assetId, requestedBy, siteId, wizard)
}

/** The first fact run after Add server, with Yoda's own check of `yoda-ops` (1.120.0, `selfCheck`). */
export async function queueFirstFacts(ctx: WorkCtx, assetId: string, requestedBy: string | null, siteId: string, wizard: boolean): Promise<string> {
  await endSetupLink(ctx.tx, assetId)
  return queueJob(ctx, { kind: 'facts', siteId, requestedBy, assetIds: [assetId], sets: ['system', 'packages', 'services', 'containers', 'storage'], payload: wizard ? { wizard: true, selfCheck: true } : { addServer: true, selfCheck: true } })
}

/** Step 4 after the snippet: use the key for this host and run the facts (they show whether the login works). */
export async function checkAddedServer(ctx: WorkCtx, me: Me, assetId: string, mode: WizardSudoMode, replace = false): Promise<string> {
  await requireManager(ctx.tx, me)
  const { a, h, k } = await hostOf(ctx.tx, assetId)
  if (a.state !== 'active') throw hostRefused('retired')
  if (k?.status !== 'confirmed') throw refused('host_key_unconfirmed')
  const c = await siteKey(ctx, me, h.siteId, mode)
  if (c.status !== 'active') throw refused('key_pending')
  const other = await otherLogin(ctx.tx, assetId, c.id)
  if (other && !replace) throw refused('credential_in_use')
  const jobId = await attachAndCheck(ctx, assetId, c.id, me.id, h.siteId, other)
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.facts.requested', siteId: h.siteId, assetId, jobId, summary: `${a.name}: ตรวจหลังเพิ่มเครื่อง`, payload: { assetIds: [assetId], via: 'add_server' } })
  return jobId
}

export async function addServerProgress(db: Conn, me: Me, assetId: string): Promise<AddServerProgress> {
  await requireManager(db, me)
  await hostOf(db, assetId)
  const has = sql`${assetId}::uuid = any(${infraSshJobs.assetIds})`
  const [b] = await db.select().from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'bootstrap'), has)).orderBy(desc(infraSshJobs.createdAt)).limit(1)
  const [f] = await db.select({ id: infraSshJobs.id, createdAt: infraSshJobs.createdAt }).from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'facts'), has, sql`(${infraSshJobs.payload}->>'wizard' = 'true' or ${infraSshJobs.payload}->>'addServer' = 'true')`)).orderBy(desc(infraSshJobs.createdAt)).limit(1)
  const r = (b?.result ?? {}) as { outcome?: string; step?: string; factsJobId?: string | null; attached?: boolean; created?: boolean | null }
  // A finished bootstrap names its own fact run (none when it was not attached: re-review R4), never an older one; a
  // Check after it (the snippet way) has a newer one.
  const ownFacts = b && b.status === 'done' && 'factsJobId' in r && !(f && f.createdAt > b.createdAt)
  // Re-check of #233, N-C: only the runner that made the site key takes the job; say when it is not there.
  let maker: NonNullable<AddServerProgress['bootstrap']>['maker'] = null
  const credentialId = (b?.payload as { credentialId?: string } | undefined)?.credentialId
  if (b?.status === 'queued' && credentialId) {
    const id = await siteKeyMaker(db, credentialId)
    const [m] = id ? await db.select({ name: runners.name, lastSeenAt: runners.lastSeenAt, revokedAt: runners.revokedAt }).from(runners).where(eq(runners.id, id)) : []
    maker = m ? { name: m.name, online: !m.revokedAt && !!m.lastSeenAt && Date.now() - m.lastSeenAt.getTime() < ONLINE_MS, removed: !!m.revokedAt } : { name: null, online: false, removed: true }
  }
  return {
    assetId,
    bootstrap: b
      ? {
          jobId: b.id,
          status: b.status as NonNullable<AddServerProgress['bootstrap']>['status'],
          outcome: r.outcome ?? (b.status === 'failed' || b.status === 'cancelled' ? (b.error ?? 'failed') : null),
          step: r.step ?? null,
          attached: typeof r.attached === 'boolean' ? r.attached : null,
          reused: b.status === 'done' && r.created === false,
          maker,
        }
      : null,
    factsJobId: ownFacts ? (r.factsJobId ?? null) : (f?.id ?? null),
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The job (called from jobs.ts)
// ---------------------------------------------------------------------------------------------------------------

/** The seals are wiped from the job whatever happened (done, failed, expired, cancelled). */
export async function discardBootstrapPassword(ctx: WorkCtx, job: JobRow, reason: string): Promise<void> {
  if (!Array.isArray(job.payload.seals) && !Array.isArray(job.payload.sudoSeals)) return
  const { seals: _s, sudoSeals: _ss, ...rest } = job.payload
  await ctx.tx.update(infraSshJobs).set({ payload: { ...rest, discarded: reason } }).where(eq(infraSshJobs.id, job.id))
  job.payload = { ...rest, discarded: reason }
  await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: job.siteId, assetId: job.assetIds[0] ?? null, jobId: job.id, action: 'infra.bootstrap.password_discarded', summary: `ทิ้งรหัสผ่านที่ใช้ครั้งเดียวแล้ว (${reason})`, payload: { reason } })
}

/** End a bootstrap job that never reached a runner. */
export async function dropBootstrap(ctx: WorkCtx, job: JobRow, reason: string): Promise<void> {
  await ctx.tx.update(infraSshJobs).set({ status: 'failed', error: reason, result: { outcome: reason }, finishedAt: new Date() }).where(eq(infraSshJobs.id, job.id))
  await discardBootstrapPassword(ctx, job, reason)
}

type Seal = { fingerprint: string; blob: string }

/** The runner that made a generated key (its latest finished `generate_key` job). */
export async function siteKeyMaker(db: Conn, credentialId: string): Promise<string | null> {
  const [g] = await db
    .select({ runnerId: infraSshJobs.runnerId })
    .from(infraSshJobs)
    .where(and(eq(infraSshJobs.kind, 'generate_key'), eq(infraSshJobs.status, 'done'), sql`${infraSshJobs.payload}->>'credentialId' = ${credentialId}`))
    .orderBy(desc(infraSshJobs.finishedAt))
    .limit(1)
  return g?.runnerId ?? null
}

/**
 * A site key Add server asked for (its first generate job says so): made, and made again on rotation, only by a
 * runner that records the keys it makes (re-review R2).
 */
export async function isAddServerKey(db: Conn, credentialId: string): Promise<boolean> {
  const [j] = await db
    .select({ id: infraSshJobs.id })
    .from(infraSshJobs)
    .where(and(eq(infraSshJobs.kind, 'generate_key'), sql`${infraSshJobs.payload}->>'credentialId' = ${credentialId}`, sql`${infraSshJobs.payload}->>'addServer' = 'true'`))
    .limit(1)
  return !!j
}

/** What a runner gets; `later` when another runner (or a newer one, or the key) must come first; `dropped` when it ended here. */
export async function buildBootstrapJob(ctx: WorkCtx, rc: RunnerCtx, job: JobRow, fingerprint: string): Promise<SshJob | 'later' | 'dropped'> {
  const p = job.payload as { bootstrapId?: string; loginUser?: string; sudoMode?: WizardSudoMode; credentialId?: string; seals?: Seal[]; sudoSeals?: Seal[]; expiresAt?: string; authMethod?: 'password' | 'keyboard-interactive' }
  const drop = async (reason: string) => (await dropBootstrap(ctx, job, reason), 'dropped' as const)
  if (!p.expiresAt || new Date(p.expiresAt).getTime() <= Date.now()) return drop('expired')
  if (!p.bootstrapId || !p.loginUser || !p.sudoMode || !p.credentialId || !p.seals) return drop('failed')
  if (!rc.runner.version || olderVersion(rc.runner.version, BOOTSTRAP_RUNNER_VERSION)) return 'later'
  // keyboard-interactive needs a runner that answers only a plain password question (1.120.0).
  const kbd = p.authMethod === 'keyboard-interactive'
  if (kbd && olderVersion(rc.runner.version, ADD_SERVER_RUNNER_VERSION) && (await siteKeyMaker(ctx.tx, p.credentialId)) === rc.runner.id) return drop('runner_old')
  const assetId = job.assetIds[0]!
  const [r] = await ctx.tx
    .select({ a: infraAssets, h: infraSshHosts, k: infraHostKeys })
    .from(infraAssets)
    .innerJoin(infraSshHosts, eq(infraSshHosts.assetId, infraAssets.id))
    .leftJoin(infraHostKeys, eq(infraHostKeys.assetId, infraAssets.id))
    .where(eq(infraAssets.id, assetId))
  if (!r || r.a.state !== 'active' || r.h.siteId !== job.siteId) return drop('failed')
  if (r.k?.status === 'changed') return drop('host_key_changed')
  if (r.k?.status !== 'confirmed' || !r.k.confirmedByManager || !r.k.algorithm || !r.k.key || !r.k.fingerprint) return drop('host_key_unconfirmed')
  const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, p.credentialId))
  if (!c || c.status === 'revoked' || c.siteId !== job.siteId) return drop('no_login')
  if (c.status !== 'active' || !c.publicKey) return 'later'
  // Re-review of #233, R2: only the runner that made the site key installs it (it checks its own record of the keys it
  // made); another runner of the site waits.
  if ((await siteKeyMaker(ctx.tx, c.id)) !== rc.runner.id) return 'later'
  const [keySeal] = await ctx.tx.select().from(infraCredentialSeals).where(and(eq(infraCredentialSeals.credentialId, c.id), eq(infraCredentialSeals.fingerprint, fingerprint)))
  const pw = p.seals.find((s) => s.fingerprint === fingerprint)
  if (!keySeal || !pw) return 'later'
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, job.siteId))
  if (!site?.fromAddresses.length) return drop('failed')
  return {
    id: job.id,
    kind: 'bootstrap',
    bootstrapId: p.bootstrapId,
    host: { assetId, name: r.a.name, address: r.h.address, port: r.h.port, hostKey: { algorithm: r.k.algorithm, key: r.k.key, fingerprint: r.k.fingerprint } },
    loginUser: p.loginUser,
    password: pw.blob,
    sudoPassword: p.sudoSeals?.find((s) => s.fingerprint === fingerprint)?.blob ?? null,
    sudoMode: p.sudoMode,
    key: { id: c.id, kind: 'ssh_key', loginUser: c.loginUser, publicKey: c.publicKey, generation: c.generation, blob: keySeal.blob },
    fromAddresses: site.fromAddresses,
    ...(kbd ? { authMethod: 'keyboard-interactive' as const } : {}),
  }
}

/** The runner's report: codes only. The password is discarded; on success the key is attached and the facts run. */
export async function applyBootstrapReport(ctx: WorkCtx, rc: RunnerCtx, job: JobRow, input: Extract<ReportSshJobInput, { kind: 'bootstrap' }>): Promise<{ status: 'done' | 'failed'; result: Record<string, unknown>; error: string | null }> {
  await discardBootstrapPassword(ctx, job, input.ok ? 'used' : input.outcome)
  const assetId = job.assetIds[0]!
  const base = { actorId: null, actorKind: 'runner' as const, runnerId: rc.runner.id, siteId: job.siteId, jobId: job.id, assetId }
  const ok = input.ok && input.outcome === 'ok'
  if (!ok) {
    await opsAudit(ctx.tx, { ...base, action: 'infra.bootstrap.failed', summary: `สร้าง ${OPS_USER} ไม่สำเร็จ (${input.outcome}${input.step ? `, ${input.step}` : ''})`, payload: { outcome: input.outcome, step: input.step ?? null } })
    if (input.outcome === 'host_key_changed') await markHostKeyChanged(ctx, assetId, null, job.id, rc.runner.id)
    const extra = { prompt: input.prompt ?? null, authMethods: input.authMethods ?? null }
    return { status: 'failed', result: { outcome: input.outcome === 'ok' ? 'failed' : input.outcome, step: input.step ?? null, ...extra }, error: input.outcome === 'ok' ? 'failed' : input.outcome }
  }
  const credentialId = String(job.payload.credentialId)
  await opsAudit(ctx.tx, { ...base, credentialId, action: 'infra.bootstrap.done', summary: `สร้าง ${OPS_USER} แล้ว (sudo ${String(job.payload.sudoMode)})${input.created === false ? ' (ใช้บัญชีที่ Yoda สร้างไว้ครั้งก่อน)' : ''}`, payload: { created: input.created ?? null, sudoMode: job.payload.sudoMode, loginUser: job.payload.loginUser } })
  const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, credentialId))
  let factsJobId: string | null = null
  // Another login set on the host since the request is kept unless the person asked to replace one (review of #233, M4).
  // Re-review R9: the consent was to replace that one login; another set meanwhile is kept too.
  const other = await otherLogin(ctx.tx, assetId, credentialId)
  const attach = c?.status === 'active' && (!other || (typeof job.payload.replaces === 'string' && other.id === job.payload.replaces))
  if (attach) factsJobId = await attachAndCheck(ctx, assetId, credentialId, job.requestedBy, job.siteId, other)
  else {
    await opsAudit(ctx.tx, {
      ...base,
      credentialId,
      action: 'infra.bootstrap.not_attached',
      summary: `สร้าง ${OPS_USER} แล้ว แต่ไม่ได้ใช้: บัญชีเข้าเครื่องถูกเปลี่ยนระหว่างรอ`,
      payload: { current: other?.id ?? null, replaces: job.payload.replaces ?? null },
    })
  }
  return { status: 'done', result: { outcome: 'ok', step: input.step ?? null, created: input.created ?? null, attached: attach, factsJobId, checks: input.checks ?? null }, error: null }
}

/** The runner names behind sealed fingerprints (1.120.0: shown in the result and kept in the audit). */
export async function sealedToNames(db: Conn, fingerprints: string[]): Promise<{ runnerName: string | null; fingerprint: string }[]> {
  if (!fingerprints.length) return []
  const rows = await db.select({ fingerprint: infraRunnerKeys.fingerprint, name: runners.name }).from(infraRunnerKeys).innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId)).where(inArray(infraRunnerKeys.fingerprint, fingerprints))
  return fingerprints.map((fp) => ({ fingerprint: fp, runnerName: rows.find((r) => r.fingerprint === fp)?.name ?? null }))
}

export { bootstrapLive }

const WRONG = sql`${infraSshJobs.result}->>'outcome' in ('wrong_password', 'auth_failed')`

/**
 * Wrong passwords in the last hour for one account at one address and port of a site, whatever server record they were
 * tried through (security review of #280, S4: deleting and adding again does not reset it). `retryAt`: when another try
 * is allowed, once `WRONG_PASSWORD_LIMIT` is reached.
 */
export async function wrongPasswords(db: Conn, t: { siteId: string; address: string; port: number; loginUser: string; assetId: string }): Promise<{ count: number; retryAt: string | null }> {
  const hour = new Date(Date.now() - 3600_000)
  const rows = await db
    .select({ createdAt: infraSshJobs.createdAt })
    .from(infraSshJobs)
    .where(
      and(
        eq(infraSshJobs.kind, 'bootstrap'),
        eq(infraSshJobs.siteId, t.siteId),
        gte(infraSshJobs.createdAt, hour),
        sql`${infraSshJobs.payload}->>'loginUser' = ${t.loginUser}`,
        WRONG,
        // Jobs from before 1.120.0 have no address: they count for their own server.
        sql`((lower(${infraSshJobs.payload}->>'address') = ${t.address.toLowerCase()} and ${infraSshJobs.payload}->>'port' = ${String(t.port)}) or (${infraSshJobs.payload}->>'address' is null and ${t.assetId}::uuid = any(${infraSshJobs.assetIds})))`,
      ),
    )
    .orderBy(desc(infraSshJobs.createdAt))
  const count = rows.length
  const oldestCounted = rows[WRONG_PASSWORD_LIMIT - 1]
  return { count, retryAt: count >= WRONG_PASSWORD_LIMIT && oldestCounted ? new Date(oldestCounted.createdAt.getTime() + 3600_000).toISOString() : null }
}

/**
 * Cancel the queued removals of `yoda-ops` for a server (security review of #280, M4): by its record (restored), or by
 * its address and port (added again, whatever record the removal was for). A removal a runner already runs goes on.
 */
type RemoveOpsTarget = { assetId: string } | { siteId: string; address: string; port: number }
/** A server's removals: by its record, or by its address and port within its site (re-check A1: another site's same
 *  private address is another machine). */
const removeOpsMatch = (by: RemoveOpsTarget) =>
  'assetId' in by
    ? sql`${by.assetId}::uuid = any(${infraSshJobs.assetIds})`
    : sql`${infraSshJobs.siteId} = ${by.siteId}::uuid and lower(${infraSshJobs.payload}->>'address') = ${by.address.toLowerCase()} and ${infraSshJobs.payload}->>'port' = ${String(by.port)}`

/** A removal of yoda-ops a runner is doing now (it cannot be called back). */
export async function removeOpsRunning(db: Conn, by: RemoveOpsTarget): Promise<boolean> {
  const [j] = await db.select({ id: infraSshJobs.id }).from(infraSshJobs).where(and(eq(infraSshJobs.kind, 'remove_ops'), eq(infraSshJobs.status, 'running'), removeOpsMatch(by))).limit(1)
  return !!j
}

export async function cancelRemoveOps(ctx: WorkCtx, by: RemoveOpsTarget, reason: string): Promise<number> {
  const match = removeOpsMatch(by)
  const hit = await ctx.tx
    .update(infraSshJobs)
    .set({ status: 'cancelled', error: reason, finishedAt: new Date() })
    .where(and(eq(infraSshJobs.kind, 'remove_ops'), eq(infraSshJobs.status, 'queued'), match))
    .returning({ id: infraSshJobs.id, siteId: infraSshJobs.siteId, assetIds: infraSshJobs.assetIds })
  for (const j of hit) {
    await opsAudit(ctx.tx, { ...actor(ctx), siteId: j.siteId, assetId: j.assetIds[0] ?? null, jobId: j.id, action: 'infra.remove_ops.cancelled', summary: `ยกเลิกการเอา ${OPS_USER} ออกจากเครื่อง (${reason})`, payload: { reason } })
  }
  return hit.length
}
