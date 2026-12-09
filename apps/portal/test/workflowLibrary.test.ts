import { describe, expect, it } from 'vitest'
import { errorKey, errorParams } from '../app/utils/errors'
import { plainSteps } from '../app/utils/requests'

const t = (k: string) => `T(${k})`

describe('workflow library in the portal', () => {
  it('requesters read the glossary for the known steps, else the workflow’s own requester wording', () => {
    const steps = plainSteps(
      [
        { key: 'intake', name: { th: 'รับเรื่อง', en: 'Intake' } },
        { key: 'restore', name: { th: 'กู้ระบบ', en: 'Restore' }, requesterName: { th: 'ทีมกำลังแก้ให้ใช้งานได้', en: 'The team is restoring it' } },
        { key: 'triage', name: { th: 'คัดกรอง', en: 'Triage' } },
      ],
      t,
    )
    expect(steps.map(s => s.name)).toEqual(['T(requests.step.intake)', { th: 'ทีมกำลังแก้ให้ใช้งานได้', en: 'The team is restoring it' }, { th: 'คัดกรอง', en: 'Triage' }])
  })

  it('a policy-floor refusal names the missing approvals', () => {
    const e = { statusCode: 422, data: { error: 'invalid_state', reason: 'policy_floor', missing: ['patient-data', 'clinical'] } }
    expect(errorKey(e)).toBe('errors.policyFloor')
    expect(errorParams(e, t)).toEqual({ tags: 'T(policyTag.patient-data), T(policyTag.clinical)' })
    expect(errorKey({ statusCode: 422, data: { error: 'invalid_state', reason: 'workflow_not_offered' } })).toBe('errors.workflowNotOffered')
    expect(errorParams({}, t)).toEqual({ tags: '' })
    // 1.67.0: the repositories still waiting.
    expect(errorParams({ data: { error: 'invalid_state', reason: 'repos_pending', repos: ['shop/web'] } }, t)).toEqual({ tags: '', repos: 'shop/web' })
  })
})
