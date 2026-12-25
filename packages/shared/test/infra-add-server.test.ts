import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { AddServerBootstrap, AddServerKeyInput, AddServerStart, BOOTSTRAP_FINISH_SCRIPT, BOOTSTRAP_MADE_FILE, BOOTSTRAP_SCRIPT, BOOTSTRAP_STATE_DIR, BOOTSTRAP_UNDO_SCRIPT, BootstrapDecision, ReportSshJobInput, SealedValue, SshJobKind, bootstrapAad, bootstrapSnippet, posixQuote, sealAad } from '../src/index.js'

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
    expect(ReportSshJobInput.parse({ jobId: uuid, kind: 'bootstrap', ok: false, outcome: 'sealed_mismatch', created: false })).toMatchObject({ created: false })
    // Re-check of #233, N-B: never yoda-ops itself as the login.
    expect(() => AddServerBootstrap.parse({ bootstrapId: uuid, loginUser: 'yoda-ops', sudoMode: 'full', seals: [{ fingerprint: 'SHA256:abcdefghij', blob: 'x' }] })).toThrow(/login_is_ops/)
    expect(ReportSshJobInput.parse({ jobId: uuid, kind: 'bootstrap', ok: false, outcome: 'login_is_ops' })).toMatchObject({ outcome: 'login_is_ops' })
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
    // Re-check of #233, N-A: an existing account is refused unless the root-owned record says this script made it,
    // before anything is changed; no attempt to clean it.
    expect(BOOTSTRAP_MADE_FILE).toBe(`${BOOTSTRAP_STATE_DIR}/account.made`)
    const exists = BOOTSTRAP_SCRIPT.indexOf('made_here || early exists')
    expect(exists).toBeGreaterThan(0)
    expect(exists).toBeLessThan(BOOTSTRAP_SCRIPT.indexOf('mkdir -m 700 "$S"'))
    expect(BOOTSTRAP_SCRIPT.indexOf('early self')).toBeLessThan(exists)
    expect(BOOTSTRAP_SCRIPT).not.toMatch(/reset|end_schedules|set_shell/)
    expect(BOOTSTRAP_UNDO_SCRIPT).toContain('@@fail nostate@@')
  })
})

describe('Add server 1.120.0: addresses a runner is never sent to (security review of #280, N1)', () => {
  it('1.121.1: refuses the NAT64 forms of loopback and link-local, and keeps NAT64 forms of other addresses', async () => {
    const { refusedServerAddress, refusedIp } = await import('../src/index.js')
    for (const a of ['64:ff9b::7f00:1', '64:ff9b::127.0.0.1', '64:ff9b::a9fe:a9fe', '64:ff9b:0:0:0:0:7f00:1', '64:ff9b:1::7f00:1', '64:ff9b::']) expect(refusedServerAddress(a), a).toBe(true)
    expect(refusedIp('64:ff9b::7f00:35')).toBe(true)
    for (const a of ['64:ff9b::a00:5', '64:ff9b::808:808', '64:ff9c::7f00:1']) expect(refusedServerAddress(a), a).toBe(false)
  })

  it('refuses loopback, link-local and unspecified addresses, and keeps private ones', async () => {
    const { refusedServerAddress } = await import('../src/index.js')
    for (const a of ['127.0.0.1', '127.1.2.3', 'localhost', 'LOCALHOST', 'db.localhost', '0.0.0.0', '169.254.169.254', '::', '::1', '[::1]', 'fe80::1', 'FE80::abcd', '::ffff:127.0.0.1', '::ffff:169.254.1.1']) expect(refusedServerAddress(a), a).toBe(true)
    for (const a of ['10.20.1.9', '192.168.1.20', '172.16.0.4', '100.64.0.1', 'pacs-db.hospital.local', 'fd00::1', '2001:db8::1', '128.0.0.1']) expect(refusedServerAddress(a), a).toBe(false)
  })

  it('refuses every form a resolver reads as loopback or link-local, and this machine\'s names (re-check A9)', async () => {
    const { refusedServerAddress, refusedIp } = await import('../src/index.js')
    const forms = ['127.1', '2130706433', '0x7f000001', '0177.0.0.1', '017700000001', '0', '2852039166', '0xa9.0xfe.0xa9.0xfe', '169.16689662', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '::ffff:a9fe:a9fe', '::127.0.0.1', 'fe80::1%eth0', '0:0:0:0:0:0:0:1', '0000::0001']
    for (const a of forms) expect(refusedServerAddress(a), a).toBe(true)
    for (const a of ['ip6-localhost', 'ip6-loopback', 'localhost.localdomain', 'localhost6', 'localhost.', 'LocalHost.LocalDomain']) expect(refusedServerAddress(a), a).toBe(true)
    // A number is an IPv4 address to a resolver: 1234 is 0.0.4.210.
    expect(refusedServerAddress('1234')).toBe(true)
    for (const a of ['db-127.hospital.local', '127.example', '0x1.example', '10.1', '167772165', '0xa000005', '::ffff:10.0.0.1', '::ffff:a00:5', 'fe00::1', '2001:db8::127.0.0.1']) expect(refusedServerAddress(a), a).toBe(false)
    // What a resolver hands the runner.
    for (const a of ['127.0.0.53', '169.254.169.254', '::1', 'fe80::42', '::ffff:127.0.0.1', '0.0.0.0']) expect(refusedIp(a), a).toBe(true)
    for (const a of ['10.20.1.9', '2001:db8::1', 'db.hospital.local']) expect(refusedIp(a), a).toBe(false)
  })
})

describe('the key-only script and its short address (1.123.0)', () => {
  const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMbBjUMjKOkNf4zz1FBr3vvGaOT82AMxoAFK1x/ML6gQ'
  const values = { mode: 'full', fromAddresses: ['10.20.0.15', 'fd00::15', '10.21.0.0/24'], publicKey: `${KEY} yoda-ops@secret-site` } as const
  const TOKEN = 'Ab-_'.repeat(8)

  it('is the fixed script with its values quoted, in one function called on the last line', async () => {
    const { opsScript, opsCommands } = await import('../src/index.js')
    const s = opsScript(values)
    expect(s).toContain(BOOTSTRAP_SCRIPT.trimEnd())
    expect(s).toContain(`\nset -- 'full' '10.20.0.15,fd00::15,10.21.0.0/24' '${KEY} yoda-ops'\n`)
    expect(s).not.toContain('secret-site')
    expect(s).not.toContain('YODA_OPS')
    expect(s.split('\n').filter((l) => l && !l.startsWith('#'))[0]).toBe('yoda_ops_setup() {')
    expect(s.endsWith('\n}\n{ yoda_ops_setup; }\n')).toBe(true)
    const c = opsCommands({ ...values, address: '10.20.1.9', port: 22, user: null })
    for (const long of [c.onServer, c.fromComputer]) expect(long).toContain(`\n${s}YODA_OPS\n`)
  })

  it('refuses a value that is not wholly what it should be', async () => {
    const { opsScript } = await import('../src/index.js')
    const bad: Record<string, unknown>[] = [
      { mode: "full'; id; '" },
      { fromAddresses: [] },
      { fromAddresses: ["10.0.0.1'; id #"] },
      { fromAddresses: ['10.0.0.1,0.0.0.0/0'] },
      { fromAddresses: ['*'] },
      { fromAddresses: ['10.0.0.1\nid'] },
      { publicKey: "ssh-ed25519 AAAA'; id #" },
      { publicKey: KEY.replace('ssh-ed25519', 'ssh-rsa') },
      { publicKey: '' },
    ]
    for (const b of bad) expect(() => opsScript({ ...values, ...b } as never), JSON.stringify(b)).toThrow()
    // What follows the key (a comment, another line) never gets in.
    expect(opsScript({ ...values, publicKey: `${KEY} $(id)\nssh-ed25519 AAAA other` })).toBe(opsScript(values))
  })

  it('cut off at any point it runs nothing (a download that stopped half way)', async () => {
    const { opsScript } = await import('../src/index.js')
    // The function's first act says that it ran, and stops: the real body never runs here.
    const s = opsScript(values).replace("\nset -- 'full'", "\necho RAN; exit 0\nset -- 'full'")
    const run = (text: string) => spawnSync('sh', { input: text, encoding: 'utf8' }).stdout
    expect(run(s)).toBe('RAN\n')
    const last = s.trimEnd().length
    const cuts = [...Array(120).keys()].map((i) => last - 1 - i)
    for (let i = 0; i < last - 120; i += 61) cuts.push(i)
    for (const n of cuts) expect(run(s.slice(0, n)), `cut at ${n}`).toBe('')
  }, 60_000)

  it('the address is under the public URL, https and plain characters only', async () => {
    const { setupScriptBase, setupScriptUrl, setupScriptCommands } = await import('../src/index.js')
    expect(setupScriptUrl('https://yoda.example.org/', TOKEN)).toBe(`https://yoda.example.org/api/s/${TOKEN}`)
    expect(setupScriptUrl('https://10.0.0.5:8443/yoda', TOKEN)).toBe(`https://10.0.0.5:8443/yoda/api/s/${TOKEN}`)
    for (const u of ['http://yoda.example.org', 'https://u:p@yoda.example.org', 'https://yoda.example.org/?a=1', 'https://yoda.example.org/;id', 'https://yoda.example.org/#x', 'https://[fd00::1]', 'javascript:alert(1)', '']) expect(setupScriptUrl(u, TOKEN), u).toBeNull()
    expect(setupScriptUrl('https://yoda.example.org', 'x; id')).toBeNull()
    // 1.124.1: the page asks the same question before a command exists.
    expect(setupScriptBase('https://yoda.example.org/')).toBe('https://yoda.example.org')
    expect(setupScriptBase('http://yoda.example.org')).toBeNull()
    const url = setupScriptUrl('https://yoda.example.org', TOKEN)!
    expect(setupScriptCommands(url)).toEqual({ curl: `curl -fsS ${url} | sudo sh`, wget: `wget --max-redirect=0 -qO- ${url} | sudo sh`, read: `curl -fsS ${url} -o ~/yoda-setup.sh && less ~/yoda-setup.sh`, run: 'sudo sh ~/yoda-setup.sh' })
    expect(setupScriptCommands(url, true).curl).toBe(`curl -fsS ${url} | sh`)
  })
})
