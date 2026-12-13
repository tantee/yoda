import { describe, expect, it } from 'vitest'
import { classifyGiveBack, giveBackBackoffMinutes, giveBackBlockedThai, giveBackThai, redactGiveBack } from '../src/index.js'

describe('give-back causes (1.81.0)', () => {
  it('classifies a runner error', () => {
    expect(classifyGiveBack("fatal: unable to access 'https://gitlab.example.org/a.git/': The requested URL returned error: 500")).toBe('upstream_http_5xx')
    expect(classifyGiveBack('error: RPC failed; HTTP 502 curl 22')).toBe('upstream_http_5xx')
    expect(classifyGiveBack("git fetch origin: fatal: unable to access 'https://h/': Could not resolve host: h")).toBe('git_fetch')
    expect(classifyGiveBack('fatal: Authentication failed for https://h/a.git')).toBe('git_auth')
    expect(classifyGiveBack('git@h: Permission denied (publickey).')).toBe('git_auth')
    expect(classifyGiveBack("cannot create /w/run: ENOSPC: no space left on device")).toBe('disk')
    expect(classifyGiveBack('claude could not be started: is it installed?')).toBe('agent_missing')
    expect(classifyGiveBack('the agent printed no JSON result')).toBe('other')
  })

  it('redacts secrets and hosts, one line, at most 300 characters', () => {
    const out = redactGiveBack("git fetch origin: fatal: unable to access 'https://oauth2:glpat-abcdefghijk@gitlab.example.org:8443/lab/app.git/':\n The requested URL returned error: 500")
    expect(out).not.toMatch(/glpat|abcdefghijk|gitlab\.example\.org|oauth2/)
    expect(out).toContain('https://[host]:8443/lab/app.git')
    expect(out).toContain('error: 500')
    expect(out).not.toContain('\n')
    expect(redactGiveBack('ssh: git@git.hospital.ac.th: Permission denied')).not.toContain('hospital')
    expect(redactGiveBack('x'.repeat(1000))).toHaveLength(300)
    expect(redactGiveBack('  ')).toBe('runner error')
  })

  it('backs off 1, 2, 5, 10, then 15 minutes', () => {
    expect([1, 2, 3, 4, 5, 6, 50].map(giveBackBackoffMinutes)).toEqual([1, 2, 5, 10, 15, 15, 15])
  })

  it('says it in Thai', () => {
    expect(giveBackThai({ category: 'upstream_http_5xx', message: 'git fetch origin: … returned error: 500' })).toBe('GitLab ตอบ 500 ตอน git fetch')
    expect(giveBackThai({ category: 'git_auth', message: 'Authentication failed' }, 'GitHub')).toBe('GitHub ไม่ยอมรับสิทธิ์ของรันเนอร์')
    expect(giveBackBlockedThai('upstream_http_5xx')).toBe('รอบพัฒนาไม่เริ่ม เพราะ GitLab ใช้ไม่ได้')
  })
})
