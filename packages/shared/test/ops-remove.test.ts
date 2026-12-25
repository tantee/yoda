import { describe, expect, it } from 'vitest'
import {
  LookSettingsInput,
  aloneChecks,
  asideFits,
  asidePath,
  commandTouchesSignInLogs,
  dryRunLogDigest,
  hasHidden,
  opsRunnerVersionFor,
  planProblems,
  programCallProblem,
  programText,
  programTouchesSignInLogs,
  removeFileProblem,
  removeFolderProblem,
  removePackageProblem,
  SEEN_LOG_NAMES,
  seenWarnings,
  signInLog,
  twoPeopleAlways,
  wayBack,
  withoutHidden,
  type OpsStep,
} from '../src/index.js'

/** The rules of a plan after a look (1.128.0): what may never be named, and who must approve. */
const A = '11111111-1111-4111-8111-111111111111'
const LOOK = { kind: 'look' as const, sessionId: A }
const step = (kind: string, params: object, id = 's1') => ({ id, kind, params, title: 't', titleTh: 't', why: '', rollback: 'manual' }) as unknown as OpsStep
const problems = (steps: OpsStep[], over: object = {}) => planProblems({ goal: 'g', goalTh: 'g', targets: [A], steps, verify: [], expectedDowntime: { perHost: '0', total: '0' }, notes: '', unsure: false, origin: LOOK, ...over } as never).map((p) => p.reason)
const call = (line: string) => {
  const [program, ...args] = line.split(' ')
  return programCallProblem({ program: program!, args })
}

describe('files, folders and packages by name', () => {
  it('leaves system folders, live data, keys and the journal alone', () => {
    for (const p of ['/etc/passwd', '/usr/bin/ls', '/var/lib/docker/x', '/var/lib/postgresql/17/main/PG_VERSION', '/srv/db/ibdata1', '/srv/pg/data/PG_VERSION', '/srv/vm/disk.qcow2', '/srv/pacs/1.dcm', '/home/a/.ssh/id', '/var/log/journal/a/system.journal', '/swapfile', '/var/spool/mail/a']) expect(removeFileProblem(p), p).not.toBeNull()
    for (const p of ['/var/log/nginx/access.log.4.gz', '/srv/app/old.tar.gz', '/var/lib/systemd/coredump/core.x.zst', '/home/a/big.iso']) expect(removeFileProblem(p), p).toBeNull()
  })
  it('takes a folder only two levels below a few places', () => {
    for (const p of ['/var/tmp/a/b', '/opt/app', '/srv/www', '/home/a/x/y', '/var/lib/x/y', '/opt', '/opt/app/.git', '/opt/app/.yoda-aside-12345678-s1/x']) expect(removeFolderProblem(p), p).not.toBeNull()
    for (const p of ['/opt/app/releases', '/srv/www/old/2024', '/var/cache/app/x']) expect(removeFolderProblem(p), p).toBeNull()
  })
  it('never takes a package that keeps the server reachable or accountable', () => {
    for (const p of ['openssh-server', 'sudo', 'systemd', 'linux-image-generic', 'auditd', 'libc6:amd64', 'netplan.io']) expect(removePackageProblem(p), p).not.toBeNull()
    for (const p of ['linux-image-6.8.0-31-generic', 'gimp']) expect(removePackageProblem(p), p).toBeNull()
  })
  it('refuses the same thing twice, also one inside the other', () => {
    expect(problems([step('remove.folder', { path: '/opt/app/old', now: true }), step('remove.files', { paths: ['/opt/app/old/a.txt'] }, 's2')])).toContain('item_twice')
    expect(problems([step('remove.files', { paths: ['/srv/a/b', '/srv/a/b'] })])).toContain('item_twice')
    expect(problems([step('remove.files', { paths: ['/srv/a/b'] }), step('remove.files', { paths: ['/srv/a/c'] }, 's2')])).toEqual([])
  })
  it('names a place beside the folder, and knows its own names', () => {
    const at = asidePath('/opt/app/releases', '0123456789abcdef', 's2')
    expect(at).toBe('/opt/app/.yoda-aside-01234567-s2/releases')
    expect(asideFits('/opt/app/releases', at)).toBe(true)
    for (const x of ['/opt/app/releases', '/opt/other/.yoda-aside-01234567-s2/releases', '/opt/app/.yoda-aside-01234567-s2/other', '/opt/app/.yoda-aside-01234567-s2/x/releases']) expect(asideFits('/opt/app/releases', x), x).toBe(false)
  })
})

describe('who may write these steps', () => {
  it('only a plan after a look, for one server, and never a shell line in it', () => {
    const files = step('remove.files', { paths: ['/srv/a/b'] })
    expect(problems([files], { origin: undefined })).toContain('only_after_a_look')
    expect(problems([files], { targets: [A, '22222222-2222-4222-8222-222222222222'] })).toContain('one_server_only')
    expect(problems([step('command', { command: 'uptime', asRoot: false })])).toContain('no_shell_after_a_look')
    const rest = { from: '/opt/app/x', at: '/opt/app/.yoda-aside-01234567-s2/x', hash: null, entries: 1 }
    expect(problems([step('aside.finish', { ...rest, action: 'restore' })], { origin: { kind: 'aside', asideId: A } })).toContain('item_not_allowed')
    expect(problems([step('aside.finish', { ...rest, action: 'delete' })], { origin: { kind: 'aside', asideId: A } })).toEqual([])
    const finish = step('aside.finish', { from: '/opt/app/x', at: '/opt/app/.yoda-aside-01234567-s2/x', hash: 'a'.repeat(64), entries: 1, action: 'delete' })
    expect(problems([finish])).toContain('only_by_yoda')
    expect(problems([finish], { origin: { kind: 'aside', asideId: A } })).toEqual([])
  })
  it('goes only to a runner that knows it', () => {
    expect(opsRunnerVersionFor({ steps: [step('service.restart', { unit: 'nginx.service' })], verify: [], origin: LOOK } as never)).toBe('1.128.0')
  })
})

describe('a program and its arguments', () => {
  it('refuses what runs other programs, removes, overwrites or decides at run time', () => {
    for (const c of ['rm -rf /srv/x', 'bash -c ls', 'env ls', 'find / -delete', 'python3.12 x.py', 'tee /srv/x', 'logrotate -f /etc/logrotate.conf', 'systemd-tmpfiles --clean', 'apt-get remove x', 'kill 1', 'docker system prune', 'docker run x', 'docker exec web ls', 'journalctl --vacuum-size=1M', 'journalctl --rotate', 'systemctl stop nginx', 'systemctl disable nginx', 'systemctl -H other restart x', 'cp /srv/a /srv/b', 'mv -f /srv/a /srv/b', 'touch /etc/x', 'gzip -r /srv/a', 'sysctl -p', 'nginx -s stop']) expect(call(c), c).not.toBeNull()
    for (const c of ['docker stop web', 'systemctl restart nginx.service', 'mv -n /srv/a /srv/b', 'gzip /srv/logs/a.txt', 'df -h']) expect(call(c), c).toBeNull()
  })
  it('takes only options it knows, whole, so no path hides behind a letter', () => {
    for (const c of ['cp -n -t/etc/cron.d /srv/app/job', 'mv -n -t/etc /srv/a', 'cp -nt /srv/x /srv/a', 'cp -n --target-directory=/etc /srv/a', 'cp -an /srv/a /srv/b', 'cp -n --parents /srv/a /srv/b', 'ln -s -t/etc/cron.d /srv/a', 'touch -r/etc/shadow /srv/a', 'gzip -S/etc/x /srv/a', 'zstd -o/etc/x /srv/a', 'chmod -s /etc/x', 'chmod --reference=/etc/shadow /srv/a', 'mkdir -m4755 /srv/a', 'xz -T/etc/x /srv/a']) expect(call(c), c).not.toBeNull()
    for (const c of ['cp -n -v -p /srv/a /srv/b', 'cp -npv /srv/a /srv/b', 'mv --no-clobber /srv/a /srv/b', 'mkdir -p /srv/a/b', 'mkdir --mode=0750 /srv/a/b', 'gzip -k -9 /srv/a', 'chmod -v 640 /srv/a', 'ln -s /srv/a /srv/b', 'touch -c /srv/a']) expect(call(c), c).toBeNull()
  })
  it('refuses more programs that lose data or cut the server off', () => {
    for (const c of ['postsuper -d ALL', 'dropdb ward', 'zfs destroy tank/x', 'zpool destroy tank', 'gpasswd -a name sudo', 'ip link set eth0 down', 'sysctl -qp /srv/x', 'sysctl -p/srv/x', 'systemctl start logrotate.service', 'systemctl start systemd-tmpfiles-clean.service', 'lvremove vg/x']) expect(call(c), c).not.toBeNull()
    for (const c of ['zfs set compression=on tank/x', 'sysctl -w vm.swappiness=10']) expect(call(c), c).toBeNull()
  })
  it('refuses characters a shell or an eye reads differently', () => {
    for (const a of ['*.log', '$(id)', '`id`', 'a;b', 'a|b', 'a>b', "a'b", 'a\u202eb', 'a\u200bb', '\u0430bc', '~/x', 'a\nb']) expect(programCallProblem({ program: 'df', args: [a] }), JSON.stringify(a)).not.toBeNull()
    expect(programText({ program: 'docker', args: ['stop', 'web 1'] })).toBe('docker stop "web 1"')
    expect(hasHidden('rm\u200b x')).toBe(true)
    expect(withoutHidden('a\u202eb')).toBe('ab')
    expect(problems([step('command', { command: 'echo a\u202eb', asRoot: false })], { origin: undefined })).toContain('command_refused')
  })
})

describe('logs', () => {
  it('knows sign-in and audit logs, their rotated copies too', () => {
    for (const p of ['/var/log/auth.log', '/var/log/auth.log.2.gz', '/var/log/wtmp', '/var/log/btmp.1', '/var/log/secure-20261201', '/var/log/audit/audit.log.1', '/var/log/journal/x/y.journal', '/var/log/sudo.log', '/srv/logs/web1/auth.log', '/srv/logs/web1/secure', '/srv/logs/web1_auth.log.gz', '/opt/app/audit.log', '/opt/app/logs/audit/2024.txt', '/opt/app/sshd.log.1', '/srv/syslog/web1/secure', '/srv/rsyslog/web1/sudo.log', '/srv/web-logs/a/secure-20261201']) expect(signInLog(p), p).toBe(true)
    for (const p of ['/var/log/syslog.1', '/srv/app/secure.tar', '/var/log/nginx/access.log', '/srv/app/oauth.log', '/srv/app/audit/readme', '/srv/blog/app/secure.php', '/srv/catalog/secure']) expect(signInLog(p), p).toBe(false)
  })
  it('never deletes them on production, and trims the journal there only beyond 90 days', () => {
    const auth = [step('remove.files', { paths: ['/var/log/auth.log.1'] })]
    expect(problems(auth, { production: [A] })).toContain('sign_in_log_on_production')
    expect(problems(auth)).toEqual([])
    expect(problems([step('journal.trim', { keepDays: 89 })], { production: [A] })).toContain('journal_too_young_on_production')
    expect(problems([step('journal.trim', { keepDays: 90 })], { production: [A] })).toEqual([])
    expect(problems([step('journal.trim', { keepDays: 7 })])).toEqual([])
    expect(problems([step('program', { program: 'gzip', args: ['/var/log/auth.log.1'], asRoot: true, back: null })], { production: [A] })).toContain('sign_in_log_on_production')
  })
  it('a program that names them, or the folder that holds them all, in any way is refused on production', () => {
    const line = (l: string) => ({ program: l.split(' ')[0]!, args: l.split(' ').slice(1) })
    for (const l of ['mv -n /var/log /srv/old/log', 'x /var', 'x /var/log/', 'x -f/var/log', 'x //var/./log', 'x -f/var/log/audit/a', 'x --file=/var/log/auth.log', 'x var/log', 'x a:/var/log/wtmp', 'x -o/srv/a,/run/log/journal']) {
      expect(programTouchesSignInLogs(line(l)), l).toBe(true)
      expect(problems([step('program', { ...line(l), asRoot: true, back: null })], { production: [A] }).length, l).toBeGreaterThan(0)
    }
    for (const l of ['x /var/log/nginx/access.log.1', 'x /srv/app/log', 'x /var/cache/a']) expect(programTouchesSignInLogs(line(l)), l).toBe(false)
  })
  it('a folder for them is refused on production by its name, deleted at once, moved aside, or deleted from there', () => {
    const at = '/srv/logs/.yoda-aside-01234567-s2/audit'
    for (const now of [true, false]) {
      expect(problems([step('remove.folder', { path: '/srv/logs/audit', now })], { production: [A] })).toEqual(['sign_in_log_on_production'])
      expect(problems([step('remove.folder', { path: '/srv/logs/audit', now })])).toEqual([])
    }
    const finish = (action: string) => problems([step('aside.finish', { from: '/srv/logs/audit', at, hash: 'a'.repeat(64), entries: 1, action })], { origin: { kind: 'aside', asideId: A }, production: [A] })
    expect(finish('delete')).toEqual(['sign_in_log_on_production'])
    expect(finish('restore')).toEqual([])
  })
  it('refuses a free command on production that could drop them', () => {
    for (const c of ['journalctl --vacuum-time=100d', 'journalctl --vac=1', 'truncate -s0 /var/log/auth.log', '> /var/log/wtmp', 'find /var/log -mtime +10', 'gzip /var/log/*.log', 'sed -i s/x/y/ /etc/systemd/journald.conf']) {
      expect(commandTouchesSignInLogs(c), c).toBe(true)
      expect(problems([step('command', { command: c, asRoot: true })], { origin: undefined, production: [A] }).length, c).toBeGreaterThan(0)
    }
    for (const c of ['tail /var/log/auth.log', 'rm /srv/app/x.log', 'uptime']) expect(commandTouchesSignInLogs(c), c).toBe(false)
  })
  it('warns of sign-in logs, young logs and what looks like a backup', () => {
    const at = new Date('2026-12-26T00:00:00Z')
    const f = (path: string, days: number) => ({ path, identity: 'x', bytes: 1, mtime: at.getTime() / 1000 - days * 86_400 })
    const got = seenWarnings('remove.files', null, { what: 'files', items: [f('/var/log/auth.log.1', 200), f('/srv/a.log', 5), f('/srv/x.dump', 400), f('/srv/b.txt', 1)] }, at)
    expect(got).toEqual([{ warning: 'sign_in_logs', items: ['/var/log/auth.log.1'], more: 0 }, { warning: 'young_logs', items: ['/srv/a.log'], more: 0 }, { warning: 'backup_like', items: ['/srv/x.dump'], more: 0 }])
    const folder = (signIn: number, young: number) => seenWarnings('remove.folder', null, { what: 'folder', items: [{ path: '/srv/a/b', hash: 'a'.repeat(64), entries: 9, bytes: 1, mtime: 1, signIn: { count: signIn, names: ['/srv/a/b/auth.log'].slice(0, signIn) }, young: { count: young, names: ['/srv/a/b/x.log'].slice(0, young) } }] }, at)
    expect(folder(SEEN_LOG_NAMES + 1, 1)).toEqual([{ warning: 'sign_in_logs', items: ['/srv/a/b/auth.log'], more: SEEN_LOG_NAMES }, { warning: 'young_logs', items: ['/srv/a/b/x.log'], more: 0 }])
    expect(folder(0, 0)).toEqual([])
    expect(seenWarnings('journal.trim', 90, null, at).map((w) => w.warning)).toEqual(['journal_sign_in'])
    expect(seenWarnings('journal.trim', 30, null, at).map((w) => w.warning)).toEqual(['journal_sign_in', 'young_logs'])
  })
})

describe('approvals', () => {
  const always = (steps: OpsStep[], reasons: string[]) => twoPeopleAlways({ steps, ownerNeededFor: [], stepRisks: steps.map((s) => ({ stepId: s.id, reasons })) })
  it('two people for a command of the AI, code it writes and the journal, on production only', () => {
    const cases: [OpsStep, string][] = [
      [step('command', { command: 'uptime', asRoot: false }), 'ai_command'],
      [step('program', { program: 'df', args: [], asRoot: true, back: null }), 'ai_command'],
      [step('file.write', { path: '/etc/nginx/a.conf', content: 'load_module x.so;', owner: 'root', group: 'root', mode: '0644' }), 'ai_command'],
      [step('journal.trim', { keepDays: 100 }), 'journal'],
    ]
    for (const [s, why] of cases) {
      expect(always([s], ['production']), s.kind).toBe(why)
      expect(always([s], ['counts_production']), s.kind).toBe(why)
      expect(always([s], []), s.kind).toBeNull()
    }
    expect(always([step('remove.files', { paths: ['/srv/a/b'] })], ['production'])).toBeNull()
  })
  it('one person alone ticks every list and every program', () => {
    expect(aloneChecks([step('remove.files', { paths: ['/srv/a/b'] }), step('program', { program: 'df', args: [], asRoot: true, back: null }, 's2'), step('service.restart', { unit: 'a.service' }, 's3')]).map((c) => [c.stepId, c.kind])).toEqual([['s1', 'remove'], ['s2', 'command']])
  })
  it('says honestly what cannot be undone', () => {
    expect([step('remove.files', {}), step('journal.trim', {}), step('remove.folder', { now: true }), step('remove.folder', { now: false }), step('program', { back: null }), step('program', { back: { program: 'x' } })].map(wayBack)).toEqual(['none', 'none', 'none', 'put_back', 'unknown', 'command'])
  })
  it('the digest of the log changes with any word of it, not with the order', async () => {
    const r = { seq: 1, assetId: A, stepId: 's1', phase: 'check' as const, status: 'changed' as const, command: 'c', output: 'o', diff: null, note: null, expect: '{"a":1}' }
    const two = { ...r, seq: 2 }
    const d = await dryRunLogDigest([r, two])
    expect(await dryRunLogDigest([two, r])).toBe(d)
    for (const over of [{ command: 'd' }, { output: 'x' }, { expect: '{"a":2}' }, { note: 'n' }, { status: 'ok' as const }]) expect(await dryRunLogDigest([{ ...r, ...over }, two])).not.toBe(d)
  })
})

it('a settings page from before 1.128.0 leaves the plan switch as it is', () => {
  expect(LookSettingsInput.parse({ mode: 'readers', patientNumber: 'HN######' }).propose).toBeUndefined()
})
