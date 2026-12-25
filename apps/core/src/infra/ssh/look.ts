import {
  ContainersFacts,
  INFRA_LOOK_RUNNER_VERSION,
  LOOK_MAX_ITEMS,
  LOOK_OUTPUT_DAYS,
  LOOK_SESSION_MINUTES,
  LOOK_SILENT_SECONDS,
  LOOK_TERMS_MINUTES,
  LookCommand,
  LookFinding,
  LookMode,
  LookReader,
  ServicesFacts,
  lookText,
  lowerLookMode,
  maskLook,
  olderVersion,
  LOOK_PLAN_HOURS,
  OPS_REMOVE_RUNNER_VERSION,
  hidePersonal,
  personalData,
  personalInOutput,
  type LookEndReason,
  type LookNext,
  type LookOffer,
  type LookProblem,
  type LookProposeProblem,
  type LookReport,
  type LookSessionJob,
  type LookSessionRow,
  type LookSessionView,
  type LookSettings,
  type LookSettingsInput,
  type LookStartInput,
  type Me,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import type { AiGateway } from '../../ai/gateway.js'
import { HttpError, forbidden, invalidState, notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { departmentSettings, infraAssetProjects, infraAssets, infraCredentials, infraHostFacts, infraLookItems, infraLookProposals, infraLookSessions, infraRunnerKeys, infraSites, infraSshHosts, people, projects, runners } from '../../db/schema.js'
import { notify } from '../../notifications/service.js'
import type { RunnerCtx } from '../../runners/claims.js'
import type { SettingActor, SettingsStore } from '../../settings/store.js'
import { runWork, type WorkCtx, type WorkDeps } from '../../work/context.js'
import { lastPatientMarkLift, patientDataBlock } from '../patient-mark.js'
import { writeAudit } from '../service.js'
import { canConfirmHostKey, canEditSshHost, canManageCredentials, canOperate, canSeeHostOps, opsAudit, rolesOn } from './access.js'
import { HOST_KINDS, markHostKeyChanged, sshHostViews } from './hosts.js'
import { bundleHosts, personMe, sshRunner } from './jobs.js'
import { busyHosts } from './ops.js'
import { windowState } from './ops-windows.js'

/**
 * Looking sessions (1.127.0, docs/design/2026-12-25-ai-server-investigation.md): who may start one, what the click covers,
 * and everything that ends it. Rights, marks, switches and the login are checked again before every step is handed out, and
 * while one runs. The AI's own run is in look-ai.ts; it can only add steps to a session a person started.
 */

type Conn = Db | Tx
type SessionRow = typeof infraLookSessions.$inferSelect
type AssetRow = typeof infraAssets.$inferSelect
const iso = (d: Date | null) => d?.toISOString() ?? null
export const refusedLook = (reason: string) => new HttpError(422, { error: 'look_refused', reason })

// --- the switch -------------------------------------------------------------------------------------------------------

export async function lookSettings(db: Conn): Promise<LookSettings> {
  const [row] = await db.select({ mode: departmentSettings.serverLook, patientNumber: departmentSettings.serverLookPatientNumber, propose: departmentSettings.serverPropose }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  return { mode: LookMode.catch('off').parse(row?.mode), patientNumber: row?.patientNumber ?? '', propose: row?.propose ?? false }
}

/** Does this change take away protection (then it needs a recent sign-in)? */
export const loosens = (from: LookSettings, to: LookSettings) => lowerLookMode(from.mode, to.mode) !== to.mode || from.patientNumber !== to.patientNumber || (to.propose && !from.propose)

/** Sets it, writes it down, tells every admin, and ends the sessions the new setting no longer allows. */
export async function setLookSettings(ctx: WorkCtx, me: Me, input: LookSettingsInput, store: Pick<SettingsStore, 'audit'>, actor: SettingActor, recentSignIn: boolean): Promise<LookSettings> {
  if (!me.isAdmin) throw forbidden()
  await ctx.tx.insert(departmentSettings).values({ id: 1 }).onConflictDoNothing()
  await ctx.tx.select({ id: departmentSettings.id }).from(departmentSettings).where(eq(departmentSettings.id, 1)).for('update')
  const was = await lookSettings(ctx.tx)
  const next: LookSettings = { mode: input.mode, patientNumber: input.patientNumber, propose: input.propose ?? was.propose }
  if (loosens(was, next) && !recentSignIn) throw new HttpError(401, { error: 'reauth_required' })
  // Without the form only a Thai ID number stops a session, so that is said, not left out by mistake.
  const none = next.mode !== 'off' && !next.patientNumber
  if (none && loosens(was, next) && !input.noPatientNumber) throw refusedLook('patient_number_needed')
  if (was.mode === next.mode && was.patientNumber === next.patientNumber && was.propose === next.propose) return next
  await ctx.tx.update(departmentSettings).set({ serverLook: next.mode, serverLookPatientNumber: next.patientNumber, serverPropose: next.propose, updatedBy: me.id, updatedAt: new Date() }).where(eq(departmentSettings.id, 1))
  await store.audit({ action: 'infra.server_look', actor, key: 'department', newValue: { from: was, to: next, ...(none ? { noPatientNumber: true } : {}) }, result: 'ok' }, ctx.tx)
  if (next.mode !== 'commands') {
    const live = await ctx.tx.select().from(infraLookSessions).where(and(ne(infraLookSessions.status, 'ended'), next.mode === 'off' ? undefined : eq(infraLookSessions.commands, true)))
    for (const s of live) await endLook(ctx, s.id, 'turned_off')
  }
  if (was.propose !== next.propose) {
    for (const { id } of await ctx.tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))) {
      await notify(ctx, {
        personId: id,
        kind: 'security_alert',
        title: next.propose ? 'เปิดให้ AI เสนอแผนหลังดูเครื่องเซิร์ฟเวอร์' : 'ปิดการให้ AI เสนอแผนหลังดูเครื่องเซิร์ฟเวอร์',
        body: next.propose
          ? `${me.displayName} เป็นผู้เปิด AI ที่อ่านข้อมูลจากเครื่องแล้วจะเขียนแผนลบหรือรันคำสั่งให้คนอนุมัติได้ หากไม่ได้ตกลงกันไว้ ให้ปิดทันที`
          : `${me.displayName} เป็นผู้ปิด แผนที่มาจากการดูเครื่องจะเริ่มไม่ได้ แม้อนุมัติแล้ว`,
        link: '/admin/settings/security',
        dedupeKey: null,
      })
    }
  }
  if (was.mode !== next.mode) {
    const text = { off: 'ปิด', readers: 'เปิด: เฉพาะตัวอ่านของ Yoda', commands: 'เปิด: ตัวอ่านของ Yoda และคำสั่งที่ AI เขียน (ในแซนด์บ็อกซ์)' }[next.mode]
    for (const { id } of await ctx.tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))) {
      await notify(ctx, {
        personId: id,
        kind: 'security_alert',
        title: `เปลี่ยนการให้ AI ดูเครื่องเซิร์ฟเวอร์: ${text}`,
        body: `${me.displayName} เป็นผู้เปลี่ยน เมื่อเปิดอยู่ ผลที่อ่านจากเครื่องจะส่งไปยังผู้ให้บริการ AI หากไม่ได้ตกลงกันไว้ ให้ปิดทันที`,
        link: '/admin/settings/security',
        dedupeKey: null,
      })
    }
  }
  return next
}

// --- patient data: yes, no, or nobody answered ------------------------------------------------------------------------

const SIGN_IMAGE = /dcm4che|orthanc|pacs|dicom|fhir|openmrs|openemr|bahmni|hosxp|hospital|clinic|patient|mirth|(^|[/_.-])(his|emr|ehr|lis|ris)([:/_.-]|$)/i
const SIGN_PORTS: Record<number, string> = { 104: 'DICOM', 11112: 'DICOM', 2575: 'HL7' }

/** What in the stored facts speaks for patient data on this server, and whether there were facts to look at. */
export async function patientSigns(db: Conn, asset: Pick<AssetRow, 'id' | 'name' | 'title'>): Promise<{ signs: string[]; factsMissing: boolean }> {
  const rows = await db.select({ set: infraHostFacts.set, facts: infraHostFacts.facts }).from(infraHostFacts).where(and(eq(infraHostFacts.assetId, asset.id), inArray(infraHostFacts.set, ['containers', 'services'])))
  const out = new Set<string>()
  for (const n of [asset.name, asset.title ?? '']) if (SIGN_IMAGE.test(n)) out.add(n)
  const c = ContainersFacts.safeParse(rows.find((r) => r.set === 'containers')?.facts)
  if (c.success) {
    for (const x of c.data.compose) for (const s of x.services) if (SIGN_IMAGE.test(s.image) || SIGN_IMAGE.test(x.project)) out.add(`${x.project}: ${s.image}`)
    for (const x of c.data.other) if (SIGN_IMAGE.test(x.image) || SIGN_IMAGE.test(x.name)) out.add(`${x.name}: ${x.image}`)
  }
  const s = ServicesFacts.safeParse(rows.find((r) => r.set === 'services')?.facts)
  if (s.success) for (const l of s.data.listening) if (SIGN_PORTS[l.port]) out.add(`port ${l.port} (${SIGN_PORTS[l.port]})`)
  return { signs: [...out].map((x) => x.slice(0, 200)).sort().slice(0, 50), factsMissing: !c.success || !s.success }
}

type Patient = LookOffer['patient']
/** Marked itself, or only what is linked to it (what runs on it, another record of its address): the same rule as for approving alone. */
async function holdsPatients(db: Conn, assetId: string): Promise<'mark' | 'link' | null> {
  const b = await patientDataBlock(db, [assetId])
  return !b || b.liftedAt ? null : b.reason === 'patient_data' ? 'mark' : 'link'
}
async function patientState(db: Conn, a: AssetRow, canAnswer: boolean): Promise<Patient> {
  const seen = { ...(await patientSigns(db, a)), canAnswer }
  const held = await holdsPatients(db, a.id)
  if (held) return { answer: 'yes', linked: held === 'link', byName: null, at: null, ...seen }
  // A "no" from before a mark near it was taken off, however long ago, says nothing about what was left behind.
  const lift = await lastPatientMarkLift(db, a.id)
  if (!a.patientDataNoneAt || (lift && lift.at > a.patientDataNoneAt)) return { answer: 'not_answered', linked: false, byName: null, at: null, ...seen }
  const [by] = a.patientDataNoneBy ? await db.select({ name: people.displayName }).from(people).where(eq(people.id, a.patientDataNoneBy)) : []
  return { answer: 'no', linked: false, byName: by?.name ?? null, at: iso(a.patientDataNoneAt), ...seen }
}
/** Signs that came after the person's "no", or that they were not shown. */
const newSigns = (a: AssetRow, signs: string[]) => signs.filter((s) => !(a.patientDataNoneSigns ?? []).includes(s))

/** A person who manages the server says whether it holds patient data, having seen the signs. */
export async function answerPatientData(ctx: WorkCtx, me: Me, assetId: string, input: { holds: boolean; signs: string[] }): Promise<void> {
  if (!(await canEditSshHost(ctx.tx, me, assetId))) throw forbidden()
  const [a] = await ctx.tx.select().from(infraAssets).where(and(eq(infraAssets.id, assetId), eq(infraAssets.state, 'active'))).for('update')
  if (!a || !(HOST_KINDS as readonly string[]).includes(a.kind)) throw notFound()
  if (!input.holds) {
    // Turning the mark off stays with the owners and admins, on the server's edit form (D14).
    if (await holdsPatients(ctx.tx, assetId)) throw invalidState('marked')
    const { signs } = await patientSigns(ctx.tx, a)
    if (signs.some((s) => !input.signs.includes(s))) throw invalidState('signs_changed')
    await ctx.tx.update(infraAssets).set({ patientDataNoneAt: new Date(), patientDataNoneBy: me.id, patientDataNoneSigns: signs }).where(eq(infraAssets.id, assetId))
    await writeAudit(ctx.tx, { assetId, actorId: me.id, actorKind: 'person', action: 'protection_changed', summary: `holdsPatientData: answered no${signs.length ? ` (signs seen: ${signs.join(', ')})` : ''}`, payload: { signs } })
    return
  }
  if (a.holdsPatientData) return
  await ctx.tx.update(infraAssets).set({ holdsPatientData: true, updatedAt: new Date() }).where(eq(infraAssets.id, assetId))
  await writeAudit(ctx.tx, { assetId, actorId: me.id, actorKind: 'person', action: 'protection_changed', summary: 'holdsPatientData: no → yes' })
}

// --- what a click would cover -----------------------------------------------------------------------------------------

/** Production, shared, or the department's: OPS work. */
const opsOnly = async (db: Conn, me: Me, a: Pick<AssetRow, 'id' | 'environment'>) => a.environment === 'prod' || a.environment === 'shared' || !!(await rolesOn(db, me, [a.id])).get(a.id)?.shared

/** Reasons that also end a running session: rights, marks and the switch (the rest is about starting one). */
async function standing(db: Conn, me: Me, a: AssetRow, mode: LookMode, patient: Patient): Promise<LookProblem[]> {
  const out: LookProblem[] = []
  if (mode === 'off') out.push('off')
  if (!(await canOperate(db, me, a.id))) out.push('not_allowed')
  else if ((await opsOnly(db, me, a)) && !(await canConfirmHostKey(db, me, a.id))) out.push('needs_ops')
  const links = await db.select({ noAi: projects.noAi, mode: projects.infraAiDetail }).from(infraAssetProjects).innerJoin(projects, eq(projects.id, infraAssetProjects.projectId)).where(eq(infraAssetProjects.assetId, a.id))
  if (a.noAi || links.some((l) => l.noAi)) out.push('no_ai')
  // The project's AI sees infrastructure without names; free text cannot be masked for names.
  else if (links.some((l) => l.mode === 'summary')) out.push('names_hidden')
  if (patient.answer === 'yes') out.push(patient.linked ? 'patient_data_linked' : 'patient_data')
  else if (patient.answer === 'not_answered') out.push('patient_not_answered')
  else if (newSigns(a, patient.signs).length) out.push('patient_signs')
  return out
}

/** What a look needs to know of the AI gateway to offer one. */
export type LookAi = Pick<AiGateway, 'available' | 'endpoint' | 'modelId'>
const LOOK_JOB = 'draft' as const
export const lookModel = (ai: LookAi) => {
  const ep = ai.available(LOOK_JOB) ? ai.endpoint(LOOK_JOB) : null
  return { job: LOOK_JOB, provider: ep?.provider ?? null, model: ai.available(LOOK_JOB) ? ai.modelId(LOOK_JOB) : null }
}

const windowNow = (now: number) => Math.floor(now / (LOOK_TERMS_MINUTES * 60_000))
/** What the person saw, bound to them and to the time: anything of it that changed makes the click void. */
function termsHash(me: Me, o: Omit<LookOffer, 'terms' | 'assetName'>, window: number): string {
  return createHash('sha256').update(JSON.stringify(['look-1', me.id, o.assetId, o.commands, o.provider, o.maxItems, o.minutes, o.outputDays, o.patient.at, o.patient.signs, window])).digest('hex')
}

async function siteRunners(db: Conn, siteId: string) {
  return db
    .select({ version: runners.version, mode: infraRunnerKeys.lookMode, capabilities: runners.capabilities })
    .from(infraRunnerKeys)
    .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
    .where(and(eq(infraRunnerKeys.siteId, siteId), eq(infraRunnerKeys.status, 'confirmed'), isNull(runners.revokedAt)))
}

async function buildOffer(db: Conn, ai: LookAi, me: Me, a: AssetRow): Promise<LookOffer> {
  const { mode } = await lookSettings(db)
  const patient = await patientState(db, a, await canEditSshHost(db, me, a.id))
  const problems = await standing(db, me, a, mode, patient)
  const host = (await sshHostViews(db, me, [a.id])).get(a.id)
  const model = lookModel(ai)
  let commands = false
  if (!host?.ready) problems.push('not_ready')
  else {
    const [h] = await db.select({ credentialId: infraSshHosts.credentialId }).from(infraSshHosts).where(eq(infraSshHosts.assetId, a.id))
    if (h?.credentialId && !(await rootWithoutPassword(db, h.credentialId))) problems.push('no_root')
    const able = (await siteRunners(db, host.siteId)).filter((r) => r.capabilities.includes('infra-ssh'))
    const fresh = able.filter((r) => r.version && !olderVersion(r.version, INFRA_LOOK_RUNNER_VERSION))
    const modes = fresh.map((r) => lowerLookMode(mode, LookMode.catch('off').parse(r.mode)))
    if (!able.length) problems.push('no_runner')
    else if (!fresh.length) problems.push('runner_too_old')
    else if (mode !== 'off' && modes.every((m) => m === 'off')) problems.push('runner_off')
    commands = modes.includes('commands')
  }
  if (!model.model) problems.push('no_model')
  const live = await db.select({ assetId: infraLookSessions.assetId, by: infraLookSessions.startedBy }).from(infraLookSessions).where(and(ne(infraLookSessions.status, 'ended'), or(eq(infraLookSessions.assetId, a.id), eq(infraLookSessions.startedBy, me.id))))
  if (live.some((l) => l.assetId === a.id)) problems.push('busy_server')
  else if (live.length) problems.push('busy_person')
  const base = { assetId: a.id, problems, patient, commands, provider: model.provider, maxItems: LOOK_MAX_ITEMS, minutes: LOOK_SESSION_MINUTES, outputDays: LOOK_OUTPUT_DAYS }
  return { ...base, assetName: a.name, terms: termsHash(me, base, windowNow(Date.now())) }
}

async function rootWithoutPassword(db: Conn, credentialId: string): Promise<boolean> {
  const [c] = await db.select({ sudoMode: infraCredentials.sudoMode, loginUser: infraCredentials.loginUser }).from(infraCredentials).where(eq(infraCredentials.id, credentialId))
  return !!c && (c.sudoMode === 'nopasswd' || c.sudoMode === 'root' || c.loginUser === 'root')
}

async function hostRow(db: Conn, me: Me, assetId: string): Promise<AssetRow> {
  const [a] = await db.select().from(infraAssets).where(and(eq(infraAssets.id, assetId), eq(infraAssets.state, 'active')))
  if (!a || !(HOST_KINDS as readonly string[]).includes(a.kind) || !(await canSeeHostOps(db, me, assetId))) throw notFound()
  return a
}

export async function lookOffer(db: Db, ai: LookAi, me: Me, assetId: string): Promise<LookOffer> {
  return buildOffer(db, ai, me, await hostRow(db, me, assetId))
}

/** The click (routes only: no assistant, channel or runner calls this). Returns the session's id; the AI's run is queued after it. */
export async function startLook(ctx: WorkCtx, ai: LookAi, me: Me, input: LookStartInput, opts: { conversationId?: string | null } = {}): Promise<string> {
  await hostRow(ctx.tx, me, input.assetId)
  const [a] = await ctx.tx.select().from(infraAssets).where(eq(infraAssets.id, input.assetId)).for('update')
  const [used] = await ctx.tx.select({ id: infraLookSessions.id }).from(infraLookSessions).where(eq(infraLookSessions.offerId, input.offerId))
  if (used) throw invalidState('already_started')
  const offer = await buildOffer(ctx.tx, ai, me, a!)
  if (offer.problems.length) throw refusedLook(offer.problems[0]!)
  const window = windowNow(Date.now())
  if (![window, window - 1].some((w) => termsHash(me, offer, w) === input.terms)) throw invalidState('terms_changed')
  const [h] = await ctx.tx.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, input.assetId))
  // Kept, and sent to the AI with every step: the person writes it again without the number.
  if (personalData(input.question, (await lookSettings(ctx.tx)).patientNumber)) throw refusedLook('personal_in_question')
  const question = maskLook(input.question).text
  const now = new Date()
  const [row] = await ctx.tx
    .insert(infraLookSessions)
    .values({ assetId: input.assetId, siteId: h!.siteId, startedBy: me.id, offerId: input.offerId, question, scope: input.scope, commands: offer.commands, model: lookModel(ai).model, startedAt: now, heartbeatAt: now, expiresAt: new Date(now.getTime() + LOOK_SESSION_MINUTES * 60_000) })
    // Two clicks at once: one of the two indexes (this server, this person) or the offer refuses the second.
    .onConflictDoNothing()
    .returning({ id: infraLookSessions.id })
  if (!row) throw refusedLook('busy_person')
  await opsAudit(ctx.tx, {
    actorId: me.id,
    actorKind: 'person',
    siteId: h!.siteId,
    assetId: input.assetId,
    action: 'infra.look.started',
    // Not the question: the server's history is open to more people than the look is.
    summary: `ให้ AI ดูเครื่อง ${a!.name}`,
    payload: { sessionId: row.id, scope: input.scope, commands: offer.commands, provider: offer.provider, model: lookModel(ai).model, patientAnswer: { by: a!.patientDataNoneBy, at: iso(a!.patientDataNoneAt) }, conversationId: opts.conversationId ?? null },
  })
  return row.id
}

// --- the end ------------------------------------------------------------------------------------------------------------

/** Ends a session once; what was waiting or running is cancelled (the runner stops it on the server when it next asks). */
export async function endLook(ctx: WorkCtx, sessionId: string, reason: LookEndReason, detail: string | null = null, by: { actorId: string | null; runnerId?: string } = { actorId: null }): Promise<boolean> {
  const [s] = await ctx.tx
    .update(infraLookSessions)
    .set({ status: 'ended', endReason: reason, endDetail: detail?.slice(0, 200) ?? null, endedAt: new Date() })
    .where(and(eq(infraLookSessions.id, sessionId), ne(infraLookSessions.status, 'ended')))
    .returning()
  if (!s) return false
  await ctx.tx.update(infraLookItems).set({ status: 'cancelled', args: null, finishedAt: new Date() }).where(and(eq(infraLookItems.sessionId, sessionId), inArray(infraLookItems.status, ['queued', 'running'])))
  const [n] = await ctx.tx.select({ n: sql<number>`count(*)::int` }).from(infraLookItems).where(eq(infraLookItems.sessionId, sessionId))
  await opsAudit(ctx.tx, { actorId: by.actorId, actorKind: by.actorId ? 'person' : by.runnerId ? 'runner' : 'system', runnerId: by.runnerId ?? s.runnerId, siteId: s.siteId, assetId: s.assetId, action: 'infra.look.ended', summary: `จบการดูเครื่องโดย AI (${reason})${detail ? `: ${detail.slice(0, 150)}` : ''}`, payload: { sessionId, reason, steps: n!.n, sentChars: s.sentChars } })
  return true
}

export async function stopLook(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const s = await visibleSession(ctx.tx, me, id)
  if (!(await mayStop(ctx.tx, me, s))) throw forbidden()
  await endLook(ctx, id, 'stopped', null, { actorId: me.id })
}
const mayStop = async (db: Conn, me: Me, s: SessionRow) => s.startedBy === me.id || (await canConfirmHostKey(db, me, s.assetId))

/** Every minute: sessions nobody took, whose runner fell silent, or past their time. */
export async function sweepLooks(deps: WorkDeps): Promise<number> {
  const silent = new Date(Date.now() - LOOK_SILENT_SECONDS * 1000)
  const due = await deps.db.select().from(infraLookSessions).where(and(ne(infraLookSessions.status, 'ended'), or(lt(infraLookSessions.heartbeatAt, silent), lt(infraLookSessions.expiresAt, new Date()))))
  await deps.db.update(infraLookProposals).set({ status: 'failed', reason: 'ai_failed', finishedAt: new Date() }).where(and(eq(infraLookProposals.status, 'running'), lt(infraLookProposals.createdAt, new Date(Date.now() - PROPOSAL_MINUTES * 60_000))))
  for (const s of due) await runWork(deps, { id: null, kind: 'system' }, (ctx) => endLook(ctx, s.id, s.expiresAt < new Date() ? 'time_limit' : s.status === 'waiting' ? 'no_runner' : 'runner_lost'))
  return due.length
}

/** Daily: outputs and findings past their time go; what was asked and run stays. */
export async function purgeLookOutputs(deps: WorkDeps): Promise<number> {
  const old = new Date(Date.now() - LOOK_OUTPUT_DAYS * 86_400_000)
  const rows = await deps.db.select({ id: infraLookSessions.id }).from(infraLookSessions).where(and(eq(infraLookSessions.status, 'ended'), lt(infraLookSessions.endedAt, old)))
  const ids = rows.map((r) => r.id)
  if (!ids.length) return 0
  const gone = await deps.db.update(infraLookItems).set({ output: null, outputGone: 'expired' }).where(and(inArray(infraLookItems.sessionId, ids), isNotNull(infraLookItems.output))).returning({ id: infraLookItems.id })
  await deps.db.update(infraLookSessions).set({ finding: null }).where(and(inArray(infraLookSessions.id, ids), isNotNull(infraLookSessions.finding)))
  return gone.length
}

/** An output held something it should not: every output of the session and the finding go at once. */
export async function deleteLookOutputs(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const s = await visibleSession(ctx.tx, me, id)
  if (!(await canManageCredentials(ctx.tx, me))) throw forbidden()
  if (s.status !== 'ended') throw invalidState('still_running')
  await ctx.tx.update(infraLookItems).set({ output: null, outputGone: 'deleted', outputGoneBy: me.id }).where(and(eq(infraLookItems.sessionId, id), isNotNull(infraLookItems.output)))
  await ctx.tx.update(infraLookSessions).set({ finding: null }).where(eq(infraLookSessions.id, id))
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: s.siteId, assetId: s.assetId, action: 'infra.look.outputs_deleted', summary: 'ลบผลที่อ่านจากเครื่องและข้อสรุปของ AI', payload: { sessionId: id } })
}

// --- the runner's side ---------------------------------------------------------------------------------------------------

const refOf = (h: { address: string; port: number; hostKey: { fingerprint: string }; login: { id: string; generation: number } }) => createHash('sha256').update(JSON.stringify([h.address, h.port, h.hostKey.fingerprint, h.login.id, h.login.generation])).digest('hex')

/** Everything that must still be true, now: the person's rights, the marks, the switch, the login, the time. */
async function check(ctx: WorkCtx, s: SessionRow, fingerprint: string): Promise<{ ok: true; host: LookSessionJob['host']; patientNumber: string } | { ok: false; reason: LookEndReason; detail: string | null }> {
  if (s.expiresAt < new Date()) return { ok: false, reason: 'time_limit', detail: null }
  const settings = await lookSettings(ctx.tx)
  if (settings.mode === 'off' || (s.commands && settings.mode !== 'commands')) return { ok: false, reason: 'turned_off', detail: null }
  const me = await personMe(ctx.tx, s.startedBy)
  const [a] = await ctx.tx.select().from(infraAssets).where(eq(infraAssets.id, s.assetId))
  if (!me || !a || a.state !== 'active') return { ok: false, reason: 'access_changed', detail: null }
  const [problem] = await standing(ctx.tx, me, a, settings.mode, await patientState(ctx.tx, a, false))
  if (problem) return { ok: false, reason: 'access_changed', detail: problem }
  const { hosts, skipped } = await bundleHosts(ctx.tx, { siteId: s.siteId, assetIds: [s.assetId], payload: {} }, fingerprint, me)
  if (!hosts[0]) return { ok: false, reason: 'access_changed', detail: skipped[0]?.outcome ?? null }
  if (s.loginRef && s.loginRef !== refOf(hosts[0])) return { ok: false, reason: 'access_changed', detail: 'login_changed' }
  return { ok: true, host: { ...hosts[0], sudo: null }, patientNumber: settings.patientNumber }
}

/** `infra_look_claim`: the oldest waiting session of the runner's site, with no more than the runner's own switch allows. */
export async function claimLook(deps: WorkDeps, rc: RunnerCtx, mode: LookMode): Promise<LookSessionJob | null> {
  const me = await sshRunner(deps.db, rc)
  if (!me) return null
  await deps.db.update(infraRunnerKeys).set({ lookMode: mode }).where(and(eq(infraRunnerKeys.runnerId, rc.runner.id), sql`${infraRunnerKeys.lookMode} is distinct from ${mode}`))
  if (mode === 'off') return null
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [s] = await ctx.tx.select().from(infraLookSessions).where(and(eq(infraLookSessions.siteId, me.siteId), eq(infraLookSessions.status, 'waiting'))).orderBy(asc(infraLookSessions.startedAt)).limit(1).for('update', { skipLocked: true })
    if (!s) return null
    const c = await check(ctx, s, me.fingerprint)
    if (!c.ok) {
      await endLook(ctx, s.id, c.reason, c.detail)
      return null
    }
    const commands = s.commands && mode === 'commands'
    await ctx.tx.update(infraLookSessions).set({ status: 'active', runnerId: rc.runner.id, commands, loginRef: refOf(c.host), heartbeatAt: new Date() }).where(eq(infraLookSessions.id, s.id))
    return { sessionId: s.id, host: c.host, expiresAt: s.expiresAt.toISOString(), scope: s.scope, commands, patientNumber: c.patientNumber }
  })
}

/** `infra_look_next`: does the session still stand, and the next step. Also the runner's sign of life. */
export async function nextLook(deps: WorkDeps, rc: RunnerCtx, input: { sessionId: string; busy: boolean }): Promise<LookNext> {
  const me = await sshRunner(deps.db, rc)
  if (!me) return { active: false, item: null }
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [s] = await ctx.tx.select().from(infraLookSessions).where(eq(infraLookSessions.id, input.sessionId)).for('update')
    if (!s || s.runnerId !== rc.runner.id || s.status !== 'active') return { active: false, item: null }
    const c = await check(ctx, s, me.fingerprint)
    if (!c.ok) {
      await endLook(ctx, s.id, c.reason, c.detail)
      return { active: false, item: null }
    }
    await ctx.tx.update(infraLookSessions).set({ heartbeatAt: new Date() }).where(eq(infraLookSessions.id, s.id))
    if (input.busy) return { active: true, item: null }
    // Handed out before and never reported (its report was lost): not run twice.
    await ctx.tx.update(infraLookItems).set({ status: 'failed', finishedAt: new Date() }).where(and(eq(infraLookItems.sessionId, s.id), eq(infraLookItems.status, 'running')))
    const [item] = await ctx.tx.select().from(infraLookItems).where(and(eq(infraLookItems.sessionId, s.id), eq(infraLookItems.status, 'queued'))).orderBy(asc(infraLookItems.seq)).limit(1)
    if (!item) return { active: true, item: null }
    await ctx.tx.update(infraLookItems).set({ status: 'running', args: null, startedAt: new Date() }).where(eq(infraLookItems.id, item.id))
    return { active: true, item: { id: item.id, seq: item.seq, kind: item.kind as 'reader' | 'command', args: item.args ?? {} } }
  })
}

/** `infra_look_report`: what the sandbox check found, one step's result, or why the runner ended it. */
export async function reportLook(deps: WorkDeps, rc: RunnerCtx, r: LookReport): Promise<{ active: boolean }> {
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [s] = await ctx.tx.select().from(infraLookSessions).where(eq(infraLookSessions.id, r.sessionId)).for('update')
    if (!s || s.runnerId !== rc.runner.id) throw notFound()
    if (r.type === 'ended') {
      if (r.reason === 'host_key_changed') await markHostKeyChanged(ctx, s.assetId, r.seenFingerprint, null, rc.runner.id)
      await endLook(ctx, s.id, r.reason, r.detail, { actorId: null, runnerId: rc.runner.id })
      return { active: false }
    }
    if (s.status !== 'active') return { active: false }
    // The moment data would come in: a mark, a right or the switch may have changed while the step ran. Then it is dropped.
    const me = await sshRunner(ctx.tx, rc)
    const c = me ? await check(ctx, s, me.fingerprint) : { ok: false as const, reason: 'access_changed' as const, detail: null }
    if (!c.ok) {
      await endLook(ctx, s.id, c.reason, c.detail)
      return { active: false }
    }
    await ctx.tx.update(infraLookSessions).set({ heartbeatAt: new Date(), ...(r.type === 'ready' ? { sandbox: r.sandbox } : {}) }).where(eq(infraLookSessions.id, s.id))
    if (r.type === 'ready') {
      await opsAudit(ctx.tx, { actorId: null, actorKind: 'runner', runnerId: rc.runner.id, siteId: s.siteId, assetId: s.assetId, action: 'infra.look.ready', summary: `ผลทดสอบแซนด์บ็อกซ์: ${r.sandbox.state}`, payload: { sessionId: s.id, sandbox: r.sandbox } })
      return { active: true }
    }
    const [item] = await ctx.tx.select({ kind: infraLookItems.kind, text: infraLookItems.text }).from(infraLookItems).where(and(eq(infraLookItems.id, r.itemId), eq(infraLookItems.sessionId, s.id)))
    const personal = r.status === 'withheld' || personalInOutput(r.output, c.patientNumber, item?.kind === 'reader' ? item.text : null) !== null
    // The runner masked it already; core does not take its word for it.
    const m = personal ? { text: '', hidden: 0 } : maskLook(r.output)
    await ctx.tx
      .update(infraLookItems)
      .set({ status: personal ? 'withheld' : r.status, exitCode: r.exitCode, output: personal ? null : m.text, cut: r.cut, hiddenLines: r.hiddenLines + m.hidden, sha256: r.sha256, stopped: r.stopped, finishedAt: new Date() })
      .where(and(eq(infraLookItems.id, r.itemId), eq(infraLookItems.sessionId, s.id), eq(infraLookItems.status, 'running')))
    if (personal) {
      await endLook(ctx, s.id, 'personal_data', null, { actorId: null, runnerId: rc.runner.id })
      return { active: false }
    }
    return { active: true }
  })
}

// --- the AI's side (look-ai.ts) -----------------------------------------------------------------------------------------

/** Adds a step the AI asked for; null when the session does not take any more. */
export async function addLookItem(deps: WorkDeps, sessionId: string, step: { reader: LookReader } | { command: string }, why: string): Promise<{ id: string; seq: number } | { refused: string }> {
  return runWork(deps, { id: null, kind: 'ai' }, async (ctx) => {
    const [s] = await ctx.tx.select().from(infraLookSessions).where(eq(infraLookSessions.id, sessionId)).for('update')
    if (!s || s.status !== 'active') return { refused: 'the session has ended' }
    const command = 'command' in step
    if (command && !(s.commands && s.sandbox?.state === 'ok')) return { refused: 'commands are not allowed in this session; use the readers' }
    const [n] = await ctx.tx.select({ n: sql<number>`count(*)::int` }).from(infraLookItems).where(eq(infraLookItems.sessionId, sessionId))
    if (n!.n >= LOOK_MAX_ITEMS) return { refused: `the session has had its ${LOOK_MAX_ITEMS} steps: call finish with what you have` }
    const args = command ? LookCommand.parse({ command: step.command }) : LookReader.parse(step.reader)
    const text = command ? step.command : lookText(step.reader)
    const { patientNumber } = await lookSettings(ctx.tx)
    // Both are kept for good. What ran must stay readable, so such a step does not run instead of running with its text hidden.
    if (personalData(text, patientNumber)) return { refused: 'the step holds a number that looks like a patient number or a Thai ID; ask without it' }
    const [row] = await ctx.tx
      .insert(infraLookItems)
      .values({ sessionId, seq: n!.n + 1, kind: command ? 'command' : 'reader', args: args as Record<string, unknown>, text: maskLook(text).text, why: maskLook(hidePersonal(why, patientNumber)).text.slice(0, 500) })
      .returning({ id: infraLookItems.id, seq: infraLookItems.seq })
    return row!
  })
}

/** Keeps the AI's answer (masked again) and ends the session. */
export async function finishLook(deps: WorkDeps, sessionId: string, finding: LookFinding): Promise<void> {
  await runWork(deps, { id: null, kind: 'ai' }, async (ctx) => {
    const { patientNumber } = await lookSettings(ctx.tx)
    const clean = (t: string) => maskLook(hidePersonal(t, patientNumber)).text
    const safe: LookFinding = { cause: clean(finding.cause), evidence: finding.evidence.map((e) => ({ step: e.step, shows: clean(e.shows) })), notSeen: clean(finding.notSeen), next: clean(finding.next) }
    const [s] = await ctx.tx.update(infraLookSessions).set({ finding: safe }).where(and(eq(infraLookSessions.id, sessionId), eq(infraLookSessions.status, 'active'))).returning({ id: infraLookSessions.id })
    if (s) await endLook(ctx, sessionId, 'done')
  })
}

// --- views ---------------------------------------------------------------------------------------------------------------

/** Whose looks at this server `me` may see: on a production or shared one only those who could start one there; others their own. */
async function seesLooks(db: Conn, me: Me, assetId: string): Promise<'all' | 'own' | 'none'> {
  if (!(await canSeeHostOps(db, me, assetId))) return 'none'
  const [a] = await db.select({ id: infraAssets.id, environment: infraAssets.environment }).from(infraAssets).where(eq(infraAssets.id, assetId))
  return a && (await opsOnly(db, me, a)) && !(await canConfirmHostKey(db, me, assetId)) ? 'own' : 'all'
}

export async function visibleSession(db: Conn, me: Me, id: string): Promise<SessionRow> {
  const [s] = await db.select().from(infraLookSessions).where(eq(infraLookSessions.id, id))
  const sees = s ? await seesLooks(db, me, s.assetId) : 'none'
  if (!s || sees === 'none' || (sees === 'own' && s.startedBy !== me.id)) throw notFound()
  return s
}

/** Why `me` may not ask for a plan from this look now, or null (1.128.0): who could start a look there now, soon after one that ended with an answer. */
export async function proposeProblem(db: Conn, ai: LookAi, me: Me, s: SessionRow): Promise<LookProposeProblem | null> {
  const settings = await lookSettings(db)
  if (settings.mode === 'off' || !settings.propose) return 'propose_off'
  if (s.status !== 'ended' || s.endReason !== 'done' || !s.finding) return s.status === 'ended' && s.endReason === 'done' ? 'outputs_gone' : 'not_done'
  if (Date.now() - s.endedAt!.getTime() > LOOK_PLAN_HOURS * 3_600_000) return 'too_late'
  const [gone] = await db.select({ id: infraLookItems.id }).from(infraLookItems).where(and(eq(infraLookItems.sessionId, s.id), isNotNull(infraLookItems.outputGone))).limit(1)
  if (gone) return 'outputs_gone'
  const [a] = await db.select().from(infraAssets).where(and(eq(infraAssets.id, s.assetId), eq(infraAssets.state, 'active')))
  if (!a) return 'not_allowed'
  // Another look on the way does not stand in a plan's way.
  const problem = (await buildOffer(db, ai, me, a)).problems.find((p) => p !== 'busy_server' && p !== 'busy_person')
  if (problem) return problem
  if ((await siteRunners(db, s.siteId)).every((r) => !r.version || olderVersion(r.version, OPS_REMOVE_RUNNER_VERSION))) return 'runner_too_old_plan'
  const [running] = await db.select({ id: infraLookProposals.id }).from(infraLookProposals).where(and(eq(infraLookProposals.sessionId, s.id), eq(infraLookProposals.status, 'running')))
  if (running) return 'running'
  if ((await windowState(db, [s.assetId], new Date())).missing.length) return 'no_change_window'
  return (await busyHosts(db, [s.assetId])).length ? 'busy_plan' : null
}

/** Is this person, on this server, now, still one the AI may work for (asked again right before a plan is made)? */
export async function stillStanding(db: Conn, me: Me, assetId: string): Promise<LookProblem | null> {
  const [a] = await db.select().from(infraAssets).where(and(eq(infraAssets.id, assetId), eq(infraAssets.state, 'active')))
  if (!a) return 'not_allowed'
  return (await standing(db, me, a, (await lookSettings(db)).mode, await patientState(db, a, false)))[0] ?? null
}

/** A proposal whose AI run ended without a word (the job died) does not run for ever. */
const PROPOSAL_MINUTES = 12

export async function lookView(db: Db, ai: LookAi, me: Me, id: string): Promise<LookSessionView> {
  const s = await visibleSession(db, me, id)
  const items = await db.select().from(infraLookItems).where(eq(infraLookItems.sessionId, id)).orderBy(asc(infraLookItems.seq))
  const [a] = await db.select({ name: infraAssets.name }).from(infraAssets).where(eq(infraAssets.id, s.assetId))
  const [by] = s.startedBy ? await db.select({ name: people.displayName }).from(people).where(eq(people.id, s.startedBy)) : []
  const [p] = await db.select({ p: infraLookProposals, by: people.displayName }).from(infraLookProposals).leftJoin(people, eq(people.id, infraLookProposals.askedBy)).where(eq(infraLookProposals.sessionId, id)).orderBy(desc(infraLookProposals.createdAt)).limit(1)
  const [r] = s.runnerId ? await db.select({ name: runners.name }).from(runners).where(eq(runners.id, s.runnerId)) : []
  return {
    id: s.id,
    assetId: s.assetId,
    assetName: a?.name ?? '',
    question: s.question,
    scope: s.scope,
    status: s.status as LookSessionView['status'],
    endReason: s.endReason as LookEndReason | null,
    endDetail: s.endDetail,
    startedByName: by?.name ?? null,
    runnerName: r?.name ?? null,
    model: s.model,
    sentChars: s.sentChars,
    commands: s.commands,
    sandbox: s.sandbox,
    finding: s.finding,
    items: items.map((i) => ({
      id: i.id,
      seq: i.seq,
      kind: i.kind as 'reader' | 'command',
      text: i.text,
      why: i.why,
      status: i.status as LookSessionView['items'][number]['status'],
      exitCode: i.exitCode,
      output: i.output,
      cut: i.cut,
      hiddenLines: i.hiddenLines,
      outputGone: i.outputGone as 'expired' | 'deleted' | null,
      stopped: i.stopped,
      startedAt: iso(i.startedAt),
      finishedAt: iso(i.finishedAt),
    })),
    maxItems: LOOK_MAX_ITEMS,
    proposal: p ? { id: p.p.id, status: p.p.status as 'running', reason: p.p.reason, wish: p.p.wish, askedByName: p.by, planId: p.p.planId, createdAt: p.p.createdAt.toISOString() } : null,
    proposeProblem: await proposeProblem(db, ai, me, s),
    canStop: s.status !== 'ended' && (await mayStop(db, me, s)),
    canDelete: s.status === 'ended' && (s.finding !== null || items.some((i) => i.output !== null)) && (await canManageCredentials(db, me)),
    startedAt: s.startedAt.toISOString(),
    expiresAt: s.expiresAt.toISOString(),
    endedAt: iso(s.endedAt),
  }
}

/** The sessions on one server, newest first; with `offerId`, the one a card started. */
export async function lookRows(db: Db, me: Me, assetId: string, offerId?: string): Promise<LookSessionRow[]> {
  const sees = await seesLooks(db, me, assetId)
  if (sees === 'none') throw notFound()
  const rows = await db
    .select({ s: infraLookSessions, by: people.displayName })
    .from(infraLookSessions)
    .leftJoin(people, eq(people.id, infraLookSessions.startedBy))
    .where(and(eq(infraLookSessions.assetId, assetId), offerId ? eq(infraLookSessions.offerId, offerId) : undefined, sees === 'own' ? eq(infraLookSessions.startedBy, me.id) : undefined))
    .orderBy(desc(infraLookSessions.startedAt))
    .limit(20)
  return rows.map(({ s, by }) => ({ id: s.id, question: s.question, status: s.status as LookSessionRow['status'], endReason: s.endReason as LookEndReason | null, startedByName: by, startedAt: s.startedAt.toISOString() }))
}
