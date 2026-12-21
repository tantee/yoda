import { execFile, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { tempDir } from './helpers.js'

// ops/install/install-runner.sh against a fixture release directory served as file:// URLs, signed with a minisign
// key made here (never committed). Stubs on PATH stand in for git and the agent CLIs; Node is the one running the
// tests. CI installs minisign and shellcheck (the test job): with CI set these run and fail without them.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const script = join(root, 'ops/install/install-runner.sh')
const has = (cmd: string) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0
const posix = process.platform !== 'win32'
const ci = !!process.env.CI
const canSign = posix && has('minisign') && has('curl')
const VERSION = '9.8.7'

let tmp: ReturnType<typeof tempDir>
let keyDir: string
let pubkey: string
let otherPub: string

function genKey(dir: string): string {
  mkdirSync(dir, { recursive: true })
  const r = spawnSync('minisign', ['-G', '-W', '-p', join(dir, 'k.pub'), '-s', join(dir, 'k.key')], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr)
  return readFileSync(join(dir, 'k.pub'), 'utf8').split('\n')[1]!.trim()
}
function sign(dir: string, file: string, comment: string, legacy = false) {
  const r = spawnSync('minisign', ['-S', ...(legacy ? ['-l'] : []), '-s', join(dir, 'k.key'), '-m', file, '-t', comment], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr)
}
const sha = (file: string) => spawnSync('sh', ['-c', `(sha256sum "$1" 2>/dev/null || shasum -a 256 "$1") | cut -d' ' -f1`, 'sh', file], { encoding: 'utf8' }).stdout.trim()

/** A release directory: the runner bundle (a tiny stand-in), SHA256SUMS listing it, signed for `comment`. */
function release(name: string, opts: { comment?: string; key?: string; tamper?: boolean; legacy?: boolean; version?: string; body?: string } = {}): string {
  const v = opts.version ?? VERSION
  const dir = join(tmp.dir, 'rel', name)
  mkdirSync(dir, { recursive: true })
  const mjs = join(dir, `yoda-runner-${v}.mjs`)
  writeFileSync(mjs, opts.body ?? `#!/usr/bin/env node\nif (process.argv[2] === 'version') console.log('${v}')\nelse console.log('runner ' + process.argv.slice(2).join(' '))\n`)
  writeFileSync(join(dir, 'SHA256SUMS'), `${sha(mjs)}  yoda-runner-${v}.mjs\n`)
  sign(opts.key ?? keyDir, join(dir, 'SHA256SUMS'), opts.comment ?? `yoda release ${v}`, opts.legacy)
  if (opts.tamper) writeFileSync(mjs, '#!/usr/bin/env node\nconsole.log("evil")\n')
  return dir
}

function sandbox(stubs: Record<string, string> = {}) {
  const dir = join(tmp.dir, `sb-${Math.random().toString(36).slice(2)}`)
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  // Only the tools the script may use, so the machine's own git / claude never count.
  for (const t of ['sh', 'curl', 'awk', 'sed', 'grep', 'mkdir', 'cp', 'mv', 'rm', 'chmod', 'mktemp', 'dirname', 'cat', 'tr', 'head', 'tail', 'id', 'uname', 'ln', 'sha256sum', 'shasum', 'cut', 'printf', 'tar', 'perl', 'env']) {
    const p = spawnSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).stdout.trim()
    if (p.startsWith('/')) spawnSync('ln', ['-s', p, join(bin, t)])
  }
  spawnSync('ln', ['-s', process.execPath, join(bin, 'node')])
  for (const [name, body] of Object.entries({ git: 'echo "git version 2.43.0"', ...stubs })) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  return { dir, env: { PATH: bin, HOME: dir, YODA_TTY: '', YODA_OS_RELEASE: join(dir, 'none'), YODA_RELEASE_PUBKEY: pubkey } }
}

function run(args: string[], env: Record<string, string>) {
  return new Promise<{ code: number; out: string }>((resolve) => {
    execFile('sh', [script, ...args], { env, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: `${stdout}${stderr}` })
    })
  })
}
const base = (dir: string) => `file://${dir}/`

beforeAll(() => {
  tmp = tempDir('yoda-install-runner-')
  if (!canSign) return
  keyDir = join(tmp.dir, 'key')
  pubkey = genKey(keyDir)
  otherPub = genKey(join(tmp.dir, 'other'))
})
afterAll(() => tmp?.remove())

describe.runIf(ci)('CI has the runner installer test tools', () => {
  it.each([['minisign'], ['shellcheck'], ['curl']])('%s', (cmd) => expect(has(cmd), `${cmd} is missing in the CI test job`).toBe(true))
})

describe.skipIf(!posix || !has('shellcheck'))('install-runner.sh', () => {
  it('passes shellcheck', () => {
    const r = spawnSync('shellcheck', ['-s', 'sh', script], { encoding: 'utf8' })
    expect(r.stdout + r.stderr).toBe('')
    expect(r.status).toBe(0)
  })
})

describe.skipIf(!ci && !canSign)('install-runner.sh (fixture release, throwaway key)', () => {
  it('reports what is missing (an old Node, git, the agent CLI) and, without a terminal or --yes, installs nothing', async () => {
    const sb = sandbox({ git: 'exit 127' })
    // An old node first on PATH.
    writeFileSync(join(sb.dir, 'bin', 'node.old'), '')
    spawnSync('rm', [join(sb.dir, 'bin', 'node')])
    writeFileSync(join(sb.dir, 'bin', 'node'), '#!/bin/sh\necho 20.11.1\n')
    chmodSync(join(sb.dir, 'bin', 'node'), 0o755)
    spawnSync('rm', [join(sb.dir, 'bin', 'git')])
    const check = await run(['--check', '--executor', 'claude', '--base-url', base(release('check')), '--version', VERSION], sb.env)
    expect(check.code).toBe(1)
    expect(check.out).toContain('Node.js: found 20.11.1, needs 22 or later')
    expect(check.out).toContain('- git: not found')
    expect(check.out).toContain('- claude: not found')
    const r = await run(['--base-url', base(release('check2')), '--version', VERSION], sb.env)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/There is no terminal to ask on, .* --yes/)
    expect(existsSync(join(sb.dir, '.local/lib/yoda-runner/yoda-runner.mjs'))).toBe(false)
  })

  it('finds everything present, verifies the signature and checksum, and installs a yoda-runner command', async () => {
    const sb = sandbox({ claude: 'echo "2.1.332 (Claude Code)"' })
    const r = await run(['--no-setup', '--base-url', base(release('good')), '--version', VERSION], sb.env)
    expect(r.out).toContain('signature and checksum OK')
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`yoda-runner ${VERSION} installed`)
    expect(r.out).toContain('warning: YODA_RELEASE_PUBKEY replaces the embedded release key')
    const wrapper = join(sb.dir, '.local/bin/yoda-runner')
    expect(statSync(wrapper).mode & 0o777).toBe(0o755)
    expect(spawnSync(wrapper, ['hello'], { encoding: 'utf8', env: sb.env }).stdout.trim()).toBe('runner hello')
    // Not on PATH: says how to add it.
    expect(r.out).toContain('add ~/.local/bin to your PATH')
  })

  it('accepts a legacy (non-prehashed) signature too', async () => {
    const sb = sandbox({ claude: 'echo 2.1.332' })
    const r = await run(['--no-setup', '--base-url', base(release('legacy', { legacy: true })), '--version', VERSION], sb.env)
    expect(r.code, r.out).toBe(0)
  })

  it.each([
    ['a changed runner file (checksum mismatch)', { tamper: true }, /checksum mismatch for yoda-runner-9\.8\.7\.mjs/],
    ['a signature by another key', { other: true }, /signature check FAILED for SHA256SUMS/],
    ['a signature for another release', { comment: 'yoda release 1.0.0' }, /not signed for release 9\.8\.7 \(yoda release 1\.0\.0\)/],
  ])('refuses %s and installs nothing', async (_name, o, message) => {
    const sb = sandbox({ claude: 'echo 2.1.332' })
    const opts = 'other' in o ? { key: join(tmp.dir, 'other') } : o
    const r = await run(['--no-setup', '--base-url', base(release(`bad-${Math.random()}`, opts)), '--version', VERSION], sb.env)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(message)
    expect(existsSync(join(sb.dir, '.local/lib/yoda-runner/yoda-runner.mjs'))).toBe(false)
    void otherPub
  })

  it('refuses a missing signature', async () => {
    const sb = sandbox({ claude: 'echo 2.1.332' })
    const dir = release('nosig')
    spawnSync('rm', [join(dir, 'SHA256SUMS.minisig')])
    const r = await run(['--no-setup', '--base-url', base(dir), '--version', VERSION], sb.env)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/download failed: .*SHA256SUMS\.minisig/)
  })

  it('runs pair with --pair, and setup otherwise (no terminal: says to run it later)', async () => {
    const sb = sandbox({ claude: 'echo 2.1.332' })
    const r = await run(['--yes', '--no-service', '--pair', 'https://yoda.example.invalid', 'ABCD-2345', '--base-url', base(release('pair')), '--version', VERSION], sb.env)
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('runner pair https://yoda.example.invalid ABCD-2345 --yes')
    const s = await run(['--no-service', '--base-url', base(release('nosetup')), '--version', VERSION], sb.env)
    expect(s.out).toContain('no terminal: run')
  })

  it('passes --no-tool to setup and pair, and refuses one that is not a tag', async () => {
    const sb = sandbox({ claude: 'echo 2.1.332' })
    const r = await run(['--yes', '--no-service', '--no-tool', 'browser', '--no-tool', 'office', '--pair', 'https://yoda.example.invalid', 'ABCD-2345', '--base-url', base(release('pair-notool')), '--version', VERSION], sb.env)
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('runner pair https://yoda.example.invalid ABCD-2345 --yes --no-tool browser --no-tool office')
    const bad = await run(['--no-tool', 'Browser;rm', '--version', VERSION], sb.env)
    expect(bad.code).toBe(1)
    expect(bad.out).toContain('--no-tool: not a tool tag')
  })

  describe('server operations over SSH (1.114.0): the infra runner as its own OS user', () => {
    // A stand-in runner that answers pair-info from FAKE_PAIR_INFO and prints how it was called (and as whom).
    const body = (v = VERSION) =>
      `#!/usr/bin/env node\nconst a = process.argv.slice(2)\nif (a[0] === 'version') console.log('${v}')\nelse if (a[0] === 'pair-info') console.log(process.env.FAKE_PAIR_INFO || '')\nelse console.log('runner ' + a.join(' ') + ' HOME=' + process.env.HOME + ' CFG=' + (process.env.YODA_RUNNER_CONFIG || ''))\n`
    const TASK_CODE = 'kind=dev-machine\nmain_kind=tasks\ninfra_allowed=yes'
    const INFRA_CODE = 'kind=infra\nmain_kind=infra\ninfra_allowed=no'
    /** A Linux sandbox with sudo, useradd, runuser and systemctl stand-ins that log, and Node.js in a distribution folder. */
    function linux(pairInfo: string) {
      const log = join(tmp.dir, `log-${Math.random().toString(36).slice(2)}`)
      const sb = sandbox({
        claude: 'echo 2.1.332',
        sudo: '[ "$1" = -n ] && shift\nexec "$@"',
        useradd: `echo "useradd $*" >>${log}`,
        runuser: `echo "runuser $1 $2" >>${log}\nshift 3\nexec "$@"`,
        systemctl: `echo "systemctl $*" >>${log}`,
        chown: `echo "chown $*" >>${log}`,
        getent: 'exit 2',
        ssh: 'exit 0',
        'ssh-keyscan': 'exit 0',
        true: 'exit 0',
      })
      // Node.js as nodejs.org ships it, in this home (the installer copies such a folder for the infra user).
      const dist = join(sb.dir, 'nodedist')
      mkdirSync(join(dist, 'bin'), { recursive: true })
      mkdirSync(join(dist, 'include', 'node'), { recursive: true })
      spawnSync('ln', ['-s', process.execPath, join(dist, 'bin', 'node')])
      spawnSync('rm', [join(sb.dir, 'bin', 'node')])
      const root = join(tmp.dir, `root-${Math.random().toString(36).slice(2)}`)
      const env = { ...sb.env, PATH: `${join(dist, 'bin')}:${sb.env.PATH}`, YODA_UNAME_S: 'Linux', YODA_UNAME_R: '6.8.0-generic', YODA_INFRA_ROOT: root, FAKE_PAIR_INFO: pairInfo }
      const logged = () => (existsSync(log) ? readFileSync(log, 'utf8') : '')
      return { ...sb, env, root, logged }
    }
    const args = (name: string, ...more: string[]) => ['--yes', '--no-tool', 'browser', '--pair', 'https://yoda.example.invalid', 'ABCD-2345', ...more, '--base-url', base(release(name, { body: body() })), '--version', VERSION]

    it('a code for an infra runner: makes the OS user, pairs as that user, and installs the system service; no task runner', async () => {
      const m = linux(INFRA_CODE)
      const r = await run(args(`infra-${Math.random()}`), m.env)
      expect(r.code, r.out).toBe(0)
      const home = join(m.root, 'var/lib/yoda-infra')
      expect(m.logged()).toContain(`useradd --system --user-group --create-home --home-dir ${home} --shell /usr/sbin/nologin yoda-infra`)
      expect(m.logged()).toContain('runuser -u yoda-infra')
      expect(r.out).toContain(`runner pair https://yoda.example.invalid ABCD-2345 HOME=${home} CFG=${home}/.config/yoda-runner/config.json`)
      expect(r.out).not.toMatch(/runner pair [^\n]*--infra/)
      // The task runner of this user is not paired.
      expect(r.out).not.toContain(`HOME=${m.dir} `)
      expect(readFileSync(join(m.root, 'opt/yoda-runner/yoda-runner.mjs'), 'utf8')).toContain('pair-info')
      expect(existsSync(join(m.root, 'opt/yoda-runner/node/bin/node'))).toBe(true)
      const unit = readFileSync(join(m.root, 'etc/systemd/system/yoda-runner-infra.service'), 'utf8')
      expect(unit).toContain('User=yoda-infra')
      expect(unit).toContain(`ExecStart=${join(m.root, 'opt/yoda-runner/node/bin/node')} ${join(m.root, 'opt/yoda-runner')}/yoda-runner.mjs start`)
      expect(unit).toMatch(/ProtectSystem=strict\nReadWritePaths=.*\nProtectHome=yes/)
      expect(unit).toContain('NoNewPrivileges=yes')
      expect(m.logged()).toContain('systemctl enable --now yoda-runner-infra.service')
      expect(m.logged()).toContain(`chown yoda-infra:yoda-infra ${home}`)
      expect(r.out).toContain('the infra runner runs as a system service')
    })

    it('a task runner code that allows one: --abilities tasks,infra-ssh,infra-apply pairs both, each as its own user', async () => {
      const m = linux(TASK_CODE)
      const r = await run(args(`both-${Math.random()}`, '--abilities', 'tasks,infra-ssh,infra-apply', '--no-service'), m.env)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('runner pair https://yoda.example.invalid ABCD-2345 --yes --no-tool browser HOME=')
      expect(r.out).toMatch(/runner pair https:\/\/yoda\.example\.invalid ABCD-2345 --infra --apply HOME=.*var\/lib\/yoda-infra/)
      expect(r.out).toContain('the system service is written')
      expect(m.logged()).not.toContain('systemctl enable')
    })

    it('--yes alone never adds the infra runner; --abilities infra-ssh only, without tasks, installs no agent CLI', async () => {
      const m = linux(TASK_CODE)
      const r = await run(args(`yes-${Math.random()}`, '--no-service'), m.env)
      expect(r.code, r.out).toBe(0)
      expect(r.out).not.toContain('--infra')
      expect(m.logged()).toBe('')
      const only = linux(TASK_CODE)
      spawnSync('rm', [join(only.dir, 'bin', 'claude')])
      const o = await run(args(`only-${Math.random()}`, '--abilities', 'infra-ssh', '--no-service'), only.env)
      expect(o.code, o.out).toBe(0)
      expect(o.out).not.toContain('claude: not found')
      expect(o.out).toMatch(/runner pair [^\n]*--infra HOME=/)
      expect(o.out).not.toContain('--no-tool browser HOME=')
    })

    it('refuses infra-ssh when the code does not allow it, on macOS and WSL, and an unknown ability', async () => {
      const no = linux('kind=dev-machine\nmain_kind=tasks\ninfra_allowed=no')
      const r = await run(args(`no-${Math.random()}`, '--abilities', 'tasks,infra-ssh'), no.env)
      expect(r.code).toBe(1)
      expect(r.out).toContain('the pairing code does not allow an infra runner')
      expect(existsSync(join(no.root, 'opt'))).toBe(false)
      const mac = linux(INFRA_CODE)
      const d = await run(args(`mac-${Math.random()}`), { ...mac.env, YODA_UNAME_S: 'Darwin' })
      expect(d.code).toBe(1)
      expect(d.out).toContain('server operations over SSH run on Linux only')
      const wsl = linux(INFRA_CODE)
      const w = await run(args(`wsl-${Math.random()}`), { ...wsl.env, YODA_UNAME_R: '5.15.153.1-microsoft-standard-WSL2' })
      expect(w.code).toBe(1)
      expect(wsl.logged()).toBe('')
      const bad = await run(['--abilities', 'tasks,root', '--version', VERSION], wsl.env)
      expect(bad.code).toBe(1)
      expect(bad.out).toContain('--abilities: tasks, infra-ssh or infra-apply, not: root')
    })

    it('a rerun upgrades the infra runner copy and restarts its service, also with no task runner configured', async () => {
      const m = linux(INFRA_CODE)
      expect((await run(args(`first-${Math.random()}`), m.env)).code).toBe(0)
      const r = await run(['--base-url', base(release(`up-${Math.random()}`, { version: '9.8.8', body: body('9.8.8') })), '--version', '9.8.8'], m.env)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('upgrading in place')
      expect(readFileSync(join(m.root, 'opt/yoda-runner/yoda-runner.mjs'), 'utf8'), r.out).toContain("'9.8.8'")
      expect(m.logged()).toContain('systemctl restart yoda-runner-infra.service')
      expect(r.out).toContain('the infra runner (yoda-runner-infra) was upgraded and restarted')
      expect(r.out).not.toContain('runner doctor')
    })
  })

  describe('a rerun on a configured runner upgrades in place', () => {
    const OLD = '9.8.6'
    /** A sandbox with OLD installed and a config with one instance. */
    async function installed(config = { version: 2, instances: [{ name: 'default', coreUrl: 'https://yoda.example.invalid', token: 'x' }] }) {
      const sb = sandbox({ claude: 'echo 2.1.332' })
      const first = await run(['--no-setup', '--base-url', base(release(`old-${Math.random()}`, { version: OLD })), '--version', OLD], sb.env)
      expect(first.code, first.out).toBe(0)
      const cfgDir = join(sb.dir, '.config/yoda-runner')
      mkdirSync(cfgDir, { recursive: true })
      const cfg = join(cfgDir, 'config.json')
      writeFileSync(cfg, JSON.stringify(config))
      return { ...sb, cfg }
    }

    it('installs the new version only: no setup, no pairing, no questions, the config untouched', async () => {
      const sb = await installed()
      const before = readFileSync(sb.cfg, 'utf8')
      // No terminal, no --yes, and no agent CLI on PATH: a fresh install would stop to ask; an upgrade does not.
      spawnSync('rm', [join(sb.dir, 'bin', 'claude')])
      const r = await run(['--base-url', base(release(`new-${Math.random()}`)), '--version', VERSION], sb.env)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('upgrading in place')
      expect(r.out).toContain(`upgraded yoda-runner ${OLD} → ${VERSION}`)
      expect(r.out).toContain('runner instance list')
      expect(r.out).toContain('runner doctor')
      expect(r.out).not.toMatch(/\[y\/N\]|no terminal|runner setup|runner pair|claude: not found|background service/)
      expect(readFileSync(sb.cfg, 'utf8')).toBe(before)
      expect(spawnSync(join(sb.dir, '.local/bin/yoda-runner'), ['version'], { encoding: 'utf8', env: sb.env }).stdout.trim()).toBe(VERSION)
    })

    it('says so when --version installs an older release', async () => {
      const sb = await installed()
      const r = await run(['--base-url', base(release(`down-${Math.random()}`, { version: '9.8.5' })), '--version', '9.8.5'], sb.env)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`downgraded yoda-runner ${OLD} → 9.8.5`)
    })

    it('restarts the background service when one is installed (never offers one)', async () => {
      const sb = await installed()
      const unit = join(sb.dir, '.config/systemd/user')
      mkdirSync(unit, { recursive: true })
      writeFileSync(join(unit, 'yoda-runner.service'), '')
      const r = await run(['--base-url', base(release(`svc-${Math.random()}`)), '--version', VERSION], { ...sb.env, YODA_UNAME_S: 'Linux' })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('runner service restart')
      expect(r.out).toContain('the background service was restarted')
    })

    it('detects the tool tags (with --no-tool) before the service restarts', async () => {
      const sb = await installed()
      const unit = join(sb.dir, '.config/systemd/user')
      mkdirSync(unit, { recursive: true })
      writeFileSync(join(unit, 'yoda-runner.service'), '')
      const r = await run(['--no-tool', 'browser', '--base-url', base(release(`tools-${Math.random()}`)), '--version', VERSION], { ...sb.env, YODA_UNAME_S: 'Linux' })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('runner tools detect --quick --no-tool browser')
      expect(r.out.indexOf('runner tools detect')).toBeLessThan(r.out.indexOf('runner service restart'))
    })

    it('does not ask a runner older than 1.99.0 to detect its tools', async () => {
      const sb = await installed()
      const r = await run(['--base-url', base(release(`oldtools-${Math.random()}`, { version: '1.98.0' })), '--version', '1.98.0'], sb.env)
      expect(r.code, r.out).toBe(0)
      expect(r.out).not.toContain('tools detect')
    })

    it('a version 1 config counts as configured; an empty one does not', async () => {
      const v1 = await installed({ coreUrl: 'https://yoda.example.invalid', token: 'x' } as never)
      const r = await run(['--base-url', base(release(`v1-${Math.random()}`)), '--version', VERSION], v1.env)
      expect(r.out).toContain(`upgraded yoda-runner ${OLD} → ${VERSION}`)
      const empty = await installed({ version: 2, instances: [] })
      const e = await run(['--no-service', '--base-url', base(release(`empty-${Math.random()}`)), '--version', VERSION], empty.env)
      expect(e.out).not.toContain('upgraded')
      expect(e.out).toContain('no terminal: run')
    })

    it('--setup and --pair still run setup and pairing on purpose', async () => {
      const sb = await installed()
      const s = await run(['--setup', '--yes', '--no-service', '--base-url', base(release(`setup-${Math.random()}`)), '--version', VERSION], sb.env)
      expect(s.code, s.out).toBe(0)
      expect(s.out).not.toContain('upgraded')
      // No terminal here: it says to run setup (a fresh install's path), instead of upgrading.
      expect(s.out).toContain('no terminal: run')
      const p = await run(['--yes', '--no-service', '--pair', 'https://yoda.example.invalid', 'ABCD-2345', '--base-url', base(release(`repair-${Math.random()}`)), '--version', VERSION], sb.env)
      expect(p.code, p.out).toBe(0)
      expect(p.out).toContain('runner pair https://yoda.example.invalid ABCD-2345 --yes')
    })

    it('--upgrade refuses a runner that is not configured, and --pair or --setup with it', async () => {
      const sb = sandbox({ claude: 'echo 2.1.332' })
      const r = await run(['--upgrade', '--base-url', base(release(`up-${Math.random()}`)), '--version', VERSION], sb.env)
      expect(r.code).toBe(1)
      expect(r.out).toContain('--upgrade: no configured runner here')
      const s = await run(['--upgrade', '--setup', '--version', VERSION], sb.env)
      expect(s.out).toContain('--upgrade does not go with --pair or --setup')
    })

    it('keeps the old runner when the new one does not start with this Node.js', async () => {
      const sb = await installed()
      const body = `#!/usr/bin/env node\nconsole.error('yoda-runner: needs Node.js 99 or later'); process.exit(1)\n`
      const r = await run(['--base-url', base(release(`node-${Math.random()}`, { body })), '--version', VERSION], sb.env)
      expect(r.code).toBe(1)
      expect(r.out).toMatch(/does not start with Node\.js .*nothing was replaced \(yoda-runner: needs Node\.js 99/)
      expect(spawnSync(join(sb.dir, '.local/bin/yoda-runner'), ['version'], { encoding: 'utf8', env: sb.env }).stdout.trim()).toBe(OLD)
    })

    it('remembers a mirror for yoda-runner upgrade', async () => {
      const sb = await installed()
      const dir = release(`mirror-${Math.random()}`)
      await run(['--base-url', base(dir), '--version', VERSION], sb.env)
      expect(readFileSync(join(sb.dir, '.local/lib/yoda-runner/release-base-url'), 'utf8').trim()).toBe(base(dir))
    })
  })
})
