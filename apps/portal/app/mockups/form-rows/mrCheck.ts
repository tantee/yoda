import type { MergeRequestState, PhasePlanView, WorkItemCode, WorkItemReposView } from '@yoda/shared'
import { sampleMergeWaitView } from '../coordinator/sample'
import { PROJECT, mockApi } from './data'

/**
 * "Check MR status again" (1.128.5) with an answer to each press: still open, the host out of reach, then merged, after
 * which every card reads as core would answer. For /_mockups/form-rows/mr-check and /mr-check-code.
 */
const now = new Date()
const REPO = 'b0000000-0000-4000-8000-000000000001'
const url = 'https://git.example.invalid/opd/line/-/merge_requests/412'
let state: MergeRequestState = 'opened'
let presses = 0

function phases(): PhasePlanView {
  const merged = state === 'merged'
  const phase = (n: number, title: string, o: object) => ({ id: `phase-${n}`, position: n - 1, title, scope: '', acceptance: '', testCases: '', dependsOn: n > 1 ? [`phase-${n - 1}`] : [], shipsSeparately: false, featureFlag: null, branchMode: null, repos: [], wait: null, cancelReason: null, child: null, mrs: [], ...o })
  return {
    stepKey: 'dev', stepName: { th: 'พัฒนา', en: 'Develop' }, stepStarted: true, canPlan: true, repos: [],
    plan: { state: 'confirmed', branchMode: 'after-merge', source: 'ai', reason: null, confirmedAt: null, confirmedByName: 'วิภา ทองดี', updatedAt: now.toISOString() },
    phases: [
      phase(1, 'ปฏิทินและช่วงเวลานัด', { state: 'done', mrs: [{ id: 'mr', repoPath: 'opd/line', mrIid: 412, url, state, pipeline: 'success', draft: false, sourceBranch: 'yoda/phase-1' }] }),
      phase(2, 'หน้าเลือกวันนัดใน LINE (LIFF)', merged ? { state: 'running' } : { state: 'planned', wait: 'merge' }),
    ],
  } as unknown as PhasePlanView
}

function coordinator() {
  const v = sampleMergeWaitView(now)
  if (state === 'opened') return v
  const [p1, p2] = v.phases
  return { ...v, mergeOrder: null, phases: [{ ...p1!, mr: { ...p1!.mr!, state } }, { ...p2!, state: 'running' as const, wait: null, waitsForPeople: false, waiting: [] }] }
}

const mr = () => ({ id: 'mr', repoId: REPO, mrIid: 412, title: 'ปฏิทินและช่วงเวลานัด', url, state, sourceBranch: 'yoda/phase-1', pipeline: 'success', updatedAt: now.toISOString() })
const repos = [{ id: REPO, pathWithNamespace: 'opd/line' }]
const row = (o: object) => ({ repoId: REPO, path: 'opd/line', webUrl: 'https://git.example.invalid/opd/line', role: null, scope: 'change', reason: null, order: 1, decidedBy: null, status: 'in_review', after: null, readiness: null, proceeded: null, phases: [], mrs: [], ...o })

export async function mrCheckApi(path: string, opts?: { method?: string }): Promise<unknown> {
  if (path.endsWith('/check')) {
    await new Promise(r => setTimeout(r, 300))
    presses++
    if (presses === 2) throw Object.assign(new Error('409'), { data: { error: 'invalid_state', reason: 'mr_host_unavailable' } })
    if (presses > 2) state = 'merged'
    return { state }
  }
  if (path.endsWith('/phases')) return phases()
  if (path.endsWith('/coordinator')) return coordinator()
  if (path.endsWith('/code')) return { repos, issues: [], mergeRequests: [mr()], connected: true, imported: null } as unknown as WorkItemCode
  if (path === `/projects/${PROJECT}/repos`) return repos
  if (path === `/work-items/${PROJECT}/repos`) {
    return { repos: [row({ status: state === 'merged' ? 'merged' : 'in_review', mrs: [{ ...mr(), pipelineKnown: true, draft: false, phaseNumber: null }] }), row({ repoId: 'r2', path: 'opd/web', status: 'pending', order: 2 })], canEdit: true, canAdd: true, pending: 1, planned: 2, runnerUpgrade: false, decision: null, unplanned: null, waiting: null, canProceed: false, fixesExhausted: [] } as unknown as WorkItemReposView
  }
  if (path.includes('/review-comments')) return { comments: [], canSend: false }
  return mockApi(path, opts)
}
