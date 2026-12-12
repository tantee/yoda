import {
  ApplicationSubmit,
  ApplicationWithdraw,
  CommitteeDecide,
  CorrectionInput,
  ExamAssign,
  ExamConfigInput,
  ExamFinalize,
  ExamGroupInput,
  ExamScoresInput,
  ExamSessionInput,
  ManualScoreInput,
  PublicationInput,
  RolloverInput,
  SupervisorDecide,
} from '@yoda/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { applicationDetail, applicationFile, applicationQueue, myAssessment, committeeDecide, manualScore, submitApplication, supervisorDecide, withdrawApplication } from '../staff/assessment.js'
import { addExamSession, assignCandidate, createExamGroup, enterScores, examGroupDetail, finalizeExam, listExamGroups, publishExamConfig, saveExamDraft } from '../staff/exams.js'
import { correctResult, eligibilityList, listPublications, publishable, publishResults, rolloverOf, runRollover, skillDashboard } from '../staff/results.js'
import { hrGate } from '../staff/service.js'

const IdParams = z.object({ id: z.string().uuid() })
const FileParams = z.object({ id: z.string().uuid(), itemId: z.string().uuid() })
const CycleQuery = z.object({ cycleId: z.string().uuid() })
const OptionalCycle = z.object({ cycleId: z.string().uuid().optional() })
const QueueQuery = z.object({ cycleId: z.string().uuid(), view: z.enum(['supervisor', 'committee', 'hr']) })
const Reason = z.object({ reason: z.string().trim().max(500).default('') })

const encodeRFC5987 = (s: string) => encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
/** CSV cells: quoted, and a leading formula character neutralised (the list opens in spreadsheets). */
const cell = (v: unknown) => {
  const s = String(v ?? '')
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`
}

/**
 * บุคลากรและสมรรถนะ, phase 5: assessment, exams, publication, rollover and reports (proposal §6.4, §7.1, D12–D14).
 * Every route goes through phase 1's gate (404 unless the module is on and the caller is staff with a record or an HR
 * or committee grant); assessment.ts, exams.ts and results.ts decide who may do what.
 */
export function staffAssessmentRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const gate = (request: FastifyRequest) => hrGate(db(), request.me)

  // ---- the person ----

  app.get('/hr/assessment/mine', async (request) => {
    const a = await gate(request)
    const { cycleId } = OptionalCycle.parse(request.query)
    return myAssessment(db(), a, cycleId)
  })

  app.post('/hr/applications', async (request) => {
    const a = await gate(request)
    const id = await submitApplication(app.deps, a, ApplicationSubmit.parse(request.body))
    return applicationDetail(db(), a, id)
  })

  app.post('/hr/applications/:id/withdraw', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    await withdrawApplication(app.deps, a, id, ApplicationWithdraw.parse(request.body ?? {}).reason)
    return { ok: true }
  })

  // ---- review ----

  app.get('/hr/applications', async (request) => {
    const a = await gate(request)
    const { cycleId, view } = QueueQuery.parse(request.query)
    return applicationQueue(db(), a, cycleId, view)
  })

  app.get('/hr/applications/:id', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    return applicationDetail(db(), a, id)
  })

  app.get('/hr/applications/:id/evidence/:itemId/file', async (request, reply) => {
    const a = await gate(request)
    const { id, itemId } = FileParams.parse(request.params)
    const f = await applicationFile(db(), a, id, itemId)
    const stream = await app.deps.storage.get(f.storageKey)
    return reply
      .header('Content-Type', f.contentType)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeRFC5987(f.fileName)}`)
      .send(stream)
  })

  app.post('/hr/applications/:id/supervisor', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    await supervisorDecide(app.deps, a, id, SupervisorDecide.parse(request.body))
    return applicationDetail(db(), a, id)
  })

  app.post('/hr/applications/:id/scores', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    await manualScore(app.deps, a, id, ManualScoreInput.parse(request.body))
    return applicationDetail(db(), a, id)
  })

  app.post('/hr/applications/:id/committee', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    await committeeDecide(app.deps, a, id, CommitteeDecide.parse(request.body))
    return applicationDetail(db(), a, id)
  })

  // ---- exams (HR admins and the committee of the group only: drafts never leave these) ----

  app.get('/hr/exam-groups', async (request) => {
    const a = await gate(request)
    const { cycleId } = CycleQuery.parse(request.query)
    return listExamGroups(db(), a, cycleId)
  })

  app.post('/hr/exam-groups', async (request) => {
    const a = await gate(request)
    const id = await createExamGroup(app.deps, a, ExamGroupInput.parse(request.body))
    return examGroupDetail(db(), a, id)
  })

  app.get('/hr/exam-groups/:id', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    return examGroupDetail(db(), a, id)
  })

  app.put('/hr/exam-groups/:id/draft', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    return saveExamDraft(app.deps, a, id, ExamConfigInput.parse(request.body))
  })

  app.post('/hr/exam-groups/:id/publish', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    return publishExamConfig(app.deps, a, id, Reason.parse(request.body ?? {}).reason)
  })

  app.post('/hr/exam-groups/:id/sessions', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    return addExamSession(app.deps, a, id, ExamSessionInput.parse(request.body))
  })

  app.post('/hr/exam-groups/:id/candidates', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    return assignCandidate(app.deps, a, id, ExamAssign.parse(request.body))
  })

  app.put('/hr/applications/:id/exam-scores', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    await enterScores(app.deps, a, id, ExamScoresInput.parse(request.body))
    return { ok: true }
  })

  app.post('/hr/applications/:id/exam-finalize', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    await finalizeExam(app.deps, a, id, ExamFinalize.parse(request.body))
    return { ok: true }
  })

  // ---- publication, corrections, rollover ----

  app.get('/hr/publishable', async (request) => {
    const a = await gate(request)
    const { cycleId } = CycleQuery.parse(request.query)
    return publishable(db(), a, cycleId)
  })

  app.get('/hr/publications', async (request) => {
    const a = await gate(request)
    const { cycleId } = CycleQuery.parse(request.query)
    return listPublications(db(), a, cycleId)
  })

  app.post('/hr/publications', async (request) => {
    const a = await gate(request)
    const id = await publishResults(app.deps, a, PublicationInput.parse(request.body))
    return { id }
  })

  app.post('/hr/corrections', async (request) => {
    const a = await gate(request)
    const id = await correctResult(app.deps, a, CorrectionInput.parse(request.body))
    return { id }
  })

  app.get('/hr/cycles/:id/rollover', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    return rolloverOf(db(), a, id)
  })

  app.post('/hr/cycles/:id/rollover', async (request) => {
    const a = await gate(request)
    const { id } = IdParams.parse(request.params)
    await runRollover(app.deps, a, id, RolloverInput.parse(request.body))
    return rolloverOf(db(), a, id)
  })

  // ---- reports ----

  /** Compensation eligibility (D14): no amounts. `?format=csv` downloads it (recorded as an export either way). */
  app.get('/hr/reports/eligibility', async (request, reply) => {
    const a = await gate(request)
    const q = CycleQuery.extend({ format: z.enum(['json', 'csv']).default('json') }).parse(request.query)
    const rows = await eligibilityList(db(), a, q.cycleId)
    if (q.format === 'json') return rows
    const head = ['employee_id', 'name', 'unit', 'track', 'level', 'reason', 'published_at', 'verification']
    const body = rows.map((r) => [r.employeeId, r.name, r.unit ?? '', r.trackCode, r.level, r.reason, r.publishedAt, r.verification].map(cell).join(','))
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', 'attachment; filename="eligibility.csv"')
      .send(`﻿${[head.join(','), ...body].join('\r\n')}\r\n`)
  })

  app.get('/hr/reports/dashboard', async (request) => {
    const a = await gate(request)
    const { cycleId } = CycleQuery.parse(request.query)
    return skillDashboard(db(), a, cycleId)
  })
}
