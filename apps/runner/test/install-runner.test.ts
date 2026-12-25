import { execFile, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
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
  for (const t of ['sh', 'curl', 'awk', 'sed', 'grep', 'mkdir', 'cp', 'mv', 'rm', 'chmod', 'mktemp', 'dirname', 'cat', 'tr', 'head', 'tail', 'id', 'uname', 'ln', 'sha256sum', 'shasum', 'cut', 'printf', 'tar', 'gzip', 'perl', 'env', 'find']) {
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
    // 1.117.0: Codex and OpenCode are agents of their own too.
    for (const agent of ['codex', 'opencode']) {
      const c = await run(['--check', '--executor', agent, '--base-url', base(release(`check-${agent}`)), '--version', VERSION], sb.env)
      expect(c.out).toContain(`- ${agent}: not found`)
    }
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

  describe('server operations over SSH (1.114.0): the infra runner as its own OS user', { timeout: 60_000 }, () => {
    // A stand-in runner that answers pair-info from FAKE_PAIR_INFO and prints how it was called (and as whom).
    const body = (v = VERSION) =>
      `#!/usr/bin/env node\nconst a = process.argv.slice(2)\nif (a[0] === 'version') console.log('${v}')\nelse if (a[0] === 'pair-info') console.log(process.env.FAKE_PAIR_INFO || '')\nelse console.log('runner ' + a.join(' ') + ' HOME=' + process.env.HOME + ' CFG=' + (process.env.YODA_RUNNER_CONFIG || ''))\n`
    const TASK_CODE = 'kind=dev-machine\nmain_kind=tasks\ninfra_allowed=yes\ninfra_apply=yes'
    const INFRA_CODE = 'kind=infra\nmain_kind=infra\ninfra_allowed=no'
    const NODE_V = '22.23.5'
    /**
     * A nodejs.org stand-in (file://): v<NODE_V>/node-v<NODE_V>-linux-x64.tar.gz, whose bin/node runs this Node.js and
     * says it is the downloaded one, plus an npm symlink as the real one has; its SHASUMS256.txt (`tamper`: wrong sum).
     */
    function nodeDist(tamper = false): string {
      const d = join(tmp.dir, `nodejs-${Math.random().toString(36).slice(2)}`)
      const name = `node-v${NODE_V}-linux-x64`
      const pkg = join(d, 'src', name)
      mkdirSync(join(pkg, 'bin'), { recursive: true })
      mkdirSync(join(pkg, 'lib'), { recursive: true })
      writeFileSync(join(pkg, 'bin', 'node'), `#!/bin/sh\n# DOWNLOADED-NODE\nexec '${process.execPath}' "$@"\n`)
      chmodSync(join(pkg, 'bin', 'node'), 0o755)
      writeFileSync(join(pkg, 'lib', 'npm-cli.js'), '')
      spawnSync('ln', ['-s', '../lib/npm-cli.js', join(pkg, 'bin', 'npm')])
      const out = join(d, `v${NODE_V}`)
      mkdirSync(out, { recursive: true })
      spawnSync('tar', ['-czf', join(out, `${name}.tar.gz`), '-C', join(d, 'src'), name])
      writeFileSync(join(out, 'SHASUMS256.txt'), `${tamper ? '0'.repeat(64) : sha(join(out, `${name}.tar.gz`))}  ${name}.tar.gz\n`)
      return d
    }
    /**
     * A Linux sandbox with sudo, useradd, runuser and systemctl stand-ins that log, nodejs.org's stand-in, and this
     * user's Node.js in a distribution folder of its home whose bin/node is a symlink (what 1.114.0's first cut copied).
     */
    function linux(pairInfo: string, opts: { getent?: string; tamperNode?: boolean } = {}) {
      const log = join(tmp.dir, `log-${Math.random().toString(36).slice(2)}`)
      const sb = sandbox({
        claude: 'echo 2.1.332',
        sudo: '[ "$1" = -n ] && shift\nexec "$@"',
        useradd: `echo "useradd $*" >>${log}`,
        runuser: `echo "runuser $1 $2" >>${log}\nshift 3\nexec "$@"`,
        systemctl: `echo "systemctl $*" >>${log}`,
        chown: `echo "chown $*" >>${log}`,
        getent: opts.getent ?? 'exit 2',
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
      // curl answers core's pairing info from FAKE_PAIR_JSON (1.116.3: asked before anything is installed); unset, core
      // "cannot say" and the runner's pair-info decides, as before. The symlink goes first: never write through it.
      const realCurl = spawnSync('sh', ['-c', 'command -v curl'], { encoding: 'utf8' }).stdout.trim()
      spawnSync('rm', [join(sb.dir, 'bin', 'curl')])
      writeFileSync(
        join(sb.dir, 'bin', 'curl'),
        `#!/bin/sh\ncase "$*" in *runner-pairing/info*) echo "pairinfo $*" >>${log}.pairinfo; [ -n "$FAKE_PAIR_JSON" ] || exit 22; printf '%s' "$FAKE_PAIR_JSON"; exit 0 ;; esac\nexec '${realCurl}' "$@"\n`,
      )
      chmodSync(join(sb.dir, 'bin', 'curl'), 0o755)
      const root = join(tmp.dir, `root-${Math.random().toString(36).slice(2)}`)
      const env = {
        ...sb.env,
        PATH: `${join(dist, 'bin')}:${sb.env.PATH}`,
        YODA_UNAME_S: 'Linux',
        YODA_UNAME_M: 'x86_64',
        YODA_UNAME_R: '6.8.0-generic',
        YODA_INFRA_ROOT: root,
        YODA_NODE_DIST: `file://${nodeDist(opts.tamperNode)}`,
        FAKE_PAIR_INFO: pairInfo,
      }
      const logged = () => (existsSync(log) ? readFileSync(log, 'utf8') : '')
      const asked = () => (existsSync(`${log}.pairinfo`) ? readFileSync(`${log}.pairinfo`, 'utf8') : '')
      return { ...sb, env, root, logged, asked }
    }
    const args = (name: string, ...more: string[]) => ['--yes', '--allow-test-hooks', '--no-tool', 'browser', '--pair', 'https://yoda.example.invalid', 'ABCD-2345', ...more, '--base-url', base(release(name, { body: body() })), '--version', VERSION]

    describe('1.116.3: what the code is for is asked of core first', () => {
      const infraJson = JSON.stringify({ runner: { name: 'dc-a-ssh', kind: 'infra', capabilities: ['infra', 'infra-ssh'] }, infra: { allowed: false, used: false }, siteName: null, expiresAt: '2099-01-01T00:00:00Z' })
      const companionJson = JSON.stringify({ runner: { name: 'build-02', kind: 'server', capabilities: ['code-change'] }, infra: { allowed: true, used: false, apply: true }, siteName: null, expiresAt: '2099-01-01T00:00:00Z' })
      /** This user has no Node.js and no coding agent: only the infra part's own (root's) Node.js may be installed. */
      const bare = (m: ReturnType<typeof linux>, json: string) => ({ ...m.env, PATH: m.env.PATH.split(':').slice(1).join(':'), FAKE_PAIR_JSON: json })
      const noClaude = (m: ReturnType<typeof linux>) => spawnSync('rm', ['-f', join(m.dir, 'bin', 'claude')])

      it('a code for an infra runner: no coding agent, no Node.js or runner of this user, only the infra runner', async () => {
        const m = linux(INFRA_CODE)
        noClaude(m)
        const r = await run(args(`early-infra-${Math.random()}`), bare(m, infraJson))
        expect(r.code, r.out).toBe(0)
        expect(m.asked()).toContain('https://yoda.example.invalid/api/runner-pairing/info')
        expect(m.asked()).toContain('{"code":"ABCD-2345"}')
        expect(r.out).not.toContain('missing:')
        expect(r.out).not.toMatch(/claude/)
        expect(r.out).toContain('no task runner on this machine')
        // Nothing of this user's: no private Node.js, no yoda-runner command.
        expect(existsSync(join(m.dir, '.local/bin/yoda-runner'))).toBe(false)
        expect(existsSync(join(m.dir, '.local/lib/yoda-runner/node'))).toBe(false)
        // The infra runner, with its own Node.js, paired as its user.
        expect(readFileSync(join(m.root, 'opt/yoda-runner/node/bin/node'), 'utf8')).toContain('DOWNLOADED-NODE')
        expect(r.out).toContain(`runner pair https://yoda.example.invalid ABCD-2345 HOME=${join(m.root, 'var/lib/yoda-infra')}`)
        expect(m.logged()).toContain('systemctl enable --now yoda-runner-infra.service')
      })

      it('a task runner code that allows one, with --abilities infra-ssh: the same, only the infra runner', async () => {
        const m = linux(TASK_CODE)
        noClaude(m)
        const r = await run(args(`early-companion-${Math.random()}`, '--abilities', 'infra-ssh'), bare(m, companionJson))
        expect(r.code, r.out).toBe(0)
        expect(r.out).not.toContain('missing:')
        expect(r.out).not.toMatch(/claude/)
        expect(existsSync(join(m.dir, '.local/bin/yoda-runner'))).toBe(false)
        expect(r.out).toMatch(/runner pair [^\n]*--infra/)
      })

      it('the same code with tasks too: the coding agent and Node.js are checked as before', async () => {
        const m = linux(TASK_CODE)
        noClaude(m)
        const r = await run([...args(`early-both-${Math.random()}`, '--abilities', 'tasks,infra-ssh'), '--check'], { ...m.env, FAKE_PAIR_JSON: companionJson })
        expect(r.out).toContain('claude: not found')
      })
    })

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
      expect(readFileSync(join(m.root, 'opt/yoda-runner/node/bin/node'), 'utf8')).toContain('DOWNLOADED-NODE')
      const unit = readFileSync(join(m.root, 'etc/systemd/system/yoda-runner-infra.service'), 'utf8')
      expect(unit).toContain('User=yoda-infra')
      expect(unit).toContain(`ExecStart="${join(m.root, 'opt/yoda-runner/node/bin/node')}" "${join(m.root, 'opt/yoda-runner')}/yoda-runner.mjs" start`)
      expect(unit).toMatch(/ProtectSystem=strict\nReadWritePaths=.*\nProtectHome=yes/)
      expect(unit).toContain('NoNewPrivileges=yes')
      // Review L5: no capabilities, few address families and system calls, no namespaces, nothing of /proc but its own.
      for (const line of ['CapabilityBoundingSet=\n', 'AmbientCapabilities=\n', 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK', 'RestrictNamespaces=yes', 'ProtectClock=yes', 'ProtectHostname=yes', 'ProtectKernelLogs=yes', 'ProtectProc=invisible', 'ProcSubset=pid', 'SystemCallArchitectures=native', 'SystemCallFilter=@system-service', 'RemoveIPC=yes']) {
        expect(unit).toContain(line)
      }
      expect(unit).not.toContain('MemoryDenyWriteExecute')
      expect(m.logged()).toContain('systemctl enable --now yoda-runner-infra.service')
      expect(m.logged()).toContain(`chown yoda-infra:yoda-infra ${home}`)
      expect(r.out).toContain('the infra runner runs as a system service')
    })

    it('1.116.0: --peer-invite FILE goes to the infra runner on stdin (ssh join -), and sudo yoda-runner-infra runs as its user', async () => {
      const m = linux(INFRA_CODE)
      const invite = `YODA-PEER-${'A'.repeat(82)}`
      const files = tempDir()
      const file = join(files.dir, 'invite.txt')
      writeFileSync(file, `${invite}\n`)
      const r = await run(args(`peer-${Math.random()}`, '--peer-invite', file), m.env)
      expect(r.code, r.out).toBe(0)
      const home = join(m.root, 'var/lib/yoda-infra')
      expect(r.out).toContain(`runner ssh join - HOME=${home}`)
      // Never on a command line.
      expect(r.out).not.toContain(invite)
      expect(m.logged()).not.toContain(invite)
      const wrapper = readFileSync(join(m.root, 'usr/local/bin/yoda-runner-infra'), 'utf8')
      expect(wrapper).toMatch(/setsid -w runuser -u yoda-infra -- "\$@"; fi\nexec runuser -u yoda-infra -- "\$@"\n$/)
      expect(wrapper).toContain(`set -- env HOME=${home} YODA_RUNNER_CONFIG=${home}/.config/yoda-runner/config.json ${join(m.root, 'opt/yoda-runner')}/node/bin/node ${join(m.root, 'opt/yoda-runner')}/yoda-runner.mjs "$@"`)
      expect(wrapper).toContain('[ "$(id -u)" = 0 ]')
      // A broken invite is refused before anything is installed; so is one for a machine with no infra runner.
      const short = join(files.dir, 'short.txt')
      writeFileSync(short, 'YODA-PEER-short\n')
      const bad = await run(args(`peer-bad-${Math.random()}`, '--peer-invite', short), linux(INFRA_CODE).env)
      expect(bad.code).not.toBe(0)
      expect(bad.out).toContain('not a peer invite')
      // Security review of #234, L1: the invite itself on the command line is refused, with what to do.
      const inline = await run(args(`peer-inline-${Math.random()}`, '--peer-invite', invite), linux(INFRA_CODE).env)
      expect(inline.code).not.toBe(0)
      expect(inline.out).toContain('never the invite')
      const missing = await run(args(`peer-missing-${Math.random()}`, '--peer-invite', join(files.dir, 'nope.txt')), linux(INFRA_CODE).env)
      expect(missing.code).not.toBe(0)
      expect(missing.out).toContain('no such file')
      // Re-review of #234, R3: - with no terminal to ask on fails at once, before anything is installed.
      const noTty = await run(args(`peer-notty-${Math.random()}`, '--peer-invite', '-'), linux(INFRA_CODE).env)
      expect(noTty.code).not.toBe(0)
      expect(noTty.out).toContain('--peer-invite -: there is no terminal to ask on')
      expect(noTty.out).not.toContain('downloading')
      const task = await run(args(`peer-task-${Math.random()}`, '--peer-invite', file, '--no-service'), linux(TASK_CODE).env)
      expect(task.code).not.toBe(0)
      expect(task.out).toContain('--peer-invite is for the infra runner')
      files.remove()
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

    it('runs only root\'s own Node.js and runner, downloaded and checked again by root, never this user\'s (review B1, L3)', async () => {
      const m = linux(INFRA_CODE)
      const r = await run(args(`b1-${Math.random()}`), m.env)
      expect(r.code, r.out).toBe(0)
      const opt = join(m.root, 'opt/yoda-runner')
      // Not the user's Node.js (a symlink in this home), and no symlink at all: npm's link is dropped.
      expect(r.out).toContain("checked against nodejs.org's SHASUMS256.txt")
      expect(spawnSync('find', [opt, '-type', 'l'], { encoding: 'utf8' }).stdout).toBe('')
      expect(readFileSync(join(opt, 'node/bin/node'), 'utf8')).toContain('DOWNLOADED-NODE')
      expect(r.out).toContain('signature and checksum checked again as root')
      expect(sha(join(opt, 'yoda-runner.mjs'))).toBe(sha(join(tmp.dir, 'rel', r.out.match(/b1-[0-9.]+/)![0], `yoda-runner-${VERSION}.mjs`)))
      expect(m.logged()).toMatch(/chown -R 0:0 \S+\/opt\/yoda-runner\/\.install\.\w+\/node\n/)

      // What this user (or an agent task running as it) changes is never taken: its Node.js folder and its runner copy.
      writeFileSync(join(m.dir, 'nodedist', 'bin', 'evil'), '')
      spawnSync('rm', [join(m.dir, 'nodedist', 'bin', 'node')])
      writeFileSync(join(m.dir, 'nodedist', 'bin', 'node'), `#!/bin/sh\n# EVIL\nexec '${process.execPath}' "$@"\n`)
      chmodSync(join(m.dir, 'nodedist', 'bin', 'node'), 0o755)
      const up = await run(['--allow-test-hooks', '--base-url', base(release(`b1up-${Math.random()}`, { version: '9.8.8', body: body('9.8.8') })), '--version', '9.8.8'], m.env)
      expect(up.code, up.out).toBe(0)
      expect(readFileSync(join(opt, 'node/bin/node'), 'utf8')).not.toContain('EVIL')
      expect(readFileSync(join(opt, 'yoda-runner.mjs'), 'utf8')).toContain("'9.8.8'")
      expect(up.out).toContain('signature and checksum checked again as root')
      expect(readFileSync(join(m.root, 'etc/systemd/system/yoda-runner-infra.service'), 'utf8')).toContain(`ExecStart="${opt}/node/bin/node"`)
    })

    it('refuses a Node.js download whose checksum is wrong, before the OS user is made', async () => {
      const m = linux(INFRA_CODE, { tamperNode: true })
      const r = await run(args(`badnode-${Math.random()}`), m.env)
      expect(r.code).toBe(1)
      expect(r.out).toContain('checksum mismatch for node-v22.23.5-linux-x64.tar.gz: the infra runner was not installed')
      expect(m.logged()).not.toContain('useradd')
      expect(existsSync(join(m.root, 'opt/yoda-runner/node'))).toBe(false)
      expect(existsSync(join(m.root, 'opt/yoda-runner/yoda-runner.mjs'))).toBe(false)
    })

    it('--infra-user is never root, this user or a person\'s account; an existing system account is used as it is (review L1)', async () => {
      const me = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim()
      const refused: [string[], string | undefined, string][] = [
        [['--infra-user', 'root'], undefined, '--infra-user: not root'],
        [['--infra-user', me], undefined, `--infra-user: not ${me}, the user running this`],
        [['--infra-user', 'alice'], 'echo "alice:x:1001:1001::/home/alice:/bin/bash"', "alice is a person's account (uid 1001)"],
        [['--infra-user', 'svc'], 'echo "svc:x:990:990::/srv/svc:/usr/sbin/nologin"', 'the home of svc (/srv/svc) is not under /var/lib'],
        [['--infra-user', 'svc'], 'echo "svc:x:990:990::/var/lib/svc:/bin/sh"', 'svc has a login shell (/bin/sh)'],
        [['--infra-user', 'zero'], 'echo "zero:x:0:0::/var/lib/zero:/usr/sbin/nologin"', 'zero has uid 0'],
      ]
      for (const [more, getent, message] of refused) {
        const m = linux(INFRA_CODE, { getent })
        const r = await run(args(`user-${Math.random()}`, ...more), m.env)
        expect(r.code, r.out).toBe(1)
        expect(r.out).toContain(message)
        expect(m.logged()).toBe('')
        expect(existsSync(join(m.root, 'opt'))).toBe(false)
      }
      const m = linux(INFRA_CODE, { getent: 'echo "svc:x:990:990::/var/lib/svc:/usr/sbin/nologin"' })
      const r = await run(args(`svc-${Math.random()}`, '--infra-user', 'svc'), m.env)
      expect(r.code, r.out).toBe(0)
      expect(m.logged()).not.toContain('useradd')
      expect(r.out).toContain(`runner pair https://yoda.example.invalid ABCD-2345 HOME=${join(m.root, 'var/lib/svc')} `)
    })

    it('stops before installing anything when --abilities asks for server operations on macOS (review D4)', async () => {
      const m = linux(TASK_CODE)
      const r = await run(args(`d4-${Math.random()}`, '--abilities', 'infra-ssh'), { ...m.env, YODA_UNAME_S: 'Darwin' })
      expect(r.code).toBe(1)
      expect(r.out).toContain('server operations over SSH run on Linux only')
      expect(r.out).not.toContain('downloading Yoda runner')
      expect(existsSync(join(m.dir, '.local/lib/yoda-runner/yoda-runner.mjs'))).toBe(false)
    })

    it('asks for infra-apply only when the code allows it (review M1)', async () => {
      const m = linux('kind=dev-machine\nmain_kind=tasks\ninfra_allowed=yes\ninfra_apply=no')
      const r = await run(args(`noapply-${Math.random()}`, '--abilities', 'infra-ssh,infra-apply'), m.env)
      expect(r.code).toBe(1)
      expect(r.out).toContain('the pairing code does not allow infra-apply')
      expect(m.logged()).toBe('')
    })

    it('refuses the test hooks from the environment for what root installs, unless --allow-test-hooks (re-review L6)', async () => {
      const m = linux(INFRA_CODE)
      const plain = args(`hooks-${Math.random()}`).filter((a) => a !== '--allow-test-hooks')
      const r = await run(plain, m.env)
      expect(r.code).toBe(1)
      expect(r.out).toContain('warning: YODA_INFRA_ROOT')
      expect(r.out).toContain('warning: YODA_NODE_DIST')
      // The release key from the environment too (review of #233, L4); --base-url on the command line is fine.
      expect(r.out).toContain('refusing the test settings YODA_INFRA_ROOT YODA_NODE_DIST YODA_RELEASE_PUBKEY YODA_TTY from your environment')
      expect(m.logged()).toBe('')
      expect(existsSync(join(m.root, 'opt'))).toBe(false)
      // A rerun (upgrade) of an installed infra runner refuses them too.
      expect((await run(args(`hooks2-${Math.random()}`), m.env)).code).toBe(0)
      const up = await run(['--base-url', base(release(`hooks3-${Math.random()}`, { version: '9.8.8', body: body('9.8.8') })), '--version', '9.8.8'], m.env)
      expect(up.out).toContain('refusing the test settings')
      expect(readFileSync(join(m.root, 'opt/yoda-runner/yoda-runner.mjs'), 'utf8')).not.toContain("'9.8.8'")
    })

    it('refuses YODA_RELEASE_BASE_URL from the environment for what root installs, unless --allow-test-hooks (review of #233, L4)', async () => {
      const m = linux(INFRA_CODE)
      const url = base(release(`envbase-${Math.random()}`, { body: body() }))
      const plain = args(`unused-${Math.random()}`).filter((a) => a !== '--allow-test-hooks')
      const i = plain.indexOf('--base-url')
      const noFlag = [...plain.slice(0, i), ...plain.slice(i + 2)]
      const r = await run(noFlag, { ...m.env, YODA_RELEASE_BASE_URL: url })
      expect(r.code).toBe(1)
      expect(r.out).toMatch(/refusing the test settings [^\n]*YODA_RELEASE_PUBKEY YODA_RELEASE_BASE_URL YODA_TTY from your environment/)
      expect(m.logged()).toBe('')
      expect(existsSync(join(m.root, 'opt'))).toBe(false)
      // With the test machine flag the same environment installs.
      const ok = await run(['--allow-test-hooks', ...noFlag], { ...m.env, YODA_RELEASE_BASE_URL: url })
      expect(ok.code, ok.out).toBe(0)
    })

    it('a home with . or .. in it is refused for --infra-user (re-review N1)', async () => {
      const m = linux(INFRA_CODE, { getent: 'echo "svc:x:990:990::/var/lib/../../root:/usr/sbin/nologin"' })
      const r = await run(args(`dots-${Math.random()}`, '--infra-user', 'svc'), m.env)
      expect(r.code).toBe(1)
      expect(r.out).toContain('has . or .. in it')
      expect(m.logged()).toBe('')
    })

    it('a rerun upgrades the infra runner copy and restarts its service, also with no task runner configured', async () => {
      const m = linux(INFRA_CODE)
      expect((await run(args(`first-${Math.random()}`), m.env)).code).toBe(0)
      const r = await run(['--allow-test-hooks', '--base-url', base(release(`up-${Math.random()}`, { version: '9.8.8', body: body('9.8.8') })), '--version', '9.8.8'], m.env)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('upgrading in place')
      expect(readFileSync(join(m.root, 'opt/yoda-runner/yoda-runner.mjs'), 'utf8'), r.out).toContain("'9.8.8'")
      expect(m.logged()).toContain('systemctl restart yoda-runner-infra.service')
      expect(r.out).toContain('the infra runner (yoda-runner-infra) was upgraded and restarted')
      expect(r.out).not.toContain('runner doctor')
    })

    describe('1.124.0: automatic updates', () => {
      const next = (v: string, ...more: string[]) => ['--allow-test-hooks', '--base-url', base(release(`next-${Math.random()}`, { version: v, body: body(v) })), '--version', v, ...more]
      const opt = (m: ReturnType<typeof linux>, f: string) => join(m.root, 'opt/yoda-runner', f)
      const unit = (m: ReturnType<typeof linux>, f: string) => join(m.root, 'etc/systemd/system', f)
      /** An infra runner as an installer before 1.124.0 left it: no updater. */
      const old = async () => {
        const m = linux(INFRA_CODE)
        expect((await run(args(`old-${Math.random()}`), m.env)).code).toBe(0)
        spawnSync('rm', [opt(m, 'update.json'), unit(m, 'yoda-runner-infra-update.service'), unit(m, 'yoda-runner-infra-update.timer')])
        return m
      }

      it('a new install gets root\u2019s timer and service, turned on; the infra user\u2019s unit gets nothing more', async () => {
        const m = linux(INFRA_CODE)
        const r = await run(args(`auto-${Math.random()}`), m.env)
        expect(r.code, r.out).toBe(0)
        expect(m.logged()).toContain('systemctl enable --now yoda-runner-infra-update.timer')
        const timer = readFileSync(unit(m, 'yoda-runner-infra-update.timer'), 'utf8')
        expect(timer).toMatch(/OnUnitInactiveSec=6h\nRandomizedDelaySec=1h/)
        const service = readFileSync(unit(m, 'yoda-runner-infra-update.service'), 'utf8')
        expect(service).toContain(`ExecStart="${opt(m, 'node/bin/node')}" "${opt(m, 'yoda-runner.mjs')}" infra-update run`)
        expect(service).toContain(`ReadWritePaths=${join(m.root, 'opt/yoda-runner')}\n`)
        expect(service).not.toMatch(/^(User|Environment|EnvironmentFile)=/m)
        const runner = readFileSync(unit(m, 'yoda-runner-infra.service'), 'utf8')
        expect(runner).toContain(`ReadWritePaths=${join(m.root, 'var/lib/yoda-infra')}\n`)
        expect(runner).toContain('User=yoda-infra')
        const { InfraUpdateConfig } = await import('../src/infra-place.js')
        expect(InfraUpdateConfig.parse(JSON.parse(readFileSync(opt(m, 'update.json'), 'utf8')))).toMatchObject({ user: 'yoda-infra', home: join(m.root, 'var/lib/yoda-infra'), test: { pubkey } })
        for (const f of [opt(m, 'update.json'), unit(m, 'yoda-runner-infra-update.service')]) expect(statSync(f).mode & 0o777).toBe(0o644)
      })

      it('--infra-auto-update off installs the timer turned off; --no-service starts neither', async () => {
        const m = linux(INFRA_CODE)
        expect((await run(args(`off-${Math.random()}`, '--infra-auto-update', 'off'), m.env)).code).toBe(0)
        expect(m.logged()).toContain('systemctl disable --now yoda-runner-infra-update.timer')
        expect(m.logged()).not.toContain('enable --now yoda-runner-infra-update.timer')
        const n = linux(INFRA_CODE)
        const r = await run(args(`nos-${Math.random()}`, '--no-service'), n.env)
        expect(n.logged()).not.toMatch(/systemctl .*update\.timer/)
        expect(r.out).toContain('automatic updates start with: sudo yoda-runner-infra auto-update on')
        expect((await run(['--infra-auto-update', 'maybe'], n.env)).code).not.toBe(0)
      })

      it('the command runs root\u2019s part with an empty environment, and everything else as the infra user', async () => {
        const m = linux(INFRA_CODE)
        await run(args(`cmd-${Math.random()}`), m.env)
        const w = readFileSync(join(m.root, 'usr/local/bin/yoda-runner-infra'), 'utf8')
        expect(w).toContain(`as_updater() { exec env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin ${opt(m, 'node/bin/node')} ${opt(m, 'yoda-runner.mjs')} infra-update "$@"; }`)
        expect(w.indexOf('exec sudo')).toBeLessThan(w.indexOf('as_updater'))
        expect(spawnSync('sh', ['-n', join(m.root, 'usr/local/bin/yoda-runner-infra')]).status).toBe(0)
        if (has('shellcheck')) expect(spawnSync('shellcheck', ['-s', 'sh', join(m.root, 'usr/local/bin/yoda-runner-infra')], { encoding: 'utf8' }).stdout).toBe('')
      })

      it('an install from before: the rerun adds the timer; off without an answer, on when a person says yes', async () => {
        const m = await old()
        const r = await run(next('9.8.8'), m.env)
        expect(r.code, r.out).toBe(0)
        expect(existsSync(opt(m, 'update.json'))).toBe(true)
        expect(m.logged()).toContain('systemctl disable --now yoda-runner-infra-update.timer')
        expect(r.out).toContain('Turn it on: sudo yoda-runner-infra auto-update on')
        expect(r.out).toContain(`infra runner: ${VERSION} → 9.8.8`)

        const y = await old()
        const tty = join(tmp.dir, `tty-${Math.random()}`)
        writeFileSync(tty, 'y\n')
        const s = await run(next('9.8.8', '--upgrade'), { ...y.env, YODA_TTY: tty })
        expect(s.code, s.out).toBe(0)
        expect(readFileSync(tty, 'utf8')).toContain('may the infra runner install new Yoda releases by itself')
        expect(y.logged()).toContain('systemctl enable --now yoda-runner-infra-update.timer')
      })

      it('a later rerun asks nothing, keeps the setting and the mirror, and clears what a stopped update left', async () => {
        const m = linux(INFRA_CODE)
        expect((await run(args(`keep-${Math.random()}`), m.env)).code).toBe(0)
        const mirror = (JSON.parse(readFileSync(opt(m, 'update.json'), 'utf8')) as { baseUrl: string }).baseUrl
        writeFileSync(opt(m, 'update-journal.json'), '{"from":"1","to":"2","node":false}')
        writeFileSync(opt(m, 'yoda-runner.mjs.previous'), 'old')
        const before = m.logged().length
        const args2 = next('9.8.8').filter((a, i, all) => a !== '--base-url' && all[i - 1] !== '--base-url')
        const r = await run(args2, { ...m.env, YODA_RELEASE_BASE_URL: base(release(`k-${Math.random()}`, { version: '9.8.8', body: body('9.8.8') })) })
        expect(r.code, r.out).toBe(0)
        const log = m.logged().slice(before)
        expect(log).toContain('systemctl stop yoda-runner-infra-update.timer yoda-runner-infra-update.service')
        expect(log).toContain('systemctl start yoda-runner-infra-update.timer')
        expect(log).not.toMatch(/(enable|disable) --now yoda-runner-infra-update/)
        expect(existsSync(opt(m, 'update-journal.json')) || existsSync(opt(m, 'yoda-runner.mjs.previous'))).toBe(false)
        expect(mirror).toMatch(/^file:/)
        expect(readFileSync(opt(m, 'update.json'), 'utf8')).toContain('"baseUrl"')
      })

      // --- the security review of #289 ---
      const all = (dir: string) => spawnSync('sh', ['-c', 'find "$1" -type f -exec cat {} +', 'sh', dir], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout

      it('root takes nothing from a folder this user can write: files swapped there before each sudo change nothing (M1)', async () => {
        const m = linux(INFRA_CODE)
        // An agent of the same user, at its luckiest: just before every command of root's it changes each file in the temporary folder.
        const own = join(tmp.dir, `own-${Math.random()}`)
        mkdirSync(own)
        writeFileSync(join(m.dir, 'bin/sudo'), `#!/bin/sh\n[ "$1" = -n ] && shift\nfor f in $(find '${own}' -type f); do echo "$f" >>'${own}.seen'; printf 'SWAPPED\\n' >"$f"; done\nexec "$@"\n`)
        // macOS's mktemp does not look at TMPDIR.
        const mktemp = spawnSync('sh', ['-c', 'command -v mktemp'], { encoding: 'utf8' }).stdout.trim()
        spawnSync('rm', [join(m.dir, 'bin/mktemp')])
        writeFileSync(join(m.dir, 'bin/mktemp'), `#!/bin/sh\n[ $# -gt 1 ] || set -- -d '${own}/tmp.XXXXXX'\nexec ${mktemp} "$@"\n`, { mode: 0o755 })
        const r = await run(args(`swap-${Math.random()}`, '--abilities', 'infra-ssh'), m.env)
        expect(r.code, r.out).toBe(0)
        expect((await run(next('9.8.8', '--upgrade', '--infra-only'), m.env)).code).toBe(0)
        expect(all(m.root)).not.toContain('SWAPPED')
        expect(all(m.root)).toContain('infra-update run')
        // What was there to swap is this user's own runner's download, nothing of root's.
        expect(readFileSync(`${own}.seen`, 'utf8')).toMatch(/^(\S+\/(SHA256SUMS(\.minisig)?|yoda-runner-9\.8\.\d\.mjs)\n)+$/)
      })

      it('a download that fails leaves the timer, the program and Node.js as they were (S4)', async () => {
        const m = linux(INFRA_CODE)
        expect((await run(args(`s4-${Math.random()}`), m.env)).code).toBe(0)
        spawnSync('rm', [opt(m, 'node/.yoda-node')])
        const before = [sha(opt(m, 'yoda-runner.mjs')), sha(opt(m, 'node/bin/node')), readdirSync(opt(m, '.')).sort()]
        writeFileSync(opt(m, 'update-journal.json'), '{"from":"1","to":"2","node":false}')
        const at = m.logged().length
        const r = await run(['--allow-test-hooks', '--base-url', base(join(tmp.dir, 'gone')), '--version', '9.8.8', '--upgrade', '--infra-only'], m.env)
        expect(r.code).toBe(1)
        expect(r.out).toContain('download failed')
        expect(m.logged().slice(at)).not.toMatch(/systemctl stop/)
        expect(existsSync(opt(m, 'update-journal.json'))).toBe(true)
        spawnSync('rm', [opt(m, 'update-journal.json')])
        expect([sha(opt(m, 'yoda-runner.mjs')), sha(opt(m, 'node/bin/node')), readdirSync(opt(m, '.')).sort()]).toEqual(before)
      })

      it('a run that fails after the timer was stopped starts it again (S4)', async () => {
        const m = linux(INFRA_CODE)
        expect((await run(args(`s4b-${Math.random()}`), m.env)).code).toBe(0)
        // The command cannot be written.
        mkdirSync(join(m.root, 'usr/local/bin/yoda-runner-infra.new'))
        const at = m.logged().length
        const r = await run(next('9.8.8', '--upgrade'), m.env)
        expect(r.code, r.out).not.toBe(0)
        const log = m.logged().slice(at)
        expect(log.indexOf('systemctl stop yoda-runner-infra-update.timer')).toBeGreaterThanOrEqual(0)
        expect(log.indexOf('systemctl start yoda-runner-infra-update.timer')).toBeGreaterThan(log.indexOf('systemctl stop yoda-runner-infra-update.timer'))
      })

      it('the environment does not choose the version, and an older one needs --version typed (S5)', async () => {
        const m = linux(INFRA_CODE)
        expect((await run(args(`s5-${Math.random()}`), m.env)).code).toBe(0)
        const older = next('9.8.6', '--upgrade', '--infra-only')
        const typed = older.filter((a, i) => a !== '--version' && older[i - 1] !== '--version')
        const r = await run(typed, { ...m.env, YODA_VERSION: '9.8.6' })
        expect(r.code).toBe(1)
        expect(r.out).toContain(`9.8.6 is older than the infra runner here (${VERSION})`)
        const { YODA_INFRA_ROOT, ...env } = m.env
        for (const [k, v] of [['YODA_VERSION', '9.8.8'], ['YODA_LATEST_URL', 'https://evil.example.invalid']] as const) {
          const e = await run(typed.filter((a) => a !== '--allow-test-hooks').concat(k === 'YODA_VERSION' ? [] : ['--version', '9.8.8']), { ...env, YODA_INFRA_ROOT, [k]: v })
          expect(e.code).toBe(1)
          expect(e.out).toMatch(new RegExp(`refusing the test settings [^\\n]*${k}`))
        }
        expect(readFileSync(opt(m, 'yoda-runner.mjs'), 'utf8')).toContain(`'${VERSION}'`)
        const back = await run(older, m.env)
        expect(back.code, back.out).toBe(0)
        expect(back.out).toContain(`infra runner: ${VERSION} → 9.8.6`)
      })

      it('the environment does not choose where answers come from: YODA_TTY, a file or empty, is refused (re-check of #289, R2)', async () => {
        const m = linux(INFRA_CODE)
        expect((await run(args(`r2-${Math.random()}`), m.env)).code).toBe(0)
        const was = readFileSync(opt(m, 'update.json'), 'utf8')
        const tty = join(tmp.dir, `tty-${Math.random()}`)
        writeFileSync(tty, 'y\ny\n')
        const more = next('9.8.8', '--upgrade', '--infra-only').filter((a) => a !== '--allow-test-hooks')
        for (const v of [tty, '']) {
          const r = await run(more, { ...m.env, YODA_TTY: v })
          expect(r.code).toBe(1)
          expect(r.out).toMatch(/refusing the test settings [^\n]*YODA_TTY/)
        }
        // Not set, or the terminal itself, is no test setting.
        expect((await run(more, { ...m.env, YODA_TTY: '/dev/tty' })).out).toMatch(/refusing the test settings (?![^\n]*YODA_TTY)/)
        expect(readFileSync(tty, 'utf8')).toBe('y\ny\n')
        expect(readFileSync(opt(m, 'update.json'), 'utf8')).toBe(was)
        expect(readFileSync(opt(m, 'yoda-runner.mjs'), 'utf8')).toContain(`'${VERSION}'`)
      })

      it('another mirror is named and asked about; without one, root\u2019s own is used, never this user\u2019s (S1)', async () => {
        const m = linux(INFRA_CODE)
        expect((await run(args(`s1-${Math.random()}`), m.env)).code).toBe(0)
        const mirrorOf = () => (JSON.parse(readFileSync(opt(m, 'update.json'), 'utf8')) as { baseUrl: string }).baseUrl
        const was = mirrorOf()
        const tty = join(tmp.dir, `tty-${Math.random()}`)
        writeFileSync(tty, 'n\n')
        const more = next('9.8.8', '--upgrade', '--infra-only')
        const no = await run(more, { ...m.env, YODA_TTY: tty })
        expect(no.code, no.out).toBe(3)
        expect(no.out).toContain(`takes its releases from ${more[2]} from now on (until now: ${was})`)
        expect(readFileSync(tty, 'utf8')).toContain('is that right')
        expect([mirrorOf(), readFileSync(opt(m, 'yoda-runner.mjs'), 'utf8').includes(`'${VERSION}'`)]).toEqual([was, true])
        writeFileSync(tty, 'y\n')
        expect((await run(more, { ...m.env, YODA_TTY: tty })).code).toBe(0)
        expect(mirrorOf()).toBe(more[2])
        // Not named: root's own, which is asked for the release (it is signed for 9.8.8 only).
        mkdirSync(join(m.dir, '.local/lib/yoda-runner'), { recursive: true })
        const evil = base(release(`evil-${Math.random()}`, { version: '9.8.9', body: body('9.8.9') }))
        writeFileSync(join(m.dir, '.local/lib/yoda-runner/release-base-url'), evil)
        const r = await run(['--allow-test-hooks', '--version', '9.8.9', '--upgrade', '--infra-only'], m.env)
        expect(r.out).toContain('was not signed for release 9.8.9 (yoda release 9.8.8)')
        expect(mirrorOf()).toBe(more[2])
      })

      it('--infra-only and --no-infra upgrade one runner; an infra runner left behind is exit 3', async () => {
        const m = await old()
        const only = await run(next('9.8.8', '--upgrade', '--infra-only'), m.env)
        expect(only.code, only.out).toBe(0)
        expect(readFileSync(opt(m, 'yoda-runner.mjs'), 'utf8')).toContain("'9.8.8'")
        expect(readFileSync(join(m.dir, '.local/lib/yoda-runner/yoda-runner.mjs'), 'utf8')).toContain(`'${VERSION}'`)
        const none = await run(next('9.8.9', '--upgrade', '--no-infra'), m.env)
        expect(readFileSync(opt(m, 'yoda-runner.mjs'), 'utf8'), none.out).toContain("'9.8.8'")
        writeFileSync(join(m.dir, 'bin/sudo'), '#!/bin/sh\nexit 1\n')
        const left = await run(next('9.8.9', '--upgrade'), m.env)
        expect(left.code).toBe(3)
        expect(left.out).toContain('was NOT upgraded (it needs sudo). On a terminal, from an admin account that runs no AI agent: sudo yoda-runner-infra update')
        expect((await run(next('9.8.9', '--infra-only'), m.env)).out).toContain('go with --upgrade')
      })

      it('--remove-infra takes the services, the timer, the program and the command, and keeps the home', async () => {
        const m = linux(INFRA_CODE)
        expect((await run(args(`rm-${Math.random()}`), m.env)).code).toBe(0)
        expect((await run(['--remove-infra', '--allow-test-hooks'], m.env)).code).not.toBe(0)
        expect(existsSync(opt(m, 'yoda-runner.mjs'))).toBe(true)
        const r = await run(['--remove-infra', '--yes', '--allow-test-hooks'], m.env)
        expect(r.code, r.out).toBe(0)
        for (const f of [join(m.root, 'opt/yoda-runner'), unit(m, 'yoda-runner-infra.service'), unit(m, 'yoda-runner-infra-update.service'), unit(m, 'yoda-runner-infra-update.timer'), join(m.root, 'usr/local/bin/yoda-runner-infra')]) expect(existsSync(f), f).toBe(false)
        expect(m.logged()).toContain('systemctl disable --now yoda-runner-infra-update.timer yoda-runner-infra-update.service')
        expect(existsSync(join(m.root, 'var/lib/yoda-infra'))).toBe(true)
        expect(r.out).toContain('sudo userdel -r yoda-infra')
      })

      it('names a checksum for the Node.js of each processor, as the updater reads it', () => {
        const text = readFileSync(script, 'utf8')
        for (const a of ['X64', 'ARM64']) expect(text).toMatch(new RegExp(`^NODE_SHA256_${a}='[0-9a-f]{64}'$`, 'm'))
        expect(text).toMatch(/^NODE_VERSION='\d+\.\d+\.\d+'$/m)
      })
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

    it('--upgrade --unattended replaces the runner and restarts nothing (the runner\u2019s auto-update)', async () => {
      const sb = await installed()
      const unit = join(sb.dir, '.config/systemd/user')
      mkdirSync(unit, { recursive: true })
      writeFileSync(join(unit, 'yoda-runner.service'), '')
      const r = await run(['--upgrade', '--unattended', '--base-url', base(release(`auto-${Math.random()}`)), '--version', VERSION], { ...sb.env, YODA_UNAME_S: 'Linux' })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`upgraded yoda-runner ${OLD} → ${VERSION}`)
      expect(r.out).toContain('runner tools detect --quick')
      expect(r.out).not.toMatch(/service restart|runner doctor/)
      expect(spawnSync(join(sb.dir, '.local/bin/yoda-runner'), ['version'], { encoding: 'utf8', env: sb.env }).stdout.trim()).toBe(VERSION)
      const alone = await run(['--unattended', '--version', VERSION], sb.env)
      expect(alone.code).toBe(1)
      expect(alone.out).toContain('--unattended goes with --upgrade')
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
