import type { CompetencyContext, HrAiBlock, HrAiEndpointProblem, HrAiSettings, Me, SkillWindow } from '@yoda/shared'
import { createHash } from 'node:crypto'
import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { HttpError, invalidState } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { departmentSettings, hrAudit, hrCyclePhases, hrCycles } from '../db/schema.js'
import { runWork } from '../work/context.js'
import { endpointFingerprint, endpointProblem, hostOf } from './hr-ai.js'
import { audit, notifyHrAdmins, teamOf, today, type AuditInput, type HrAccess } from './service.js'

/**
 * บุคลากรและสมรรถนะ, phase 2: who may do what in the catalogue, the skill registry and cycles (proposal §7.1), the
 * HR AI gate (§7.3, D7) and command receipts. Built on phase 1's access (`hrGate`): the module is on and the caller
 * is staff with a staff record or an HR grant, else every route answers 404.
 *
 * - every enrolled staff member reads the catalogue, approved rubric versions, policies, published cycles, releases
 *   and approved skills;
 * - a supervisor (leads someone today) reads every skill with its drafts and history, and while a published cycle's
 *   skill revision window is open adds, revises, approves and cancels drafts (never approves their own);
 * - an HR viewer reads everything; an HR admin does everything, at any time;
 * - a Yoda administrator without a grant gets nothing (phase 1's gate).
 */

export type CompetencyAccess = HrAccess & {
  /** Leads at least one person today. */
  supervisor: boolean
  /** The open skill revision window, if any. */
  window: SkillWindow | null
  /** Reads drafts and history: an HR reader or a supervisor. */
  seesDrafts: boolean
  /** Adds and revises skills, approves and cancels drafts now. */
  canDraft: boolean
}

/** The skill revision window open today: the latest published timeline of a published or active cycle. */
export async function openSkillWindow(db: Db | Tx, date = today()): Promise<SkillWindow | null> {
  const [row] = await db
    .select({ cycleId: hrCycles.id, label: hrCycles.label, opensOn: hrCyclePhases.opensOn, closesOn: hrCyclePhases.closesOn })
    .from(hrCyclePhases)
    .innerJoin(hrCycles, and(eq(hrCycles.id, hrCyclePhases.cycleId), eq(hrCycles.timelineRevision, hrCyclePhases.revision)))
    .where(and(inArray(hrCycles.state, ['published', 'active']), eq(hrCyclePhases.phase, 'skill_revision'), lte(hrCyclePhases.opensOn, date), gte(hrCyclePhases.closesOn, date)))
    .orderBy(hrCyclePhases.closesOn)
    .limit(1)
  return row ?? null
}

export async function competencyAccess(db: Db | Tx, a: HrAccess): Promise<CompetencyAccess> {
  const [team, window] = await Promise.all([a.profile ? teamOf(db, a.profile.id) : Promise.resolve([]), openSkillWindow(db)])
  const supervisor = team.length > 0
  return {
    ...a,
    supervisor,
    window,
    seesDrafts: a.hrReader || supervisor,
    canDraft: a.hrAdmin || (supervisor && !!window),
  }
}

/** Refuses a registry write the caller may not make now: 403 for no role at all, 409 `window_closed` out of window. */
export function requireDraft(c: CompetencyAccess): void {
  if (c.canDraft) return
  if (c.supervisor) throw invalidState('window_closed')
  throw new HttpError(403, { error: 'forbidden' })
}

// ---- HR AI (§7.3) ----

export type HrAiRow = HrAiSettings & { draftSeen: string | null }

export async function hrAiSettings(db: Db | Tx): Promise<HrAiRow> {
  const [row] = await db
    .select({ enabled: departmentSettings.hrAi, model: departmentSettings.hrAiModel, hosts: departmentSettings.hrAiHosts, draftSeen: departmentSettings.hrAiDraft })
    .from(departmentSettings)
    .where(eq(departmentSettings.id, 1))
  return { enabled: row?.enabled ?? false, model: (row?.model as HrAiSettings['model']) ?? 'self_hosted', hosts: row?.hosts ?? [], draftSeen: row?.draftSeen ?? null }
}

/** Where the draft model runs today, and why it is not self-hosted for HR AI (null when it is). */
export function draftEndpoint(deps: Pick<AppDeps, 'ai'>, hosts: readonly string[]) {
  const ep = deps.ai.endpoint('draft')
  // No endpoint known: never counted as self-hosted (fails closed).
  const problem: HrAiEndpointProblem = 'cloud_provider'
  return { ep, host: hostOf(ep?.url ?? null), problem: ep ? endpointProblem(ep, hosts) : problem, fingerprint: endpointFingerprint(ep) }
}

const ENDPOINT_TH: Record<string, string> = { cloud_provider: 'บริการภายนอก', public_host: 'เซิร์ฟเวอร์นอกเครือข่ายภายใน', cloud_model: 'โมเดลคลาวด์' }

/**
 * Notices a change of the draft model while HR AI is on (security review M1): the provider, type, host or model
 * differs from the one HR AI last saw. The change is written to the access history (`ai_settings`) and sent to the
 * HR admins, once (the row update decides who records it). Runs after an AI settings save (with the admin as actor)
 * and before every HR AI use and HR AI page (by the system), so a change made any way is seen before HR text is sent.
 * Turning HR AI on records the model it starts with.
 */
export async function syncHrAiDraft(deps: AppDeps, actorId: string | null = null): Promise<void> {
  const s = await hrAiSettings(deps.db)
  if (!s.enabled) return
  const now = draftEndpoint(deps, s.hosts)
  if (s.draftSeen === now.fingerprint) return
  await runWork(deps, actorId ? { id: actorId, kind: 'person' } : { id: null, kind: 'system' }, async (ctx) => {
    const [won] = await ctx.tx
      .update(departmentSettings)
      .set({ hrAiDraft: now.fingerprint })
      .where(and(eq(departmentSettings.id, 1), eq(departmentSettings.hrAi, true), sql`${departmentSettings.hrAiDraft} is distinct from ${now.fingerprint}`))
      .returning({ id: departmentSettings.id })
    if (!won) return
    const before = s.draftSeen && s.draftSeen !== 'none' ? (JSON.parse(s.draftSeen) as Record<string, unknown>) : null
    const after = now.ep ? { ...(JSON.parse(now.fingerprint) as Record<string, unknown>), problem: now.problem } : null
    await audit(ctx.tx, { actorId, action: 'ai_settings', objectKind: 'module', reason: 'draft model changed while HR AI is on', before: { draft: before }, after: { draft: after } })
    const where = now.ep ? `${now.ep.modelId} ที่ ${now.host ?? 'ไม่ทราบโฮสต์'}` : 'ไม่มีโมเดลร่าง'
    const verdict = !now.ep ? '' : now.problem ? ` (${ENDPOINT_TH[now.problem]}: ${s.model === 'self_hosted' ? 'ปุ่ม AI ด้านบุคลากรจะใช้ไม่ได้' : 'ข้อความด้านบุคลากรจะส่งไปที่นี่'})` : ' (โมเดลภายใน)'
    await notifyHrAdmins(ctx, {
      title: 'โมเดลร่างของ AI ด้านบุคลากรเปลี่ยน',
      body: `AI ด้านบุคลากรเปิดอยู่ และโมเดลร่างของฝ่ายเปลี่ยนเป็น ${where}${verdict}`,
      link: '/staff/skills',
      dedupeKey: `hr-ai-draft:${now.fingerprint}:${Date.now()}`,
    })
  })
}

/**
 * Why HR AI cannot run now, or null when it can: switched off (the default), no draft model, or (with the HR model
 * setting "self-hosted only", D7) a draft model that is not self-hosted: a cloud provider type, a host that is not
 * loopback, private or allowed, or an Ollama cloud model. Notices a draft model change first.
 */
export async function hrAiBlock(deps: AppDeps): Promise<HrAiBlock | null> {
  await syncHrAiDraft(deps)
  const s = await hrAiSettings(deps.db)
  if (!s.enabled) return 'off'
  if (!deps.ai.available('draft')) return 'not_configured'
  if (s.model === 'self_hosted') {
    const { problem } = draftEndpoint(deps, s.hosts)
    if (problem === 'cloud_provider') return 'self_hosted_only'
    if (problem) return problem
  }
  return null
}

/** Refuses an HR AI call (409 invalid_state with the block as reason). */
export async function requireHrAi(deps: AppDeps): Promise<void> {
  const block = await hrAiBlock(deps)
  if (block) throw invalidState(`hr_ai_${block}`)
}

export async function competencyContext(deps: AppDeps, c: CompetencyAccess): Promise<CompetencyContext> {
  return {
    manage: c.hrAdmin,
    reader: c.hrReader,
    seesDrafts: c.seesDrafts,
    canDraft: c.canDraft,
    canDecide: c.canDraft,
    window: c.window,
    // HR AI is offered only to people who may draft (and only HR admins see why it is not).
    aiBlock: c.canDraft ? await hrAiBlock(deps) : 'off',
  }
}

// ---- hashing and command receipts ----

/** JSON with sorted keys: the same content always hashes the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v ?? null)
}

export const hashOf = (v: unknown): string => createHash('sha256').update(canonicalJson(v)).digest('hex')

/**
 * A command already done under this id: its first answer (a double submit or a retry gets the same receipt). The
 * same id from someone else or with other input is refused (409 command_mismatch). Takes a lock on the id so two
 * concurrent repeats wait for each other.
 */
export async function priorReceipt<T>(tx: Tx, me: Me, commandId: string, inputHash: string): Promise<T | null> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`hr:cmd:${commandId}`}))`)
  const [done] = await tx.select({ actorId: hrAudit.actorId, after: hrAudit.after }).from(hrAudit).where(eq(hrAudit.commandId, commandId))
  if (!done) return null
  if (done.actorId !== me.id || done.after?.inputHash !== inputHash || !done.after || !('receipt' in done.after)) {
    throw new HttpError(409, { error: 'command_mismatch' })
  }
  return done.after.receipt as T
}

/** The audit row of a command, keeping its receipt (what `priorReceipt` returns on a repeat). */
export async function auditCommand(tx: Tx, row: AuditInput & { commandId: string }, inputHash: string, receipt: unknown): Promise<void> {
  await audit(tx, { ...row, after: { ...(row.after ?? {}), inputHash, receipt } })
}
