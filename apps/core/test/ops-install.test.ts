import { execFile, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// ops/install/install.sh and ops/deploy/deploy.sh against a local fixture bundle, a minisign key generated here
// (never committed) and a stub `docker` that records its calls. CI installs curl, minisign and shellcheck
// (.gitlab-ci.yml and .github/workflows/ci.yml test jobs): with CI set these tests run and fail without them; a
// developer machine without them skips.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const has = (cmd: string) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0
const posix = process.platform !== 'win32'
const ci = !!process.env.CI
const canInstall = posix && has('minisign') && (has('curl') || has('wget'))
const gnuTar = spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout?.includes('GNU tar') ?? false

describe.runIf(ci)('CI has the installer test tools', () => {
  it.each([['minisign'], ['shellcheck'], ['tar']])('%s', (cmd) => {
    expect(has(cmd), `${cmd} is missing: install it in the CI test job`).toBe(true)
  })
  it('curl or wget', () => expect(has('curl') || has('wget')).toBe(true))
})

const DOCKER_STUB = `#!/bin/sh
echo "$*" >> "$FAKE/docker-calls"
# How compose would see the image prefix in the environment (set but empty wins over the --env-file values).
echo "\${YODA_IMAGE_PREFIX-(unset)}" >> "$FAKE/docker-prefix"
# FAKE_DENIED: this user may not use the daemon, unless it runs with the docker group (FAKE_IN_GROUP, set by the sg stub).
if [ -n "\${FAKE_DENIED:-}" ] && [ -z "\${FAKE_IN_GROUP:-}" ] && [ "$*" != 'compose version --short' ] && [ "$1" != --version ]; then
  echo 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock' >&2
  exit 1
fi
case "$1" in
  --version) echo "Docker version \${FAKE_ENGINE:-27.5.1}, build 0000000" ;;
  version) [ -z "\${FAKE_NO_DAEMON:-}" ] || exit 1; echo "\${FAKE_ENGINE:-27.5.1}" ;;
  login) ;;
  image) [ -z "\${FAKE_NO_IMAGE:-}" ] || exit 1 ;;
  # The built-in Keycloak's health (deploy.sh waits for it).
  inspect) echo "\${FAKE_KC_HEALTH:-healthy}" ;;
  compose)
    shift
    case " $* " in
      *" ps -q --status running proxy "*) [ -z "\${FAKE_PROXY_RUNNING:-}" ] || echo 0123456789ab ;;
      # A service in a restart loop (FAKE_RESTARTING), its state and its log.
      *" ps -a --status restarting --services "*) [ -z "\${FAKE_RESTARTING:-}" ] || echo "$FAKE_RESTARTING" ;;
      *" ps -a --format "*) echo restarting ;;
      *" logs --no-color --tail 30 "*) echo 'Fatal glibc error: CPU does not support x86-64-v2' ;;
      *" caddy validate "*) [ -z "\${FAKE_VALIDATE_FAIL:-}" ] || { echo 'Error: adapting config using caddyfile' >&2; exit 1; } ;;
      *" config --services "*) [ -z "\${FAKE_CONFIG_FAIL:-}" ] || { echo 'yaml: line 3: mapping values are not allowed in this context' >&2; exit 15; }; for svc in \${FAKE_SERVICES:-}; do echo "$svc"; done ;;
      *" exec -T proxy caddy reload "*) [ -z "\${FAKE_RELOAD_FAIL:-}" ] || { echo 'Error: loading new config' >&2; exit 1; } ;;
      *" exec -T proxy "*) echo "\${FAKE_PROXY_INFO:-internal portal.example.org 443}" ;;
      *" cp proxy:"*) [ -z "\${FAKE_NO_ROOT:-}" ] || exit 1; for a; do last=$a; done; echo 'PUBLIC ROOT' > "$last" ;;
      *" version --short "*) [ -z "\${FAKE_NO_COMPOSE:-}" ] || exit 1; echo "\${FAKE_COMPOSE:-2.29.1}" ;;
      *" config --images "*) echo "registry.example.org/group/yoda/core:1.2.0" ;;
      *" exec -T core "*) echo "\${FAKE_SETUP:-required}" ;;
      *" exec -T portal "*) exit "\${FAKE_READY:-0}" ;;
    esac
    ;;
esac
exit 0
`

function run(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  return new Promise<{ code: number; out: string }>((resolve) => {
    execFile(cmd, args, { cwd: opts.cwd, env: opts.env, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
      resolve({ code, out: `${stdout}${stderr}` })
    })
  })
}

/** A temp dir with the stub docker on PATH, and the env to run scripts with. */
function sandbox() {
  return baseSandbox()
}
function baseSandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'yoda-install-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'docker'), DOCKER_STUB)
  chmodSync(join(bin, 'docker'), 0o755)
  // This "server": its names and address as deploy.sh finds them for the built-in proxy (never the test machine's).
  writeFileSync(join(bin, 'hostname'), `#!/bin/sh\ncase "\${1:-}" in -f) echo yoda-01.example.org ;; -I) echo '192.0.2.10 10.9.0.1' ;; *) echo yoda-01 ;; esac\n`)
  writeFileSync(join(bin, 'ip'), `#!/bin/sh\necho '1.1.1.1 via 192.0.2.1 dev eth0 src 192.0.2.10 uid 1000'\n`)
  chmodSync(join(bin, 'hostname'), 0o755)
  chmodSync(join(bin, 'ip'), 0o755)
  // No terminal to ask on (YODA_TTY empty) and no known distribution, unless a test says otherwise: a developer's
  // terminal is never read, and nothing is ever installed on the machine running the tests.
  // The built-in proxy off unless a test turns it on (YODA_PROXY_ENABLED unset or true), and the ports of this
  // "server" free: its listening sockets are read from an empty YODA_PROC_NET, never the test machine's.
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    HOME: dir,
    FAKE: dir,
    YODA_TTY: '',
    YODA_OS_RELEASE: join(dir, 'no-os-release'),
    YODA_PROC_NET: join(dir, 'proc-net'),
    YODA_PROXY_ENABLED: 'false',
    // No /proc/cpuinfo of the test machine: the x86-64-v2 check is unknown (passes) unless a test gives a CPU.
    YODA_CPUINFO: join(dir, 'no-cpuinfo'),
  }
  const calls = () => (existsSync(join(dir, 'docker-calls')) ? readFileSync(join(dir, 'docker-calls'), 'utf8') : '')
  return { dir, env, calls }
}

/** A stub command in the sandbox's bin (first on PATH). */
function stub(dir: string, name: string, body: string) {
  writeFileSync(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(dir, 'bin', name), 0o755)
}
/** sudo that records what it was asked to run, and runs only mkdir and chown (unlocking a read-only parent first,
 * as root could write there), install and rm into the sandbox (YODA_SYSROOT), and the package-manager stubs:
 * never apt-get or anything else of the machine running the tests. `sudo -n true` fails with FAKE_SUDO_PASSWORD
 * (a password is needed); `-n` and `-v` go to sudo-checks, not sudo-calls. */
function writeSudo(dir: string, unlock = '') {
  stub(dir, 'sudo', `case "$1" in
  -n | -v) echo "$*" >> "$FAKE/sudo-checks"; [ "$1" = -v ] || [ -z "\${FAKE_SUDO_PASSWORD:-}" ]; exit ;;
esac
echo "$*" >> "$FAKE/sudo-calls"
for last; do :; done
case "$1" in
  mkdir | chown) ${unlock ? `chmod 755 '${unlock}'; ` : ''}exec "$@" ;;
  # the package-manager stubs (never the machine's own: they are not on a test's PATH then)
  env | apt-get | dnf) [ -x "$FAKE/bin/apt-get" ] || exit 0; exec "$@" ;;
  install | rm) case "$last" in "$FAKE"/*) exec "$@" ;; esac ;;
esac
exit 0`)
}

/** This "server"'s CPU: its architecture (YODA_CPU_ARCH, for `uname -m`) and a /proc/cpuinfo flags line (YODA_CPUINFO). */
const V2_FLAGS = 'fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov pat pse36 clflush mmx fxsr sse sse2 ht syscall nx lm rep_good nopl cpuid pni ssse3 cx16 sse4_1 sse4_2 popcnt hypervisor lahf_lm'
/** Proxmox/QEMU's default kvm64: x86-64 without SSSE3, SSE4.1/4.2, POPCNT or LAHF in long mode (CX16 is there). */
const KVM64_FLAGS = 'fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov pat pse36 clflush mmx fxsr sse sse2 syscall nx lm rep_good nopl cpuid pni cx16 hypervisor'
function cpu(flags: string, arch = 'x86_64') {
  const dir = mkdtempSync(join(tmpdir(), 'yoda-cpu-'))
  writeFileSync(join(dir, 'cpuinfo'), `processor\t: 0\nvendor_id\t: GenuineIntel\nmodel name\t: Common KVM processor\nflags\t\t: ${flags}\n\nprocessor\t: 1\nflags\t\t: ${flags}\n`)
  return { YODA_CPUINFO: join(dir, 'cpuinfo'), YODA_CPU_ARCH: arch }
}

const mode = (path: string) => (statSync(path).mode & 0o777).toString(8)

/** What deploy.sh pins when no bundle.env of the release names digests: the tags (empty, so compose does not warn). */
const NO_PINS = 'YODA_CORE_DIGEST=\nYODA_PORTAL_DIGEST=\nYODA_RUNNER_DIGEST=\nYODA_BACKUP_DIGEST=\n'
const digest = (c: string) => `sha256:${c.repeat(64)}`
const DIGESTS = { core: digest('a'), portal: digest('b'), runner: digest('c'), backup: digest('d') }
const digestsFile = (dir: string, d: Record<string, string> = DIGESTS) => {
  const f = join(dir, 'digests.txt')
  writeFileSync(f, Object.entries(d).map(([n, v]) => `${n} ${v}\n`).join(''))
  return f
}
/** What deploy.sh pins with the built-in proxy off: no `proxy` profile, YODA_PROXY_ENABLED empty (no extra hop). */
const OFF = 'COMPOSE_PROFILES=\nYODA_PROXY_ENABLED=\n'
/** With it on: the profile, `true`, and this "server"'s address, host names and CA name (the sandbox's stubs). */
const ON_PINS = 'COMPOSE_PROFILES=proxy\nYODA_PROXY_ENABLED=true\nYODA_PROXY_ADDRESS=192.0.2.10\nYODA_HOST_NAMES=yoda-01,yoda-01.example.org\nYODA_PROXY_CA_LABEL=yoda-01\n'
const PINS = Object.entries(DIGESTS).map(([n, v]) => `YODA_${n.toUpperCase()}_DIGEST=${v}\n`).join('')

describe.skipIf(!posix)('ops/deploy/deploy.sh (stub docker)', () => {
  const deploy = join(root, 'ops/deploy/deploy.sh')
  const PREFIX = { YODA_IMAGE_PREFIX: 'registry.example.org/group/yoda' }

  it('creates an empty .env (0600) when there is none, then init before migrate, and prints the setup hint', async () => {
    const s = sandbox()
    const work = join(s.dir, 'srv')
    mkdirSync(work)
    const r = await run('sh', [deploy], { cwd: work, env: { ...s.env, ...PREFIX, YODA_VERSION: '1.2.0' } })
    expect(r.code, r.out).toBe(0)
    expect(readFileSync(join(work, '.env'), 'utf8')).toBe('')
    expect(mode(join(work, '.env'))).toBe('600')
    expect(readFileSync(join(work, 'release.env'), 'utf8')).toBe(`YODA_VERSION=1.2.0\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n${NO_PINS}${OFF}`)
    const calls = s.calls()
    const at = (s: string) => calls.indexOf(s)
    expect(at('pull --quiet')).toBeGreaterThan(-1)
    expect(at('run --rm init')).toBeGreaterThan(at('pull --quiet'))
    expect(at('run --rm migrate')).toBeGreaterThan(at('run --rm init'))
    expect(at('up -d --no-build')).toBeGreaterThan(at('run --rm migrate'))
    expect(r.out).toContain('created an empty .env')
    expect(r.out).toContain('http://127.0.0.1:3000/setup')
    expect(r.out).toContain('exec core yoda-admin setup-token')
    // Never a volume: the bootstrap volume holds the master key.
    expect(calls).not.toMatch(/\bvolume\b|\bdown\b|\s-v(\s|$)/)
    rmSync(s.dir, { recursive: true, force: true })
  })

  it('keeps an existing .env and the pinned image prefix, and prints no hint once setup is done', async () => {
    const s = sandbox()
    writeFileSync(join(s.dir, '.env'), 'PORTAL_PORT=3100\nOIDC_ISSUER=https://sso.example.org/realms/yoda\n', { mode: 0o640 })
    writeFileSync(join(s.dir, 'release.env'), 'YODA_VERSION=1.1.0\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n')
    const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
    expect(r.code, r.out).toBe(0)
    expect(readFileSync(join(s.dir, '.env'), 'utf8')).toBe('PORTAL_PORT=3100\nOIDC_ISSUER=https://sso.example.org/realms/yoda\n')
    expect(mode(join(s.dir, '.env'))).toBe('640')
    expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`YODA_VERSION=1.2.0\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n${NO_PINS}${OFF}`)
    expect(r.out).not.toContain('created an empty .env')
    expect(r.out).not.toContain('/setup')
    expect(r.out).toContain('deploy: 1.2.0 ready')
    rmSync(s.dir, { recursive: true, force: true })
  })

  it('uses and pins the public GHCR images without an image prefix anywhere (never Docker Hub)', async () => {
    const s = sandbox()
    const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('YODA_IMAGE_PREFIX is not set: using the public release images, ghcr.io/tantee/yoda')
    expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`YODA_VERSION=1.2.0\nYODA_IMAGE_PREFIX=ghcr.io/tantee/yoda\n${NO_PINS}${OFF}`)
    rmSync(s.dir, { recursive: true, force: true })
  })

  const bundleEnv = (dir: string, version: string, prefix: string, pins = PINS) =>
    writeFileSync(join(dir, 'bundle.env'), `YODA_IMAGE_PREFIX=${prefix}\nYODA_VERSION=${version}\n${pins}`)

  it('pins the image digests of the bundle.env of the same release and prefix', async () => {
    const s = sandbox()
    bundleEnv(s.dir, '1.2.0', 'registry.example.org/group/yoda')
    const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('images pinned by digest (bundle.env of 1.2.0)')
    expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`YODA_VERSION=1.2.0\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n${PINS}${OFF}`)
    rmSync(s.dir, { recursive: true, force: true })
  })

  it('pins the digests of the same release under another prefix too (a mirror that copied the images)', async () => {
    const s = sandbox()
    bundleEnv(s.dir, '1.2.0', 'ghcr.io/tantee/yoda')
    const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
    expect(r.code, r.out).toBe(0)
    expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`YODA_VERSION=1.2.0\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n${PINS}${OFF}`)
    rmSync(s.dir, { recursive: true, force: true })
  })

  it('runs the tags for another release with YODA_DEPLOY_FILES_AS_IS=1 (the GitLab job), or with YODA_IGNORE_BUNDLE_DIGESTS=1 (with a warning)', async () => {
    for (const [version, env] of [
      ['1.1.0', { YODA_DEPLOY_FILES_AS_IS: '1' }],
      ['1.2.0', { YODA_IGNORE_BUNDLE_DIGESTS: '1' }],
    ] as const) {
      const s = sandbox()
      bundleEnv(s.dir, version, 'registry.example.org/group/yoda')
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...env, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
      expect(r.code, r.out).toBe(0)
      if (version === '1.2.0') expect(r.out).toContain('warning: YODA_IGNORE_BUNDLE_DIGESTS=1: running the 1.2.0 tags')
      expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`YODA_VERSION=1.2.0\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n${NO_PINS}${OFF}`)
      rmSync(s.dir, { recursive: true, force: true })
    }
  })

  it('another release than the unpacked bundle: hands over to the bundle\'s install.sh --upgrade, which fetches that release first', async () => {
    const s = sandbox()
    bundleEnv(s.dir, '1.1.0', 'registry.example.org/group/yoda')
    mkdirSync(join(s.dir, 'ops/install'), { recursive: true })
    // The bundle's install.sh, recording how it was called (the real one is tested below, with a signed fixture).
    writeFileSync(join(s.dir, 'ops/install/install.sh'), 'echo "install.sh $* (YODA_VERSION=$YODA_VERSION)" >> "$FAKE/install-calls"\n')
    let r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, YODA_VERSION: '1.2.0' } })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain("deploy: the files here are release 1.1.0's: fetching the signed bundle of 1.2.0 first")
    expect(readFileSync(join(s.dir, 'install-calls'), 'utf8')).toBe(`install.sh --upgrade --dir ${realpathSync(s.dir)} --version 1.2.0 (YODA_VERSION=1.2.0)\n`)
    expect(s.calls()).toBe('')
    expect(existsSync(join(s.dir, 'release.env'))).toBe(false)
    // Run by install.sh after the unpack (YODA_UPGRADING): no second hand-over.
    r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, YODA_VERSION: '1.2.0', YODA_UPGRADING: '1', FAKE_SETUP: 'done' } })
    expect(r.code, r.out).toBe(0)
    expect(readFileSync(join(s.dir, 'install-calls'), 'utf8').split('\n')).toHaveLength(2)
    // Without the bundle's install.sh: refused, naming the one-liner.
    rmSync(join(s.dir, 'ops'), { recursive: true })
    rmSync(join(s.dir, 'release.env'))
    r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, YODA_VERSION: '1.2.0' } })
    expect(r.code).toBe(2)
    expect(r.out).toContain(`install.sh | sh -s -- --dir ${realpathSync(s.dir)} --version 1.2.0`)
    expect(existsSync(join(s.dir, 'release.env'))).toBe(false)
    rmSync(s.dir, { recursive: true, force: true })
  })

  it('refuses a bundle.env of the release with a malformed digest, before touching anything', async () => {
    const s = sandbox()
    bundleEnv(s.dir, '1.2.0', 'registry.example.org/group/yoda', PINS.replace(DIGESTS.portal, 'sha256:nothex'))
    const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, YODA_VERSION: '1.2.0' } })
    expect(r.code).toBe(2)
    expect(r.out).toContain('bundle.env has no valid YODA_PORTAL_DIGEST')
    expect(s.calls()).toBe('')
    rmSync(s.dir, { recursive: true, force: true })
  })

  it('exits 3 when the images cannot be pulled, before pinning the release', async () => {
    const s = sandbox()
    const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, YODA_VERSION: '1.2.0', FAKE_NO_IMAGE: '1' } })
    expect(r.code).toBe(3)
    expect(r.out).toContain('docker login ghcr.io')
    expect(existsSync(join(s.dir, 'release.env'))).toBe(false)
    expect(s.calls()).not.toContain('run --rm init')
    rmSync(s.dir, { recursive: true, force: true })
  })

  it('accepts the prefix of an older install kept in .env, without pinning it in release.env', async () => {
    const s = sandbox()
    writeFileSync(join(s.dir, '.env'), 'YODA_IMAGE_PREFIX=registry.example.org/old/yoda\n')
    const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
    expect(r.code, r.out).toBe(0)
    expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`YODA_VERSION=1.2.0\n${NO_PINS}${OFF}`)
    rmSync(s.dir, { recursive: true, force: true })
  })

  it.each([['"registry.example.org/old/yoda"'], ["'registry.example.org/old/yoda'"], ['registry.example.org/old/yoda  # pinned']])(
    'accepts a quoted or commented prefix in .env (%s), as compose reads it',
    async (value) => {
      const s = sandbox()
      writeFileSync(join(s.dir, '.env'), `YODA_IMAGE_PREFIX=${value}\n`)
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
      expect(r.code, r.out).toBe(0)
      rmSync(s.dir, { recursive: true, force: true })
    },
  )

  it('takes an empty or quoted-empty prefix in .env as none: the GHCR images, pinned over it in release.env', async () => {
    const s = sandbox()
    writeFileSync(join(s.dir, '.env'), 'YODA_IMAGE_PREFIX=""\n')
    const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
    expect(r.code, r.out).toBe(0)
    expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toContain('YODA_IMAGE_PREFIX=ghcr.io/tantee/yoda\n')
    rmSync(s.dir, { recursive: true, force: true })
  })

  it('uses PORTAL_PORT from .env in the hint and pins a given image prefix', async () => {
    const s = sandbox()
    writeFileSync(join(s.dir, '.env'), 'PORTAL_PORT=3100\n')
    const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, YODA_VERSION: '1.2.0', YODA_IMAGE_PREFIX: 'registry.example.org/x/yoda' } })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('http://127.0.0.1:3100/setup')
    expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toContain('YODA_IMAGE_PREFIX=registry.example.org/x/yoda\n')
    rmSync(s.dir, { recursive: true, force: true })
  })

  describe('with the built-in HTTPS proxy (on by default since 1.4.0)', () => {
    // YODA_PROXY_ENABLED: unset in the environment (the sandbox's `false` taken away, so .env decides, as on a host)
    // for AUTO; `true` for ON.
    const AUTO = { FAKE_SERVICES: 'init migrate core portal proxy' }
    const ON = { ...AUTO, YODA_PROXY_ENABLED: 'true' }
    const sandbox = () => {
      const s = baseSandbox()
      delete s.env.YODA_PROXY_ENABLED
      return s
    }
    const OFF_SERVICES = { FAKE_SERVICES: 'init migrate core portal' }
    const OLD = 'YODA_VERSION=1.1.0\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n'
    const NEW = `YODA_VERSION=1.2.0\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n${NO_PINS}`
    /** deploy.sh stopped before pulling (or before pinning): release.env is the old one, no .next is left. */
    const unchanged = (dir: string, calls: string, old = OLD) => {
      expect(readFileSync(join(dir, 'release.env'), 'utf8')).toBe(old)
      expect(existsSync(join(dir, 'release.env.next'))).toBe(false)
      expect(calls).not.toContain('run --rm init')
      expect(calls).not.toContain('up -d')
    }
    /** A listening socket on this "server" (the /proc/net/tcp line of 0.0.0.0:<port>). */
    const listening = (dir: string, port: number) => {
      mkdirSync(join(dir, 'proc-net'), { recursive: true })
      const hex = port.toString(16).toUpperCase().padStart(4, '0')
      writeFileSync(join(dir, 'proc-net/tcp'), `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 00000000:${hex} 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1 0 100 0 0 10 0\n`)
    }

    it('a new install: on, pinned with the server address and host names, validated first, the root copied, https://<address>/setup', async () => {
      const s = sandbox()
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...AUTO, YODA_VERSION: '1.2.0' } })
      expect(r.code, r.out).toBe(0)
      expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`${NEW}${ON_PINS}`)
      const calls = s.calls()
      const at = (x: string) => calls.indexOf(x)
      expect(at('run --rm --no-deps -T proxy caddy validate --config /etc/caddy/yoda/Caddyfile --adapter caddyfile')).toBeGreaterThan(at('pull --quiet'))
      expect(at('run --rm init')).toBeGreaterThan(at('caddy validate'))
      const reload = at('exec -T proxy caddy reload --config /etc/caddy/yoda/Caddyfile --adapter caddyfile --force')
      expect(reload).toBeGreaterThan(at('up -d --no-build'))
      expect(at('cp proxy:/data/caddy/pki/authorities/local/root.crt proxy/root.crt.next')).toBeGreaterThan(reload)
      expect(readFileSync(join(s.dir, 'proxy/root.crt'), 'utf8')).toBe('PUBLIC ROOT\n')
      expect(mode(join(s.dir, 'proxy/root.crt'))).toBe('644')
      expect(existsSync(join(s.dir, 'proxy/root.crt.next'))).toBe(false)
      for (const d of ['proxy/certs', 'proxy/sites']) expect(statSync(join(s.dir, d)).isDirectory(), d).toBe(true)
      expect(r.out).toContain('built-in HTTPS proxy settings checked')
      expect(r.out).toContain('built-in HTTPS proxy on: https://192.0.2.10 (and every other address and name of this host, on ports 80 and 443)')
      expect(r.out).toContain('deploy: setup is not finished. Open the setup wizard: https://192.0.2.10/setup')
      expect(r.out).toContain('The browser warns about the certificate')
      expect(r.out).toContain('https://192.0.2.10/api/proxy/root.crt')
      expect(r.out).toContain('sudo ufw allow 80,443/tcp')
      expect(r.out).toContain('exec core yoda-admin setup-token')
      expect(r.out).not.toContain('ssh -L')
      expect(r.out).not.toContain('stays off')
      // .env is never changed.
      expect(readFileSync(join(s.dir, '.env'), 'utf8')).toBe('')
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('upgrading an install deployed without it: ports 80 and 443 free, so it turns on and says so, with the address', async () => {
      const s = sandbox()
      writeFileSync(join(s.dir, 'release.env'), `${OLD}YODA_PROXY_ENABLED=\n`)
      writeFileSync(join(s.dir, '.env'), 'PORTAL_URL=https://portal.example.org\n')
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...AUTO, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
      expect(r.code, r.out).toBe(0)
      expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`${NEW}${ON_PINS}`)
      expect(r.out).toContain('deploy: the built-in HTTPS proxy is now ENABLED on this install (the default since 1.4.0; ports 80 and 443 were free): https://192.0.2.10, public URL https://portal.example.org')
      expect(r.out).toContain('To turn it off again: YODA_PROXY_ENABLED=false in .env')
      expect(s.calls()).toContain('caddy validate')
      expect(r.out).not.toContain('stays off')
      // A release.env from before 1.1.0 (no line at all) is an install without it too; while setup is not finished
      // the address of the wizard is printed.
      const old = sandbox()
      writeFileSync(join(old.dir, 'release.env'), OLD)
      const o = await run('sh', [deploy], { cwd: old.dir, env: { ...old.env, ...PREFIX, ...AUTO, YODA_VERSION: '1.2.0' } })
      expect(o.code, o.out).toBe(0)
      expect(o.out).toContain('is now ENABLED on this install')
      expect(o.out).toContain('Open the setup wizard: https://192.0.2.10/setup')
      // The next deploy keeps it on (pinned), also with a port now held by the proxy itself.
      listening(s.dir, 443)
      const again = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...AUTO, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done', FAKE_PROXY_RUNNING: '1' } })
      expect(again.code, again.out).toBe(0)
      expect(again.out).not.toContain('now ENABLED')
      expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toContain('YODA_PROXY_ENABLED=true\n')
      rmSync(s.dir, { recursive: true, force: true })
      rmSync(old.dir, { recursive: true, force: true })
    })

    it('upgrading an install deployed without it: a port taken (or a portal published beyond the host), so it stays off and says why and how', async () => {
      for (const port of [80, 443]) {
        const s = sandbox()
        writeFileSync(join(s.dir, 'release.env'), `${OLD}YODA_PROXY_ENABLED=\n`)
        listening(s.dir, port)
        const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...AUTO, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
        expect(r.code, r.out).toBe(0)
        expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`${NEW}${OFF}`)
        expect(r.out).toContain(`the built-in HTTPS proxy (the default since 1.4.0) stays off on this install: port ${port} is already in use on this host`)
        expect(r.out).toContain('then deploy again; it turns on by itself')
        expect(r.out).toContain('YODA_PROXY_ENABLED=false in .env')
        expect(s.calls()).not.toContain('caddy')
        // Freed: the next deploy turns it on.
        rmSync(join(s.dir, 'proc-net'), { recursive: true, force: true })
        const next = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...AUTO, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
        expect(next.code, next.out).toBe(0)
        expect(next.out).toContain('is now ENABLED on this install')
        rmSync(s.dir, { recursive: true, force: true })
      }
      // Held by this install's own proxy container (turned off but not removed): not someone else's, so it turns on.
      const own = sandbox()
      writeFileSync(join(own.dir, 'release.env'), `${OLD}YODA_PROXY_ENABLED=\n`)
      listening(own.dir, 443)
      const o = await run('sh', [deploy], { cwd: own.dir, env: { ...own.env, ...PREFIX, ...AUTO, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done', FAKE_PROXY_RUNNING: '1' } })
      expect(o.code, o.out).toBe(0)
      expect(o.out).toContain('is now ENABLED on this install')
      rmSync(own.dir, { recursive: true, force: true })
      const b = sandbox()
      writeFileSync(join(b.dir, 'release.env'), `${OLD}YODA_PROXY_ENABLED=\n`)
      writeFileSync(join(b.dir, '.env'), 'PORTAL_BIND=10.0.0.5\nYODA_TRUSTED_PROXY_HOPS=2\n')
      const r = await run('sh', [deploy], { cwd: b.dir, env: { ...b.env, ...PREFIX, ...AUTO, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('stays off on this install: PORTAL_BIND or CORE_BIND in .env publishes the portal or core beyond this host')
      expect(readFileSync(join(b.dir, 'release.env'), 'utf8')).toBe(`${NEW}${OFF}`)
      rmSync(b.dir, { recursive: true, force: true })
    })

    it('upgrading with YODA_PROXY_ENABLED=false (or --no-proxy) stays off silently, even with the ports free', async () => {
      const s = sandbox()
      writeFileSync(join(s.dir, 'release.env'), `${OLD}YODA_PROXY_ENABLED=\n`)
      writeFileSync(join(s.dir, '.env'), 'YODA_PROXY_ENABLED=false\n')
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...AUTO, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
      expect(r.code, r.out).toBe(0)
      expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`${NEW}${OFF}`)
      expect(r.out).not.toMatch(/stays off|now ENABLED/)
      expect(s.calls()).not.toContain('caddy')
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('an install made with --with-proxy (COMPOSE_PROFILES=proxy in .env) stays on; its .env settings are noted as imported', async () => {
      const s = sandbox()
      writeFileSync(join(s.dir, '.env'), 'COMPOSE_PROFILES="runner, proxy"\nYODA_PROXY_DOMAIN=portal.example.org\nYODA_PROXY_CERT_MODE=internal\n')
      writeFileSync(join(s.dir, 'release.env'), `${OLD}YODA_PROXY_ENABLED=true\n`)
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...AUTO, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
      expect(r.code, r.out).toBe(0)
      // The CA keeps the name it was made with: the old domain.
      expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`${NEW}${ON_PINS.replace('COMPOSE_PROFILES=proxy', 'COMPOSE_PROFILES=runner,proxy').replace('CA_LABEL=yoda-01', 'CA_LABEL=portal.example.org')}`)
      expect(r.out).toContain('note: YODA_PROXY_DOMAIN is set in .env: it is imported into Network/HTTPS (System settings) and locked there')
      expect(r.out).toContain('note: YODA_PROXY_CERT_MODE is set in .env')
      expect(readFileSync(join(s.dir, '.env'), 'utf8')).toContain('YODA_PROXY_DOMAIN=portal.example.org\n')
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('YODA_PROXY_ENABLED=false keeps it off, the other profiles pinned as they are', async () => {
      const s = sandbox()
      writeFileSync(join(s.dir, '.env'), 'YODA_PROXY_ENABLED=false\nCOMPOSE_PROFILES=runner\n')
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...AUTO, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
      expect(r.code, r.out).toBe(0)
      expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`${NEW}COMPOSE_PROFILES=runner\nYODA_PROXY_ENABLED=\n`)
      expect(s.calls()).not.toContain('caddy')
      expect(s.calls()).not.toContain('cp proxy:')
      expect(existsSync(join(s.dir, 'proxy'))).toBe(false)
      expect(r.out).not.toContain('stays off')
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('names a port other than 443 in the address', async () => {
      const s = sandbox()
      writeFileSync(join(s.dir, '.env'), 'YODA_PROXY_HTTP_PORT=8080\nYODA_PROXY_HTTPS_PORT=8443\n')
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...ON, YODA_VERSION: '1.2.0' } })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('built-in HTTPS proxy on: https://192.0.2.10:8443 (and every other address and name of this host, on ports 8080 and 8443)')
      expect(r.out).toContain('Open the setup wizard: https://192.0.2.10:8443/setup')
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('takes YODA_PROXY_ADDRESS and YODA_HOST_NAMES from .env, and refuses an address it cannot use', async () => {
      const s = sandbox()
      writeFileSync(join(s.dir, '.env'), 'YODA_PROXY_ADDRESS=203.0.113.7\nYODA_HOST_NAMES=Yoda.Example.org\n')
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...ON, YODA_VERSION: '1.2.0' } })
      expect(r.code, r.out).toBe(0)
      expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toContain('YODA_PROXY_ADDRESS=203.0.113.7\nYODA_HOST_NAMES=yoda.example.org\nYODA_PROXY_CA_LABEL=yoda.example.org\n')
      expect(r.out).toContain('Open the setup wizard: https://203.0.113.7/setup')
      const bad = sandbox()
      writeFileSync(join(bad.dir, 'release.env'), OLD)
      const b = await run('sh', [deploy], { cwd: bad.dir, env: { ...bad.env, ...ON, YODA_PROXY_ADDRESS: 'https://x/', YODA_VERSION: '1.2.0' } })
      expect(b.code).toBe(2)
      expect(b.out).toContain("YODA_PROXY_ADDRESS must be this server's IPv4 address or host name")
      unchanged(bad.dir, bad.calls())
      rmSync(s.dir, { recursive: true, force: true })
      rmSync(bad.dir, { recursive: true, force: true })
    })

    it('refuses ports 80 or 443 taken by something else, before pulling; never when the proxy itself holds them', async () => {
      for (const port of [80, 443]) {
        const s = sandbox()
        writeFileSync(join(s.dir, 'release.env'), OLD)
        listening(s.dir, port)
        const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...ON, YODA_VERSION: '1.2.0' } })
        expect(r.code).toBe(2)
        expect(r.out).toContain(`port ${port} is already in use on this host`)
        expect(r.out).toContain('YODA_PROXY_ENABLED=false in .env')
        expect(s.calls()).not.toContain('pull')
        unchanged(s.dir, s.calls())
        rmSync(s.dir, { recursive: true, force: true })
      }
      const s = sandbox()
      listening(s.dir, 443)
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...ON, YODA_VERSION: '1.2.0', FAKE_PROXY_RUNNING: '1', FAKE_SETUP: 'done' } })
      expect(r.code, r.out).toBe(0)
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('stops before release.env or anything running is replaced when caddy validate refuses the configuration (exit 2)', async () => {
      const s = sandbox()
      writeFileSync(join(s.dir, 'release.env'), OLD)
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...ON, YODA_VERSION: '1.2.0', FAKE_VALIDATE_FAIL: '1' } })
      expect(r.code).toBe(2)
      expect(r.out).toContain("the built-in HTTPS proxy's configuration is invalid")
      expect(r.out).toContain('Error: adapting config using caddyfile')
      expect(r.out).toContain('release.env and the running containers are unchanged')
      expect(s.calls().indexOf('caddy validate')).toBeGreaterThan(s.calls().indexOf('pull --quiet'))
      unchanged(s.dir, s.calls())
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('fails (exit 1) when the proxy does not take the reloaded configuration', async () => {
      const s = sandbox()
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...ON, YODA_VERSION: '1.2.0', FAKE_RELOAD_FAIL: '1' } })
      expect(r.code).toBe(1)
      expect(r.out).toContain('Error: loading new config')
      expect(r.out).toContain('the built-in HTTPS proxy did not reload its configuration')
      expect(r.out).toContain(`in ${realpathSync(s.dir)}: docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml restart proxy`)
      expect(r.out).toContain('deploy: proxy is restarting; the last 30 lines of its log:')
      expect(r.out).toContain('logs --tail 200 proxy')
      expect(s.calls().match(/caddy reload/g)?.length).toBe(6)
      rmSync(s.dir, { recursive: true, force: true })
    }, 60_000)

    it.each([
      ['.env', 'COMPOSE_PROFILES=proxy\n', {}],
      ['.env', 'COMPOSE_PROFILES="runner, proxy"\n', {}],
      ['env', '', { COMPOSE_PROFILES: 'proxy' }],
      ['env', '', { YODA_PROXY_ENABLED: 'true' }],
    ])('refuses the proxy with compose files that have no proxy service (%s %j %j), before pulling', async (_where, dotenv, env) => {
      const s = sandbox()
      writeFileSync(join(s.dir, '.env'), dotenv)
      writeFileSync(join(s.dir, 'release.env'), OLD)
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...OFF_SERVICES, ...env, YODA_VERSION: '1.0.0' } })
      expect(r.code).toBe(2)
      expect(r.out).toContain('the compose files of 1.0.0 have no proxy service: it came with release 1.1.0')
      expect(s.calls()).not.toContain('pull')
      unchanged(s.dir, s.calls())
      rmSync(s.dir, { recursive: true, force: true })
    })

    it.each([
      ['a word other than true or false (.env)', 'YODA_PROXY_ENABLED=yes\n', {}, /YODA_PROXY_ENABLED must be true or false \(or not set: on\), not: yes/],
      ['a word other than true or false (env)', '', { YODA_PROXY_ENABLED: '1' }, /YODA_PROXY_ENABLED must be true or false/],
      ['false with the proxy profile', 'COMPOSE_PROFILES=proxy\n', { YODA_PROXY_ENABLED: 'false' }, /YODA_PROXY_ENABLED=false, but COMPOSE_PROFILES in \.env names the built-in HTTPS proxy/],
    ])('refuses %s, before pulling', async (_name, dotenv, env, message) => {
      const s = sandbox()
      writeFileSync(join(s.dir, '.env'), dotenv)
      writeFileSync(join(s.dir, 'release.env'), OLD)
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...AUTO, ...env, YODA_VERSION: '1.2.0' } })
      expect(r.code).toBe(2)
      expect(r.out).toMatch(message)
      expect(s.calls()).not.toContain('pull')
      unchanged(s.dir, s.calls())
      rmSync(s.dir, { recursive: true, force: true })
    })

    describe('the built-in Keycloak (section 4c)', () => {
      const KC = { FAKE_SERVICES: 'init migrate core portal proxy keycloak' }
      it('YODA_KEYCLOAK_ENABLED=true pins its profile and the variable, waits for it and says where its console is (never the password)', async () => {
        const s = sandbox()
        writeFileSync(join(s.dir, '.env'), 'YODA_KEYCLOAK_ENABLED=true\n')
        const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...KC, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
        expect(r.code, r.out).toBe(0)
        expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`${NEW}COMPOSE_PROFILES=proxy,keycloak\nYODA_PROXY_ENABLED=true\nYODA_KEYCLOAK_ENABLED=true\nYODA_PROXY_ADDRESS=192.0.2.10\nYODA_HOST_NAMES=yoda-01,yoda-01.example.org\nYODA_PROXY_CA_LABEL=yoda-01\n`)
        expect(r.out).toContain('deploy: built-in Keycloak ready')
        expect(r.out).toContain('admin console https://192.0.2.10/auth/admin/')
        expect(r.out).toContain(`in ${realpathSync(s.dir)}, with: docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml exec -T keycloak cat /var/lib/yoda-keycloak/admin-password`)
        expect(r.out).not.toMatch(/(^|[\s(:'])dc [a-z]/m)
        rmSync(s.dir, { recursive: true, force: true })
      })

      it('pins a checksum of the Yoda themes, which changes with them (Keycloak recreated, CSS links cache-busted)', async () => {
        const s = sandbox()
        writeFileSync(join(s.dir, '.env'), 'YODA_KEYCLOAK_ENABLED=true\n')
        mkdirSync(join(s.dir, 'infra/keycloak/themes/yoda/login'), { recursive: true })
        writeFileSync(join(s.dir, 'infra/keycloak/themes/yoda/login/theme.properties'), 'parent=base\n')
        const env = { ...s.env, ...PREFIX, ...KC, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' }
        const rev = () => /^YODA_KEYCLOAK_THEME_REV=(\d+)$/m.exec(readFileSync(join(s.dir, 'release.env'), 'utf8'))?.[1]
        expect((await run('sh', [deploy], { cwd: s.dir, env })).code).toBe(0)
        const first = rev()
        expect(first).toMatch(/^\d+$/)
        expect((await run('sh', [deploy], { cwd: s.dir, env })).code).toBe(0)
        expect(rev()).toBe(first)
        writeFileSync(join(s.dir, 'infra/keycloak/themes/yoda/login/theme.properties'), 'parent=base\nlocales=th,en\n')
        expect((await run('sh', [deploy], { cwd: s.dir, env })).code).toBe(0)
        expect(rev()).not.toBe(first)
        rmSync(s.dir, { recursive: true, force: true })
      })

      it('the profile in COMPOSE_PROFILES turns it on too; off, nothing about it is pinned', async () => {
        const s = sandbox()
        writeFileSync(join(s.dir, '.env'), 'COMPOSE_PROFILES=keycloak,runner\n')
        const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...KC, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
        expect(r.code, r.out).toBe(0)
        expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toContain('COMPOSE_PROFILES=runner,proxy,keycloak\nYODA_PROXY_ENABLED=true\nYODA_KEYCLOAK_ENABLED=true\n')
        const off = sandbox()
        writeFileSync(join(off.dir, '.env'), 'YODA_KEYCLOAK_ENABLED=false\n')
        const r2 = await run('sh', [deploy], { cwd: off.dir, env: { ...off.env, ...PREFIX, ...KC, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
        expect(r2.code, r2.out).toBe(0)
        expect(readFileSync(join(off.dir, 'release.env'), 'utf8')).not.toContain('KEYCLOAK')
        expect(r2.out).not.toContain('Keycloak')
        rmSync(s.dir, { recursive: true, force: true })
        rmSync(off.dir, { recursive: true, force: true })
      })

      it.each([
        ['without the built-in proxy', 'YODA_KEYCLOAK_ENABLED=true\nYODA_PROXY_ENABLED=false\n', /the built-in Keycloak \(YODA_KEYCLOAK_ENABLED=true\) is served by the built-in HTTPS proxy/],
        ['with an external database', 'YODA_KEYCLOAK_ENABLED=true\nDATABASE_URL=postgres://yoda:x@db.example.org:5432/yoda\n', /keeps its database in the bundled Postgres/],
        ['a word other than true or false', 'YODA_KEYCLOAK_ENABLED=yes\n', /YODA_KEYCLOAK_ENABLED must be true or false/],
        ['false with its profile', 'YODA_KEYCLOAK_ENABLED=false\nCOMPOSE_PROFILES=keycloak\n', /COMPOSE_PROFILES in \.env names the built-in Keycloak/],
      ])('refuses it %s, before pulling', async (_name, dotenv, message) => {
        const s = sandbox()
        writeFileSync(join(s.dir, '.env'), dotenv)
        writeFileSync(join(s.dir, 'release.env'), OLD)
        const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...KC, YODA_VERSION: '1.2.0' } })
        expect(r.code, r.out).toBe(2)
        expect(r.out).toMatch(message)
        unchanged(s.dir, s.calls())
        rmSync(s.dir, { recursive: true, force: true })
      })

      it('fails the deploy when Keycloak does not get healthy, with the last lines of its log and the full compose command', async () => {
        const s = sandbox()
        writeFileSync(join(s.dir, '.env'), 'YODA_KEYCLOAK_ENABLED=true\n')
        const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...KC, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done', FAKE_KC_HEALTH: 'starting', FAKE_RESTARTING: 'keycloak', KEYCLOAK_READY_TIMEOUT: '0' } })
        expect(r.code).toBe(1)
        expect(r.out).toContain('the built-in Keycloak is not ready after 0s')
        expect(r.out).toContain("deploy: keycloak is restarting; the last 30 lines of its log:\n  | Fatal glibc error: CPU does not support x86-64-v2")
        expect(s.calls()).toContain('logs --no-color --tail 30 keycloak')
        expect(r.out).toContain(`in ${realpathSync(s.dir)}: docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml logs --tail 200 keycloak`)
        expect(r.out).toContain('Prefix sudo, or log out and back in first')
        expect(r.out).not.toMatch(/(^|[\s(:'])dc [a-z]/m)
        rmSync(s.dir, { recursive: true, force: true })
      })

      it('shows any restarting service\'s log when the portal is not ready', async () => {
        const s = sandbox()
        const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...KC, YODA_VERSION: '1.2.0', FAKE_READY: '1', FAKE_RESTARTING: 'core', READY_TIMEOUT: '0' } })
        expect(r.code).toBe(1)
        expect(r.out).toContain('deploy: core is restarting; the last 30 lines of its log:')
        expect(r.out).toContain('logs --tail 200 core')
        rmSync(s.dir, { recursive: true, force: true })
      })

      it('refuses it on an x86-64 CPU without x86-64-v2 (a VM\'s kvm64), before pulling, naming the missing flags and the fix', async () => {
        const s = sandbox()
        writeFileSync(join(s.dir, '.env'), 'YODA_KEYCLOAK_ENABLED=true\n')
        writeFileSync(join(s.dir, 'release.env'), OLD)
        const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...KC, ...cpu(KVM64_FLAGS), YODA_VERSION: '1.2.0' } })
        expect(r.code, r.out).toBe(2)
        expect(r.out).toContain("the built-in Keycloak needs an x86-64-v2 CPU, and this server's CPU model lacks lahf_lm popcnt sse4_1 sse4_2 ssse3")
        expect(r.out).toContain("set the VM's CPU type to 'host' or 'x86-64-v2-AES'")
        expect(r.out).toContain('in VMware raise the EVC mode')
        expect(s.calls()).not.toContain('pull')
        unchanged(s.dir, s.calls())
        rmSync(s.dir, { recursive: true, force: true })
      })

      it.each([
        ['an x86-64-v2 CPU', V2_FLAGS, 'x86_64'],
        ['arm64 (no x86 flags)', 'fp asimd evtstrm aes pmull sha1 sha2 crc32 atomics', 'aarch64'],
      ])('deploys it on %s', async (_name, flags, arch) => {
        const s = sandbox()
        writeFileSync(join(s.dir, '.env'), 'YODA_KEYCLOAK_ENABLED=true\n')
        const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...KC, ...cpu(flags, arch), YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
        expect(r.code, r.out).toBe(0)
        expect(r.out).toContain('deploy: built-in Keycloak ready')
        rmSync(s.dir, { recursive: true, force: true })
      })

      it('never checks the CPU without the built-in Keycloak (the other images run on any x86-64)', async () => {
        const s = sandbox()
        const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...KC, ...cpu(KVM64_FLAGS), YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
        expect(r.code, r.out).toBe(0)
        expect(r.out).not.toContain('x86-64-v2')
        rmSync(s.dir, { recursive: true, force: true })
      })
    })

    it('accepts YODA_PROXY_ENABLED=true in .env, and warns about hops other than 2', async () => {
      const s = sandbox()
      writeFileSync(join(s.dir, '.env'), 'YODA_PROXY_ENABLED=true\nYODA_TRUSTED_PROXY_HOPS=1\n')
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...AUTO, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('warning: YODA_TRUSTED_PROXY_HOPS=1 while the built-in HTTPS proxy is on (it needs 2')
      const two = sandbox()
      writeFileSync(join(two.dir, '.env'), 'YODA_TRUSTED_PROXY_HOPS=2\n')
      const r2 = await run('sh', [deploy], { cwd: two.dir, env: { ...two.env, ...PREFIX, ...ON, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
      expect(r2.code, r2.out).toBe(0)
      expect(r2.out).not.toContain('YODA_TRUSTED_PROXY_HOPS=')
      rmSync(s.dir, { recursive: true, force: true })
      rmSync(two.dir, { recursive: true, force: true })
    })

    it.each([
      ['a wildcard', { YODA_PROXY_DOMAIN: '*.example.org' }, /YODA_PROXY_DOMAIN must be one host name .*: \*\.example\.org/],
      ['a URL', { YODA_PROXY_DOMAIN: 'https://portal.example.org' }, /YODA_PROXY_DOMAIN must be one host name/],
      ['an unknown mode', { YODA_PROXY_CERT_MODE: 'self' }, /YODA_PROXY_CERT_MODE must be internal, files or acme: self/],
      ['a bad port', { YODA_PROXY_HTTPS_PORT: '84x3' }, /YODA_PROXY_HTTPS_PORT is not a port number: 84x3/],
      ['acme on another port', { YODA_PROXY_CERT_MODE: 'acme', YODA_PROXY_ACME_EMAIL: 'it@example.org', YODA_PROXY_HTTPS_PORT: '8443' }, /acme needs the proxy on ports 80 and 443/],
      ['acme without an email', { YODA_PROXY_CERT_MODE: 'acme' }, /acme needs YODA_PROXY_ACME_EMAIL/],
      ['an ACME email with a brace', { YODA_PROXY_CERT_MODE: 'acme', YODA_PROXY_ACME_EMAIL: 'it@example.org}' }, /YODA_PROXY_ACME_EMAIL is not an email address/],
      ['an ACME email with a space', { YODA_PROXY_CERT_MODE: 'acme', YODA_PROXY_ACME_EMAIL: 'it @example.org' }, /YODA_PROXY_ACME_EMAIL is not an email address/],
      ['an http ACME directory', { YODA_PROXY_ACME_CA: 'http://acme.example.org/directory' }, /YODA_PROXY_ACME_CA must be an https:\/\/ ACME directory URL/],
      ['an ACME directory with a placeholder', { YODA_PROXY_ACME_CA: 'https://acme.example.org/{x}' }, /YODA_PROXY_ACME_CA must be an https:\/\/ ACME directory URL/],
    ])('refuses .env proxy settings it cannot run with (%s), before pulling', async (_name, env, message) => {
      const s = sandbox()
      writeFileSync(join(s.dir, 'release.env'), OLD)
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...ON, ...env, YODA_VERSION: '1.2.0' } })
      expect(r.code).toBe(2)
      expect(r.out).toMatch(message)
      expect(s.calls()).not.toContain('pull')
      unchanged(s.dir, s.calls())
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('stops with compose\'s own error when it cannot read the compose files (never "no proxy service")', async () => {
      const s = sandbox()
      writeFileSync(join(s.dir, 'release.env'), OLD)
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...ON, YODA_VERSION: '1.2.0', FAKE_CONFIG_FAIL: '1' } })
      expect(r.code).toBe(2)
      expect(r.out).toContain('yaml: line 3: mapping values are not allowed in this context')
      expect(r.out).toContain('docker compose cannot read the compose files and .env')
      expect(s.calls()).not.toContain('pull')
      unchanged(s.dir, s.calls())
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('takes acme on 80 and 443 with Let\'s Encrypt staging from .env', async () => {
      const s = sandbox()
      writeFileSync(join(s.dir, '.env'), 'YODA_PROXY_CERT_MODE=acme\nYODA_PROXY_ACME_EMAIL=it@example.org\nYODA_PROXY_ACME_CA=https://acme-staging-v02.api.letsencrypt.org/directory\nYODA_PROXY_HTTP_PORT=80\nYODA_PROXY_HTTPS_PORT=443\n')
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...ON, YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' } })
      expect(r.code, r.out).toBe(0)
      rmSync(s.dir, { recursive: true, force: true })
    })

    it.runIf(has('openssl'))('files mode from .env: refuses a missing or mismatched pair in proxy/certs; warns about the time left and the names', async () => {
      const s = sandbox()
      mkdirSync(join(s.dir, 'proxy/certs'), { recursive: true })
      const make = (days: string, san: string, prefix = '') => {
        const g = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', days, '-subj', '/CN=portal.example.org', '-addext', `subjectAltName=${san}`, '-keyout', join(s.dir, `proxy/certs/${prefix}key.pem`), '-out', join(s.dir, `proxy/certs/${prefix}cert.pem`)], { encoding: 'utf8' })
        expect(g.status, g.stderr).toBe(0)
      }
      const env = { ...s.env, ...PREFIX, ...ON, YODA_PROXY_CERT_MODE: 'files', YODA_PROXY_DOMAIN: 'portal.example.org', YODA_VERSION: '1.2.0', FAKE_SETUP: 'done' }
      make('10', 'DNS:portal.example.org')
      let r = await run('sh', [deploy], { cwd: s.dir, env })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toMatch(/warning: proxy\/certs\/cert\.pem expires within 30 days \(.+\)/)
      expect(r.out).not.toContain('does not name')
      make('400', 'DNS:other.example.org')
      r = await run('sh', [deploy], { cwd: s.dir, env })
      expect(r.code, r.out).toBe(0)
      expect(r.out).not.toContain('expires within 30 days')
      expect(r.out).toContain('warning: proxy/certs/cert.pem does not name portal.example.org in its subject alternative names')
      make('400', 'DNS:*.example.org')
      r = await run('sh', [deploy], { cwd: s.dir, env })
      expect(r.out).not.toContain('does not name')
      // Another certificate's key: the proxy would not start.
      make('400', 'DNS:portal.example.org', 'other-')
      writeFileSync(join(s.dir, 'proxy/certs/key.pem'), readFileSync(join(s.dir, 'proxy/certs/other-key.pem')))
      r = await run('sh', [deploy], { cwd: s.dir, env })
      expect(r.code).toBe(2)
      expect(r.out).toContain('proxy/certs/key.pem is not the key of proxy/certs/cert.pem')
      rmSync(join(s.dir, 'proxy/certs/key.pem'))
      r = await run('sh', [deploy], { cwd: s.dir, env })
      expect(r.code).toBe(2)
      expect(r.out).toContain('proxy/certs needs both cert.pem and key.pem')
      rmSync(s.dir, { recursive: true, force: true })
    }, 60_000)

    it.each([
      ['.env', 'PORTAL_BIND=0.0.0.0\n', {}],
      ['.env', 'CORE_BIND="10.0.0.5"\n', {}],
      ['env', '', { PORTAL_BIND: '10.0.0.5' }],
    ])('refuses a portal or core published beyond the host (%s %j %j), before pulling', async (_where, dotenv, env) => {
      const s = sandbox()
      writeFileSync(join(s.dir, '.env'), dotenv)
      writeFileSync(join(s.dir, 'release.env'), OLD)
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...ON, ...env, YODA_VERSION: '1.2.0' } })
      expect(r.code).toBe(2)
      expect(r.out).toMatch(/(PORTAL|CORE)_BIND=.* publishes it beyond this host while the built-in HTTPS proxy is on/)
      expect(s.calls()).not.toContain('pull')
      unchanged(s.dir, s.calls())
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('accepts loopback binds, and warns when the internal root is not there yet', async () => {
      const s = sandbox()
      writeFileSync(join(s.dir, '.env'), 'PORTAL_BIND=127.0.0.1\nCORE_BIND=localhost\n')
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, ...ON, YODA_VERSION: '1.2.0', FAKE_NO_ROOT: '1', FAKE_SETUP: 'done' } })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain("warning: the proxy's internal CA root is not there yet")
      rmSync(s.dir, { recursive: true, force: true })
    }, 60_000)

    it('off: pinned empty, no validate, no proxy directory, the SSH-tunnel hint', async () => {
      const s = sandbox()
      // An empty line in .env (as .env.example has it) is not a value; false in the environment wins over it.
      writeFileSync(join(s.dir, '.env'), 'YODA_PROXY_ENABLED=\nCOMPOSE_PROFILES=runner\n')
      const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, YODA_PROXY_ENABLED: 'false', YODA_VERSION: '1.2.0', ...OFF_SERVICES } })
      expect(r.code, r.out).toBe(0)
      expect(readFileSync(join(s.dir, 'release.env'), 'utf8')).toBe(`${NEW}COMPOSE_PROFILES=runner\nYODA_PROXY_ENABLED=\n`)
      expect(s.calls()).not.toContain('caddy')
      expect(existsSync(join(s.dir, 'proxy'))).toBe(false)
      expect(r.out).toContain('ssh -L 3000:127.0.0.1:3000')
      rmSync(s.dir, { recursive: true, force: true })
    })
  })

  it.each([['latest;rm'], ['-x'], ['']])('refuses the version %j', async (v) => {
    const s = sandbox()
    const r = await run('sh', [deploy], { cwd: s.dir, env: { ...s.env, ...PREFIX, YODA_VERSION: v } })
    expect(r.code).not.toBe(0)
    expect(s.calls()).toBe('')
    rmSync(s.dir, { recursive: true, force: true })
  })
})

describe.skipIf(!ci && !canInstall)('ops/install/install.sh (fixture bundle, test key)', () => {
  const version = '1.2.0'
  let work: string
  let server: Server
  let base: string
  let pub: string
  let otherPub: string
  /** Files served by path under /releases/<version>/; tests swap entries to tamper. */
  let served: Record<string, Buffer>
  let good: Record<string, Buffer>
  /** The fixture server's origin, and every path asked for (latest lookups and downloads). */
  let origin: string
  let requests: string[] = []

  const sign = (keyDir: string, file: string, comment: string) => {
    const r = spawnSync('minisign', ['-S', '-s', join(keyDir, 'k.sec'), '-m', file, '-t', comment], { encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
  }
  const keygen = (keyDir: string) => {
    mkdirSync(keyDir, { recursive: true })
    const r = spawnSync('minisign', ['-G', '-W', '-p', join(keyDir, 'k.pub'), '-s', join(keyDir, 'k.sec')], { encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
    return readFileSync(join(keyDir, 'k.pub'), 'utf8').split('\n')[1]!.trim()
  }

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'yoda-bundle-'))
    const b = spawnSync('sh', ['ops/install/bundle.sh', version, 'registry.example.org/group/yoda', join(work, 'dist')], { cwd: root, encoding: 'utf8' })
    expect(b.status, b.stderr).toBe(0)
    const rel = join(work, 'dist/releases', version)
    pub = keygen(join(work, 'key'))
    otherPub = keygen(join(work, 'other'))
    sign(join(work, 'key'), join(rel, 'SHA256SUMS'), `yoda release ${version}`)
    good = Object.fromEntries(['SHA256SUMS', 'SHA256SUMS.minisig', `yoda-${version}.tar.gz`, 'install.sh'].map((f) => [f, readFileSync(join(rel, f))]))
    served = { ...good }
    server = createServer((req, res) => {
      requests.push(req.url ?? '')
      // GitHub's releases/latest redirect, and its API (pretty-printed, as GitHub sends it).
      if (req.url === '/latest') return void res.writeHead(302, { Location: `/yoda/releases/tag/v${version}` }).end()
      if (req.url === '/api/latest') return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(`{\n  "url": "x",\n  "tag_name": "v${version}",\n  "name": "Yoda ${version}"\n}\n`)
      const prefix = `/yoda/releases/${version}/`
      const name = req.url?.startsWith(prefix) ? req.url.slice(prefix.length) : ''
      const body = served[name]
      if (!body) return void res.writeHead(404).end()
      res.writeHead(200).end(body)
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    // The internal-mirror layout: "{version}" in --base-url becomes the version.
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    base = `${origin}/yoda/releases/{version}/`
  })

  afterAll(async () => {
    await new Promise((r) => server?.close(r))
    rmSync(work, { recursive: true, force: true })
  })

  /** install.sh on its own (no SHA256SUMS next to it): it downloads everything from the fixture server. */
  /** `env` values of null take the variable away (e.g. the sandbox's YODA_PROXY_ENABLED=false). */
  const install = async (args: string[] = [], env: Record<string, string | null> = {}, key: string | null = pub) => {
    const s = sandbox()
    const target = join(s.dir, 'srv', 'yoda')
    const script = join(s.dir, 'install.sh')
    writeFileSync(script, good['install.sh']!)
    const merged: Record<string, string | null> = { ...s.env, ...(key ? { YODA_RELEASE_PUBKEY: key } : {}), ...env }
    const runEnv = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== null)) as Record<string, string>
    const r = await run('sh', [script, '--dir', target, '--base-url', base, ...args], { env: runEnv })
    served = { ...good }
    return { ...r, ...s, target }
  }

  it('verifies, unpacks into a new directory with an empty .env (0600) and deploys the pinned release', async () => {
    const r = await install(['--version', version])
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('signature and checksum verified')
    for (const f of ['docker-compose.yml', 'docker-compose.prod.yml', 'ops/deploy/deploy.sh', '.env.example', 'bundle.env']) {
      expect(existsSync(join(r.target, f)), f).toBe(true)
    }
    expect(readFileSync(join(r.target, '.env'), 'utf8')).toBe('')
    expect(mode(join(r.target, '.env'))).toBe('600')
    expect(readFileSync(join(r.target, 'release.env'), 'utf8')).toBe(`YODA_VERSION=${version}\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n${NO_PINS}${OFF}`)
    const calls = r.calls()
    expect(calls).toContain('run --rm init')
    expect(calls).toContain('up -d --no-build')
    // Not a terminal: no interactive login, a hint instead.
    expect(calls).not.toMatch(/^login/m)
    expect(r.out).toContain('docker login registry.example.org')
    expect(r.out).toContain('/setup')
    expect(r.out).toContain('yoda-admin setup-token')
    rmSync(r.dir, { recursive: true, force: true })
  })

  const refuses = async (r: Awaited<ReturnType<typeof install>>, message: RegExp | string) => {
    expect(r.code, r.out).not.toBe(0)
    expect(r.out).toMatch(message)
    // Nothing unpacked, nothing deployed.
    expect(existsSync(join(r.target, 'docker-compose.yml'))).toBe(false)
    expect(r.calls()).not.toContain('compose --env-file')
    rmSync(r.dir, { recursive: true, force: true })
  }

  describe('the built-in HTTPS proxy (on by default)', () => {
    // As on a host: YODA_PROXY_ENABLED not in the environment, and the stub compose files have the proxy service.
    const PROXY = { FAKE_SERVICES: 'init migrate core portal proxy', YODA_PROXY_ENABLED: null }
    const listening = (dir: string, port: number) => {
      mkdirSync(join(dir, 'proc-net'), { recursive: true })
      writeFileSync(join(dir, 'proc-net/tcp6'), `  sl  local_address                         remote_address                        st\n   0: 00000000000000000000000000000000:${port.toString(16).toUpperCase().padStart(4, '0')} 00000000000000000000000000000000:0000 0A 00000000:00000000\n`)
    }

    it('installs with it on: an empty .env, the proxy pinned on, and https://<server address>/setup with the token command', async () => {
      const r = await install(['--version', version], PROXY)
      expect(r.code, r.out).toBe(0)
      expect(readFileSync(join(r.target, '.env'), 'utf8')).toBe('')
      expect(readFileSync(join(r.target, 'release.env'), 'utf8')).toContain('COMPOSE_PROFILES=proxy\nYODA_PROXY_ENABLED=true\nYODA_PROXY_ADDRESS=192.0.2.10\n')
      expect(r.out).toContain('  Open the setup wizard from a PC on this network: https://192.0.2.10/setup')
      expect(r.out).toContain('https://192.0.2.10/api/proxy/root.crt')
      expect(r.out).toContain('exec core yoda-admin setup-token')
      expect(r.out).not.toContain('ssh -L')
      expect(r.calls()).toContain('caddy validate')
      rmSync(r.dir, { recursive: true, force: true })
    })

    it('--with-keycloak writes YODA_KEYCLOAK_ENABLED=true into .env and deploys with its profile', async () => {
      const r = await install(['--version', version, '--with-keycloak'], { ...PROXY, FAKE_SERVICES: 'init migrate core portal proxy keycloak' })
      expect(r.code, r.out).toBe(0)
      expect(readFileSync(join(r.target, '.env'), 'utf8')).toBe('# The built-in Keycloak (docs/operations.md, section 4c), written by install.sh --with-keycloak.\nYODA_KEYCLOAK_ENABLED=true\n')
      expect(readFileSync(join(r.target, 'release.env'), 'utf8')).toContain('COMPOSE_PROFILES=proxy,keycloak\nYODA_PROXY_ENABLED=true\nYODA_KEYCLOAK_ENABLED=true\n')
      expect(r.out).toContain('The built-in Keycloak is on: at the wizard')
      // Its files are in the bundle: the start script and the login theme.
      expect(existsSync(join(r.target, 'ops/keycloak/start.sh'))).toBe(true)
      expect(existsSync(join(r.target, 'infra/keycloak/themes/yoda/login/theme.properties'))).toBe(true)
      rmSync(r.dir, { recursive: true, force: true })
    })

    it('--with-keycloak on a CPU without x86-64-v2 stops before anything is installed or downloaded', async () => {
      const r = await install(['--version', version, '--with-keycloak'], { ...PROXY, ...cpu(KVM64_FLAGS) })
      expect(r.code).toBe(1)
      expect(r.out).toContain("the built-in Keycloak needs an x86-64-v2 CPU, and this server's CPU model lacks lahf_lm popcnt sse4_1 sse4_2 ssse3")
      expect(r.out).toContain("install without --with-keycloak and sign in with your organisation's Keycloak")
      expect(r.out).not.toContain('downloading')
      expect(existsSync(join(r.target, 'docker-compose.yml'))).toBe(false)
      expect(r.calls()).toBe('')
      rmSync(r.dir, { recursive: true, force: true })
    })

    it('a failed deploy: the full compose command for more, never `dc`', async () => {
      const r = await install(['--version', version, '--with-keycloak'], { ...PROXY, FAKE_SERVICES: 'init migrate core portal proxy keycloak', FAKE_KC_HEALTH: 'starting', FAKE_RESTARTING: 'keycloak', KEYCLOAK_READY_TIMEOUT: '0' })
      expect(r.code).toBe(1)
      expect(r.out).toContain('  | Fatal glibc error: CPU does not support x86-64-v2')
      expect(r.out).toContain(`More, in ${r.target}: docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml ps -a`)
      expect(r.out).not.toMatch(/(^|[\s(:'])dc [a-z]/m)
      rmSync(r.dir, { recursive: true, force: true })
    })

    it('--with-keycloak needs the built-in proxy', async () => {
      const r = await install(['--version', version, '--with-keycloak', '--no-proxy'], PROXY)
      expect(r.code).toBe(1)
      expect(r.out).toContain('--with-keycloak needs the built-in HTTPS proxy')
      rmSync(r.dir, { recursive: true, force: true })
    })

    it('--no-proxy writes YODA_PROXY_ENABLED=false into .env and deploys without it', async () => {
      const r = await install(['--version', version, '--no-proxy'], PROXY)
      expect(r.code, r.out).toBe(0)
      expect(readFileSync(join(r.target, '.env'), 'utf8')).toContain('\nYODA_PROXY_ENABLED=false\n')
      expect(readFileSync(join(r.target, 'release.env'), 'utf8')).toContain('COMPOSE_PROFILES=\nYODA_PROXY_ENABLED=\n')
      expect(r.out).not.toContain('Open the setup wizard from a PC')
      expect(r.calls()).not.toContain('caddy')
      rmSync(r.dir, { recursive: true, force: true })
    })

    it('--http-port and --https-port go into .env, and the address carries the HTTPS port', async () => {
      const r = await install(['--version', version, '--http-port', '8080', '--https-port', '8443'], PROXY)
      expect(r.code, r.out).toBe(0)
      expect(readFileSync(join(r.target, '.env'), 'utf8')).toBe('# The built-in HTTPS proxy (docs/operations.md, section 4b), written by install.sh.\nYODA_PROXY_HTTP_PORT=8080\nYODA_PROXY_HTTPS_PORT=8443\n')
      expect(r.out).toContain('https://192.0.2.10:8443/setup')
      rmSync(r.dir, { recursive: true, force: true })
    })

    it('--with-proxy is accepted and changes nothing (it is on anyway)', async () => {
      const r = await install(['--version', version, '--with-proxy'], PROXY)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('note: --with-proxy is no longer needed: the built-in HTTPS proxy is on by default')
      expect(readFileSync(join(r.target, '.env'), 'utf8')).toBe('')
      rmSync(r.dir, { recursive: true, force: true })
    })

    it('says how to open the ports when ufw is on (never changing the firewall)', async () => {
      const r0 = sandbox()
      mkdirSync(join(r0.dir, 'root/etc/ufw'), { recursive: true })
      writeFileSync(join(r0.dir, 'root/etc/ufw/ufw.conf'), 'ENABLED=yes\nLOGLEVEL=low\n')
      const r = await install(['--version', version], { ...PROXY, YODA_SYSROOT: join(r0.dir, 'root') })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('The firewall (ufw) is on: open the proxy\'s ports for the staff PCs with: sudo ufw allow 80,443/tcp')
      expect(r.calls()).not.toContain('ufw')
      rmSync(r.dir, { recursive: true, force: true })
      rmSync(r0.dir, { recursive: true, force: true })
    })

    it.each([[80], [443]])('stops before downloading anything when port %i is taken, naming --no-proxy', async (port) => {
      const s = sandbox()
      listening(s.dir, port)
      const target = join(s.dir, 'srv', 'yoda')
      const script = join(s.dir, 'install.sh')
      writeFileSync(script, good['install.sh']!)
      requests = []
      const env = Object.fromEntries(Object.entries({ ...s.env, YODA_RELEASE_PUBKEY: pub, FAKE_SERVICES: 'init migrate core portal proxy' }).filter(([k]) => k !== 'YODA_PROXY_ENABLED'))
      const r = await run('sh', [script, '--dir', target, '--base-url', base, '--version', version], { env })
      expect(r.code).toBe(1)
      expect(r.out).toContain(`port ${port} is already in use on this host`)
      expect(r.out).toContain('--no-proxy')
      expect(requests).toEqual([])
      expect(existsSync(target)).toBe(false)
      // --no-proxy needs no port.
      const ok = await run('sh', [script, '--dir', target, '--base-url', base, '--version', version, '--no-proxy'], { env })
      expect(ok.code, ok.out).toBe(0)
      rmSync(s.dir, { recursive: true, force: true })
    })

    it.each([
      [['--domain', 'portal.example.org'], '--domain is no longer set at install time'],
      [['--with-proxy', '--domain', 'portal.example.org', '--cert-mode', 'acme', '--acme-email', 'it@example.org'], '--domain --cert-mode --acme-email are no longer set at install time'],
      [['--cert=/etc/hosts', '--key=/etc/hosts'], '--cert --key are no longer set at install time'],
      [['--acme-staging'], '--acme-staging is no longer set at install time'],
      [['--no-proxy', '--with-proxy'], '--with-proxy and --no-proxy contradict each other'],
      [['--no-proxy', '--https-port', '8443'], '--http-port and --https-port are the built-in proxy'],
      [['--https-port', '70000'], 'not a port number: 70000'],
    ])('refuses %j before downloading anything', async (args, message) => {
      requests = []
      const r = await install(['--version', version, ...args], PROXY)
      expect(r.code).toBe(1)
      expect(r.out).toContain(message)
      if (message.includes('no longer')) expect(r.out).toContain('https://<this server>/setup')
      expect(requests).toEqual([])
      expect(existsSync(r.target)).toBe(false)
      rmSync(r.dir, { recursive: true, force: true })
    })
  })

  it('takes a --base-url without "{version}" as the release directory itself', async () => {
    const dir = base.replace('{version}/', `${version}`)
    const r = await install(['--version', version, '--base-url', dir])
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`downloading Yoda ${version} from ${dir}/`)
    rmSync(r.dir, { recursive: true, force: true })
  })

  it('needs no registry login for the public GHCR images', async () => {
    const r = await install(['--version', version, '--image-prefix', 'ghcr.io/tantee/yoda'])
    expect(r.code, r.out).toBe(0)
    expect(readFileSync(join(r.target, 'release.env'), 'utf8')).toBe(`YODA_VERSION=${version}\nYODA_IMAGE_PREFIX=ghcr.io/tantee/yoda\n${NO_PINS}${OFF}`)
    expect(r.calls()).not.toMatch(/^login/m)
    expect(r.out).not.toContain('docker login')
    rmSync(r.dir, { recursive: true, force: true })
  })

  it('offers no ghcr.io login off a terminal when the pull fails, and names it in the failure', async () => {
    const r = await install(['--version', version, '--image-prefix', 'ghcr.io/tantee/yoda'], { FAKE_NO_IMAGE: '1' })
    expect(r.code).not.toBe(0)
    expect(r.calls()).not.toMatch(/^login/m)
    expect(r.out).toContain('docker login ghcr.io')
    rmSync(r.dir, { recursive: true, force: true })
  })

  it('warns when YODA_RELEASE_PUBKEY replaces the embedded release key', async () => {
    const r = await install(['--version', version])
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('warning: YODA_RELEASE_PUBKEY replaces the release key built into this script (key id C73EF0AF404BAE84)')
    rmSync(r.dir, { recursive: true, force: true })
  })

  it('refuses a changed bundle (checksum mismatch)', async () => {
    const tampered = Buffer.from(good[`yoda-${version}.tar.gz`]!)
    tampered[tampered.length - 10] ^= 0xff
    served[`yoda-${version}.tar.gz`] = tampered
    await refuses(await install(['--version', version]), /checksum MISMATCH/)
  })

  it('refuses a SHA256SUMS changed after signing', async () => {
    served.SHA256SUMS = Buffer.from(good.SHA256SUMS!.toString().replace(/^[0-9a-f]/, (c) => (c === '0' ? '1' : '0')))
    await refuses(await install(['--version', version]), /signature check FAILED/)
  })

  it('refuses a signature from another key', async () => {
    await refuses(await install(['--version', version], {}, otherPub), /signature check FAILED/)
  })

  it('refuses a missing signature', async () => {
    delete served['SHA256SUMS.minisig']
    await refuses(await install(['--version', version]), /download failed/)
  })

  it('refuses SHA256SUMS signed for another release', async () => {
    const rel = join(work, 'replay')
    mkdirSync(rel, { recursive: true })
    writeFileSync(join(rel, 'SHA256SUMS'), good.SHA256SUMS!)
    sign(join(work, 'key'), join(rel, 'SHA256SUMS'), 'yoda release 1.1.0')
    served['SHA256SUMS.minisig'] = readFileSync(join(rel, 'SHA256SUMS.minisig'))
    await refuses(await install(['--version', version]), /not signed for release 1\.2\.0/)
  })

  it('refuses to run with a placeholder public key (a fork or mirror that has not set its own)', async () => {
    await refuses(await install(['--version', version], {}, 'RWQ-REPLACE-WITH-THE-YODA-RELEASE-PUBLIC-KEY'), /no release public key yet/)
  })

  it('checks with the embedded release key when none is given, refusing a signature from the test key', async () => {
    await refuses(await install(['--version', version], {}, null), /signature check FAILED/)
  })

  it.each([[['--version', '1.2']], [['--version', 'v1.2.0']], [['--version', 'latest;rm']]])('refuses a version that is not x.y.z %j', async (args) => {
    await refuses(await install(args), /not a pinned release version/)
  })

  it('needs --version with an internal mirror when install.sh names no release (the repository copy), before downloading anything', async () => {
    for (const args of [[], ['--version', 'latest']]) {
      served = {}
      requests = []
      await refuses(await piped(args, {}, pub, sandbox(), true), /an internal mirror \(--base-url\) has no "latest": pass --version/)
      expect(requests).toEqual([])
    }
    // The published one names its release: --version latest still asks for the lookup.
    await refuses(await piped(['--version', 'latest']), /an internal mirror \(--base-url\) has no "latest"/)
  })

  it('installs the release the published install.sh names (RELEASE_VERSION) without a lookup; --version wins', async () => {
    expect(good['install.sh']!.toString()).toContain(`\nRELEASE_VERSION='${version}'\n`)
    expect(readFileSync(join(root, 'ops/install/install.sh'), 'utf8')).toContain("\nRELEASE_VERSION=''\n")
    const r = await piped([], { YODA_LATEST_URL: `${origin}/latest` })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`install: release ${version} (the one this install.sh belongs to; --version picks another)`)
    expect(requests).not.toContain('/latest')
    rmSync(r.dir, { recursive: true, force: true })
    // Another --version is that one (here not served: the download fails, nothing unpacked).
    await refuses(await piped(['--version', '1.2.1']), /download failed: .*\/1\.2\.1\/SHA256SUMS/)
  })

  it.each([
    [{ FAKE_COMPOSE: '2.20.3' }, /- Docker Compose: found 2\.20\.3, needs v2\.24 or later/],
    [{ FAKE_COMPOSE: 'v1.29.2' }, /- Docker Compose: found v1\.29\.2, needs v2\.24 or later/],
    [{ FAKE_ENGINE: '23.0.1' }, /- Docker Engine: found 23\.0\.1, needs 24 or later/],
    [{ FAKE_NO_DAEMON: '1' }, /cannot talk to the Docker daemon/],
  ])('refuses a host without the prerequisites (%j), naming what it found and what it needs', async (env, message) => {
    await refuses(await install(['--version', version], env), message)
  })

  it('accepts Compose v2.24 exactly', async () => {
    const r = await install(['--version', version], { FAKE_COMPOSE: 'v2.24.0' })
    expect(r.code, r.out).toBe(0)
    rmSync(r.dir, { recursive: true, force: true })
  })

  it('pins the image prefix in release.env before deploying, and names it when the deploy fails', async () => {
    const r = await install(['--version', version], { FAKE_NO_IMAGE: '1' })
    expect(r.code).not.toBe(0)
    expect(r.out).toContain(`images: registry.example.org/group/yoda/<core|portal|runner|backup>:${version}`)
    expect(r.out).toContain(`deploy of ${version} failed (images registry.example.org/group/yoda/<name>:${version}`)
    // deploy.sh stopped before pinning its release: what is there is install.sh's pin.
    expect(readFileSync(join(r.target, 'release.env'), 'utf8')).toBe('YODA_IMAGE_PREFIX=registry.example.org/group/yoda\n')
    expect(r.calls()).not.toContain('run --rm init')
    rmSync(r.dir, { recursive: true, force: true })
  })

  it('an --image-prefix wins over the bundle', async () => {
    const r = await install(['--version', version, '--image-prefix', 'registry.example.org/mirror/yoda'])
    expect(r.code, r.out).toBe(0)
    expect(readFileSync(join(r.target, 'release.env'), 'utf8')).toBe(`YODA_VERSION=${version}\nYODA_IMAGE_PREFIX=registry.example.org/mirror/yoda\n${NO_PINS}${OFF}`)
    rmSync(r.dir, { recursive: true, force: true })
  })

  it('unpacks with this user\'s modes (no setuid or world-writable bits from the archive)', async () => {
    const r = await install(['--version', version])
    expect(r.code, r.out).toBe(0)
    expect(statSync(join(r.target, 'ops/deploy/deploy.sh')).mode & 0o7022).toBe(0)
    expect(statSync(join(r.target, 'docker-compose.prod.yml')).mode & 0o7022).toBe(0)
    rmSync(r.dir, { recursive: true, force: true })
  })

  it.skipIf(!has('python3'))('check-release.sh verifies the signed bundle end to end, as the release workflow runs it', async () => {
    const r = await run('sh', ['ops/install/check-release.sh', version, join(work, 'dist/releases', version), 'registry.example.org/group/yoda'], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: work, YODA_RELEASE_PUBKEY: pub },
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`check-release: ${version} verified end to end`)
    // The one-line install too: piped, the latest release from the local releases/latest redirect.
    expect(r.out).toContain(`check-release: the piped install (${version}, named by install.sh, and as the latest) verified, unpacked and deployed`)
  }, 30_000)

  it.skipIf(!has('python3'))('check-release.sh checks a bundle that pins image digests, and refuses other digests', async () => {
    const dist = join(work, 'pinned')
    const digests = digestsFile(work)
    const b = spawnSync('sh', ['ops/install/bundle.sh', version, 'registry.example.org/group/yoda', dist, digests], { cwd: root, encoding: 'utf8' })
    expect(b.status, b.stderr).toBe(0)
    const rel = join(dist, 'releases', version)
    sign(join(work, 'key'), join(rel, 'SHA256SUMS'), `yoda release ${version}`)
    const check = (file?: string) =>
      run('sh', ['ops/install/check-release.sh', version, rel, 'registry.example.org/group/yoda', ...(file ? [file] : [])], {
        cwd: root,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: work, YODA_RELEASE_PUBKEY: pub },
      })
    const ok = await check(digests)
    expect(ok.code, ok.out).toBe(0)
    expect(ok.out).toContain('images: registry.example.org/group/yoda/<core|portal|runner|backup>:1.2.0, pinned by the digests in the signed bundle.env')
    expect(ok.out).toContain('images pinned by digest (bundle.env of 1.2.0)')
    // With a real docker compose: the prod files resolve to <prefix>/<name>:<version>@<digest> with that release.env.
    if (spawnSync('docker', ['compose', 'version'], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: work } }).status === 0) expect(ok.out).toContain('check-release: compose runs the pinned images')
    const otherDir = mkdtempSync(join(tmpdir(), 'yoda-digests-'))
    const other = await check(digestsFile(otherDir, { ...DIGESTS, runner: digest('e') }))
    expect(other.code).not.toBe(0)
    expect(other.out).toContain(`bundle.env does not pin runner at ${digest('e')}`)
    const none = await check()
    expect(none.code).not.toBe(0)
    expect(none.out).toContain('bundle.env pins digests that were not given to check')
    rmSync(otherDir, { recursive: true, force: true })
  }, 60_000)

  it.skipIf(!has('python3'))('check-release.sh fails a release signed by another key than the one it checks with', async () => {
    const r = await run('sh', ['ops/install/check-release.sh', version, join(work, 'dist/releases', version), 'registry.example.org/group/yoda'], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: work, YODA_RELEASE_PUBKEY: otherPub },
    })
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('signature check FAILED')
  }, 30_000)

  it.skipIf(!has('python3'))('bundle.sh with a CRX lists extension/yoda-reporter-<v>.crx in the tarball, and check-release passes', async () => {
    const dist = join(work, 'with-crx')
    mkdirSync(dist)
    // Only the magic matters to bundle.sh and check-release (the workflow verifies the signature with crx3.ts first).
    const crx = join(dist, 'packed.crx')
    writeFileSync(crx, Buffer.concat([Buffer.from('Cr24'), Buffer.from([3, 0, 0, 0]), Buffer.from('header and zip')]))
    const b = spawnSync('sh', ['ops/install/bundle.sh', version, 'registry.example.org/group/yoda', dist, '', crx], { cwd: root, encoding: 'utf8' })
    expect(b.status, b.stderr).toBe(0)
    const rel = join(dist, 'releases', version)
    const list = spawnSync('tar', ['-tzf', join(rel, `yoda-${version}.tar.gz`)], { encoding: 'utf8' }).stdout.split('\n')
    expect(list).toContain(`extension/yoda-reporter-${version}.crx`)
    expect(readdirSync(rel).sort()).toEqual(['SHA256SUMS', 'install-runner.sh', 'install.sh', `yoda-${version}.tar.gz`])
    expect(spawnSync('tar', ['-xzOf', join(rel, `yoda-${version}.tar.gz`), `extension/yoda-reporter-${version}.crx`]).stdout.equals(readFileSync(crx))).toBe(true)
    sign(join(work, 'key'), join(rel, 'SHA256SUMS'), `yoda release ${version}`)
    const r = await run('sh', ['ops/install/check-release.sh', version, rel, 'registry.example.org/group/yoda'], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: work, YODA_RELEASE_PUBKEY: pub },
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`check-release: the signed extension package is unpacked (extension/yoda-reporter-${version}.crx)`)
    expect(r.out).toContain(`check-release: ${version} verified end to end`)

    // Not a CRX, or missing: refused before anything is written.
    writeFileSync(join(dist, 'not.crx'), 'PK\x03\x04 a zip')
    const bad = spawnSync('sh', ['ops/install/bundle.sh', version, 'registry.example.org/group/yoda', join(dist, 'bad'), '', join(dist, 'not.crx')], { cwd: root, encoding: 'utf8' })
    expect(bad.status).toBe(2)
    expect(bad.stderr).toContain('is not a CRX3 file')
    expect(existsSync(join(dist, 'bad'))).toBe(false)
    const missing = spawnSync('sh', ['ops/install/bundle.sh', version, 'registry.example.org/group/yoda', join(dist, 'bad'), '', join(dist, 'none.crx')], { cwd: root, encoding: 'utf8' })
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('none.crx is missing')
  }, 60_000)

  it.skipIf(!has('python3'))('without one, the bundle is unchanged and check-release passes', async () => {
    const rel = join(work, 'dist/releases', version)
    const list = spawnSync('tar', ['-tzf', join(rel, `yoda-${version}.tar.gz`)], { encoding: 'utf8' }).stdout
    expect(list).not.toMatch(/^extension\//m)
    const r = await run('sh', ['ops/install/check-release.sh', version, rel, 'registry.example.org/group/yoda'], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: work, YODA_RELEASE_PUBKEY: pub },
    })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('check-release: no signed extension package (CRX) in this bundle')
    expect(r.out).not.toContain('extension package is unpacked')
  }, 30_000)

  /** curl ... | sh -s -- ...: install.sh read from a pipe, in the release directory next to a signed SHA256SUMS it
   * cannot see (piped, $0 is the shell): it downloads SHA256SUMS and the signature for the version. */
  /** The published install.sh (it names its release), or with `repo` the repository's (no release named: latest). */
  const piped = async (args: string[] = [], env: Record<string, string> = {}, key: string | null = pub, s = sandbox(), repo = false) => {
    const target = join(s.dir, 'srv', 'yoda')
    requests = []
    const script = repo ? join(root, 'ops/install/install.sh') : join(work, 'dist/releases', version, 'install.sh')
    const r = await run('sh', ['-c', 'cat "$0" | sh -s -- "$@"', script, '--dir', target, '--base-url', base, ...args], {
      env: { ...s.env, ...(key ? { YODA_RELEASE_PUBKEY: key } : {}), ...env },
    })
    served = { ...good }
    return { ...r, ...s, target }
  }

  describe('piped (curl -fsSL .../install.sh | sh -s -- ...)', () => {
    it('downloads SHA256SUMS and its signature for the version, verifies, unpacks and deploys', async () => {
      const r = await piped(['--version', version])
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`downloading Yoda ${version} from ${base.replace('{version}', version)}`)
      expect(r.out).not.toContain('next to install.sh')
      expect(r.out).toContain('signature and checksum verified')
      expect(requests).toEqual([`/yoda/releases/${version}/SHA256SUMS`, `/yoda/releases/${version}/SHA256SUMS.minisig`, `/yoda/releases/${version}/yoda-${version}.tar.gz`])
      expect(readFileSync(join(r.target, 'release.env'), 'utf8')).toBe(`YODA_VERSION=${version}\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n${NO_PINS}${OFF}`)
      expect(r.calls()).toContain('up -d --no-build')
      rmSync(r.dir, { recursive: true, force: true })
    })

    it('resolves the latest release from the releases/latest redirect (no --version)', async () => {
      const r = await piped([], { YODA_LATEST_URL: `${origin}/latest`, YODA_RELEASES_API: `${origin}/api/never` }, pub, sandbox(), true)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`latest release: ${version}`)
      expect(requests[0]).toBe('/latest')
      expect(requests).not.toContain('/api/never')
      expect(existsSync(join(r.target, 'docker-compose.yml'))).toBe(true)
      rmSync(r.dir, { recursive: true, force: true })
    })

    it('falls back to the GitHub API\'s tag_name when the redirect does not name a release', async () => {
      const r = await piped(['--version', 'latest'], { YODA_LATEST_URL: `${origin}/gone`, YODA_RELEASES_API: `${origin}/api/latest` })
      expect(r.code, r.out).toBe(0)
      expect(requests.slice(0, 2)).toEqual(['/gone', '/api/latest'])
      expect(r.out).toContain(`latest release: ${version}`)
      rmSync(r.dir, { recursive: true, force: true })
    })

    it('stops when no latest release can be found, before downloading anything', async () => {
      const r = await piped([], { YODA_LATEST_URL: `${origin}/gone`, YODA_RELEASES_API: `${origin}/api/gone` }, pub, sandbox(), true)
      await refuses(r, /cannot find the latest release \(http:\/\/127\.0\.0\.1:\d+\/gone, http:\/\/127\.0\.0\.1:\d+\/api\/gone\): pass --version/)
      expect(requests).toEqual(['/gone', '/api/gone'])
    })

    it('refuses a bad signature, a wrong trusted-comment version and a bad bundle checksum, unpacking nothing', async () => {
      // A signature from another key.
      await refuses(await piped(['--version', version], {}, otherPub), /signature check FAILED for SHA256SUMS/)
      // Signed with the release key, but for another release (a replayed older SHA256SUMS).
      const rel = join(work, 'replay-piped')
      mkdirSync(rel, { recursive: true })
      writeFileSync(join(rel, 'SHA256SUMS'), good.SHA256SUMS!)
      sign(join(work, 'key'), join(rel, 'SHA256SUMS'), 'yoda release 1.2.1')
      served['SHA256SUMS.minisig'] = readFileSync(join(rel, 'SHA256SUMS.minisig'))
      await refuses(await piped(['--version', version]), /SHA256SUMS was not signed for release 1\.2\.0 \(it names 1\.2\.1\)/)
      // The trusted comment must be exactly the release: a longer version is not this one either.
      sign(join(work, 'key'), join(rel, 'SHA256SUMS'), 'yoda release 1.2.0-rc.1')
      served['SHA256SUMS.minisig'] = readFileSync(join(rel, 'SHA256SUMS.minisig'))
      await refuses(await piped(['--version', version]), /was not signed for release 1\.2\.0/)
      // A changed bundle.
      const tampered = Buffer.from(good[`yoda-${version}.tar.gz`]!)
      tampered[tampered.length - 10] ^= 0xff
      served[`yoda-${version}.tar.gz`] = tampered
      await refuses(await piped(['--version', version]), /checksum MISMATCH for yoda-1\.2\.0\.tar\.gz/)
      // A missing signature.
      delete served['SHA256SUMS.minisig']
      await refuses(await piped(['--version', version]), /download failed: .*SHA256SUMS\.minisig/)
    })

    it('reads its questions from the terminal (YODA_TTY, /dev/tty), never from the piped script', async () => {
      if (process.getuid?.() === 0) return
      const s = sandbox()
      const locked = join(s.dir, 'locked')
      mkdirSync(locked)
      chmodSync(locked, 0o555)
      writeSudo(s.dir, locked)
      writeFileSync(join(s.dir, 'tty'), 'y\n')
      const r = await piped(['--version', version, '--dir', join(locked, 'yoda')], { YODA_TTY: join(s.dir, 'tty') }, pub, s)
      expect(r.code, r.out).toBe(0)
      // The question went to the terminal, the answer came from it.
      expect(readFileSync(join(s.dir, 'tty'), 'utf8')).toContain(`install: Create ${join(locked, 'yoda')} with sudo and give it to`)
      expect(r.out).not.toContain('with sudo and give it to')
      expect(existsSync(join(locked, 'yoda/docker-compose.yml'))).toBe(true)
      chmodSync(locked, 0o755)
      rmSync(s.dir, { recursive: true, force: true })
    })
  })

  describe('next to a signed SHA256SUMS (sh install.sh in the directory of the downloaded assets)', () => {
    it('uses those files, takes the release they are signed for, and downloads nothing', async () => {
      const s = sandbox()
      served = {}
      requests = []
      const r = await run('sh', [join(work, 'dist/releases', version, 'install.sh'), '--dir', join(s.dir, 'srv/yoda'), '--base-url', base], { env: { ...s.env, YODA_RELEASE_PUBKEY: pub } })
      served = { ...good }
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('using the SHA256SUMS and SHA256SUMS.minisig next to install.sh')
      expect(r.out).toContain(`using yoda-${version}.tar.gz next to install.sh`)
      expect(requests).toEqual([])
      expect(readFileSync(join(s.dir, 'srv/yoda/release.env'), 'utf8')).toContain(`YODA_VERSION=${version}\n`)
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('refuses an install.sh that is not the one the signed SHA256SUMS lists, or another --version', async () => {
      const s = sandbox()
      const rel = join(s.dir, 'assets')
      mkdirSync(rel)
      for (const f of ['SHA256SUMS', 'SHA256SUMS.minisig', `yoda-${version}.tar.gz`]) writeFileSync(join(rel, f), good[f]!)
      writeFileSync(join(rel, 'install.sh'), `${good['install.sh']!.toString()}# changed\n`)
      const env = { ...s.env, YODA_RELEASE_PUBKEY: pub }
      const changed = await run('sh', [join(rel, 'install.sh'), '--dir', join(s.dir, 'srv/yoda')], { env })
      expect(changed.code).not.toBe(0)
      expect(changed.out).toMatch(/checksum MISMATCH: .*install\.sh is not the install\.sh the signed SHA256SUMS next to it lists/)
      writeFileSync(join(rel, 'install.sh'), good['install.sh']!)
      const other = await run('sh', [join(rel, 'install.sh'), '--version', '1.2.1', '--dir', join(s.dir, 'srv/yoda')], { env })
      expect(other.code).not.toBe(0)
      expect(other.out).toContain(`the SHA256SUMS next to install.sh (${rel}) is signed for release 1.2.0, not 1.2.1: stale files from another download? Run install.sh from a clean directory`)
      expect(existsSync(join(s.dir, 'srv'))).toBe(false)
      rmSync(s.dir, { recursive: true, force: true })
    })
  })

  describe('--dir that cannot be created (e.g. /srv/yoda: permission denied)', () => {
    const locked = (s: ReturnType<typeof sandbox>) => {
      const d = join(s.dir, 'locked')
      mkdirSync(d)
      chmodSync(d, 0o555)
      writeSudo(s.dir, d)
      writeFileSync(join(s.dir, 'install.sh'), good['install.sh']!)
      return d
    }
    const skip = process.getuid?.() === 0

    it.skipIf(skip)('creates it with sudo and gives it to this user, with --yes or a yes on the terminal', async () => {
      for (const how of ['--yes', 'tty']) {
        const s = sandbox()
        const d = locked(s)
        writeFileSync(join(s.dir, 'tty'), 'yes\n')
        const r = await run('sh', [join(s.dir, 'install.sh'), '--version', version, '--dir', join(d, 'yoda'), '--base-url', base, ...(how === '--yes' ? ['--yes'] : [])], {
          env: { ...s.env, YODA_RELEASE_PUBKEY: pub, ...(how === 'tty' ? { YODA_TTY: join(s.dir, 'tty') } : {}) },
        })
        expect(r.code, r.out).toBe(0)
        expect(r.out).toContain(`cannot create ${join(d, 'yoda')} as `)
        const sudo = readFileSync(join(s.dir, 'sudo-calls'), 'utf8')
        expect(sudo).toMatch(new RegExp(`^mkdir -p ${join(d, 'yoda')}\nchown [^:\\s]+:[^\\s]+ ${join(d, 'yoda')}\n$`))
        expect(existsSync(join(d, 'yoda/docker-compose.yml'))).toBe(true)
        chmodSync(d, 0o755)
        rmSync(s.dir, { recursive: true, force: true })
      }
    })

    it.skipIf(skip)('stops when told no, and without a terminal or --yes never assumes yes (names the flag)', async () => {
      for (const [tty, message] of [['n\n', /cannot create .*: create it yourself \(sudo mkdir -p/], [null, /There is no terminal to ask on .* run it again with --yes, or create it yourself/]] as const) {
        const s = sandbox()
        const d = locked(s)
        if (tty) writeFileSync(join(s.dir, 'tty'), tty)
        const r = await run('sh', [join(s.dir, 'install.sh'), '--version', version, '--dir', join(d, 'yoda'), '--base-url', base], {
          env: { ...s.env, YODA_RELEASE_PUBKEY: pub, ...(tty ? { YODA_TTY: join(s.dir, 'tty') } : {}) },
        })
        expect(r.code).not.toBe(0)
        expect(r.out).toMatch(message)
        expect(existsSync(join(s.dir, 'sudo-calls'))).toBe(false)
        expect(existsSync(join(d, 'yoda'))).toBe(false)
        chmodSync(d, 0o755)
        rmSync(s.dir, { recursive: true, force: true })
      }
    })
  })

  it('warns below 10 GB free with the free space and the path it checked', async () => {
    const s = sandbox()
    writeFileSync(join(s.dir, 'bin', 'df'), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/disk1 99999999 1 5347737 1% /"\n')
    chmodSync(join(s.dir, 'bin', 'df'), 0o755)
    writeFileSync(join(s.dir, 'install.sh'), good['install.sh']!)
    const r = await run('sh', [join(s.dir, 'install.sh'), '--version', version, '--dir', join(s.dir, 'srv/yoda'), '--base-url', base], { env: { ...s.env, YODA_RELEASE_PUBKEY: pub } })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`warning: only 5.1 GB free at ${s.dir} (checked for ${join(s.dir, 'srv/yoda')}); Yoda needs about 10 GB`)
    rmSync(s.dir, { recursive: true, force: true })
  })

  describe('the docker group (the user may not use the daemon yet)', () => {
    /** id: this user is `tester`, uid 1000; FAKE_GROUPS_DB is what /etc/group says, the process has no docker group. */
    const groups = (s: ReturnType<typeof sandbox>, db: string) => {
      stub(s.dir, 'id', `case "$*" in
  -u) echo 1000 ;;
  -un) echo tester ;;
  -nG) echo tester ;;
  '-nG tester') echo "${db}" ;;
  *) exec /usr/bin/id "$@" ;;
esac`)
      stub(s.dir, 'sg', `echo "sg $*" >> "$FAKE/sg-calls"
[ "$1" = docker ] && [ "$2" = -c ] || exit 2
FAKE_IN_GROUP=1 exec /bin/sh -c "$3"`)
      writeSudo(s.dir)
    }
    const go = (s: ReturnType<typeof sandbox>, args: string[] = []) => {
      writeFileSync(join(s.dir, 'install.sh'), good['install.sh']!)
      return run('sh', [join(s.dir, 'install.sh'), '--version', version, '--dir', join(s.dir, 'srv/yoda'), '--base-url', base, ...args], { env: { ...s.env, YODA_RELEASE_PUBKEY: pub, FAKE_DENIED: '1' } })
    }

    it('in the group but not in this login: runs docker through sg docker for this run, deploy.sh included', async () => {
      const s = sandbox()
      groups(s, 'tester docker')
      const r = await go(s)
      expect(r.code, r.out).toBe(0)
      expect(existsSync(join(s.dir, 'sudo-calls'))).toBe(false)
      // Every argument arrives intact through sg -c (the format template, compose's flags).
      expect(readFileSync(join(s.dir, 'sg-calls'), 'utf8')).toContain("sg docker -c exec '")
      expect(s.calls()).toContain('version --format {{.Server.Version}}')
      expect(s.calls()).toContain('run --rm migrate')
      expect(r.out).toContain('tester is in the docker group now, but only for new logins: log out and back in')
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('not in the group: adds the user with --yes (sudo usermod -aG docker), then the same', async () => {
      const s = sandbox()
      groups(s, 'tester')
      const r = await go(s, ['--yes'])
      expect(r.code, r.out).toBe(0)
      expect(readFileSync(join(s.dir, 'sudo-calls'), 'utf8')).toBe('usermod -aG docker tester\n')
      expect(r.out).toContain('Add tester to the docker group (sudo usermod -aG docker tester)? yes (--yes)')
      expect(s.calls()).toContain('run --rm migrate')
      rmSync(s.dir, { recursive: true, force: true })
    })

    it('not in the group, no terminal and no --yes: stops naming --yes, sudo usermod and running with sudo', async () => {
      const s = sandbox()
      groups(s, 'tester')
      const r = await go(s)
      await refuses({ ...r, ...s, target: join(s.dir, 'srv/yoda') }, /run it again with --yes, or add it yourself \(sudo usermod -aG docker tester, then log out and back in\), or run install\.sh with sudo/)
    })
  })

  describe('dependencies (a stubbed system: PATH without the tools, YODA_OS_RELEASE, stub sudo and package managers)', () => {
    /** Every command of the machine's PATH but those a fresh host may lack, or that must never run here. */
    let toolbox: string
    const HIDDEN = ['curl', 'wget', 'minisign', 'docker', 'sudo', 'apt-get', 'apt-cache', 'add-apt-repository', 'dpkg', 'dnf', 'yum', 'rpm', 'id', 'sg', 'usermod', 'systemctl', 'service', 'gpg']
    const which = (cmd: string) => spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).stdout.trim()
    const realCurl = which('curl')
    const realMinisign = which('minisign')
    beforeAll(() => {
      toolbox = join(work, 'toolbox')
      mkdirSync(toolbox)
      for (const d of (process.env.PATH ?? '/usr/bin:/bin').split(':')) {
        if (!d || !existsSync(d)) continue
        for (const name of readdirSync(d)) {
          if (HIDDEN.includes(name) || existsSync(join(toolbox, name))) continue
          try {
            symlinkSync(join(d, name), join(toolbox, name))
          } catch {
            // a name twice on PATH, or unreadable: the first wins
          }
        }
      }
    })

    const UBUNTU = 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\nID=ubuntu\nID_LIKE=debian\nUBUNTU_CODENAME=noble\n'
    const DEBIAN = 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nVERSION_CODENAME=bookworm\nID=debian\n'
    const ROCKY = 'NAME="Rocky Linux"\nID="rocky"\nID_LIKE="rhel centos fedora"\nVERSION_ID="9.4"\n'

    /** A host that has only `have` of curl, minisign and docker, as user `tester` (uid 1000). */
    const host = (opts: { os?: string; have?: string[]; sudo?: boolean; env?: Record<string, string>; hide?: string[] } = {}) => {
      const s = sandbox()
      let tools = toolbox
      if (opts.hide) {
        tools = join(s.dir, 'toolbox')
        mkdirSync(tools)
        for (const name of readdirSync(toolbox)) if (!opts.hide.includes(name)) symlinkSync(join(toolbox, name), join(tools, name))
      }
      rmSync(join(s.dir, 'bin', 'docker'))
      writeFileSync(join(s.dir, 'docker-stub'), DOCKER_STUB)
      // curl: the real one, except Docker's repository (never asked on the internet in a test): its release file
      // (FAKE_NO_RELEASE: none for this codename) and its key (FAKE_KEY: what it serves).
      writeFileSync(join(s.dir, 'curl-stub'), `#!/bin/sh
case "$*" in
  *download.docker.com*/dists/*/Release*) echo "curl $*" >> "$FAKE/sys-calls"; [ -z "\${FAKE_NO_RELEASE:-}" ] || exit 22; exit 0 ;;
  *download.docker.com*) echo "curl $*" >> "$FAKE/sys-calls"; prev=''; for a; do [ "$prev" != -o ] || printf '%s\\n' "\${FAKE_KEY:------BEGIN PGP PUBLIC KEY BLOCK-----}" > "$a"; prev=$a; done; exit 0 ;;
esac
exec '${realCurl}' "$@"
`)
      const add = (tool: string) => {
        if (tool === 'curl') writeFileSync(join(s.dir, 'bin', 'curl'), readFileSync(join(s.dir, 'curl-stub')))
        if (tool === 'docker') writeFileSync(join(s.dir, 'bin', 'docker'), DOCKER_STUB)
        if (tool === 'minisign') symlinkSync(realMinisign, join(s.dir, 'bin', 'minisign'))
        if (tool !== 'minisign') chmodSync(join(s.dir, 'bin', tool), 0o755)
      }
      for (const t of opts.have ?? ['curl']) add(t)
      stub(s.dir, 'id', `case "$*" in
  -u) echo 1000 ;;
  -un) echo tester ;;
  -nG | '-nG tester') echo 'tester docker' ;;
  *) exec /usr/bin/id "$@" ;;
esac`)
      // A package manager that "installs" what it is asked for: the tools appear on PATH.
      const pm = `echo "$(basename "$0") $*" >> "$FAKE/sys-calls"
case "$1" in
  --version) if [ -n "\${FAKE_DNF5:-}" ]; then echo 'dnf5 version 5.2.5.0'; else echo '4.18.0'; fi; exit 0 ;;
  info | show) exit "\${FAKE_NO_MINISIGN_PKG:-0}" ;;
  install) ;;
  *) exit 0 ;;
esac
for p; do
  case "$p" in
    minisign) ln -sf '${realMinisign}' "$FAKE/bin/minisign" ;;
    curl) cp "$FAKE/curl-stub" "$FAKE/bin/curl"; chmod 755 "$FAKE/bin/curl" ;;
    docker-ce-cli) cp "$FAKE/docker-stub" "$FAKE/bin/docker"; chmod 755 "$FAKE/bin/docker" ;;
  esac
done`
      stub(s.dir, 'apt-get', pm)
      stub(s.dir, 'dnf', pm)
      stub(s.dir, 'apt-cache', 'exit "${FAKE_NO_MINISIGN_PKG:-0}"')
      stub(s.dir, 'dpkg', `case "$1" in
  --print-architecture) echo amd64 ;;
  -s) exit "\${FAKE_DOCKER_CE:-1}" ;;
esac`)
      if (opts.sudo !== false) writeSudo(s.dir)
      if (opts.os) writeFileSync(join(s.dir, 'os-release'), opts.os)
      // apt's and dnf's configuration under the sandbox (YODA_SYSROOT), as root would write them.
      for (const d of ['root/etc/apt/sources.list.d', 'root/etc/apt/keyrings', 'root/etc/yum.repos.d']) mkdirSync(join(s.dir, d), { recursive: true })
      const env = { ...s.env, PATH: `${join(s.dir, 'bin')}:${tools}`, YODA_OS_RELEASE: join(s.dir, opts.os ? 'os-release' : 'none'), YODA_RELEASE_PUBKEY: pub, YODA_SYSROOT: join(s.dir, 'root'), ...opts.env }
      writeFileSync(join(s.dir, 'install.sh'), good['install.sh']!)
      const target = join(s.dir, 'srv/yoda')
      const go = async (args: string[] = [], first: string[] = ['--version', version]) => {
        requests = []
        const r = await run('sh', [join(s.dir, 'install.sh'), ...first, '--dir', target, '--base-url', base, ...args], { env })
        return { ...r, ...s, target }
      }
      const log = (name: string) => (existsSync(join(s.dir, name)) ? readFileSync(join(s.dir, name), 'utf8') : '')
      return { s, go, log }
    }
    const done = (h: ReturnType<typeof host>) => rmSync(h.s.dir, { recursive: true, force: true })

    it('checks first and names exactly what is missing; an unknown system gets the manual steps and exit 1', async () => {
      const h = host({ have: ['curl'] })
      const r = await h.go(['--yes'])
      expect(r.code).toBe(1)
      expect(r.out).toContain('missing or too old:\n  - minisign: not found (checks the release signature)\n  - Docker Engine: not found, needs 24 or later\n  - Docker Compose plugin: not found, needs v2.24 or later')
      expect(r.out).not.toContain('curl: not found')
      expect(r.out).toContain('install.sh can install them on Debian, Ubuntu and the RHEL family (RHEL, CentOS, Rocky, AlmaLinux, Fedora, Oracle Linux) only; this system is unknown')
      expect(r.out).toContain('  - minisign: your package manager, or https://jedisct1.github.io/minisign/')
      expect(r.out).toContain('  - Docker Engine 24 or later with the Compose plugin v2.24 or later: https://docs.docker.com/engine/install/')
      // Before anything else: nothing asked of the network, sudo or a package manager.
      expect(requests).toEqual([])
      expect(h.log('sudo-calls') + h.log('sys-calls')).toBe('')
      done(h)
    })

    it('reports curl, tar and sha256sum missing too, and never openssl (the certificate is checked in the app)', async () => {
      const h = host({ have: ['minisign', 'docker'], os: 'ID=alpine\n', hide: ['tar', 'sha256sum', 'shasum', 'openssl'] })
      const r = await h.go()
      expect(r.code).toBe(1)
      expect(r.out).toContain('missing or too old:\n  - curl: not found (downloads the release)\n  - tar: not found (unpacks the release)\n  - sha256sum or shasum: not found (checks the release checksum)\n')
      expect(r.out).toContain('this system is alpine')
      expect(r.out).not.toContain('openssl')
      done(h)
    })

    it('Ubuntu without a terminal or --yes: shows the plan and stops naming --yes, never assuming yes', async () => {
      const h = host({ os: UBUNTU })
      const r = await h.go()
      expect(r.code).toBe(1)
      // Every command behind the one question.
      const apt = join(h.s.dir, 'root/etc/apt')
      expect(r.out).toContain(`install.sh can install them now (sudo), with:
install:   sudo apt-get update
install:   if apt does not know minisign then: sudo apt-get install -y software-properties-common (unless add-apt-repository is here), sudo add-apt-repository -y universe, sudo apt-get update
install:   sudo apt-get install -y ca-certificates curl minisign
install:   Docker's apt repository (https://download.docker.com/linux/ubuntu, release noble): download its GPG key
install:     (https://download.docker.com/linux/ubuntu/gpg; fingerprint 9DC858229FC7DD38854AE2D88D81803C0EBFCD88, checked when gpg is here) into ${apt}/keyrings/docker.asc,
install:     write ${apt}/sources.list.d/docker.list, sudo apt-get update, sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
install:     (if that fails, the files this run added are removed again)
install:   sudo usermod -aG docker tester   (the docker group is root-equivalent: whoever is in it controls this host;`)
      expect(r.out).toContain('Install them now? There is no terminal to ask on (piped without one, or unattended), and install.sh never assumes yes: run it again with --yes')
      // Nothing changed; only the release file of Docker's repository was looked at (curl is here).
      expect(h.log('sudo-calls')).toBe('')
      expect(h.log('sys-calls')).toBe('curl -fsI --proto =https --proto-redir =https https://download.docker.com/linux/ubuntu/dists/noble/Release\n')
      done(h)
    })

    it('Ubuntu with --yes: apt minisign, Docker\'s apt repository and packages, the docker group, then installs', async () => {
      const h = host({ os: UBUNTU })
      const r = await h.go(['--yes'])
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('Install them now? yes (--yes)')
      const apt = join(h.s.dir, 'root/etc/apt')
      const sudo = h.log('sudo-calls').split('\n').filter(Boolean)
      expect(sudo[0]).toBe('env DEBIAN_FRONTEND=noninteractive apt-get update')
      expect(sudo[1]).toBe('env DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl minisign')
      expect(sudo[2]).toBe(`install -m 0755 -d ${apt}/keyrings`)
      expect(sudo[3]).toMatch(new RegExp(`^install -m 0644 \\S+/docker\\.asc ${apt}/keyrings/docker\\.asc$`))
      expect(sudo[4]).toMatch(new RegExp(`^install -m 0644 \\S+/docker\\.list ${apt}/sources\\.list\\.d/docker\\.list$`))
      expect(sudo.slice(5)).toEqual([
        'env DEBIAN_FRONTEND=noninteractive apt-get update',
        'env DEBIAN_FRONTEND=noninteractive apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin',
        'usermod -aG docker tester',
      ])
      // sudo was checked once after the yes (no password needed here), never before.
      expect(h.log('sudo-checks')).toBe('-n true\n-v\n')
      expect(readFileSync(join(apt, 'sources.list.d/docker.list'), 'utf8')).toBe('deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable\n')
      expect(readFileSync(join(apt, 'keyrings/docker.asc'), 'utf8')).toContain('-----BEGIN PGP PUBLIC KEY BLOCK-----')
      expect(r.out).toContain("warning: gpg is not here, so the Docker repository key's fingerprint is not checked")
      expect(h.log('sys-calls')).toContain('curl -fsSL --proto =https --proto-redir =https https://download.docker.com/linux/ubuntu/gpg -o ')
      // Then the release, verified, unpacked and deployed in the same run.
      expect(r.out).toContain('signature and checksum verified')
      expect(existsSync(join(r.target, 'docker-compose.yml'))).toBe(true)
      expect(r.out).toContain('tester is in the docker group now, but only for new logins: log out and back in')
      done(h)
    })

    it('Debian: Docker\'s debian repository with its release name; Ubuntu without minisign known enables universe', async () => {
      const d = host({ os: DEBIAN, have: ['curl', 'minisign'] })
      const r = await d.go(['--yes'])
      expect(r.code, r.out).toBe(0)
      expect(readFileSync(join(d.s.dir, 'root/etc/apt/sources.list.d/docker.list'), 'utf8')).toBe('deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable\n')
      expect(d.log('sudo-calls')).toContain('apt-get install -y ca-certificates curl\n')
      done(d)
      const u = host({ os: UBUNTU, have: ['curl', 'docker'], env: { FAKE_NO_MINISIGN_PKG: '1' } })
      const r2 = await u.go(['--yes'])
      expect(r2.out).toContain('enabling the universe repository (minisign is in it)')
      expect(u.log('sudo-calls')).toContain('apt-get install -y software-properties-common\nadd-apt-repository -y universe\nenv DEBIAN_FRONTEND=noninteractive apt-get update\n')
      done(u)
    })

    it('the RHEL family: EPEL for minisign, Docker\'s dnf repository and packages', async () => {
      const h = host({ os: ROCKY, env: { FAKE_NO_MINISIGN_PKG: '1' } })
      const r = await h.go(['--yes'])
      expect(r.code, r.out).toBe(0)
      expect(h.log('sudo-calls').split('\n').filter(Boolean)).toEqual([
        'dnf install -y epel-release',
        'dnf install -y ca-certificates curl minisign',
        'dnf install -y dnf-plugins-core',
        'dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo',
        'dnf install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin',
        'usermod -aG docker tester',
      ])
      done(h)
    })

    it('not root and no sudo: stops clearly, installing nothing', async () => {
      const h = host({ os: UBUNTU, sudo: false })
      const r = await h.go(['--yes'])
      expect(r.code).toBe(1)
      expect(r.out).toContain('installing the missing tools needs root, and sudo is missing: run install.sh as root, or install sudo')
      expect(h.log('sys-calls')).toBe('')
      done(h)
    })

    it.each([
      [{ FAKE_ENGINE: '23.0.1' }, '  - Docker Engine: found 23.0.1, needs 24 or later'],
      [{ FAKE_COMPOSE: '2.20.3' }, '  - Docker Compose: found 2.20.3, needs v2.24 or later'],
    ])('an old docker.io / docker-compose-v2 (%j): explained, never replaced', async (env, line) => {
      const h = host({ os: UBUNTU, have: ['curl', 'minisign', 'docker'], env })
      const r = await h.go(['--yes'])
      expect(r.code).toBe(1)
      expect(r.out).toContain(line)
      expect(r.out).toContain("Docker is installed from the distribution (docker.io, docker-compose-v2), not from Docker's own")
      expect(r.out).toContain('older than Yoda needs (Engine 24+, Compose v2.24+); install.sh does not replace it.')
      expect(r.out).toContain('sudo apt-get remove docker.io docker-compose-v2 docker-compose docker-doc podman-docker')
      expect(h.log('sudo-calls') + h.log('sys-calls')).toBe('')
      done(h)
    })

    describe("Docker's repository: checked before anything is written, taken away again when it fails", () => {
      const apt = (h: ReturnType<typeof host>) => join(h.s.dir, 'root/etc/apt')
      /** Nothing of Docker's repository is left in apt's configuration. */
      const clean = (h: ReturnType<typeof host>) => {
        expect(existsSync(join(apt(h), 'sources.list.d/docker.list'))).toBe(false)
        expect(existsSync(join(apt(h), 'keyrings/docker.asc'))).toBe(false)
      }

      it.each([
        ['kali-rolling (no such release in Docker\'s repository)', 'ID=kali\nID_LIKE=debian\nVERSION_CODENAME=kali-rolling\n', { FAKE_NO_RELEASE: '1' }, /Docker's apt repository has no release "kali-rolling" \(https:\/\/download\.docker\.com\/linux\/debian\/dists\/kali-rolling\/\), so install\.sh cannot add it/],
        ['LMDE (its Debian base, DEBIAN_CODENAME, first; a missing one stops)', 'ID=linuxmint\nID_LIKE=debian\nVERSION_CODENAME=faye\nDEBIAN_CODENAME=bookworm\n', { FAKE_NO_RELEASE: '1' }, /has no release "bookworm"/],
        ['a release name that is not a plain word', 'ID=debian\nVERSION_CODENAME="book worm"\n', {}, /cannot tell this system's release name \(DEBIAN_CODENAME, UBUNTU_CODENAME or VERSION_CODENAME/],
      ])('stops with the manual steps for %s, before asking or installing anything', async (_name, os, env, message) => {
        const h = host({ os, env })
        const r = await h.go(['--yes'])
        expect(r.code).toBe(1)
        expect(r.out).toMatch(message)
        expect(r.out).toContain('https://docs.docker.com/engine/install/')
        expect(r.out).not.toContain('Install them now?')
        expect(h.log('sudo-calls')).toBe('')
        clean(h)
        done(h)
      })

      it('checks the release again after apt installed curl, still before writing anything', async () => {
        const h = host({ os: 'ID=kali\nID_LIKE=debian\nVERSION_CODENAME=kali-rolling\n', have: [], env: { FAKE_NO_RELEASE: '1' } })
        const r = await h.go(['--yes'])
        expect(r.code).toBe(1)
        expect(r.out).toContain('has no release "kali-rolling"')
        expect(h.log('sudo-calls')).toContain('apt-get install -y ca-certificates curl minisign')
        expect(h.log('sudo-calls')).not.toContain('docker')
        clean(h)
        done(h)
      })

      it('refuses a key that is not a PGP public key, or (with gpg) not Docker\'s fingerprint, writing nothing', async () => {
        const bad = host({ os: UBUNTU, env: { FAKE_KEY: '<html>not a key</html>' } })
        let r = await bad.go(['--yes'])
        expect(r.code).toBe(1)
        expect(r.out).toContain('the downloaded Docker repository key (https://download.docker.com/linux/ubuntu/gpg) is not a PGP public key: install.sh changed nothing')
        expect(bad.log('sudo-calls')).not.toContain('docker.asc')
        clean(bad)
        done(bad)
        for (const [fpr, ok] of [['0000000000000000000000000000000000000000', false], ['9DC858229FC7DD38854AE2D88D81803C0EBFCD88', true]] as const) {
          const h = host({ os: UBUNTU })
          stub(h.s.dir, 'gpg', `echo "gpg $*" >> "$FAKE/sys-calls"\necho 'pub:-:4096:1:8D81803C0EBFCD88:1487788586:::-:::scESA::::::23::0:'\necho 'fpr:::::::::${fpr}:'`)
          r = await h.go(['--yes'])
          if (ok) {
            expect(r.code, r.out).toBe(0)
            expect(r.out).toContain("Docker's repository key: fingerprint 9DC858229FC7DD38854AE2D88D81803C0EBFCD88 (checked with gpg)")
          } else {
            expect(r.code).toBe(1)
            expect(r.out).toContain("the downloaded Docker repository key (https://download.docker.com/linux/ubuntu/gpg) is not Docker's (fingerprint 9DC858229FC7DD38854AE2D88D81803C0EBFCD88; got: 0000000000000000000000000000000000000000): install.sh changed nothing (an existing key is never replaced")
            clean(h)
          }
          expect(h.log('sys-calls')).toMatch(/gpg --batch --show-keys --with-colons \S+\/docker\.asc/)
          done(h)
        }
      }, 30_000)

      it.each([
        ['a .list without signed-by (the old apt-key way)', 'sources.list.d/docker-old.list', 'deb [arch=amd64] https://download.docker.com/linux/ubuntu noble stable\n', 'without signed-by (the old apt-key keyring)'],
        ['a deb822 .sources with its own Signed-By', 'sources.list.d/docker.sources', 'Types: deb\nURIs: https://download.docker.com/linux/ubuntu\nSuites: noble\nComponents: stable\nSigned-By: /usr/share/keyrings/docker.gpg\n', 'with its own signed-by key'],
        ['a docker.list of older Docker docs (signed-by=…/docker.gpg)', 'sources.list.d/docker.list', 'deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu noble stable\n', 'with its own signed-by key'],
      ])('uses %s as it is (the upgrade path): no second entry, nothing of it changed', async (_name, file, content, how) => {
        const h = host({ os: UBUNTU })
        writeFileSync(join(apt(h), file), content)
        const r = await h.go(['--yes'])
        expect(r.code, r.out).toBe(0)
        expect(r.out).toContain(`Docker's apt repository as already configured in ${join(apt(h), file)} (${how}), used as it is:`)
        expect(r.out).toContain(`using Docker's apt repository as already configured in ${join(apt(h), file)} (${how}): no second entry`)
        expect(readFileSync(join(apt(h), file), 'utf8')).toBe(content)
        if (!file.endsWith('docker.list')) expect(existsSync(join(apt(h), 'sources.list.d/docker.list'))).toBe(false)
        expect(existsSync(join(apt(h), 'keyrings/docker.asc'))).toBe(false)
        // No key download, no Release check, nothing installed into apt's configuration.
        expect(h.log('sys-calls')).not.toContain('download.docker.com')
        expect(h.log('sudo-calls')).not.toMatch(/^install /m)
        expect(h.log('sudo-calls')).toContain('apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin')
        done(h)
      })

      it('a deb822 stanza with Enabled: no does not count: install.sh adds its own docker.list', async () => {
        const h = host({ os: UBUNTU })
        const off = 'Types: deb\nURIs: https://download.docker.com/linux/ubuntu\nSuites: noble\nComponents: stable\nEnabled: no\n'
        writeFileSync(join(apt(h), 'sources.list.d/docker.sources'), off)
        const r = await h.go(['--yes'])
        expect(r.code, r.out).toBe(0)
        expect(existsSync(join(apt(h), 'sources.list.d/docker.list'))).toBe(true)
        expect(readFileSync(join(apt(h), 'sources.list.d/docker.sources'), 'utf8')).toBe(off)
        done(h)
      })

      it('never overwrites a docker.list without an enabled Docker entry', async () => {
        const h = host({ os: UBUNTU })
        writeFileSync(join(apt(h), 'sources.list.d/docker.list'), '# deb https://download.docker.com/linux/ubuntu noble stable\n')
        const r = await h.go(['--yes'])
        expect(r.code).toBe(1)
        expect(r.out).toContain('docker.list exists, without an enabled download.docker.com entry: install.sh does not overwrite it.')
        expect(readFileSync(join(apt(h), 'sources.list.d/docker.list'), 'utf8')).toBe('# deb https://download.docker.com/linux/ubuntu noble stable\n')
        expect(h.log('sudo-calls')).toBe('')
        done(h)
      })

      it('a failure leaves an existing Docker source exactly as it was (it removes only what the run added)', async () => {
        const h = host({ os: UBUNTU })
        const own = 'deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu noble stable\n'
        writeFileSync(join(apt(h), 'sources.list.d/docker.list'), own)
        stub(h.s.dir, 'apt-get', `echo "apt-get $*" >> "$FAKE/sys-calls"
case " $* " in *" docker-ce "*) exit 100 ;; esac
[ "$1" = install ] || exit 0
for p; do case "$p" in minisign) ln -sf '${realMinisign}' "$FAKE/bin/minisign" ;; esac; done`)
        const r = await h.go(['--yes'])
        expect(r.code).toBe(1)
        expect(r.out).toContain("apt-get install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin failed: this run added nothing to apt's configuration. A failed package install may have left packages partly installed: check with sudo apt-get -f install")
        expect(readFileSync(join(apt(h), 'sources.list.d/docker.list'), 'utf8')).toBe(own)
        expect(h.log('sudo-calls')).not.toMatch(/^rm /m)
        done(h)
      })

      it('keeps an existing keyrings/docker.asc (checked, never replaced), and on a failure removes only its own docker.list', async () => {
        const h = host({ os: UBUNTU })
        const key = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nthe one that was there\n'
        writeFileSync(join(apt(h), 'keyrings/docker.asc'), key)
        stub(h.s.dir, 'apt-get', `echo "apt-get $*" >> "$FAKE/sys-calls"
if [ -f "$YODA_SYSROOT/etc/apt/sources.list.d/docker.list" ] && [ "$1" = update ]; then exit 100; fi
[ "$1" = install ] || exit 0
for p; do case "$p" in minisign) ln -sf '${realMinisign}' "$FAKE/bin/minisign" ;; esac; done`)
        const r = await h.go(['--yes'])
        expect(r.code).toBe(1)
        expect(r.out).toContain(`using the key already in ${join(apt(h), 'keyrings/docker.asc')} (not replaced)`)
        expect(r.out).toContain(`removed what this run added (${join(apt(h), 'sources.list.d/docker.list')})`)
        expect(readFileSync(join(apt(h), 'keyrings/docker.asc'), 'utf8')).toBe(key)
        expect(existsSync(join(apt(h), 'sources.list.d/docker.list'))).toBe(false)
        expect(h.log('sys-calls')).not.toContain('/gpg -o ')
        done(h)
      })

      it('a commented-out Docker line does not count', async () => {
        const h = host({ os: UBUNTU })
        writeFileSync(join(apt(h), 'sources.list'), '# deb https://download.docker.com/linux/ubuntu noble stable\n')
        const r = await h.go(['--yes'])
        expect(r.code, r.out).toBe(0)
        done(h)
      })

      it.each([
        ['apt-get update', 'update'],
        ['apt-get install of the Docker packages', 'docker-ce'],
      ])('removes docker.list and docker.asc again when %s fails, so apt is as before', async (_name, failing) => {
        const h = host({ os: UBUNTU })
        // The second update (with Docker's source), or the Docker install, fails.
        stub(h.s.dir, 'apt-get', `echo "apt-get $*" >> "$FAKE/sys-calls"
if [ -f "$YODA_SYSROOT/etc/apt/sources.list.d/docker.list" ]; then
  case " $* " in *" ${failing} "*) exit 100 ;; esac
fi
[ "$1" = install ] || exit 0
for p; do case "$p" in minisign) ln -sf '${realMinisign}' "$FAKE/bin/minisign" ;; esac; done`)
        const r = await h.go(['--yes'])
        expect(r.code).toBe(1)
        expect(r.out).toContain(`removed what this run added (${join(apt(h), 'keyrings/docker.asc')} ${join(apt(h), 'sources.list.d/docker.list')}). A failed package install may have left packages partly installed`)
        expect(h.log('sudo-calls')).toContain(`rm -f ${join(apt(h), 'keyrings/docker.asc')} ${join(apt(h), 'sources.list.d/docker.list')}`)
        clean(h)
        done(h)
      })

      it('removes the dnf repository file again when the Docker install fails', async () => {
        const h = host({ os: ROCKY })
        stub(h.s.dir, 'dnf', `echo "dnf $*" >> "$FAKE/sys-calls"
case "$*" in
  'config-manager --add-repo '*) printf '[docker-ce-stable]\\n' > "$YODA_SYSROOT/etc/yum.repos.d/docker-ce.repo" ;;
  *docker-ce*) exit 1 ;;
  'install -y '*minisign*) ln -sf '${realMinisign}' "$FAKE/bin/minisign" ;;
esac
exit 0`)
        const r = await h.go(['--yes'])
        expect(r.code).toBe(1)
        const repo = join(h.s.dir, 'root/etc/yum.repos.d/docker-ce.repo')
        expect(r.out).toContain(`removed ${repo}, which this run added. A failed package install may have left packages partly installed`)
        expect(existsSync(repo)).toBe(false)
        done(h)
      })

      it('uses an existing docker-ce.repo as it is: not added again, not deleted on a failure', async () => {
        const h = host({ os: ROCKY })
        const repo = join(h.s.dir, 'root/etc/yum.repos.d/docker-ce.repo')
        writeFileSync(repo, '[docker-ce-stable]\nbaseurl=https://download.docker.com/linux/centos/$releasever/$basearch/stable\n')
        stub(h.s.dir, 'dnf', `echo "dnf $*" >> "$FAKE/sys-calls"
case "$*" in
  *docker-ce*) exit 1 ;;
  'install -y '*minisign*) ln -sf '${realMinisign}' "$FAKE/bin/minisign" ;;
esac
exit 0`)
        const r = await h.go(['--yes'])
        expect(r.code).toBe(1)
        expect(r.out).toContain(`Docker's dnf repository as already in ${repo}, used as it is`)
        expect(r.out).toContain('this run added no repository file')
        expect(readFileSync(repo, 'utf8')).toContain('[docker-ce-stable]')
        expect(h.log('sudo-calls')).not.toContain('config-manager')
        expect(h.log('sudo-calls')).not.toContain('dnf-plugins-core')
        done(h)
      })

      it.each([
        ['dnf 4', {}, 'dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo'],
        ['dnf 5 (Fedora 41+)', { FAKE_DNF5: '1' }, 'dnf config-manager addrepo --from-repofile=https://download.docker.com/linux/centos/docker-ce.repo'],
      ])('adds the repository with %s syntax, in the plan and in what it runs', async (_name, env, cmd) => {
        const h = host({ os: ROCKY, env })
        const r = await h.go(['--yes'])
        expect(r.code, r.out).toBe(0)
        expect(r.out).toContain(`then sudo ${cmd}`)
        expect(h.log('sudo-calls').split('\n')).toContain(cmd)
        done(h)
      })

      it.each([
        ['Amazon Linux', 'ID="amzn"\nID_LIKE="centos rhel fedora"\n', 'amzn'],
        ['an unknown look-alike', 'ID=myos\nID_LIKE="rhel"\n', 'myos'],
      ])('%s is not the RHEL family install.sh handles: the manual steps', async (_name, os, id) => {
        const h = host({ os })
        const r = await h.go(['--yes'])
        expect(r.code).toBe(1)
        expect(r.out).toContain(`(RHEL, CentOS, Rocky, AlmaLinux, Fedora, Oracle Linux) only; this system is ${id}`)
        expect(h.log('sudo-calls') + h.log('sys-calls')).toBe('')
        done(h)
      })

      it('shows every RHEL action behind the one question: EPEL, dnf-plugins-core, the repository, the group', async () => {
        const h = host({ os: ROCKY })
        const r = await h.go()
        expect(r.out).toContain(`install.sh can install them now (sudo), with:
install:   if dnf does not know minisign: sudo dnf install -y epel-release (EPEL)
install:   sudo dnf install -y ca-certificates curl minisign
install:   sudo dnf install -y dnf-plugins-core, then sudo dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo
install:     (Docker's repository; dnf imports its GPG key at the install), sudo dnf install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
install:     (if that fails, the repository file this run added is removed again)
install:   sudo usermod -aG docker tester   (the docker group is root-equivalent`)
        done(h)
      })
    })

    it.each([
      [{ FAKE_NO_COMPOSE: '1' }, "Docker is installed from the distribution, without the Compose plugin. Ubuntu's and Debian's own package", /older than Yoda needs/],
    ])('only the Compose plugin missing (%j): says so, never "too old"', async (env, says, never) => {
      const h = host({ os: UBUNTU, have: ['curl', 'minisign', 'docker'], env })
      // docker compose version fails (FAKE_NO_COMPOSE): no plugin.
      const r = await h.go(['--yes'])
      expect(r.code).toBe(1)
      expect(r.out).toContain('  - Docker Compose plugin: not found (docker compose version failed), needs v2.24 or later')
      expect(r.out).toContain(says)
      expect(r.out).toContain('apt-cache policy docker-compose-v2')
      expect(r.out).not.toMatch(never)
      done(h)
    })

    it('a Docker of the RHEL family that is not Docker\'s, and a snap Docker: their own explanations', async () => {
      const rh = host({ os: ROCKY, have: ['curl', 'minisign', 'docker'], env: { FAKE_ENGINE: '20.10.0' } })
      stub(rh.s.dir, 'rpm', 'exit 1')
      let r = await rh.go(['--yes'])
      expect(r.code).toBe(1)
      expect(r.out).toContain("Docker here is not from Docker's own repository (the distribution's moby-engine, or podman-docker)")
      expect(r.out).toContain('sudo dnf remove docker docker-client docker-common podman-docker moby-engine')
      expect(r.out).not.toContain('docker.io')
      done(rh)
      // A docker under a snap directory (/snap/bin/docker on a real host; here one in the sandbox, first on PATH).
      const snap = host({ os: UBUNTU, have: ['curl', 'minisign'], env: { FAKE_ENGINE: '20.10.0' } })
      const sb = join(snap.s.dir, 'snap/bin')
      mkdirSync(sb, { recursive: true })
      writeFileSync(join(sb, 'docker'), DOCKER_STUB)
      chmodSync(join(sb, 'docker'), 0o755)
      const sr = await run('sh', [join(snap.s.dir, 'install.sh'), '--version', version, '--dir', join(snap.s.dir, 'srv/yoda'), '--base-url', base, '--yes'], {
        env: { ...snap.s.env, PATH: `${sb}:${join(snap.s.dir, 'bin')}:${toolbox}`, YODA_OS_RELEASE: join(snap.s.dir, 'os-release'), YODA_RELEASE_PUBKEY: pub, YODA_SYSROOT: join(snap.s.dir, 'root'), FAKE_ENGINE: '20.10.0' },
      })
      expect(sr.code).toBe(1)
      expect(sr.out).toContain(`Docker here is the snap (${join(sb, 'docker')}): install.sh does not change it.`)
      expect(sr.out).toContain('sudo snap remove docker')
      done(snap)
    })

    it('sudo that needs a password, with --yes and no terminal: stops before running anything as root', async () => {
      const h = host({ os: UBUNTU, env: { FAKE_SUDO_PASSWORD: '1' } })
      const r = await h.go(['--yes'])
      expect(r.code).toBe(1)
      expect(r.out).toContain('Install them now? yes (--yes)')
      expect(r.out).toContain('sudo needs a password and there is no terminal (run it in a terminal, or as root)')
      expect(h.log('sudo-calls')).toBe('')
      expect(h.log('sudo-checks')).toBe('-n true\n')
      done(h)
    })

    it('refuses an existing install of unknown release before installing any dependency', async () => {
      const h = host({ os: UBUNTU })
      mkdirSync(join(h.s.dir, 'srv/yoda'), { recursive: true })
      writeFileSync(join(h.s.dir, 'srv/yoda/release.env'), 'YODA_IMAGE_PREFIX=ghcr.io/tantee/yoda\n')
      const r = await h.go(['--yes'])
      expect(r.code).toBe(1)
      expect(r.out).toContain(`${join(h.s.dir, 'srv/yoda')} holds an install whose release is unknown (no YODA_VERSION in release.env or bundle.env)`)
      expect(r.out).not.toContain('missing or too old')
      expect(h.log('sudo-calls') + h.log('sys-calls')).toBe('')
      done(h)
    })

    it('an old Docker from Docker\'s own repository: offers the upgrade from there', async () => {
      const h = host({ os: UBUNTU, have: ['curl', 'minisign', 'docker'], env: { FAKE_COMPOSE: '2.20.3', FAKE_DOCKER_CE: '0' } })
      const r = await h.go()
      expect(r.code).toBe(1)
      expect(r.out).toContain("Docker's apt repository (https://download.docker.com/linux/ubuntu, release noble)")
      expect(r.out).toContain('run it again with --yes')
      done(h)
    })
  })

  describe('upgrading an existing install in --dir (the same one-liner)', () => {
    const PROXY = { FAKE_SERVICES: 'init migrate core portal proxy', YODA_PROXY_ENABLED: null }
    const OLD_RELEASE = 'YODA_VERSION=1.1.0\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\nCOMPOSE_PROFILES=\nYODA_PROXY_ENABLED=\n'
    const DOTENV = 'PORTAL_URL=https://portal.example.org\nOIDC_CLIENT_SECRET=kept-as-it-is\n'
    /** An install of an older release (1.1.0 by default) in <sandbox>/srv/yoda: its own files, .env, proxy/ files. */
    const installed = (release = OLD_RELEASE, files = '1.1.0') => {
      const s = sandbox()
      const target = join(s.dir, 'srv', 'yoda')
      mkdirSync(join(target, 'ops/deploy'), { recursive: true })
      mkdirSync(join(target, 'ops/proxy'), { recursive: true })
      mkdirSync(join(target, 'proxy/sites'), { recursive: true })
      writeFileSync(join(target, 'docker-compose.yml'), '# the old compose file\n')
      writeFileSync(join(target, 'docker-compose.prod.yml'), '# the old prod compose file\n')
      writeFileSync(join(target, 'ops/deploy/deploy.sh'), 'echo "the OLD deploy.sh ran" >&2; exit 9\n')
      writeFileSync(join(target, 'ops/proxy/Caddyfile'), '# the old Caddyfile\n')
      writeFileSync(join(target, 'proxy/sites/site.caddy'), '# written by core\n')
      writeFileSync(join(target, '.env'), DOTENV, { mode: 0o640 })
      writeFileSync(join(target, 'release.env'), release)
      if (files) writeFileSync(join(target, 'bundle.env'), `YODA_IMAGE_PREFIX=registry.example.org/group/yoda\nYODA_VERSION=${files}\n`)
      const script = join(s.dir, 'install.sh')
      writeFileSync(script, good['install.sh']!)
      const go = async (args: string[] = [], env: Record<string, string | null> = {}) => {
        requests = []
        const merged: Record<string, string | null> = { ...s.env, YODA_RELEASE_PUBKEY: pub, ...env }
        const runEnv = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== null)) as Record<string, string>
        const r = await run('sh', [script, '--dir', target, '--base-url', base, ...args], { env: runEnv })
        served = { ...good }
        return r
      }
      const backups = () => (existsSync(join(target, '.upgrade-backup')) ? readdirSync(join(target, '.upgrade-backup')) : [])
      const untouched = () => {
        expect(readFileSync(join(target, 'docker-compose.yml'), 'utf8')).toBe('# the old compose file\n')
        expect(readFileSync(join(target, 'release.env'), 'utf8')).toBe(release)
        expect(readFileSync(join(target, '.env'), 'utf8')).toBe(DOTENV)
        expect(s.calls()).not.toContain('compose --env-file')
      }
      return { s, target, go, backups, untouched }
    }

    it('an install with the built-in Keycloak on a CPU without x86-64-v2: stops before downloading, nothing changed', async () => {
      const h = installed()
      const dotenv = `${DOTENV}YODA_KEYCLOAK_ENABLED=true\n`
      writeFileSync(join(h.target, '.env'), dotenv)
      const r = await h.go(['--version', version], { ...PROXY, ...cpu(KVM64_FLAGS) })
      expect(r.code).toBe(1)
      expect(r.out).toContain('needs an x86-64-v2 CPU')
      expect(r.out).toContain(`remove YODA_KEYCLOAK_ENABLED from ${h.target}/.env`)
      expect(requests).toEqual([])
      expect(h.backups()).toEqual([])
      expect(readFileSync(join(h.target, '.env'), 'utf8')).toBe(dotenv)
      rmSync(h.s.dir, { recursive: true, force: true })
    })

    it('upgrades an install with the built-in Keycloak once the CPU has x86-64-v2 (.env kept)', async () => {
      const h = installed()
      const dotenv = `${DOTENV}YODA_KEYCLOAK_ENABLED=true\n`
      writeFileSync(join(h.target, '.env'), dotenv, { mode: 0o640 })
      const r = await h.go(['--version', version], { ...PROXY, FAKE_SERVICES: 'init migrate core portal proxy keycloak', ...cpu(V2_FLAGS) })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('deploy: built-in Keycloak ready')
      expect(readFileSync(join(h.target, '.env'), 'utf8')).toBe(dotenv)
      rmSync(h.s.dir, { recursive: true, force: true })
    })

    it('fetches and checks the new bundle, backs up the old files, keeps .env and runs the NEW deploy.sh', async () => {
      const h = installed()
      const r = await h.go(['--version', version])
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`holds Yoda 1.1.0 (its files: release 1.1.0): upgrading it`)
      expect(r.out).toContain(`upgrade: 1.1.0 -> ${version}`)
      expect(r.out).toContain('signature and checksum verified')
      expect(r.out).not.toContain('the OLD deploy.sh ran')
      expect(r.out).toContain(`deploy: ${version} ready`)
      expect(r.out).toContain(`install: Yoda ${version} is running in ${h.target} (upgraded from 1.1.0`)
      // The new release's files, from the signed bundle.
      for (const f of ['docker-compose.yml', 'docker-compose.prod.yml', 'ops/deploy/deploy.sh', 'ops/proxy/Caddyfile']) {
        expect(readFileSync(join(h.target, f), 'utf8'), f).toBe(readFileSync(join(root, f), 'utf8'))
      }
      expect(readFileSync(join(h.target, 'bundle.env'), 'utf8')).toContain(`YODA_VERSION=${version}\n`)
      // .env as it was (content and mode), core's proxy files kept, release.env pinned by the new deploy.sh.
      expect(readFileSync(join(h.target, '.env'), 'utf8')).toBe(DOTENV)
      expect(mode(join(h.target, '.env'))).toBe('640')
      expect(readFileSync(join(h.target, 'proxy/sites/site.caddy'), 'utf8')).toBe('# written by core\n')
      expect(readFileSync(join(h.target, 'release.env'), 'utf8')).toBe(`YODA_VERSION=${version}\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n${NO_PINS}${OFF}`)
      // The backup: the replaced files, release.env and bundle.env of 1.1.0, private.
      const [b] = h.backups()
      expect(b).toMatch(/^1\.1\.0-\d{8}T\d{6}Z$/)
      const dir = join(h.target, '.upgrade-backup', b!)
      expect(mode(dir)).toBe('700')
      expect(readFileSync(join(dir, 'docker-compose.yml'), 'utf8')).toBe('# the old compose file\n')
      expect(readFileSync(join(dir, 'ops/deploy/deploy.sh'), 'utf8')).toContain('the OLD deploy.sh ran')
      expect(readFileSync(join(dir, 'ops/proxy/Caddyfile'), 'utf8')).toBe('# the old Caddyfile\n')
      expect(readFileSync(join(dir, 'release.env'), 'utf8')).toBe(OLD_RELEASE)
      expect(readFileSync(join(dir, 'bundle.env'), 'utf8')).toContain('YODA_VERSION=1.1.0\n')
      expect(existsSync(join(dir, '.env'))).toBe(false)
      expect(r.out).toContain(`cp -Rp ${dir}/. . && YODA_VERSION=1.1.0 sh ops/deploy/deploy.sh`)
      // The prefix release.env pins: never an empty YODA_IMAGE_PREFIX in compose's environment (it would win).
      expect(readFileSync(join(h.s.dir, 'docker-prefix'), 'utf8').split('\n').filter((l) => l === '')).toEqual([''])
      expect(readFileSync(join(h.s.dir, 'docker-prefix'), 'utf8')).toContain('(unset)\n')
      // Never a volume.
      expect(h.s.calls()).not.toMatch(/\bvolume\b|\bdown\b|\s-v(\s|$)/)
      rmSync(h.s.dir, { recursive: true, force: true })
    })

    it('an install deployed without the built-in proxy gets it when 80 and 443 are free (the 1.4.0 rule), .env unchanged', async () => {
      const h = installed()
      const r = await h.go(['--version', version], PROXY)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('deploy: the built-in HTTPS proxy is now ENABLED on this install')
      expect(readFileSync(join(h.target, 'release.env'), 'utf8')).toContain('COMPOSE_PROFILES=proxy\nYODA_PROXY_ENABLED=true\n')
      expect(readFileSync(join(h.target, '.env'), 'utf8')).toBe(DOTENV)
      expect(r.out).not.toContain('ssh -L')
      rmSync(h.s.dir, { recursive: true, force: true })
    })

    it('the owner\'s case: release.env says 1.4.0 but the files are 1.2.0\'s, upgraded with the files', async () => {
      const h = installed('YODA_VERSION=1.0.0\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n', '0.9.0')
      const r = await h.go([])
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('holds Yoda 1.0.0 (its files: release 0.9.0): upgrading it')
      expect(readFileSync(join(h.target, 'docker-compose.prod.yml'), 'utf8')).toBe(readFileSync(join(root, 'docker-compose.prod.yml'), 'utf8'))
      expect(h.backups()[0]).toMatch(/^1\.0\.0-/)
      rmSync(h.s.dir, { recursive: true, force: true })
    })

    it('refuses a downgrade before downloading anything, unless --force', async () => {
      const release = 'YODA_VERSION=1.3.0\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n'
      const h = installed(release, '1.3.0')
      let r = await h.go(['--version', version])
      expect(r.code).toBe(1)
      expect(r.out).toContain(`release ${version} is older than the installed 1.3.0: refusing to downgrade`)
      expect(requests.filter((u) => u.includes('.tar.gz'))).toEqual([])
      expect(h.backups()).toEqual([])
      h.untouched()
      r = await h.go(['--version', version, '--force'])
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`warning: downgrading 1.3.0 -> ${version} (--force)`)
      expect(h.backups()[0]).toMatch(/^1\.3\.0-/)
      rmSync(h.s.dir, { recursive: true, force: true })
    })

    it('the same release again: a repair (files unpacked again, a second backup)', async () => {
      const h = installed(`YODA_VERSION=${version}\nYODA_IMAGE_PREFIX=registry.example.org/group/yoda\n`, version)
      const r = await h.go(['--upgrade'])
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`release ${version} is installed already: its files are unpacked again (a repair)`)
      expect(readFileSync(join(h.target, 'docker-compose.yml'), 'utf8')).toBe(readFileSync(join(root, 'docker-compose.yml'), 'utf8'))
      rmSync(h.s.dir, { recursive: true, force: true })
    })

    it('a bundle that fails its checks changes nothing (no backup, no unpack, no deploy)', async () => {
      const h = installed()
      served[`yoda-${version}.tar.gz`] = Buffer.from('not the bundle')
      const r = await h.go(['--version', version])
      expect(r.code).toBe(1)
      expect(r.out).toContain('checksum MISMATCH')
      expect(h.backups()).toEqual([])
      h.untouched()
      rmSync(h.s.dir, { recursive: true, force: true })
    })

    it('a failed deploy keeps the backup and says how to put it back', async () => {
      const h = installed()
      const r = await h.go(['--version', version], { FAKE_READY: '1', READY_TIMEOUT: '0' })
      expect(r.code).toBe(1)
      expect(r.out).toContain(`the upgrade to ${version} failed`)
      expect(r.out).toMatch(/To go back to them: cd .* && cp -Rp .*\.upgrade-backup\/1\.1\.0-\d{8}T\d{6}Z\/\. \. && YODA_VERSION=1\.1\.0 sh ops\/deploy\/deploy\.sh/)
      expect(readFileSync(join(h.target, '.env'), 'utf8')).toBe(DOTENV)
      rmSync(h.s.dir, { recursive: true, force: true })
    })

    it('refuses an install of unknown release unless --force, and the proxy options of a new install', async () => {
      const h = installed('YODA_IMAGE_PREFIX=registry.example.org/group/yoda\n', '')
      let r = await h.go(['--version', version])
      expect(r.code).toBe(1)
      expect(r.out).toContain('holds an install whose release is unknown')
      expect(requests).toEqual([])
      r = await h.go(['--version', version, '--no-proxy', '--force'])
      expect(r.code).toBe(1)
      expect(r.out).toContain('--no-proxy, --http-port and --https-port set up a new install: on an upgrade the built-in HTTPS proxy follows .env')
      h.untouched()
      r = await h.go(['--version', version, '--force'])
      expect(r.code, r.out).toBe(0)
      expect(h.backups()[0]).toMatch(/^unknown-/)
      rmSync(h.s.dir, { recursive: true, force: true })
    })

    it('--upgrade with no install in --dir is refused; --force without an upgrade too', async () => {
      for (const [flag, message] of [['--upgrade', '--upgrade: '], ['--force', '--force applies to an upgrade only']]) {
        const r = await install(['--version', version, flag!])
        expect(r.code).toBe(1)
        expect(r.out).toContain(message)
        expect(existsSync(r.target)).toBe(false)
        rmSync(r.dir, { recursive: true, force: true })
      }
    })

    it('deploy.sh of the new release hands an upgrade over to its install.sh (the bundle, end to end)', async () => {
      // Installed fresh from the fixture bundle, then labelled as an older release: deploy.sh of the target fetches it.
      const r0 = await install(['--version', version])
      expect(r0.code, r0.out).toBe(0)
      writeFileSync(join(r0.target, 'bundle.env'), 'YODA_IMAGE_PREFIX=registry.example.org/group/yoda\nYODA_VERSION=1.1.0\n')
      writeFileSync(join(r0.target, 'release.env'), OLD_RELEASE)
      writeFileSync(join(r0.target, 'docker-compose.yml'), '# the old compose file\n')
      const r = await run('sh', ['ops/deploy/deploy.sh'], {
        cwd: r0.target,
        env: { ...r0.env, YODA_VERSION: version, YODA_RELEASE_PUBKEY: pub, YODA_RELEASE_BASE_URL: base },
      })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`fetching the signed bundle of ${version} first`)
      expect(r.out).toContain(`upgrade: 1.1.0 -> ${version}`)
      expect(readFileSync(join(r0.target, 'docker-compose.yml'), 'utf8')).toBe(readFileSync(join(root, 'docker-compose.yml'), 'utf8'))
      expect(readdirSync(join(r0.target, '.upgrade-backup'))[0]).toMatch(/^1\.1\.0-/)
      rmSync(r0.dir, { recursive: true, force: true })
    })
  })
})

describe.skipIf(!posix)('release assets: bundle.sh, install.sh and release.yml agree on the file names', () => {
  it('bundle.sh writes the files install.sh downloads (plus the signature the release job adds)', () => {
    const out = mkdtempSync(join(tmpdir(), 'yoda-assets-'))
    const r = spawnSync('sh', ['ops/install/bundle.sh', '1.2.0', 'ghcr.io/tantee/yoda', out], { cwd: root, encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
    const files = readdirSync(join(out, 'releases/1.2.0')).sort()
    expect(files).toEqual(['SHA256SUMS', 'install-runner.sh', 'install.sh', 'yoda-1.2.0.tar.gz'])
    expect(readFileSync(join(out, 'releases/1.2.0/SHA256SUMS'), 'utf8')).toMatch(/^[0-9a-f]{64} [ *]?yoda-1\.2\.0\.tar\.gz\n[0-9a-f]{64} [ *]?install\.sh\n[0-9a-f]{64} [ *]?install-runner\.sh\n$/)
    const bundleEnv = spawnSync('tar', ['-xzOf', join(out, 'releases/1.2.0/yoda-1.2.0.tar.gz'), 'bundle.env'], { encoding: 'utf8' }).stdout
    expect(bundleEnv).toBe('YODA_IMAGE_PREFIX=ghcr.io/tantee/yoda\nYODA_VERSION=1.2.0\n')
    rmSync(out, { recursive: true, force: true })

    // With the digests the release workflow pushed: one pin per image, signed with the bundle.
    const pinned = mkdtempSync(join(tmpdir(), 'yoda-assets-'))
    const p = spawnSync('sh', ['ops/install/bundle.sh', '1.2.0', 'ghcr.io/tantee/yoda', pinned, digestsFile(pinned)], { cwd: root, encoding: 'utf8' })
    expect(p.status, p.stderr).toBe(0)
    const pinnedEnv = spawnSync('tar', ['-xzOf', join(pinned, 'releases/1.2.0/yoda-1.2.0.tar.gz'), 'bundle.env'], { encoding: 'utf8' }).stdout
    expect(pinnedEnv).toBe(`YODA_IMAGE_PREFIX=ghcr.io/tantee/yoda\nYODA_VERSION=1.2.0\n${PINS}`)
    // Every image, once, as sha256:<64 hex>.
    for (const bad of [{ ...DIGESTS, backup: 'sha256:abc' }, { core: DIGESTS.core, portal: DIGESTS.portal, runner: DIGESTS.runner }]) {
      const r = spawnSync('sh', ['ops/install/bundle.sh', '1.2.0', 'ghcr.io/tantee/yoda', pinned, digestsFile(pinned, bad)], { cwd: root, encoding: 'utf8' })
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('has no valid digest for backup')
    }
    writeFileSync(join(pinned, 'twice.txt'), `${readFileSync(digestsFile(pinned), 'utf8')}core ${DIGESTS.core}\n`)
    expect(spawnSync('sh', ['ops/install/bundle.sh', '1.2.0', 'ghcr.io/tantee/yoda', pinned, join(pinned, 'twice.txt')], { cwd: root }).status).toBe(2)
    rmSync(pinned, { recursive: true, force: true })

    const sh = readFileSync(join(root, 'ops/install/install.sh'), 'utf8')
    const fetched = [...sh.matchAll(/^\s*fetch "\$\{base\}([^"]+)"/gm)].map((m) => m[1]!.replace('$bundle', 'yoda-$version.tar.gz'))
    expect(fetched).toEqual(['SHA256SUMS', 'SHA256SUMS.minisig', 'yoda-$version.tar.gz'])
    expect(sh).toContain('bundle="yoda-$version.tar.gz"')
    // The GitHub Release gets exactly those, plus install.sh on its own.
    const wf = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')
    expect(wf).toContain('set -- assets/install.sh "assets/yoda-$VERSION.tar.gz" assets/SHA256SUMS assets/SHA256SUMS.minisig')
  })
})

describe.skipIf(!posix)('ops/install/release-notes.sh', () => {
  const notes = (version: string, changelog: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'yoda-notes-'))
    writeFileSync(join(dir, 'CHANGELOG.md'), changelog)
    const r = spawnSync('sh', [join(root, 'ops/install/release-notes.sh'), version, join(dir, 'CHANGELOG.md')], { encoding: 'utf8' })
    rmSync(dir, { recursive: true, force: true })
    return r
  }
  const log = '# Changelog\n\n## Unreleased\n\n- next\n\n## 1.1.0-rc.1 — 2026-12-01\n\n- candidate\n\n## 1.0.0 — 2026-11-25\n\nFirst.\n\n### Part\n\n- one\n\n'

  it('prints the section of the version, without the heading or surrounding blank lines', () => {
    expect(notes('1.0.0', log)).toMatchObject({ status: 0, stdout: 'First.\n\n### Part\n\n- one\n' })
    expect(notes('1.1.0-rc.1', log)).toMatchObject({ status: 0, stdout: '- candidate\n' })
  })

  it('accepts the heading with any suffix, also "unreleased" (the workflow refuses to publish that one)', () => {
    expect(notes('1.2.0', '## 1.2.0 — unreleased\n\n- soon\n\n## 1.1.0\n\n- x\n')).toMatchObject({ status: 0, stdout: '- soon\n' })
    expect(notes('1.1.0', '## 1.2.0 — unreleased\n\n- soon\n\n## 1.1.0\n\n- x\n')).toMatchObject({ status: 0, stdout: '- x\n' })
  })

  it('fails for a version without a section, or an empty one, so no release goes out without notes', () => {
    expect(notes('1.0.1', log).status).toBe(1)
    expect(notes('1.0.1', log).stderr).toContain('no notes for 1.0.1')
    expect(notes('1.0.0', '## 1.0.0\n\n## 0.9.0\n- x\n').status).toBe(1)
    expect(notes('1.0', log).status).toBe(2)
  })

  it('release-notes.sh --no-crx appends the line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yoda-notes-'))
    writeFileSync(join(dir, 'CHANGELOG.md'), log)
    const line = 'This release has no signed extension package (CRX); managed Chrome and Edge installs keep their current version.'
    const r = spawnSync('sh', [join(root, 'ops/install/release-notes.sh'), '--no-crx', '1.0.0', join(dir, 'CHANGELOG.md')], { encoding: 'utf8' })
    expect(r).toMatchObject({ status: 0, stdout: `First.\n\n### Part\n\n- one\n\n${line}\n` })
    // Without the flag, the notes alone; the flag still needs notes.
    expect(spawnSync('sh', [join(root, 'ops/install/release-notes.sh'), '1.0.0', join(dir, 'CHANGELOG.md')], { encoding: 'utf8' }).stdout).not.toContain('CRX')
    expect(spawnSync('sh', [join(root, 'ops/install/release-notes.sh'), '--no-crx', '1.0.1', join(dir, 'CHANGELOG.md')]).status).toBe(1)
    expect(spawnSync('sh', [join(root, 'ops/install/release-notes.sh'), '--no-crx']).status).toBe(2)
    rmSync(dir, { recursive: true, force: true })
  })

  it.each([['1.1.0'], ['1.2.0']])('finds the notes of the released %s in the real CHANGELOG.md', (v) => {
    const r = spawnSync('sh', ['ops/install/release-notes.sh', v], { cwd: root, encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout.length).toBeGreaterThan(200)
  })
})

describe.skipIf(!posix || !gnuTar)('ops/install/bundle.sh reproducibility (GNU tar)', () => {
  it('builds the same bytes twice for the same commit time, owned by 0:0', () => {
    const out = mkdtempSync(join(tmpdir(), 'yoda-repro-'))
    const build = (n: string) => {
      const r = spawnSync('sh', ['ops/install/bundle.sh', '1.2.0', 'registry.example.org/group/yoda', join(out, n)], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, SOURCE_DATE_EPOCH: '1767225600' },
      })
      expect(r.status, r.stderr).toBe(0)
      return readFileSync(join(out, n, 'releases/1.2.0/yoda-1.2.0.tar.gz'))
    }
    const a = build('a')
    expect(build('b').equals(a)).toBe(true)
    const list = spawnSync('tar', ['-tvzf', join(out, 'a/releases/1.2.0/yoda-1.2.0.tar.gz'), '--numeric-owner'], { encoding: 'utf8' }).stdout
    expect(list.split('\n').filter(Boolean).every((l) => / 0\/0 /.test(l) && l.includes('2026-01-01'))).toBe(true)
    rmSync(out, { recursive: true, force: true })
  })
})

describe.skipIf(!posix || (!ci && !has('shellcheck')))('shellcheck', () => {
  it.each([
    'ops/install/install.sh',
    'ops/install/bundle.sh',
    'ops/install/release-notes.sh',
    'ops/install/check-release.sh',
    '.github/scripts/one-line-install-e2e.sh',
    'ops/deploy/deploy.sh',
    'ops/backup/backup.sh',
    'ops/backup/restore.sh',
    'ops/backup/restore-check.sh',
    'ops/backup/healthcheck.sh',
    'ops/backup/lib.sh',
  ])('%s is clean', (file) => {
    const r = spawnSync('shellcheck', ['-x', file], { cwd: root, encoding: 'utf8' })
    expect(r.stdout + r.stderr).toBe('')
    expect(r.status).toBe(0)
  }, 30_000) // shellcheck -x on install.sh can take >5 s on a busy CI runner
})

// `dc` is the runbook's alias (docs/operations.md, section 4, defined there first), never a command in the user's
// shell: a message that tells someone to run `dc …` fails with "command not found". Every command the scripts and
// yoda-admin print is the full `docker compose --env-file .env --env-file release.env -f … -f …`.
describe('no bare `dc` in what the scripts and yoda-admin print', () => {
  /** The `dc <word>` inside a double-quoted string or a heredoc's text (comments and the scripts' own calls are fine). */
  const printedDc = (text: string) => {
    const found: string[] = []
    let heredoc: string | null = null
    for (const [i, line] of text.split('\n').entries()) {
      if (heredoc !== null) {
        if (line.trim() === heredoc) heredoc = null
        else if (/(^|[^\w-])dc [a-z]/.test(line)) found.push(`${i + 1}: ${line.trim()}`)
        continue
      }
      const open = /<<-?\s*'?(\w+)'?\s*$/.exec(line)
      if (/^\s*#/.test(line)) continue
      for (const m of line.matchAll(/(^|[^\w-])dc [a-z]/g)) {
        const before = line.slice(0, m.index)
        // The script's own call in a command substitution: "$(dc ps -q proxy)".
        if (line.slice(0, m.index + m[1]!.length).endsWith('$(')) continue
        if ((before.match(/"/g)?.length ?? 0) % 2 === 1 || (before.match(/'/g)?.length ?? 0) % 2 === 1 || /\/\/|`/.test(before)) found.push(`${i + 1}: ${line.trim()}`)
      }
      if (open) heredoc = open[1]!
    }
    return found
  }
  it.each([['ops/deploy/deploy.sh'], ['ops/install/install.sh'], ['ops/backup/restore.sh'], ['ops/backup/backup.sh'], ['apps/core/src/yoda-admin.ts'], ['apps/core/src/local/setup-progress.ts']])('%s', (file) => {
    expect(printedDc(readFileSync(join(root, file), 'utf8'))).toEqual([])
  })
  it('catches one', () => {
    expect(printedDc('echo "deploy: see dc logs keycloak"\n')).toHaveLength(1)
    expect(printedDc("cat <<EOF\n  admin password: dc exec -T keycloak cat x\nEOF\n")).toHaveLength(1)
    expect(printedDc("deps.out('  (umask 077; dc exec -T core yoda-admin recovery-kit)')\n")).toHaveLength(1)
    expect(printedDc('dc up -d --no-build\nuntil dc exec -T portal true; do :; done\n# dc logs core\nif [ -z "$(dc ps -q proxy)" ]; then :; fi\n')).toEqual([])
  })
})

describe.skipIf(!posix)('install.sh defaults (GitHub Releases + GHCR, stub curl)', () => {
  // A curl that records the URL and fails: the default base URL is the GitHub Release of the version.
  it('downloads from https://github.com/tantee/yoda/releases/download/v<version>/ by default', async () => {
    const s = sandbox()
    writeFileSync(join(s.dir, 'bin', 'curl'), '#!/bin/sh\nfor a; do last=$a; done\necho "$last" >> "$FAKE/curl-calls"\nexit 22\n')
    writeFileSync(join(s.dir, 'bin', 'minisign'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(s.dir, 'bin', 'curl'), 0o755)
    chmodSync(join(s.dir, 'bin', 'minisign'), 0o755)
    const r = await run('sh', [join(root, 'ops/install/install.sh'), '--version', '1.2.0', '--dir', join(s.dir, 'srv')], {
      env: { ...s.env, YODA_RELEASE_PUBKEY: 'RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3' },
    })
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('downloading Yoda 1.2.0 from https://github.com/tantee/yoda/releases/download/v1.2.0/')
    expect(readFileSync(join(s.dir, 'curl-calls'), 'utf8').split('\n')[0]).toBe('https://github.com/tantee/yoda/releases/download/v1.2.0/SHA256SUMS')
    rmSync(s.dir, { recursive: true, force: true })
  })
})

describe.skipIf(!posix)('install.sh defaults: the latest release (stub curl)', () => {
  it('looks up github.com/tantee/yoda/releases/latest, then the GitHub API, and stops when neither names a release', async () => {
    const s = sandbox()
    stub(s.dir, 'curl', 'for a; do last=$a; done\necho "$last" >> "$FAKE/curl-calls"\nexit 22')
    stub(s.dir, 'minisign', 'exit 0')
    const r = await run('sh', [join(root, 'ops/install/install.sh'), '--dir', join(s.dir, 'srv')], { env: s.env })
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('finding the latest release (https://github.com/tantee/yoda/releases/latest)')
    expect(r.out).toContain('cannot find the latest release (https://github.com/tantee/yoda/releases/latest, https://api.github.com/repos/tantee/yoda/releases/latest): pass --version')
    expect(readFileSync(join(s.dir, 'curl-calls'), 'utf8')).toBe('https://github.com/tantee/yoda/releases/latest\nhttps://api.github.com/repos/tantee/yoda/releases/latest\n')
    expect(existsSync(join(s.dir, 'srv'))).toBe(false)
    rmSync(s.dir, { recursive: true, force: true })
  })

  it('takes the version from the redirect (curl -sI -w %{redirect_url}) and downloads that release', async () => {
    const s = sandbox()
    stub(s.dir, 'curl', `echo "$*" >> "$FAKE/curl-calls"
case "$*" in
  *' -w %{redirect_url} '*) printf 'https://github.com/tantee/yoda/releases/tag/v1.4.2' ;;
  *) exit 22 ;;
esac`)
    stub(s.dir, 'minisign', 'exit 0')
    const r = await run('sh', ['-c', 'cat "$0" | sh -s -- --dir "$1"', join(root, 'ops/install/install.sh'), join(s.dir, 'srv')], { env: s.env })
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('latest release: 1.4.2')
    expect(r.out).toContain('downloading Yoda 1.4.2 from https://github.com/tantee/yoda/releases/download/v1.4.2/')
    const calls = readFileSync(join(s.dir, 'curl-calls'), 'utf8').split('\n')
    // https only, also for the redirect (a downgrade to http is refused by curl itself).
    expect(calls[0]).toBe('-fsSI --proto =https --retry 2 -o /dev/null -w %{redirect_url} https://github.com/tantee/yoda/releases/latest')
    expect(calls[1]).toMatch(/^-fsSL --proto =https --proto-redir =https --retry 2 -o /)
    expect(calls[1]).toMatch(/ https:\/\/github\.com\/tantee\/yoda\/releases\/download\/v1\.4\.2\/SHA256SUMS$/)
    rmSync(s.dir, { recursive: true, force: true })
  })
})

describe.skipIf(!posix)('install.sh: the sg docker wrapper and signals', () => {
  it('passes every argument intact through sg docker -c: quotes, spaces, $, backslashes, globs', async () => {
    const s = sandbox()
    const sh = readFileSync(join(root, 'ops/install/install.sh'), 'utf8')
    const body = /cat <<'SHIM'\n([\s\S]*?)\nSHIM\n/.exec(sh)?.[1]
    expect(body).toBeTruthy()
    // The real docker: one argument per line.
    stub(s.dir, 'real-docker', 'for a; do printf "[%s]\\n" "$a"; done')
    stub(s.dir, 'sg', '[ "$1" = docker ] && [ "$2" = -c ] || exit 2\nexec /bin/sh -c "$3"')
    writeFileSync(join(s.dir, 'shim'), `#!/bin/sh\nreal='${join(s.dir, 'bin', 'real-docker')}'\n${body}\n`)
    chmodSync(join(s.dir, 'shim'), 0o755)
    const args = ["it's", "a 'b' c", 'x"y', '$HOME', '`id`', 'back\\slash', '*', '', '{{.Server.Version}}', "''"]
    const r = await run(join(s.dir, 'shim'), args, { env: s.env })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toBe(args.map((a) => `[${a}]\n`).join(''))
    rmSync(s.dir, { recursive: true, force: true })
  })

  it('a hang-up (SIGHUP) exits and still removes its temp directory (the EXIT trap, also under dash)', async () => {
    const s = sandbox()
    mkdirSync(join(s.dir, 'tmp'))
    stub(s.dir, 'curl', 'exec sleep 2')
    const child = execFile('sh', [join(root, 'ops/install/install.sh'), '--version', '1.2.0', '--dir', join(s.dir, 'srv')], { env: { ...s.env, TMPDIR: join(s.dir, 'tmp') } })
    const code = await new Promise<number | null>((resolve) => {
      setTimeout(() => child.kill('SIGHUP'), 800)
      child.on('exit', (c, sig) => resolve(c ?? (sig ? -1 : null)))
    })
    expect(code).toBe(129)
    expect(readdirSync(join(s.dir, 'tmp'))).toEqual([])
    rmSync(s.dir, { recursive: true, force: true })
  }, 20_000)
})

describe.skipIf(!posix)('install.sh cut short (a truncated download runs nothing)', () => {
  it('does nothing at any cut, piped or as a file: no command, no file, no temp dir; the whole script does', async () => {
    const s = sandbox()
    // Every command install.sh could start with, recording its use; none may run before the last line.
    for (const name of ['curl', 'wget', 'docker', 'sudo', 'apt-get', 'apt-cache', 'dnf', 'minisign', 'tar', 'mkdir', 'mktemp', 'id', 'usermod', 'sg', 'df', 'cp', 'chmod', 'sed', 'grep', 'awk', 'rm', 'dirname', 'cat'])
      stub(s.dir, name, `echo "${name} $*" >> "$FAKE/ran"\nexit 1`)
    mkdirSync(join(s.dir, 'tmp'))
    const script = readFileSync(join(root, 'ops/install/install.sh'))
    const cuts = new Set<number>()
    for (let i = 0; i < script.length; i++) if (script[i] === 0x0a) { cuts.add(i); cuts.add(i + 1) }
    for (let i = 0; i < script.length; i += 101) cuts.add(i)
    // The whole script, with or without its final newline, is not cut short.
    cuts.delete(script.length)
    cuts.delete(script.length - 1)
    writeFileSync(join(s.dir, 'full.sh'), script)
    writeFileSync(join(s.dir, 'cuts'), [...cuts].sort((a, b) => a - b).join('\n') + '\n')
    const driver = `set -u
check() {
  if [ -s "$FAKE/ran" ] || [ -e "$FAKE/srv" ] || [ -n "$(ls -A "$FAKE/tmp")" ]; then
    echo "SIDE EFFECT at $1 ($2): $(/bin/cat "$FAKE/ran" 2>/dev/null)"; exit 1
  fi
}
while read -r n; do
  if [ "$n" -eq 0 ]; then : > "$FAKE/cut.sh"; else head -c "$n" "$FAKE/full.sh" > "$FAKE/cut.sh"; fi
  sh -s -- --version 1.2.0 --dir "$FAKE/srv/yoda" --yes < "$FAKE/cut.sh" > /dev/null 2>&1
  check "$n" piped
  sh "$FAKE/cut.sh" --version 1.2.0 --dir "$FAKE/srv/yoda" --yes > /dev/null 2>&1
  check "$n" file
done < "$FAKE/cuts"
echo "cuts: $(wc -l < "$FAKE/cuts")"
sh -s -- --version 1.2.0 --dir "$FAKE/srv/yoda" --yes < "$FAKE/full.sh" > /dev/null 2>&1
echo "full: $(/bin/cat "$FAKE/ran")"
`
    // The driver's own head, ls, wc and /bin/cat are the real ones.
    const r = await run('/bin/sh', ['-c', driver], { env: { ...s.env, TMPDIR: join(s.dir, 'tmp') } })
    expect(r.out).toMatch(/^cuts: +\d{3,}\n/)
    expect(r.out).not.toContain('SIDE EFFECT')
    // The control: the complete script does run (its first command: grep, checking --version).
    expect(r.out).toMatch(/full: grep -Eq /)
    rmSync(s.dir, { recursive: true, force: true })
  }, 300_000)
})

describe('ops/install/install.sh text', () => {
  const read = (path: string) => readFileSync(join(root, path), 'utf8')
  const sh = read('ops/install/install.sh')

  it('embeds the published release key, keeps the placeholder refusal, and never pipes a download into a shell', () => {
    // keys/yoda-release.pub (key id C73EF0AF404BAE84) is the one source; install.sh embeds its second line.
    const pubFile = readFileSync(join(root, 'keys/yoda-release.pub'), 'utf8')
    expect(pubFile).toBe('untrusted comment: minisign public key C73EF0AF404BAE84\nRWSErktAr/A+x5Gvgr0x29wiu41FmYEVlJYoXyB6oJk4kvwQLOZs9O9j\n')
    const key = pubFile.split('\n')[1]!
    expect(sh).toContain(`RELEASE_PUBKEY_EMBEDDED='${key}'`)
    // A minisign Ed25519 public key whose key id (little-endian bytes 2..10) is the published one.
    const raw = Buffer.from(key, 'base64')
    expect(raw.length).toBe(42)
    expect(raw.subarray(0, 2).toString()).toBe('Ed')
    expect(Buffer.from(raw.subarray(2, 10)).reverse().toString('hex').toUpperCase()).toBe('C73EF0AF404BAE84')
    expect(sh).toContain("*REPLACE-WITH*) die 'this install.sh has no release public key yet (placeholder)")
    expect(sh).toContain("DEFAULT_BASE_URL='https://github.com/tantee/yoda/releases/download/v{version}/'")
    expect(sh).toContain("DEFAULT_IMAGE_PREFIX='ghcr.io/tantee/yoda'")
    expect(sh).toMatch(/^set -eu$/m)
    // The code (not its comments, usage text or the upgrade command it prints) never pipes anything into a shell.
    expect(sh).toMatch(/^upgrade_command\(\) \{\n  cat <<EOF\ncurl -fsSL https:\/\/github\.com\/tantee\/yoda\/releases\/latest\/download\/install\.sh \| sh -s -- --dir \$1\nEOF\n\}$/m)
    const code = sh.replace(/^usage\(\) \{[\s\S]*?^\}$/m, '').replace(/^upgrade_command\(\) \{[\s\S]*?^\}$/m, '').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
    // (case patterns such as `sh | -sh | */sh)`, naming the shells that read a piped script, are not pipes)
    expect(code.split('\n').filter((l) => !/^\s*[\w*/ |.-]+\) /.test(l)).join('\n')).not.toMatch(/\|\s*(ba)?sh\b/)
    // sudo only through as_root (after asking) and need_root's check that it exists; never `sudo docker`.
    const unquoted = code.split('\n').map((l) => l.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'[^']*'/g, "''"))
    const sudo = unquoted.filter((l) => /\bsudo\b/.test(l) && !/\bhave sudo\b/.test(l))
    expect(sudo.map((l) => l.trim())).toEqual(['if is_root; then ""; else sudo ""; fi', 'sudo -n true 2>/dev/null || tty_ok ||', "sudo -v || die ''"])
    // Every URL host is GitHub, Docker's documentation and package repository, or a placeholder.
    const hosts = [...sh.matchAll(/https?:\/\/([a-z0-9][a-z0-9.-]*)/gi)].map((m) => m[1]!)
    expect(hosts.filter((h) => !/(^|\.)example\.org$|^127\.0\.0\.1|^jedisct1\.github\.io$|^(api\.)?github\.com$|^(docs|download)\.docker\.com$|^acme-staging-v02\.api\.letsencrypt\.org$/.test(h))).toEqual([])
  })

  it('logs in up front only to a registry that is not ghcr.io; to ghcr.io only when a pull failed (deploy.sh exit 3)', () => {
    expect(sh).toMatch(/case "\$registry" in\n\s+ghcr\.io\) registry='' ;;/)
    // On the terminal also when piped (tty_ok: /dev/tty, never stdin, which is then the script).
    expect(sh).toContain('if [ "$rc" -eq 3 ] && [ "${prefix%%/*}" = ghcr.io ] && [ "$login" = yes ] && tty_ok; then')
    expect(sh).toContain('docker login ghcr.io <"$tty"')
    expect(read('ops/deploy/deploy.sh')).toContain('  exit 3\n')
  })
})
