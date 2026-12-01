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
function release(name: string, opts: { comment?: string; key?: string; tamper?: boolean; legacy?: boolean } = {}): string {
  const dir = join(tmp.dir, 'rel', name)
  mkdirSync(dir, { recursive: true })
  const mjs = join(dir, `yoda-runner-${VERSION}.mjs`)
  writeFileSync(mjs, `#!/usr/bin/env node\nif (process.argv[2] === 'version') console.log('${VERSION}')\nelse console.log('runner ' + process.argv.slice(2).join(' '))\n`)
  writeFileSync(join(dir, 'SHA256SUMS'), `${sha(mjs)}  yoda-runner-${VERSION}.mjs\n`)
  sign(opts.key ?? keyDir, join(dir, 'SHA256SUMS'), opts.comment ?? `yoda release ${VERSION}`, opts.legacy)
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
})
