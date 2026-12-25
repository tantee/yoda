import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCommand } from '../src/commands.js'
import { olderVersion } from '@yoda/shared'
import { download, mirrorLatestUrl, RELEASE_PUBKEY, runUpgrade, verifyMinisign, type UpgradeDeps } from '../src/upgrade.js'
import { tempDir } from './helpers.js'

// Minisign keys and signatures made here with Node's Ed25519 (the format minisign writes), never committed.
type Key = { pub: string; priv: KeyObject; id: Buffer }
function makeKey(): Key {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
  const id = randomBytes(8)
  return { pub: Buffer.concat([Buffer.from('Ed'), id, raw]).toString('base64'), priv: privateKey, id }
}
function minisign(key: Key, message: Buffer, comment: string, legacy = false): string {
  const msg = legacy ? message : createHash('blake2b512').update(message).digest()
  const sig = sign(null, msg, key.priv)
  const global = sign(null, Buffer.concat([sig, Buffer.from(comment)]), key.priv)
  return `untrusted comment: test\n${Buffer.concat([Buffer.from(legacy ? 'Ed' : 'ED'), key.id, sig]).toString('base64')}\ntrusted comment: ${comment}\n${global.toString('base64')}\n`
}
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

const INSTALLER = '#!/bin/sh\necho installer\n'
const BASE = 'https://github.com/tantee/yoda/releases/download/v'

/** A release served by a fake fetch: SHA256SUMS listing install-runner.sh, signed for `comment`. */
function release(key: Key, version: string, o: { comment?: string; installer?: string; sum?: string } = {}) {
  const sums = Buffer.from(`${sha(o.sum ?? INSTALLER)}  install-runner.sh\n${sha('x')}  yoda-runner-${version}.mjs\n`)
  return {
    SHA256SUMS: sums,
    'SHA256SUMS.minisig': Buffer.from(minisign(key, sums, o.comment ?? `yoda release ${version}`)),
    'install-runner.sh': Buffer.from(o.installer ?? INSTALLER),
  } as Record<string, Buffer>
}

let tmp: ReturnType<typeof tempDir>
let key: Key
let lines: string[]
let calls: string[]
let ran: { script: string; args: string[]; body: string }[]
let files: Record<string, Record<string, Buffer>>
let latest: string

beforeEach(() => {
  tmp = tempDir('yoda-runner-upgrade-')
  key = makeKey()
  lines = []
  calls = []
  ran = []
  files = {}
  latest = '1.20.1'
  mkdirSync(join(tmp.dir, '.local/lib/yoda-runner'), { recursive: true })
  writeFileSync(join(tmp.dir, '.local/lib/yoda-runner/yoda-runner.mjs'), '')
})
afterEach(() => tmp.remove())

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input)
  calls.push(`${init?.method ?? 'GET'} ${url}`)
  if (url === 'https://latest.example.invalid') return new Response(null, { status: 302, headers: { location: `https://github.com/tantee/yoda/releases/tag/v${latest}` } })
  const name = url.slice(url.lastIndexOf('/') + 1)
  const body = files[url.slice(0, url.lastIndexOf('/') + 1)]?.[name] ?? undefined
  return body ? new Response(body) : new Response('not found', { status: 404 })
}) as typeof fetch

function deps(over: Partial<UpgradeDeps> = {}): UpgradeDeps {
  return {
    env: { YODA_RELEASE_PUBKEY: key.pub },
    say: (l) => void lines.push(l),
    fetch: fakeFetch,
    current: '1.20.0',
    home: tmp.dir,
    script: join(tmp.dir, '.local/lib/yoda-runner/yoda-runner.mjs'),
    latestUrl: 'https://latest.example.invalid',
    runInstaller: (script, args) => {
      ran.push({ script, args, body: script })
      return 0
    },
    ...over,
  }
}
/** The test key comes from the environment: a test machine. */
const T = { allowTestHooks: true }
const serve = (base: string, rel: Record<string, Buffer>) => void (files[base] = rel)

describe('yoda-runner upgrade', () => {
  it('finds the latest release, checks the signature and the installer checksum, and runs it with --upgrade', async () => {
    serve(`${BASE}1.20.1/`, release(key, '1.20.1'))
    expect(await runUpgrade(T, deps())).toBe(0)
    expect(calls[0]).toBe('HEAD https://latest.example.invalid')
    expect(ran).toHaveLength(1)
    expect(ran[0]!.args).toEqual(['--upgrade', '--version', '1.20.1', '--allow-test-hooks'])
    expect(ran[0]!.body).toBe(INSTALLER)
    expect(lines.join('\n')).toContain('warning: YODA_RELEASE_PUBKEY replaces the embedded release key')
  })

  it('--version installs that release', async () => {
    serve(`${BASE}1.19.0/`, release(key, '1.19.0'))
    expect(await runUpgrade({ ...T, version: '1.19.0' }, deps())).toBe(0)
    expect(ran[0]!.args).toEqual(['--upgrade', '--version', '1.19.0', '--allow-test-hooks'])
    expect(calls.some((c) => c.includes('latest'))).toBe(false)
  })

  it('does nothing when the latest release is installed (or older)', async () => {
    latest = '1.20.0'
    expect(await runUpgrade(T, deps())).toBe(0)
    expect(lines.join('\n')).toContain('1.20.0 is the latest release, and it is installed')
    latest = '1.19.9'
    expect(await runUpgrade(T, deps())).toBe(0)
    expect(lines.join('\n')).toContain('newer than the latest release')
    expect(ran).toHaveLength(0)
  })

  describe('1.124.0: every runner of the machine', () => {
    let infra: { version: string; updater: boolean; baseUrl?: string }
    let updates: number
    const both = (over: Partial<UpgradeDeps> = {}) =>
      deps({
        infra: () => infra,
        runInfraUpdate: () => {
          updates++
          infra = { ...infra, version: latest }
          return 0
        },
        runInstaller: (script, args) => {
          ran.push({ script, args, body: '' })
          if (args.includes('--infra-only')) infra = { version: args[args.indexOf('--version') + 1]!, updater: true }
          return 0
        },
        ...over,
      })
    beforeEach(() => {
      updates = 0
      latest = '1.124.1'
      serve(`${BASE}1.124.1/`, release(key, '1.124.1'))
    })

    it('the task runner is the latest and the infra runner is behind: its own updater runs, and nothing else', async () => {
      infra = { version: '1.124.0', updater: true }
      expect(await runUpgrade(T, both({ current: '1.124.1' }))).toBe(0)
      expect(updates).toBe(1)
      expect(ran).toEqual([])
      expect(lines.slice(-2)).toEqual(['yoda-runner: task runner:  1.124.1 (already installed)', 'yoda-runner: infra runner: 1.124.0 → 1.124.1'])
    })

    it('an infra runner from before its updater is upgraded by the verified installer, alone', async () => {
      infra = { version: '1.122.0', updater: false }
      expect(await runUpgrade(T, both({ current: '1.124.1' }))).toBe(0)
      expect(ran.map((r) => r.args)).toEqual([['--upgrade', '--infra-only', '--version', '1.124.1', '--allow-test-hooks']])
      expect(updates).toBe(0)
      expect(lines.at(-1)).toBe('yoda-runner: infra runner: 1.122.0 → 1.124.1')
    })

    it('both behind: each is upgraded once, and one line says so for each', async () => {
      infra = { version: '1.124.0', updater: true }
      expect(await runUpgrade(T, both({ current: '1.124.0' }))).toBe(0)
      expect(ran.map((r) => r.args)).toEqual([['--upgrade', '--no-infra', '--version', '1.124.1', '--allow-test-hooks']])
      expect(updates).toBe(1)
      expect(lines.slice(-2)).toEqual(['yoda-runner: task runner:  1.124.0 → 1.124.1', 'yoda-runner: infra runner: 1.124.0 → 1.124.1'])
    })

    it('an infra runner left behind is an error, with the exact command', async () => {
      infra = { version: '1.124.0', updater: true }
      expect(await runUpgrade(T, both({ current: '1.124.1', runInfraUpdate: () => 1 }))).toBe(1)
      expect(lines.at(-1)).toBe('yoda-runner: infra runner: NOT upgraded (1.124.0, latest 1.124.1). On a terminal, from an admin account that runs no AI agent: sudo yoda-runner-infra update')
      infra = { version: '1.122.0', updater: false }
      expect(await runUpgrade(T, both({ current: '1.124.1', runInstaller: () => 3 }))).not.toBe(0)
      expect(lines.at(-1)).toBe('yoda-runner: infra runner: NOT upgraded (1.122.0, latest 1.124.1). On a terminal, from an admin account that runs no AI agent: curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh')
    })

    it('the infra runner never follows the mirror in this user\u2019s own files; one typed, or root\u2019s, decides (review of #289, S1)', async () => {
      // One line any process of this user can write, to a mirror that stands still.
      const mine = 'https://mirror.example.invalid/old/{version}/'
      writeFileSync(join(tmp.dir, '.local/lib/yoda-runner/release-base-url'), mine)
      serve('https://mirror.example.invalid/old/', { LATEST: Buffer.from('1.123.0') })
      infra = { version: '1.122.0', updater: false }
      expect(await runUpgrade(T, both({ current: '1.123.0' }))).toBe(0)
      expect(ran.map((r) => r.args)).toEqual([['--upgrade', '--infra-only', '--version', '1.124.1', '--allow-test-hooks']])
      expect(lines.join('\n')).toContain('does not follow the mirror in your own files')
      // Root's own mirror says which release is the latest for it.
      ran = []
      serve('https://mirror.example.invalid/root/', { LATEST: Buffer.from('1.124.1') })
      infra = { version: '1.124.0', updater: true, baseUrl: 'https://mirror.example.invalid/root/{version}/' }
      expect(await runUpgrade(T, both({ current: '1.123.0' }))).toBe(0)
      expect([updates, ran.length]).toEqual([1, 0])
      // Typed: the installer gets it, also when there is an updater (which would keep its own).
      const typed = 'https://mirror.example.invalid/new/{version}/'
      serve('https://mirror.example.invalid/new/', { LATEST: Buffer.from('1.124.1') })
      serve('https://mirror.example.invalid/new/1.124.1/', release(key, '1.124.1'))
      infra = { ...infra, version: '1.124.0' }
      expect(await runUpgrade({ ...T, baseUrl: typed }, both({ current: '1.124.1' }))).toBe(0)
      expect(ran.map((r) => r.args)).toEqual([['--upgrade', '--infra-only', '--version', '1.124.1', '--base-url', typed, '--allow-test-hooks']])
    })

    it('a failed task runner upgrade does not keep the infra runner back, and still fails', async () => {
      infra = { version: '1.124.0', updater: true }
      expect(await runUpgrade(T, both({ current: '1.124.0', runInstaller: () => 7 }))).toBe(7)
      expect(updates).toBe(1)
      expect(lines.at(-2)).toContain('task runner:  NOT upgraded (1.124.0)')
    })

    it('both the latest: nothing to do; --version goes to both through the installer', async () => {
      infra = { version: '1.124.1', updater: true }
      expect(await runUpgrade(T, both({ current: '1.124.1' }))).toBe(0)
      expect(lines.at(-1)).toContain('(infra runner: 1.124.1)')
      expect([ran.length, updates]).toEqual([0, 0])
      serve(`${BASE}1.124.0/`, release(key, '1.124.0'))
      expect(await runUpgrade({ ...T, version: '1.124.0' }, both({ current: '1.124.1' }))).toBe(0)
      expect(ran.map((r) => r.args[1])).toEqual(['--no-infra', '--infra-only'])
      expect(updates).toBe(0)
    })

    it('a release from before 1.124.0 gets no options it does not know, and the background updater leaves the infra runner to its own', async () => {
      infra = { version: '1.124.1', updater: false }
      serve(`${BASE}1.123.0/`, release(key, '1.123.0'))
      await runUpgrade({ ...T, version: '1.123.0' }, both({ current: '1.124.1' }))
      expect(ran[0]!.args).toEqual(['--upgrade', '--version', '1.123.0', '--allow-test-hooks'])
      infra = { version: '1.124.0', updater: true }
      expect(await runUpgrade({ ...T, unattended: true }, both({ current: '1.124.0' }))).toBe(0)
      expect(ran.at(-1)!.args).toEqual(['--upgrade', '--unattended', '--version', '1.124.1', '--allow-test-hooks'])
      expect(updates).toBe(0)
    })
  })

  it.each([
    ['a signature by another key', () => release(makeKey(), '1.20.1'), /signature check FAILED for SHA256SUMS \(signed with another key\)/],
    ['a signature for another release', () => release(key, '1.20.1', { comment: 'yoda release 1.0.0' }), /not signed for release 1\.20\.1 \(yoda release 1\.0\.0\)/],
    ['a changed installer', () => ({ ...release(key, '1.20.1'), 'install-runner.sh': Buffer.from('#!/bin/sh\nevil\n') }), /checksum mismatch for install-runner\.sh/],
    ['a changed SHA256SUMS', () => ({ ...release(key, '1.20.1'), SHA256SUMS: Buffer.from(`${sha('#!/bin/sh\nevil\n')}  install-runner.sh\n`) }), /signature check FAILED for SHA256SUMS \(bad signature\)/],
  ])('refuses %s and runs nothing', async (_name, rel, message) => {
    serve(`${BASE}1.20.1/`, rel())
    expect(await runUpgrade(T, deps())).toBe(1)
    expect(lines.join('\n')).toMatch(message)
    expect(ran).toHaveLength(0)
  })

  it('refuses a missing signature', async () => {
    const rel = release(key, '1.20.1')
    delete rel['SHA256SUMS.minisig']
    serve(`${BASE}1.20.1/`, rel)
    expect(await runUpgrade(T, deps())).toBe(1)
    expect(lines.join('\n')).toMatch(/download failed: .*SHA256SUMS\.minisig \(HTTP 404\)/)
    expect(ran).toHaveLength(0)
  })

  it('runs the checked installer without a file another process of this user could change (review of #289, M1)', async () => {
    // The installer looks for its own text in the temporary folder, and says how it was called. Large, with quotes and Thai.
    const out = join(tmp.dir, 'out')
    const mine = join(tmp.dir, 'mine')
    mkdirSync(mine)
    const installer = `#!/bin/sh\nset -eu\nmain() {\ngrep -rl MARK-7 "$TMPDIR" >"$OUT" || :\nprintf '%s|' "$@" >>"$OUT"\ncat >>"$OUT" <<'EOF'\n"it's" $x \\n ไทย\nEOF\n[ -n "\${filler}" ]\nexit 7\n}\nfiller='${'ก'.repeat(70_000)}'\nmain "$@"\n`
    serve(`${BASE}1.20.1/`, release(key, '1.20.1', { installer, sum: installer }))
    const was = process.env.TMPDIR
    process.env.TMPDIR = mine
    try {
      const code = await runUpgrade(T, deps({ runInstaller: undefined, env: { ...process.env, TMPDIR: mine, OUT: out, YODA_RELEASE_PUBKEY: key.pub } }))
      expect(code, lines.join('\n')).toBe(7)
    } finally {
      if (was === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = was
    }
    expect(readFileSync(out, 'utf8')).toBe(`--upgrade|--version|1.20.1|--allow-test-hooks|"it's" $x \\n ไทย\n`)
  })

  it('follows redirects, but never from https to http (review of #289, N8)', async () => {
    const hops: string[] = []
    const f = (to: string) => (async (u: string) => {
      hops.push(u)
      return u === 'https://a.example.invalid/x' ? new Response(null, { status: 302, headers: { location: to } }) : new Response('body')
    }) as unknown as typeof fetch
    expect((await download(f('/y'), 'https://a.example.invalid/x')).toString()).toBe('body')
    expect((await download(f('https://b.example.invalid/y'), 'https://a.example.invalid/x')).toString()).toBe('body')
    hops.length = 0
    await expect(download(f('http://b.example.invalid/y'), 'https://a.example.invalid/x')).rejects.toThrow('without https: refused')
    expect(hops).toEqual(['https://a.example.invalid/x'])
    await expect(download((async () => new Response(null, { status: 302, headers: { location: 'https://a.example.invalid/z' } })) as unknown as typeof fetch, 'https://a.example.invalid/z')).rejects.toThrow('too many redirects')
  })

  it('uses the mirror the runner was installed from, which needs --version', async () => {
    const mirror = 'https://mirror.example.invalid/yoda/{version}/'
    writeFileSync(join(tmp.dir, '.local/lib/yoda-runner/release-base-url'), `${mirror}\n`)
    expect(await runUpgrade(T, deps())).toBe(1)
    expect(lines.join('\n')).toContain('has no "latest": pass --version')
    serve('https://mirror.example.invalid/yoda/1.20.1/', release(key, '1.20.1'))
    expect(await runUpgrade({ ...T, version: '1.20.1' }, deps())).toBe(0)
    expect(ran[0]!.args).toEqual(['--upgrade', '--version', '1.20.1', '--base-url', mirror, '--allow-test-hooks'])
  })

  it('takes a mirror\u2019s latest version from its LATEST file, when it has one', async () => {
    writeFileSync(join(tmp.dir, '.local/lib/yoda-runner/release-base-url'), 'https://mirror.example.invalid/yoda/v{version}/\n')
    serve('https://mirror.example.invalid/yoda/', { LATEST: Buffer.from('1.20.1\n') })
    serve('https://mirror.example.invalid/yoda/v1.20.1/', release(key, '1.20.1'))
    expect(await runUpgrade(T, deps())).toBe(0)
    expect(ran[0]!.args).toContain('1.20.1')
    expect(calls.some((c) => c.includes('latest.example'))).toBe(false)
    expect(mirrorLatestUrl('https://m.example.invalid/releases/')).toBe('https://m.example.invalid/releases/LATEST')
  })

  it('refuses YODA_RELEASE_PUBKEY and YODA_RELEASE_BASE_URL from the environment without --allow-test-hooks (re-review of #233, R5)', async () => {
    serve(`${BASE}1.20.1/`, release(key, '1.20.1'))
    expect(await runUpgrade({ version: '1.20.1' }, deps())).toBe(1)
    expect(lines.join('\n')).toContain('refusing YODA_RELEASE_PUBKEY from your environment')
    expect(await runUpgrade({ version: '1.20.1' }, deps({ env: { YODA_RELEASE_PUBKEY: key.pub, YODA_RELEASE_BASE_URL: 'https://evil.example.invalid/' } }))).toBe(1)
    expect(lines.join('\n')).toContain('refusing YODA_RELEASE_PUBKEY and YODA_RELEASE_BASE_URL from your environment')
    // A base URL from the environment alone is refused too; the --base-url flag is a person's choice.
    expect(await runUpgrade({ version: '1.20.1' }, deps({ env: { YODA_RELEASE_BASE_URL: 'https://evil.example.invalid/' } }))).toBe(1)
    expect(lines.join('\n')).toContain('refusing YODA_RELEASE_BASE_URL from your environment')
    expect(calls).toHaveLength(0)
    expect(ran).toHaveLength(0)
  })

  it('refuses a runner install-runner.sh did not install (the runner image, a checkout)', async () => {
    expect(await runUpgrade(T, deps({ script: join(tmp.dir, 'dist/cli.js') }))).toBe(1)
    expect(lines.join('\n')).toContain('was not installed by install-runner.sh')
    expect(calls).toHaveLength(0)
  })

  it('passes on the installer failing', async () => {
    serve(`${BASE}1.20.1/`, release(key, '1.20.1'))
    expect(await runUpgrade(T, deps({ runInstaller: () => 1 }))).toBe(1)
    expect(lines.join('\n')).toContain('the upgrade to 1.20.1 failed (exit 1)')
  })

  it('is the command `yoda-runner upgrade [--version X.Y.Z]`, and refuses a bad version', async () => {
    serve(`${BASE}1.20.1/`, release(key, '1.20.1'))
    let err = ''
    const io = { env: { YODA_RELEASE_PUBKEY: key.pub }, stdout: () => undefined, stderr: (s: string) => void (err += s), fetch: fakeFetch, upgrade: deps() }
    expect(await runCommand(['upgrade', '--allow-test-hooks', '--version', '1.20.1'], io)).toBe(0)
    expect(ran[0]!.args).toEqual(['--upgrade', '--version', '1.20.1', '--allow-test-hooks'])
    expect(await runCommand(['upgrade', '--allow-test-hooks', '--version', 'latest'], io)).toBe(1)
    expect(err).toContain('not a release version: latest')
    expect(await runCommand(['upgrade', 'now'], io)).toBe(1)
    expect(err).toContain('usage: yoda-runner upgrade')
  })
})

describe('the release key and the minisign check', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  it('embeds the same key as keys/yoda-release.pub and install-runner.sh', () => {
    expect(readFileSync(join(root, 'keys/yoda-release.pub'), 'utf8').split('\n')[1]!.trim()).toBe(RELEASE_PUBKEY)
    expect(readFileSync(join(root, 'ops/install/install-runner.sh'), 'utf8')).toContain(`RELEASE_PUBKEY_EMBEDDED='${RELEASE_PUBKEY}'`)
  })
  it('accepts a legacy (non-prehashed) signature', () => {
    const k = makeKey()
    expect(verifyMinisign(k.pub, Buffer.from('hi'), minisign(k, Buffer.from('hi'), 'c', true))).toBe('c')
  })
})

describe('olderVersion', () => {
  it.each([
    ['1.20.0', '1.20.1', true],
    ['1.9.9', '1.20.0', true],
    ['1.20.1', '1.20.0', false],
    ['1.20.0', '1.20.0', false],
    ['1.21.0-rc.1', '1.21.0', true],
    ['dev', '1.20.0', false],
  ])('%s < %s: %s', (a, b, want) => expect(olderVersion(a, b)).toBe(want))
})
