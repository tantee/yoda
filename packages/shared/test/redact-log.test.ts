import { describe, expect, it } from 'vitest'
import { redactLog, redactSecrets } from '../src/run-session.js'

describe('redactLog (Yoda Tester logs)', () => {
  it('masks every query and fragment value, whatever its name, and keeps the names', () => {
    const out = redactLog('GET https://app.example.org/cb?code=abc123&state=xyz&ticket=ST-1&sid=s9#access_token=tok&x=1 200')
    expect(out).toBe('GET https://app.example.org/cb?code=[redacted]&state=[redacted]&ticket=[redacted]&sid=[redacted]#access_token=[redacted]&x=[redacted] 200')
  })

  it('masks path parameters and session ids', () => {
    expect(redactLog('https://app.example.org/opd;jsessionid=ABCDEF0123?visit=12')).toBe('https://app.example.org/opd;jsessionid=[redacted]?visit=[redacted]')
    expect(redactLog('session JSESSIONID=ABCDEF0123 lost')).toBe('session JSESSIONID=[redacted] lost')
    expect(redactLog('{"sessionId": "u-123"}')).toBe('{"sessionId": "[redacted]"}')
  })

  it('masks every cookie in a Cookie or Set-Cookie header, not only the first', () => {
    const out = redactLog('Cookie: a=1; theme=dark; JSESSIONID=XYZ\nSet-Cookie: sid=abc; Path=/; HttpOnly')
    expect(out).toContain('Cookie: a=[redacted]; theme=[redacted]; JSESSIONID=[redacted]')
    expect(out).toContain('Set-Cookie: sid=[redacted]; Path=[redacted]; HttpOnly')
    expect(out).not.toMatch(/dark|XYZ|abc/)
  })

  it('still masks what redactSecrets masks (tokens, Thai ID and HN numbers)', () => {
    const key = ['sk', 'ant', 'api03', 'SECRETSECRETSECRETSECRET'].join('-')
    const out = redactLog(`Bearer ${key} patient 1-2345-67890-12-3 HN 123456`)
    expect(out).not.toContain('SECRETSECRET')
    expect(out).toContain('[id redacted]')
    expect(out).toContain('HN [redacted]')
  })

  it('redactSecrets keeps names already masked by the log rules', () => {
    expect(redactSecrets('Cookie: a=[redacted]; b=[redacted]')).toBe('Cookie: a=[redacted]; b=[redacted]')
    expect(redactSecrets('password=hunter2')).toBe('password=[redacted]')
  })
})
