import {
  AddServerBootstrap,
  AddServerKeyInput,
  AddServerKeyWait,
  AddServerRetarget,
  AddServerStart,
  AddServerTrust,
  ConfirmHostKeyInput,
  ConfirmRunnerKeyInput,
  ConfirmScannedInput,
  CredentialPatch,
  FactRunInput,
  GenerateCredentialInput,
  HostNoteInput,
  ImportCredentialInput,
  ImportKnownHostsInput,
  InfraSiteInput,
  ReplaceCredentialInput,
  SshHostInput,
  type InfraOpsAuditEntry,
  type InfraSshMe,
} from '@yoda/shared'
import { and, desc, eq, gte, lt, type SQL } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { forbidden, notFound, requireAdmin, requireStaff } from '../auth/plugin.js'
import { infraAssets, infraCredentials, infraOpsAudit, people } from '../db/schema.js'
import { canManageCredentials, canSeeHostOps, hostsOfProjects, isInfraOperator, opsProjects } from '../infra/ssh/access.js'
import { addServerKey, addServerProgress, checkAddedServer, requestBootstrap, startAddServer, trustHostKey } from '../infra/ssh/add-server.js'
import { addServerState, keyWaitTick, removeOpsView, retargetAddServer, startKeyWait } from '../infra/ssh/add-server-flow.js'
import { addHostNote, dropHostNote, keepHostNote, serverProfile } from '../infra/ssh/facts.js'
import { confirmHostKey, confirmScanned, findServers, importKnownHosts, removeSshHost, requestScan, setSshHost, sshHostView } from '../infra/ssh/hosts.js'
import { getJob, liveJobs, requestFacts } from '../infra/ssh/jobs.js'
import {
  confirmRunnerKey,
  createSite,
  credentialTargets,
  generateCredential,
  getCredential,
  importCredential,
  listCredentials,
  listRunnerKeys,
  listSites,
  patchCredential,
  removeRunnerKey,
  replaceCredential,
  requestReseal,
  revokeCredential,
  sealKeys,
  updateSite,
} from '../infra/ssh/vault.js'
import { runWork } from '../work/context.js'

const IdParams = z.object({ id: z.string().uuid() })
const NoteParams = z.object({ id: z.string().uuid(), noteId: z.string().uuid() })
const flag = z.enum(['1', 'true']).transform(() => true)
const ServersQuery = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  environment: z.string().max(20).optional(),
  tag: z.string().trim().max(60).optional(),
  siteId: z.string().uuid().optional(),
  projectId: z.string().uuid().optional(),
  /** Comma-separated asset ids (the chat's target card). */
  ids: z
    .string()
    .max(50 * 37)
    .transform((v) => v.split(',').filter(Boolean))
    .pipe(z.array(z.string().uuid()).max(50))
    .optional(),
})
const AuditQuery = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  credentialId: z.string().uuid().optional(),
  assetId: z.string().uuid().optional(),
  format: z.enum(['json', 'csv']).default('json'),
  limit: z.coerce.number().int().min(1).max(5000).default(500),
})

/** A CSV cell: quoted, inner quotes doubled, and a leading formula character neutralised. */
const csvCell = (v: unknown) => {
  const s = v == null ? '' : String(v)
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`
}

/**
 * Server operations over SSH, phase 1 (docs/design/2026-12-19-infra-ssh-operations.md): sites and runner keys (admins),
 * the credential vault (admins and infra operators; OPS members read), host access and key pins, read-only fact runs,
 * server profiles and notes, and the audit. No route returns or accepts a credential value in clear.
 */
export function infraSshRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const asPerson = <T>(id: string, fn: Parameters<typeof runWork<T>>[2]) => runWork(app.deps, { id, kind: 'person' }, fn)

  app.get('/infra/ssh/me', async (request): Promise<InfraSshMe> => {
    requireStaff(request)
    const me = request.me
    const operator = await isInfraOperator(db(), me.id)
    const manage = await canManageCredentials(db(), me)
    const ops = manage ? true : (await hostsOfProjects(db(), await opsProjects(db(), me))).size > 0
    return { isAdmin: me.isAdmin, isInfraOperator: operator, canManage: manage, canSeeVault: ops }
  })

  // --- sites and runner keys (admins) ---------------------------------------------------------------------------

  app.get('/infra/sites', async (request) => {
    requireStaff(request)
    return listSites(db())
  })

  app.post('/infra/sites', async (request, reply) => {
    requireAdmin(request)
    const body = InfraSiteInput.parse(request.body)
    const id = await asPerson(request.me.id, (ctx) => createSite(ctx, body))
    return reply.status(201).send((await listSites(db())).find((s) => s.id === id))
  })

  app.put('/infra/sites/:id', async (request) => {
    requireAdmin(request)
    const { id } = IdParams.parse(request.params)
    const body = InfraSiteInput.parse(request.body)
    await asPerson(request.me.id, (ctx) => updateSite(ctx, id, body))
    return (await listSites(db())).find((s) => s.id === id)
  })

  /** The confirmed runner keys of a site: what the browser seals an imported value to. */
  app.get('/infra/sites/:id/seal-keys', async (request) => {
    requireStaff(request)
    if (!(await canManageCredentials(db(), request.me))) throw forbidden()
    const { id } = IdParams.parse(request.params)
    return sealKeys(db(), id)
  })

  /** Re-seal the site's credentials for runner keys confirmed since (an existing runner of the site does it). */
  app.post('/infra/sites/:id/reseal', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    return { jobId: await asPerson(me.id, (ctx) => requestReseal(ctx, me, id)) }
  })

  app.get('/infra/runner-keys', async (request) => {
    requireAdmin(request)
    return listRunnerKeys(db())
  })

  app.post('/infra/runner-keys/:id/confirm', async (request) => {
    requireAdmin(request)
    const { id } = IdParams.parse(request.params)
    const body = ConfirmRunnerKeyInput.parse(request.body)
    await asPerson(request.me.id, (ctx) => confirmRunnerKey(ctx, id, body))
    return (await listRunnerKeys(db())).find((k) => k.runnerId === id)
  })

  app.post('/infra/runner-keys/:id/remove', async (request) => {
    requireAdmin(request)
    const { id } = IdParams.parse(request.params)
    return asPerson(request.me.id, (ctx) => removeRunnerKey(ctx, id))
  })

  // --- credentials ------------------------------------------------------------------------------------------------

  app.get('/infra/credentials', async (request) => {
    requireStaff(request)
    const { revoked } = z.object({ revoked: flag.optional() }).parse(request.query)
    return listCredentials(db(), request.me, { includeRevoked: revoked })
  })

  app.get('/infra/credentials/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getCredential(db(), request.me, id)
  })

  /** The hosts a password or sudo password could be sealed for, with their pins (vault managers, before sealing). */
  app.get('/infra/credentials/:id/targets', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return credentialTargets(db(), request.me, id)
  })

  app.post('/infra/credentials/generate', async (request, reply) => {
    requireStaff(request)
    const body = GenerateCredentialInput.parse(request.body)
    const me = request.me
    const id = await asPerson(me.id, (ctx) => generateCredential(ctx, me, body))
    return reply.status(201).send(await getCredential(db(), me, id))
  })

  app.post('/infra/credentials', { bodyLimit: 1024 * 1024 }, async (request, reply) => {
    requireStaff(request)
    const body = ImportCredentialInput.parse(request.body)
    const me = request.me
    const id = await asPerson(me.id, (ctx) => importCredential(ctx, me, body))
    return reply.status(201).send(await getCredential(db(), me, id))
  })

  app.post('/infra/credentials/:id/replace', { bodyLimit: 1024 * 1024 }, async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = ReplaceCredentialInput.parse(request.body)
    const me = request.me
    await asPerson(me.id, (ctx) => replaceCredential(ctx, me, id, body))
    return getCredential(db(), me, id)
  })

  app.patch('/infra/credentials/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = CredentialPatch.parse(request.body)
    const me = request.me
    await asPerson(me.id, (ctx) => patchCredential(ctx, me, id, body))
    return getCredential(db(), me, id)
  })

  app.post('/infra/credentials/:id/revoke', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => revokeCredential(ctx, me, id))
    return getCredential(db(), me, id)
  })

  // --- hosts: access, host keys, facts, profile ---------------------------------------------------------------------

  app.get('/infra/servers', async (request) => {
    requireStaff(request)
    const { ids, ...q } = ServersQuery.parse(request.query)
    return findServers(db(), request.me, { ...q, assetIds: ids })
  })

  app.get('/infra/assets/:id/ssh', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return { access: await sshHostView(db(), request.me, id) }
  })

  app.put('/infra/assets/:id/ssh', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = SshHostInput.parse(request.body)
    const me = request.me
    // Re-check A5: setSshHost answers 409 bootstrap_running while a password job is live.
    await asPerson(me.id, (ctx) => setSshHost(ctx, me, id, body))
    return { access: await sshHostView(db(), me, id) }
  })

  app.delete('/infra/assets/:id/ssh', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => removeSshHost(ctx, me, id))
    return reply.status(204).send()
  })

  app.post('/infra/assets/:id/host-key/scan', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    return { jobId: await asPerson(me.id, (ctx) => requestScan(ctx, me, [id])) }
  })

  app.post('/infra/host-keys/scan', async (request) => {
    requireStaff(request)
    const { assetIds } = z.object({ assetIds: z.array(z.string().uuid()).min(1).max(50) }).parse(request.body)
    const me = request.me
    return { jobId: await asPerson(me.id, (ctx) => requestScan(ctx, me, assetIds)) }
  })

  app.post('/infra/assets/:id/host-key/confirm', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = ConfirmHostKeyInput.parse(request.body)
    const me = request.me
    await asPerson(me.id, (ctx) => confirmHostKey(ctx, me, id, body))
    return { access: await sshHostView(db(), me, id) }
  })

  app.post('/infra/host-keys/import', { bodyLimit: 512 * 1024 }, async (request) => {
    requireStaff(request)
    const { text } = ImportKnownHostsInput.parse(request.body)
    const me = request.me
    return asPerson(me.id, (ctx) => importKnownHosts(ctx, me, text))
  })

  app.post('/infra/host-keys/confirm-scanned', async (request) => {
    requireStaff(request)
    const { hosts } = ConfirmScannedInput.parse(request.body)
    const me = request.me
    return { pinned: await asPerson(me.id, (ctx) => confirmScanned(ctx, me, hosts)) }
  })

  // --- Servers → Add server (1.115.0; admins and infra operators) ------------------------------------------------

  app.post('/infra/add-server/start', async (request, reply) => {
    requireStaff(request)
    const body = AddServerStart.parse(request.body)
    const me = request.me
    return reply.status(201).send(await asPerson(me.id, (ctx) => startAddServer(ctx, me, body)))
  })

  app.post('/infra/add-server/:id/trust', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = AddServerTrust.parse(request.body)
    const me = request.me
    await asPerson(me.id, (ctx) => trustHostKey(ctx, me, id, body))
    return { access: await sshHostView(db(), me, id) }
  })

  app.post('/infra/add-server/:id/key', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { sudoMode } = AddServerKeyInput.parse(request.body)
    const me = request.me
    return asPerson(me.id, (ctx) => addServerKey(ctx, me, id, sudoMode))
  })

  app.post('/infra/add-server/:id/bootstrap', { bodyLimit: 256 * 1024 }, async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = AddServerBootstrap.parse(request.body)
    const me = request.me
    return reply.status(201).send({ jobId: await asPerson(me.id, (ctx) => requestBootstrap(ctx, me, id, body)) })
  })

  app.post('/infra/add-server/:id/check', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { sudoMode, replace } = AddServerKeyInput.parse(request.body)
    const me = request.me
    return reply.status(201).send({ jobId: await asPerson(me.id, (ctx) => checkAddedServer(ctx, me, id, sudoMode, replace)) })
  })

  // 1.120.0: the one-page Add server.
  app.get('/infra/add-server/:id/state', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return addServerState(db(), request.me, id)
  })

  app.post('/infra/add-server/:id/retarget', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = AddServerRetarget.extend({ loginUser: AddServerKeyWait.shape.loginUser }).parse(request.body)
    const me = request.me
    return { scanJobId: await asPerson(me.id, (ctx) => retargetAddServer(ctx, me, id, body, body.loginUser)) }
  })

  app.post('/infra/add-server/:id/key-wait', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = AddServerKeyWait.parse(request.body)
    const me = request.me
    // The answer holds the short address, the only time it is readable.
    reply.header('cache-control', 'no-store')
    return asPerson(me.id, (ctx) => startKeyWait(ctx, me, id, body, app.deps.config.portalUrl))
  })

  app.post('/infra/add-server/:id/key-wait/tick', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => keyWaitTick(ctx, me, id))
    return addServerState(db(), me, id)
  })

  /** "I ran it, check now": one login check at once, within the 10-minute budget (security review of #280, S3). */
  app.post('/infra/add-server/:id/key-wait/check', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => keyWaitTick(ctx, me, id, true))
    return addServerState(db(), me, id)
  })

  app.get('/infra/remove-ops/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return removeOpsView(db(), request.me, id)
  })

  app.get('/infra/add-server/:id/progress', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return addServerProgress(db(), request.me, id)
  })

  app.post('/infra/fact-runs', async (request, reply) => {
    requireStaff(request)
    const body = FactRunInput.parse(request.body)
    const me = request.me
    const ids = await asPerson(me.id, (ctx) => requestFacts(ctx, me, body))
    return reply.status(201).send({ jobIds: ids })
  })

  app.post('/infra/login-tests', async (request, reply) => {
    requireStaff(request)
    const { assetIds } = z.object({ assetIds: z.array(z.string().uuid()).min(1).max(50) }).parse(request.body)
    const me = request.me
    const ids = await asPerson(me.id, (ctx) => requestFacts(ctx, me, { assetIds, sets: ['system'] }, { kind: 'test_login' }))
    return reply.status(201).send({ jobIds: ids })
  })

  app.get('/infra/ssh-jobs/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getJob(db(), request.me, id)
  })

  app.get('/infra/ssh-jobs', async (request) => {
    requireStaff(request)
    if (!(await canManageCredentials(db(), request.me))) throw forbidden()
    return liveJobs(db())
  })

  app.get('/infra/assets/:id/profile', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return serverProfile(db(), request.me, id)
  })

  app.post('/infra/assets/:id/notes', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = HostNoteInput.parse(request.body)
    const me = request.me
    const noteId = await asPerson(me.id, (ctx) => addHostNote(ctx, me, id, body))
    return reply.status(201).send({ id: noteId })
  })

  app.post('/infra/assets/:id/notes/:noteId/keep', async (request) => {
    requireStaff(request)
    const { id, noteId } = NoteParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => keepHostNote(ctx, me, id, noteId))
    return { ok: true }
  })

  app.delete('/infra/assets/:id/notes/:noteId', async (request, reply) => {
    requireStaff(request)
    const { id, noteId } = NoteParams.parse(request.params)
    const me = request.me
    await asPerson(me.id, (ctx) => dropHostNote(ctx, me, id, noteId))
    return reply.status(204).send()
  })

  // --- audit (admins and infra operators; CSV for the hospital's change records) -------------------------------

  app.get('/infra/ops-audit', async (request, reply) => {
    requireStaff(request)
    if (!(await canManageCredentials(db(), request.me))) throw forbidden()
    const q = AuditQuery.parse(request.query)
    const where: SQL[] = []
    if (q.from) where.push(gte(infraOpsAudit.at, new Date(q.from)))
    if (q.to) where.push(lt(infraOpsAudit.at, new Date(q.to)))
    if (q.credentialId) where.push(eq(infraOpsAudit.credentialId, q.credentialId))
    if (q.assetId) where.push(eq(infraOpsAudit.assetId, q.assetId))
    const rows = await db()
      .select({ a: infraOpsAudit, actorName: people.displayName, credentialName: infraCredentials.name, assetName: infraAssets.name })
      .from(infraOpsAudit)
      .leftJoin(people, eq(people.id, infraOpsAudit.actorId))
      .leftJoin(infraCredentials, eq(infraCredentials.id, infraOpsAudit.credentialId))
      .leftJoin(infraAssets, eq(infraAssets.id, infraOpsAudit.assetId))
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(infraOpsAudit.at), desc(infraOpsAudit.id))
      .limit(q.limit)
    const out: InfraOpsAuditEntry[] = rows.map((r) => ({
      id: r.a.id,
      at: r.a.at.toISOString(),
      action: r.a.action,
      actorName: r.actorName,
      actorKind: r.a.actorKind as InfraOpsAuditEntry['actorKind'],
      summary: r.a.summary,
      credentialName: r.credentialName,
      assetName: r.assetName,
      jobId: r.a.jobId,
    }))
    if (q.format === 'json') return out
    const lines = [['at', 'action', 'actor', 'actor_kind', 'credential', 'host', 'job', 'summary'].join(',')]
    for (const e of out) lines.push([e.at, e.action, e.actorName, e.actorKind, e.credentialName, e.assetName, e.jobId, e.summary].map(csvCell).join(','))
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="yoda-server-ops-audit.csv"`)
      .send(lines.join('\n') + '\n')
  })

  /** A host's audit rows, for its page (people who may see the host). */
  app.get('/infra/assets/:id/ops-audit', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    const profile = await serverProfile(db(), me, id).catch(() => null)
    if (!profile) throw notFound()
    if (!(await canSeeHostOps(db(), me, id))) throw forbidden()
    const rows = await db()
      .select({ a: infraOpsAudit, actorName: people.displayName })
      .from(infraOpsAudit)
      .leftJoin(people, eq(people.id, infraOpsAudit.actorId))
      .where(eq(infraOpsAudit.assetId, id))
      .orderBy(desc(infraOpsAudit.at), desc(infraOpsAudit.id))
      .limit(100)
    return rows.map((r) => ({ id: r.a.id, at: r.a.at.toISOString(), action: r.a.action, actorName: r.actorName, actorKind: r.a.actorKind, summary: r.a.summary, credentialName: null, assetName: profile.name, jobId: r.a.jobId }))
  })
}
