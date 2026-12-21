import { describe, expect, it } from 'vitest'
import { AddServerBootstrap, AddServerKeyInput, AddServerStart, BOOTSTRAP_FINISH_SCRIPT, BOOTSTRAP_SCRIPT, BOOTSTRAP_STATE_DIR, BOOTSTRAP_UNDO_SCRIPT, BootstrapDecision, ReportSshJobInput, SealedValue, SshJobKind, bootstrapAad, bootstrapSnippet, posixQuote, sealAad } from '../src/index.js'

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

  it('review of #233: its own AAD domain, the sealed decision, an explicit replace', () => {
    // M1: a bootstrap AAD never equals a credential AAD, whatever the ids.
    expect(bootstrapAad(uuid, 'password', 'SHA256:r')).toBe('ys1|bootstrap|' + uuid + '|password|SHA256:r')
    expect(bootstrapAad(uuid, 'password', 'SHA256:r')).not.toBe(sealAad(uuid, 'password', 'SHA256:r', 1))
    expect(bootstrapAad(uuid, 'sudo', 'SHA256:r')).not.toBe(bootstrapAad(uuid, 'password', 'SHA256:r'))
    // M2: what the person chose goes inside the seal.
    const decision = { sudoMode: 'none', siteKey: 'SHA256:abcdefghijkl', from: ['10.20.0.15'] }
    expect(BootstrapDecision.parse(decision)).toEqual(decision)
    expect(() => BootstrapDecision.parse({ ...decision, sudoMode: 'nopasswd' })).toThrow()
    expect(() => BootstrapDecision.parse({ ...decision, from: [] })).toThrow()
    expect(SealedValue.parse({ kind: 'password', password: 'x', targets: [], expiresAt: '2026-12-21T10:00:00Z', bootstrap: decision })).toMatchObject({ bootstrap: decision })
    // M4: replacing a host's credential is never the default.
    expect(AddServerBootstrap.parse({ bootstrapId: uuid, loginUser: 'ubuntu', sudoMode: 'full', seals: [{ fingerprint: 'SHA256:abcdefghij', blob: 'x' }] }).replace).toBe(false)
    expect(AddServerKeyInput.parse({ sudoMode: 'none' }).replace).toBe(false)
    expect(ReportSshJobInput.parse({ jobId: uuid, kind: 'bootstrap', ok: false, outcome: 'sealed_mismatch', reset: true })).toMatchObject({ reset: true })
  })

  it('review of #233, M3/L2: the script keeps its state where only root reaches, and works in the home as the account', () => {
    expect(BOOTSTRAP_STATE_DIR).toBe('/var/lib/yoda-ops-setup')
    for (const s of [BOOTSTRAP_SCRIPT, BOOTSTRAP_UNDO_SCRIPT]) {
      expect(s).toContain(`B=${BOOTSTRAP_STATE_DIR}`)
      // One record per run (re-review R8), and messages sudo prints in English (R7).
      expect(s).toContain('S=$B/$run')
      expect(s).toContain('LC_ALL=C')
      // No root chown, no root write into the account's home.
      expect(s).not.toMatch(/chown/)
      expect(s).not.toMatch(/>>?\s*"?\$h/)
    }
    expect(BOOTSTRAP_SCRIPT).toContain('early uid_zero')
    expect(BOOTSTRAP_SCRIPT).toContain('fail ssh_link')
    expect(BOOTSTRAP_SCRIPT).toContain('fail sudo_elsewhere')
    expect(BOOTSTRAP_FINISH_SCRIPT).toContain(`rm -rf ${BOOTSTRAP_STATE_DIR}/"$run"`)
    // Re-review R1: an existing account's processes and schedules end before sudo is granted.
    const reset = BOOTSTRAP_SCRIPT.indexOf('kill_user || fail busy')
    expect(reset).toBeGreaterThan(0)
    expect(BOOTSTRAP_SCRIPT.indexOf('end_schedules || fail schedules')).toBeLessThan(reset)
    expect(reset).toBeLessThan(BOOTSTRAP_SCRIPT.indexOf('NOPASSWD: ALL'))
    expect(BOOTSTRAP_UNDO_SCRIPT).toContain('@@fail nostate@@')
  })
})
