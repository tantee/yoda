import { describe, expect, it } from 'vitest'
import type { Task, WorkItemStep } from '@yoda/shared'
import { stepNeighbours, pickedStep, reviewSteps } from '../app/utils/stepReview'
import { PROJECT_PALETTE, projectColor, projectInitials } from '../app/utils/projectMark'

const step = (key: string, status: WorkItemStep['status']): WorkItemStep => ({ key, name: { th: key, en: key }, status })
const task = (id: string, stepKey: string, templateTaskKey: string, attempt = 1, createdAt = '2026-12-01T00:00:00Z'): Task =>
  ({ id, stepKey, templateTaskKey, attempt, createdAt }) as Task

describe('reviewSteps (1.102.0)', () => {
  const steps = [step('intake', 'done'), step('design', 'done'), step('dev', 'current'), step('qc', 'pending'), step('deploy', 'pending')]
  const tasks = [
    task('i1', 'intake', 'accept', 1),
    task('d1', 'design', 'draft', 1, '2026-12-02T00:00:00Z'),
    task('d2', 'design', 'review', 1, '2026-12-03T00:00:00Z'),
    task('d3', 'design', 'draft', 2, '2026-12-04T00:00:00Z'),
    task('d4', 'design', 'draft', 3, '2026-12-05T00:00:00Z'),
    task('v1', 'dev', 'implement', 1),
    // A later step that ran in an earlier round (the item was sent back since): it can still be read.
    task('q1', 'qc', 'verify', 1),
  ]
  const list = reviewSteps(steps, tasks)

  it('numbers steps, keeps the latest attempt of each task and the earlier ones apart, newest first', () => {
    expect(list.map(s => s.n)).toEqual([1, 2, 3, 4, 5])
    const design = list[1]!
    expect(design.tasks.map(t => t.id)).toEqual(['d2', 'd4'])
    expect(design.earlier.map(t => t.id)).toEqual(['d3', 'd1'])
  })
  it('done, current, and steps holding tasks can be read; an untouched step cannot', () => {
    expect(list.map(s => s.reviewable)).toEqual([true, true, true, true, false])
  })
  it('previous / next skip steps with nothing to read and stop at the ends', () => {
    expect(stepNeighbours(list, 'intake')).toMatchObject({ prev: null, next: { key: 'design' } })
    expect(stepNeighbours(list, 'qc')).toMatchObject({ prev: { key: 'dev' }, next: null })
    expect(stepNeighbours(list, 'nope')).toEqual({ prev: null, next: null })
  })
  it('the ?step= query opens only a step that can be read', () => {
    expect(pickedStep(list, 'design')).toBe('design')
    expect(pickedStep(list, ['intake'])).toBe('intake')
    expect(pickedStep(list, 'deploy')).toBeNull()
    expect(pickedStep(list, 'nope')).toBeNull()
    expect(pickedStep(list, undefined)).toBeNull()
  })
})

describe('project mark (1.102.0)', () => {
  it('a project keeps one colour from the palette', () => {
    const id = '7c6b1f0e-1d6a-4a3e-9c1f-0a2b3c4d5e6f'
    expect(projectColor(id)).toBe(projectColor(id))
    expect(PROJECT_PALETTE).toContain(projectColor(id))
    const spread = new Set(Array.from({ length: 40 }, (_, i) => projectColor(`project-${i}`)))
    expect(spread.size).toBeGreaterThan(4)
  })
  it('initials: first letters of two words, two letters of one word, one Thai consonant', () => {
    expect(projectInitials('T-HIS')).toBe('TH')
    expect(projectInitials('Data Warehouse')).toBe('DW')
    expect(projectInitials('lab')).toBe('LA')
    expect(projectInitials('ระบบนัด')).toBe('น')
    expect(projectInitials('ระบบ')).toBe('ร')
    expect(projectInitials('โครงการเวชระเบียน')).toBe('ว')
    expect(projectInitials('เวชระเบียน')).toBe('ว')
    expect(projectInitials('  ')).toBe('?')
  })
})

describe('security review fixes (1.102.0)', () => {
  it('L2: a 403 or 404 means access is gone; network and server errors keep the last view', async () => {
    const { lostAccess } = await import('../app/utils/stateView')
    expect(lostAccess({ statusCode: 403 })).toBe(true)
    expect(lostAccess({ response: { status: 404 } })).toBe(true)
    expect(lostAccess({ statusCode: 500 })).toBe(false)
    expect(lostAccess(new TypeError('fetch failed'))).toBe(false)
    expect(lostAccess(null)).toBe(false)
  })
  it('L2: the task page drops the task and the work item (so the step review) when access is gone', async () => {
    const { readFileSync } = await import('node:fs')
    const page = readFileSync(new URL('../app/pages/todo/[id].vue', import.meta.url), 'utf8')
    expect(page).toContain('if (w || !workItem.value || lostAccess(wFail)) workItem.value = w')
    expect(page).toMatch(/if \(lostAccess\(e\)\) \{\s*task\.value = null\s*workItem\.value = null/)
    expect(page).toContain('<TaskStepReview v-if="staff && workItem"')
  })
  it('L1: the step review passes who is viewing to every result, never a literal', async () => {
    const { readFileSync } = await import('node:fs')
    const review = readFileSync(new URL('../app/components/task/StepReview.vue', import.meta.url), 'utf8')
    expect(review.match(/<TaskResultBody [^>]*:staff="staff"/g)).toHaveLength(2)
    expect(review).not.toMatch(/<TaskResultBody [^>]*\sstaff[\s/>]/)
    const page = readFileSync(new URL('../app/pages/todo/[id].vue', import.meta.url), 'utf8')
    expect(page).toMatch(/<TaskStepReview [^>]*:staff="staff"/)
  })
})
