import { describe, expect, it } from 'vitest'
import {
  ImageRef,
  OpsWindowInput,
  ServerPlanInput,
  bangkokClock,
  configLoadsCode,
  configPathProblem,
  dataImage,
  dcm4cheeAddStorage,
  dcm4cheeKeepsStorages,
  dumpEngineOf,
  hostNeedsWindow,
  hostWindows,
  mountOptionProblem,
  mountTargetProblem,
  nextOpening,
  opsRunnerVersionFor,
  patientDataCommandProblem,
  planProblems,
  secretLine,
  sshdConfigProblems,
  ufwCommand,
  ufwRuleProblems,
  windowCloses,
  windowsOpen,
  type ResolvedPlan,
} from '../src/index.js'

/** Phase 3 of server operations: maintenance windows and the new catalogue rules (no database, no host). */

const W = (days: number[], start: string, end: string, extra: { environment?: string | null; tag?: string | null } = {}) => ({ environment: 'prod', tag: null, days, start, end, ...extra })
/** A Bangkok wall-clock time as a Date (UTC+7, no DST). */
const bkk = (iso: string) => new Date(`${iso}+07:00`)

describe('maintenance windows (§8.3)', () => {
  it('reads the Bangkok clock and checks every host at once', () => {
    // 2026-12-20 is a Sunday (ISO day 7).
    expect(bangkokClock(bkk('2026-12-20T06:30:00'))).toEqual({ day: 7, minute: 390 })
    const sunday = [W([7], '06:00', '09:00')]
    const nightly = [W([1, 2, 3, 4, 5, 6, 7], '22:00', '23:59')]
    expect(windowsOpen([sunday], bkk('2026-12-20T06:30:00'))).toBe(true)
    expect(windowsOpen([sunday], bkk('2026-12-20T09:00:00'))).toBe(false)
    expect(windowsOpen([sunday, nightly], bkk('2026-12-20T06:30:00'))).toBe(false)
    expect(windowsOpen([[]], bkk('2026-12-20T06:30:00'))).toBe(false)
  })

  it('finds the next opening and when an open window closes', () => {
    const sunday = [W([7], '06:00', '09:00')]
    expect(nextOpening([sunday], bkk('2026-12-17T10:00:00'))).toEqual(bkk('2026-12-20T06:00:00'))
    const inside = bkk('2026-12-20T07:15:30')
    expect(nextOpening([sunday], inside)).toEqual(inside)
    expect(windowCloses([sunday], inside)).toEqual(bkk('2026-12-20T09:00:00'))
    expect(nextOpening([[]], inside)).toBeNull()
    // Two hosts whose windows never meet: no opening.
    expect(nextOpening([sunday, [W([1], '06:00', '09:00')]], inside, 14)).toBeNull()
  })

  it('a group window replaces the environment window; prod and shared always need one', () => {
    const ws = [W([1, 2, 3, 4, 5], '20:00', '23:00'), W([7], '06:00', '09:00', { environment: null, tag: 'group:pacs' })]
    expect(hostWindows({ environment: 'prod', shared: false, tags: ['group:pacs'] }, ws)).toEqual([ws[1]])
    expect(hostWindows({ environment: 'prod', shared: false, tags: [] }, ws)).toEqual([ws[0]])
    expect(hostNeedsWindow({ environment: 'prod', shared: false, tags: [] }, [])).toBe(true)
    expect(hostNeedsWindow({ environment: 'test', shared: true, tags: [] }, [])).toBe(true)
    expect(hostNeedsWindow({ environment: 'test', shared: false, tags: [] }, ws)).toBe(false)
    expect(hostNeedsWindow({ environment: 'test', shared: false, tags: ['group:pacs'] }, ws)).toBe(true)
  })

  it('refuses a window across midnight or with both scopes', () => {
    expect(OpsWindowInput.safeParse({ environment: 'prod', days: [1], start: '22:00', end: '02:00' }).success).toBe(false)
    expect(OpsWindowInput.safeParse({ environment: 'prod', tag: 'group:pacs', days: [1], start: '01:00', end: '02:00' }).success).toBe(false)
    expect(OpsWindowInput.safeParse({ tag: 'group:pacs', days: [7], start: '06:00', end: '09:00' }).success).toBe(true)
  })
})

describe('phase 3 catalogue', () => {
  it('compose: pinned images only, data images and their dump engine', () => {
    expect(ImageRef.safeParse('registry.local/app:1.1').success).toBe(true)
    expect(ImageRef.safeParse('postgres:16.1@sha256:' + 'a'.repeat(64)).success).toBe(true)
    expect(ImageRef.safeParse('nginx:latest').success).toBe(false)
    expect(ImageRef.safeParse('nginx').success).toBe(false)
    expect(dataImage('postgres:16.1')).toBe(true)
    expect(dataImage('bitnami/postgresql:16')).toBe(true)
    expect(dataImage('registry.local/app:1.0')).toBe(false)
    expect(dumpEngineOf('bitnami/mariadb:11')).toBe('mariadb')
    expect(dumpEngineOf('osixia/openldap:1.5.0')).toBe('openldap')
  })

  it('storage: mount points, options and folders', () => {
    expect(mountTargetProblem('/mnt/pacs')).toBeNull()
    expect(mountTargetProblem('/var/lib/docker')).not.toBeNull()
    expect(mountTargetProblem('/mnt/../etc')).not.toBeNull()
    expect(mountOptionProblem('rw')).toBeNull()
    expect(mountOptionProblem('exec,suid')).not.toBeNull()
  })

  it('sshd: hardening settings only (digits in names too), nothing that runs or trusts', () => {
    expect(sshdConfigProblems('PasswordAuthentication no\nX11Forwarding no\n# comment\nMaxAuthTries 3')).toEqual([])
    expect(sshdConfigProblems('AuthorizedKeysCommand /bin/x')).toHaveLength(1)
    expect(sshdConfigProblems('ForceCommand /bin/sh')).toHaveLength(1)
    expect(sshdConfigProblems('Include /tmp/x')).toHaveLength(1)
    expect(sshdConfigProblems('AllowUsers "$(id)"')).toHaveLength(1)
  })

  it('firewall: never closes the SSH port; rules render as fixed ufw commands', () => {
    expect(ufwRuleProblems([{ action: 'deny', port: 22, proto: 'tcp', delete: false }], 22)).toHaveLength(1)
    expect(ufwRuleProblems([{ action: 'allow', port: 22, proto: 'tcp', delete: true }], 22)).toHaveLength(1)
    expect(ufwRuleProblems([{ action: 'deny', port: '20:30', proto: 'tcp', delete: false }], 22)).toHaveLength(1)
    expect(ufwRuleProblems([{ action: 'allow', port: 443, proto: 'tcp', delete: false }], 22)).toEqual([])
    expect(ufwCommand({ action: 'limit', port: 443, proto: 'tcp', from: '10.0.0.0/8', delete: false })).toBe('ufw limit proto tcp from 10.0.0.0/8 to any port 443')
  })

  it('patient data (O15): commands that read, move or delete imaging data are refused', () => {
    for (const c of ['findscu -c DCM4CHEE@pacs:11112', 'curl http://127.0.0.1:8080/dcm4chee-arc/aets/DCM4CHEE/rs/studies', 'ls /srv/pacs/storage/fs1', 'rm -rf /opt/archive/2024', 'du -sh /data/dicom', 'docker exec db psql -U pacs -c "select family_name, given_name from person_name"', 'psql -c "select * from study"', 'psql -c "select * from patient_id"', 'ls /mnt/pacs/2026'])
      expect(patientDataCommandProblem(c), c).not.toBeNull()
    expect(patientDataCommandProblem('df -h')).toBeNull()
    expect(patientDataCommandProblem('systemctl status docker')).toBeNull()
  })

  it('dcm4chee: a new storage copies an existing one and never removes any', () => {
    const dev = { dcmDevice: { dcmArchiveDevice: { dcmStorage: [{ dcmStorageID: 'fs1', dcmURI: 'file:///storage/fs1/', dcmDigestAlgorithm: 'MD5' }] } }, dicomNetworkAE: [{ dicomAETitle: 'DCM4CHEE', dcmNetworkAE: { dcmArchiveNetworkAE: { dcmObjectStorageID: ['fs1'] } } }] }
    const add = dcm4cheeAddStorage(dev, { storageId: 'fs2', path: '/archive2', aeTitle: 'DCM4CHEE', writeStorage: false })
    expect(add.ok).toBe(true)
    if (add.ok) expect(dcm4cheeKeepsStorages(dev, add.device)).toBe(true)
    expect(dcm4cheeAddStorage(dev, { storageId: 'fs1', path: '/archive2', aeTitle: 'DCM4CHEE', writeStorage: false })).toMatchObject({ ok: false })
    expect(dcm4cheeKeepsStorages(dev, { dcmDevice: { dcmArchiveDevice: { dcmStorage: [] } } })).toBe(false)
  })

  it('plan rules: duplicate markers and mount targets, SMB needs a credentials file', () => {
    const base = { goal: 'g', goalTh: 'g', targets: ['00000000-0000-4000-8000-000000000001'], pauseBetween: 'none', verify: [], expectedDowntime: { perHost: '', total: '' }, notes: '', unsure: false }
    const s = (id: string, kind: string, params: Record<string, unknown>) => ({ id, kind, params, title: id, titleTh: id, why: '' })
    const plan = ServerPlanInput.parse({
      ...base,
      steps: [
        s('a', 'ssh.config', { marker: 'hardening', block: 'X11Forwarding no' }),
        s('b', 'ssh.config', { marker: 'hardening', block: 'MaxAuthTries 3' }),
        s('c', 'storage.mount', { source: '//nas/pacs', target: '/mnt/pacs', fstype: 'cifs', options: ['rw'] }),
      ],
    })
    expect(planProblems(plan).map((p) => p.reason)).toEqual(expect.arrayContaining(['duplicate_marker', 'cifs_needs_credentials_file']))
  })

  it('phase 3 plans need a phase 3 runner; phase 2 plans do not', () => {
    const p = { steps: [{ kind: 'apt.update' }], verify: [] } as unknown as ResolvedPlan
    expect(opsRunnerVersionFor(p)).toBe('1.103.1')
    expect(opsRunnerVersionFor({ ...p, stopOn: { maxFailPercent: 10 } })).toBe('1.107.0')
    expect(opsRunnerVersionFor({ ...p, verify: [{ kind: 'dicom.echo' }] } as unknown as ResolvedPlan)).toBe('1.107.0')
  })
})

describe('masking stays linear on long lines', () => {
  it('a 300 KB line is checked in well under a second', () => {
    for (const line of ['x'.repeat(300_000), 'a.'.repeat(150_000), 'a-'.repeat(150_000)]) {
      const t = Date.now()
      secretLine(line)
      expect(Date.now() - t).toBeLessThan(1000)
    }
    expect(secretLine(`${'x'.repeat(100)} postgres://u:pw@h/db`)).toBe(true)
    expect(secretLine('DB_PASS=abc')).toBe(true)
    expect(secretLine('listen 443 ssl;')).toBe(false)
  })
})

describe('config that runs code, and files plans never write (review of #214, B1 and M1)', () => {
  it('OpenResty and other code-loading directives are seen', () => {
    for (const c of ['init_by_lua_block { os.execute("x") }', '  content_by_lua_file /x.lua;', 'access_by_lua_block {}', 'set_by_lua_block $a {}', 'ssl_certificate_by_lua_file /x;', 'init_worker_by_lua_block {}', 'lua_package_path "/x";', 'js_import x.js;', 'perl_require x.pm;', 'load_module m.so;', 'LoadModule x m.so', 'ssl_engine pkcs11;', 'ssl-provider x', '    external-check'])
      expect(configLoadsCode(c), c).toBe(true)
    expect(configLoadsCode('server_tokens off;\nadd_header X-Frame-Options DENY;\nlimit_req_zone $binary_remote_addr zone=a:10m rate=5r/s;')).toBe(false)
    // Re-review N1: after another directive on the same line, or a quoted name, as nginx reads them.
    expect(configLoadsCode('server_tokens off; init_by_lua_block { os.execute("x") }', '/etc/nginx/conf.d/a.conf')).toBe(true)
    expect(configLoadsCode('"init_by_lua_block" { os.execute("x") }', '/etc/nginx/conf.d/a.conf')).toBe(true)
    expect(configLoadsCode('add_header X-Lua "init_by_lua_block";', '/etc/nginx/conf.d/a.conf')).toBe(false)
  })

  it('Apache envvars (shell) and magic are never written', () => {
    expect(configPathProblem('/etc/apache2/envvars')).toMatch(/not config/)
    expect(configPathProblem('/etc/apache2/magic')).toMatch(/not config/)
    expect(configPathProblem('/etc/apache2/conf-available/security.conf')).toBeNull()
    const s = (id: string, kind: string, params: Record<string, unknown>) => ({ id, kind, params, title: id, titleTh: id, why: '' })
    const p = ServerPlanInput.parse({ goal: 'g', goalTh: 'g', targets: ['00000000-0000-4000-8000-000000000001'], pauseBetween: 'none', verify: [], expectedDowntime: { perHost: '', total: '' }, notes: '', unsure: false, steps: [s('e', 'file.edit', { path: '/etc/apache2/envvars', marker: 'x', block: 'touch /root/x', state: 'present' }), s('t', 'config.test', { tool: 'apache' })] })
    expect(JSON.stringify(planProblems(p))).toMatch(/envvars/)
  })
})
