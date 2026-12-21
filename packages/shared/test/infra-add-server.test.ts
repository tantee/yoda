import { describe, expect, it } from 'vitest'
import { AddServerBootstrap, AddServerStart, BOOTSTRAP_SCRIPT, ReportSshJobInput, SealedValue, SshJobKind, bootstrapSnippet, posixQuote } from '../src/index.js'

const uuid = '00000000-0000-4000-8000-000000000001'

describe('Add server (1.115.0)', () => {
  it('takes an address, port and project; port 22 by default; no password field anywhere', () => {
    const s = AddServerStart.parse({ siteId: uuid, address: '10.20.1.9', projectId: uuid, environment: 'prod' })
    expect(s).toMatchObject({ port: 22, criticality: 'normal', holdsPatientData: false })
    expect(() => AddServerStart.parse({ siteId: uuid, address: '-oProxyCommand=x', projectId: uuid, environment: 'prod' })).toThrow()
    // The bootstrap carries seals only; a plain password field is not part of it.
    const b = AddServerBootstrap.parse({ bootstrapId: uuid, loginUser: 'ubuntu', sudoMode: 'full', seals: [{ fingerprint: 'SHA256:abcdefghij', blob: 'x' }], password: 'nope' })
    expect(b).not.toHaveProperty('password')
    expect(() => AddServerBootstrap.parse({ bootstrapId: uuid, loginUser: 'ubuntu', sudoMode: 'root', seals: [] })).toThrow()
  })

  it('has the bootstrap job kind, an expiry inside a password seal, and a codes-only report', () => {
    expect(SshJobKind.options).toContain('bootstrap')
    expect(SealedValue.parse({ kind: 'password', password: 'x', targets: [], expiresAt: '2026-12-21T10:00:00Z' })).toMatchObject({ expiresAt: '2026-12-21T10:00:00Z' })
    expect(() => ReportSshJobInput.parse({ jobId: uuid, kind: 'bootstrap', ok: false, outcome: 'whatever' })).toThrow()
    expect(ReportSshJobInput.parse({ jobId: uuid, kind: 'bootstrap', ok: true, outcome: 'ok', created: true })).toMatchObject({ outcome: 'ok' })
  })

  it('quotes the snippet arguments for a POSIX shell and keeps the script fixed', () => {
    expect(posixQuote(`a'b`)).toBe(`'a'\\''b'`)
    const s = bootstrapSnippet({ mode: 'none', fromAddresses: ['10.20.0.15', '10.20.0.0/24'], publicKey: 'ssh-ed25519 AAAAC3Nz yoda-ops@dc-a\n' })
    expect(s).toContain(`sh -s -- 'none' '10.20.0.15,10.20.0.0/24' 'ssh-ed25519 AAAAC3Nz yoda-ops@dc-a' <<'YODA_OPS'`)
    expect(s).toContain(BOOTSTRAP_SCRIPT.trimEnd())
    expect(s.trimEnd().endsWith('YODA_OPS')).toBe(true)
    // The heredoc's end word never appears inside the script.
    expect(BOOTSTRAP_SCRIPT).not.toContain('YODA_OPS')
  })
})
