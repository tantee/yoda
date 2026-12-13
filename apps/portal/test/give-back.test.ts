import { describe, expect, it } from 'vitest'
import { giveBackLine } from '../app/utils/give-back'

const t = (key: string, args?: Record<string, unknown>) => (args ? `${key}(${Object.entries(args).map(([k, v]) => `${k}=${v}`).join(',')})` : key)

describe('the timeline give-back line (1.81.0)', () => {
  it('the cause in Thai, with how many times in a row', () => {
    const g = { category: 'upstream_http_5xx', message: 'git fetch origin: … returned error: 500', count: 4, host: 'GitLab' }
    expect(giveBackLine(g, t, 'th')).toBe('GitLab ตอบ 500 ตอน git fetch · runners.run.giveBackTimes(n=4)')
    expect(giveBackLine({ ...g, count: 1, host: 'GitHub' }, t, 'en')).toBe('GitHub answered 500 on git fetch')
  })
  it('none without a give-back', () => {
    expect(giveBackLine(undefined, t, 'th')).toBeNull()
    expect(giveBackLine({ note: 'x' }, t, 'th')).toBeNull()
  })
})
