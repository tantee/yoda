import {
  CareerTrackInput,
  CareerTrackPatch,
  CatalogueImportRequest,
  CertPolicyInput,
  CompetencyInput,
  CompetencyPatch,
  CycleInput,
  CyclePatch,
  DuplicateCheckRequest,
  HrAiSettings,
  HrAiState,
  ReleaseFreeze,
  RubricStateChange,
  SkillAiDraftRequest,
  SkillCreate,
  SkillDecide,
  SkillListQuery,
  SkillMerge,
  SkillRevise,
  TimelinePublish,
} from '@yoda/shared'
import { sql } from 'drizzle-orm'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { forbidden, requireAdmin } from '../auth/plugin.js'
import { departmentSettings } from '../db/schema.js'
import { runWork } from '../work/context.js'
import {
  createCompetency,
  createPolicy,
  createTrack,
  exportCatalogue,
  importCatalogue,
  listCompetencies,
  listPolicies,
  listRubrics,
  listTracks,
  rubricDetail,
  setRubricState,
  updateCompetency,
  updateTrack,
} from '../staff/catalogue.js'
import { competencyAccess, competencyContext, hrAiSettings } from '../staff/competency.js'
import { createCycle, cycleDetail, freezeRelease, listCycles, listReleases, publishTimeline, releaseDetail, updateCycle } from '../staff/cycles.js'
import { audit, hrGate, notifyHrAdmins, requireHrAdmin, requireHrReader } from '../staff/service.js'
import { aiSkillDraft, checkDuplicates, createSkill, decideSkill, listSkills, mergeSkill, reviseSkill, skillDetail } from '../staff/skills.js'

const IdParams = z.object({ id: z.string().uuid() })

/**
 * บุคลากรและสมรรถนะ, phase 2: the competency catalogue, the skill registry, cycles and skill releases (proposal
 * §6.2, §7.1, §8, §9). Every route goes through phase 1's gate (`hrGate`: 404 unless the module is on and the caller
 * is staff with a record or an HR grant), then checks the role itself. None of it is personal data, so reads are
 * not audited; every write is (hr_audit).
 */
export function competencyRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const gate = async (request: FastifyRequest) => competencyAccess(db(), await hrGate(db(), request.me))
  const admin = async (request: FastifyRequest) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    return a
  }

  // ---- HR AI (Yoda admins: the department switch and the HR model setting, D7) ----

  app.get('/admin/hr-ai', async (request) => {
    requireAdmin(request)
    const s = await hrAiSettings(db())
    return HrAiState.parse({ ...s, draftModel: app.deps.ai.available('draft') ? app.deps.ai.modelId('draft') : null, draftSelfHosted: app.deps.ai.selfHosted('draft') })
  })

  /** Changing it is audited, and HR admins are told when HR text may now go to the department's (possibly cloud) model. */
  app.put('/admin/hr-ai', async (request) => {
    requireAdmin(request)
    const next = HrAiSettings.parse(request.body)
    await runWork(app.deps, { id: request.me.id, kind: 'person' }, async (ctx) => {
      const before = await hrAiSettings(ctx.tx)
      const values = { hrAi: next.enabled, hrAiModel: next.model, updatedBy: request.me.id, updatedAt: sql`now()` }
      await ctx.tx.insert(departmentSettings).values({ id: 1, ...values }).onConflictDoUpdate({ target: departmentSettings.id, set: values })
      await audit(ctx.tx, { actorId: request.me.id, action: 'ai_settings', objectKind: 'module', before, after: next })
      if (next.enabled && next.model === 'department' && (before.model !== 'department' || !before.enabled)) {
        await notifyHrAdmins(ctx, {
          title: 'AI ด้านบุคลากรใช้โมเดลร่างของฝ่ายได้แล้ว',
          body: `${request.me.displayName} ตั้งให้ข้อความด้านบุคลากร (ทักษะและสมรรถนะ) ส่งไปยังโมเดลร่างของฝ่ายได้ ซึ่งอาจเป็นบริการภายนอก`,
          link: '/staff/skills',
          dedupeKey: `hr-ai-model:${Date.now()}`,
        })
      }
    })
    return next
  })

  // ---- what the pages need to know ----

  app.get('/hr/competency/context', async (request) => competencyContext(app.deps, await gate(request)))

  // ---- catalogue: competencies, tracks, rubric versions, policies ----

  app.get('/hr/competencies', async (request) => {
    await gate(request)
    return listCompetencies(db())
  })

  app.post('/hr/competencies', async (request, reply) => {
    const a = await admin(request)
    const input = CompetencyInput.parse(request.body)
    reply.code(201)
    return db().transaction((tx) => createCompetency(tx, a.me, input))
  })

  app.patch('/hr/competencies/:id', async (request) => {
    const a = await admin(request)
    const { id } = IdParams.parse(request.params)
    const patch = CompetencyPatch.parse(request.body)
    return db().transaction((tx) => updateCompetency(tx, a.me, id, patch))
  })

  app.get('/hr/tracks', async (request) => {
    await gate(request)
    return listTracks(db())
  })

  app.post('/hr/tracks', async (request, reply) => {
    const a = await admin(request)
    const input = CareerTrackInput.parse(request.body)
    reply.code(201)
    return db().transaction((tx) => createTrack(tx, a.me, input))
  })

  app.patch('/hr/tracks/:id', async (request) => {
    const a = await admin(request)
    const { id } = IdParams.parse(request.params)
    const patch = CareerTrackPatch.parse(request.body)
    return db().transaction((tx) => updateTrack(tx, a.me, id, patch))
  })

  app.get('/hr/rubrics', async (request) => {
    const c = await gate(request)
    return listRubrics(db(), c.hrReader)
  })

  app.get('/hr/rubrics/:id', async (request) => {
    const c = await gate(request)
    const { id } = IdParams.parse(request.params)
    return rubricDetail(db(), id, c.hrReader)
  })

  app.post('/hr/rubrics/:id/state', async (request) => {
    const a = await admin(request)
    const { id } = IdParams.parse(request.params)
    const body = RubricStateChange.parse(request.body)
    await db().transaction((tx) => setRubricState(tx, a.me, id, body.state, body.reason))
    return rubricDetail(db(), id, true)
  })

  app.get('/hr/policies', async (request) => {
    await gate(request)
    return listPolicies(db())
  })

  app.post('/hr/policies', async (request, reply) => {
    const a = await admin(request)
    const input = CertPolicyInput.parse(request.body)
    reply.code(201)
    return db().transaction((tx) => createPolicy(tx, a.me, input))
  })

  /** Dry run or apply a JSON bundle (HR admins); a repeat with the same command id returns the first result. */
  app.post('/hr/catalogue/import', { bodyLimit: 8 * 1024 * 1024 }, async (request) => {
    const a = await admin(request)
    const body = CatalogueImportRequest.parse(request.body)
    return db().transaction((tx) => importCatalogue(tx, a.me, body.bundle, body.dryRun, body.commandId))
  })

  /** The whole catalogue as an import bundle (HR readers). */
  app.get('/hr/catalogue/export', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrReader(a)
    return exportCatalogue(db())
  })

  // ---- the skill registry ----

  app.get('/hr/skills', async (request) => listSkills(db(), await gate(request), SkillListQuery.parse(request.query)))

  app.get('/hr/skills/:id', async (request) => {
    const c = await gate(request)
    const { id } = IdParams.parse(request.params)
    return skillDetail(db(), c, id)
  })

  app.post('/hr/skills', async (request, reply) => {
    const c = await gate(request)
    const body = SkillCreate.parse(request.body)
    reply.code(201)
    return db().transaction((tx) => createSkill(tx, c, body))
  })

  app.post('/hr/skills/:id/revisions', async (request) => {
    const c = await gate(request)
    const { id } = IdParams.parse(request.params)
    const body = SkillRevise.parse(request.body)
    return db().transaction((tx) => reviseSkill(tx, c, id, body))
  })

  app.post('/hr/skills/:id/decisions', async (request) => {
    const c = await gate(request)
    const { id } = IdParams.parse(request.params)
    const body = SkillDecide.parse(request.body)
    return db().transaction((tx) => decideSkill(tx, c, id, body))
  })

  app.post('/hr/skills/:id/merge', async (request) => {
    const c = await gate(request)
    const { id } = IdParams.parse(request.params)
    const body = SkillMerge.parse(request.body)
    return db().transaction((tx) => mergeSkill(tx, c, id, body))
  })

  /** Trigram candidates, and (asked, HR AI on) the AI's same / overlapping / different. */
  app.post('/hr/skills/duplicates', async (request) => {
    const c = await gate(request)
    if (!c.seesDrafts) throw forbidden()
    return checkDuplicates(app.deps, c, DuplicateCheckRequest.parse(request.body))
  })

  /** An AI draft (a proposal; saving it makes a draft revision that still needs approving). */
  app.post('/hr/skills/ai-draft', async (request) => {
    const c = await gate(request)
    return aiSkillDraft(app.deps, c, SkillAiDraftRequest.parse(request.body))
  })

  // ---- cycles and releases ----

  app.get('/hr/cycles', async (request) => {
    const c = await gate(request)
    return listCycles(db(), c.hrReader)
  })

  app.get('/hr/cycles/:id', async (request) => {
    const c = await gate(request)
    const { id } = IdParams.parse(request.params)
    return cycleDetail(db(), id, c.hrReader)
  })

  app.post('/hr/cycles', async (request, reply) => {
    const a = await admin(request)
    const input = CycleInput.parse(request.body)
    reply.code(201)
    return db().transaction((tx) => createCycle(tx, a.me, input))
  })

  app.patch('/hr/cycles/:id', async (request) => {
    const a = await admin(request)
    const { id } = IdParams.parse(request.params)
    const patch = CyclePatch.parse(request.body)
    return db().transaction((tx) => updateCycle(tx, a.me, id, patch))
  })

  app.post('/hr/cycles/:id/timeline', async (request) => {
    const a = await admin(request)
    const { id } = IdParams.parse(request.params)
    const body = TimelinePublish.parse(request.body)
    return db().transaction((tx) => publishTimeline(tx, a.me, id, body))
  })

  app.post('/hr/cycles/:id/release', async (request, reply) => {
    const a = await admin(request)
    const { id } = IdParams.parse(request.params)
    const body = ReleaseFreeze.parse(request.body)
    reply.code(201)
    return db().transaction((tx) => freezeRelease(tx, a.me, id, body))
  })

  app.get('/hr/releases', async (request) => {
    await gate(request)
    return listReleases(db())
  })

  app.get('/hr/releases/:id', async (request) => {
    await gate(request)
    const { id } = IdParams.parse(request.params)
    return releaseDetail(db(), id)
  })
}
