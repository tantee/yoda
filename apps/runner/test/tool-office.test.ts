import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RawFile } from '../src/config.js'
import type { ProcessResult } from '../src/executors/process.js'
import { OFFICE_IMAGE_PATTERN, OFFICE_PROBE } from '../src/office-image.js'
import { detectTools, SANDBOX_PROBE, type DetectDeps, type DetectRun, type ToolStatus } from '../src/tool-detect.js'
import { toolImage } from '../src/tool-sandbox.js'
import { tempDir } from './helpers.js'

// 1.99.3: the office tag's default image (a release stamps it into the runner it builds). Engines and images are fakes
// here; the real image is tested by the release workflow (ops/office/probe.sh) and by the e2e test at the end.

const RELEASED = `ghcr.io/example/yoda/office@sha256:${'a'.repeat(64)}`
vi.mock('../src/office-image.js', async (orig) => ({ ...(await orig<typeof import('../src/office-image.js')>()), OFFICE_IMAGE: `ghcr.io/example/yoda/office@sha256:${'a'.repeat(64)}` }))

const res = (o: Partial<ProcessResult> = {}): ProcessResult => ({ code: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false, spawnError: null, ...o })
const repo = join(import.meta.dirname, '..', '..', '..')

let tmp: ReturnType<typeof tempDir>
beforeEach(() => (tmp = tempDir('yoda-tool-office-')))
afterEach(() => tmp.remove())

type Call = { cmd: string; args: string[] }
/** Docker that answers; its office container writes `probe` into probe.html, or says `fail`. */
function world(o: { probe?: string; fail?: string }, calls: Call[]): DetectRun {
  return async (cmd, args, opts) => {
    calls.push({ cmd, args })
    if (cmd !== 'docker') return res({ code: null, spawnError: 'ENOENT' })
    if (args[0] === 'info') return res({ stdout: '["name=seccomp,profile=builtin"]\n' })
    if (args[0] === 'run') {
      if (o.fail) return res({ code: 5, stdout: `YODA_PROBE ${o.fail}\n` })
      writeFileSync(join(opts.cwd, 'probe.html'), o.probe ?? 'LibreOffice 7.4.7.2, pandoc 2.17.1.1, Thai font Loma\n')
      return res()
    }
    return res({ code: 1 })
  }
}
function deps(run: DetectRun, present: Set<string>, asked: { image: string; noPull?: boolean }[]): DetectDeps {
  return {
    env: { PATH: join(tmp.dir, 'nothing') },
    platform: 'linux',
    run,
    ensureImage: async (_e, image, _env, o) => {
      asked.push({ image, noPull: o?.noPull })
      if (!present.has(image) && o?.noPull) return { ok: false, why: `${image} is not on this machine yet` }
      present.add(image)
      return { ok: true, env: {}, pulled: true, cleanup: async () => undefined }
    },
    uid: process.getuid?.(),
    gid: process.getgid?.(),
  }
}
const file = (extra: Record<string, unknown> = {}): RawFile => ({ version: 2, instances: [], ...extra })
const office = (r: ToolStatus[]) => r.find((x) => x.tag === 'office')!

describe('the office sandbox image (1.99.3)', () => {
  it('a released runner names its office image by digest; the owner\'s toolImages.office still wins', () => {
    expect(toolImage({}, 'office')).toBe(RELEASED)
    expect(RELEASED).toMatch(OFFICE_IMAGE_PATTERN)
    expect(toolImage({ toolImages: { office: 'registry.example/own/office:2' } }, 'office')).toBe('registry.example/own/office:2')
    for (const bad of ['ghcr.io/x/yoda/office:latest', 'ghcr.io/x/yoda/python@sha256:' + 'a'.repeat(64), 'ghcr.io/x/office@sha256:abc']) expect(bad).not.toMatch(OFFICE_IMAGE_PATTERN)
  })

  it('tools detect downloads it and converts for real in the sandbox: markdown to docx (pandoc), docx to pdf (LibreOffice), with a Thai font', async () => {
    const calls: Call[] = []
    const asked: { image: string; noPull?: boolean }[] = []
    const r = office(await detectTools(file(), deps(world({}, calls), new Set(), asked), { only: ['office'] }))
    expect(r).toMatchObject({ detected: true, rules: ['sandbox'], engine: 'docker' })
    expect(r.detail).toContain('Thai font Loma')
    expect(r.detail).toContain(RELEASED)
    expect(asked).toEqual([{ image: RELEASED, noPull: undefined }])
    const run = calls.find((c) => c.args[0] === 'run')!
    expect(run.args).toEqual(expect.arrayContaining(['--network', 'none', '--cap-drop', 'ALL', RELEASED]))
    const script = run.args[run.args.length - 1]!
    expect(script).toBe(OFFICE_PROBE)
    expect(script).toContain('pandoc probe.md -o probe.docx')
    expect(script).toContain('soffice --headless --norestore --convert-to pdf --outdir . probe.docx')
    expect(script).toContain('fc-list :lang=th')
  })

  it('an image whose pdf has no Thai font (or no pandoc) is not enabled, and says why', async () => {
    const r = office(await detectTools(file(), deps(world({ fail: 'the pdf has no Thai font (it has: DejaVuSans ): the image needs Thai fonts (Debian: fonts-thai-tlwg)' }, []), new Set(), []), { only: ['office'] }))
    expect(r).toMatchObject({ detected: false, rules: [] })
    expect(r.detail).toContain('no Thai font')
  })

  it('tools list and the upgrade (--quick) never download or run it: absent it is unknown, present it is reported without a run', async () => {
    const calls: Call[] = []
    const asked: { image: string; noPull?: boolean }[] = []
    const present = new Set<string>()
    const d = deps(world({}, calls), present, asked)
    expect(office(await detectTools(file(), d, { only: ['office'], quick: true }))).toMatchObject({ detected: null })
    present.add(RELEASED)
    expect(office(await detectTools(file(), d, { only: ['office'], quick: true }))).toMatchObject({ detected: true, rules: ['sandbox'] })
    expect(asked.every((a) => a.noPull === true)).toBe(true)
    expect(calls.some((c) => c.args[0] === 'run' || c.args[0] === 'pull')).toBe(false)
  })

  it('the probe is the same script the release workflow runs in the image it builds (ops/office/probe.sh)', () => {
    expect(SANDBOX_PROBE.office).toBe(OFFICE_PROBE)
    expect(readFileSync(join(repo, 'ops/office/probe.sh'), 'utf8')).toBe(`${OFFICE_PROBE}\n`)
    // Plain sh: no bash-only syntax.
    execFileSync('sh', ['-n', join(repo, 'ops/office/probe.sh')])
    // The lockdown check the release runs in the image (security review of PR #198, L1).
    execFileSync('sh', ['-n', join(repo, 'ops/office/lockdown-check.sh')])
    expect(readFileSync(join(repo, 'ops/office/lockdown-check.sh'), 'utf8')).toContain('oor:name="MacroSecurityLevel" oor:op="fuse"><value>0</value>')
    // Re-review N3: documents that ask for their own automatic link updates convert with their cached text only.
    const lock = readFileSync(join(repo, 'ops/office/lockdown-check.sh'), 'utf8')
    expect(lock.match(/config:name="LinkUpdateMode" config:type="short">2</g)).toHaveLength(2)
    expect(lock).toContain('pulled in the linked file')
  })

  it('the Dockerfile pins its base by digest, installs LibreOffice headless, pandoc and Thai fonts, and maps the Thai Office fonts', () => {
    const df = readFileSync(join(repo, 'ops/office/Dockerfile'), 'utf8')
    expect(df).toMatch(/^FROM debian:12\.[0-9]+-slim@sha256:[0-9a-f]{64}$/m)
    for (const p of ['libreoffice-writer-nogui', 'libreoffice-calc-nogui', 'libreoffice-impress-nogui', 'pandoc', 'fonts-thai-tlwg', 'fonts-noto-core']) expect(df).toContain(p)
    const fonts = readFileSync(join(repo, 'ops/office/fonts.conf'), 'utf8')
    expect(fonts).toContain('<family>TH Sarabun New</family><prefer><family>Laksaman</family>')
    // Security review of PR #198: Debian's security updates of the base image's own packages too (M1); not root by
    // default, no setuid or setgid programs, nothing that needs the network (L2); the lockdown layer (L1).
    expect(df).toContain('apt-get dist-upgrade -y')
    expect(df).toMatch(/^USER 65534:65534$/m)
    expect(df).toContain('find / -xdev -perm /6000 -type f -exec chmod a-s {} +')
    expect(df).not.toContain('ca-certificates')
    expect(df).toContain('COPY yoda-lockdown.xcd /usr/lib/libreoffice/share/registry/yoda-lockdown.xcd')
  })

  it('security review of PR #198, L1: documents never run macros and never update links, finalized against the per-run profile', () => {
    const xcd = readFileSync(join(repo, 'ops/office/yoda-lockdown.xcd'), 'utf8')
    const prop = (name: string) => new RegExp(`<prop oor:name="${name}" oor:finalized="true"><value>([^<]*)</value></prop>`).exec(xcd)?.[1]
    expect(prop('MacroSecurityLevel')).toBe('3')
    expect(prop('DisableMacrosExecution')).toBe('true')
    expect(prop('BlockUntrustedRefererLinks')).toBe('true')
    // Never: 0 in Writer, 1 in Calc (their enums differ).
    expect(/oor:name="Writer"[\s\S]*?<prop oor:name="Link" oor:finalized="true"><value>0</.test(xcd)).toBe(true)
    expect(/oor:name="Calc"[\s\S]*?<prop oor:name="Link" oor:finalized="true"><value>1</.test(xcd)).toBe(true)
  })

  it('re-review of PR #198, N2: a runner that is root on a rootful engine is warned that its sandboxes run as the host\'s root', async () => {
    // tools list (--quick: the image is here, nothing runs) says it as detect does.
    const asRoot = { ...deps(world({}, []), new Set([RELEASED]), []), uid: 0, gid: 0 }
    expect(office(await detectTools(file(), asRoot, { only: ['office'], quick: true })).detail).toContain('warning: this runner runs as root')
    expect(office(await detectTools(file(), deps(world({}, []), new Set([RELEASED]), []), { only: ['office'], quick: true })).detail).not.toContain('runs as root')
  })

  it('security review of PR #198, L4: an owner\'s image not pinned by digest is tested, with a warning; a pinned one without', async () => {
    const run = world({}, [])
    const own = office(await detectTools(file({ toolImages: { office: 'registry.example/own/office:2' } }), deps(run, new Set(), []), { only: ['office'] }))
    expect(own).toMatchObject({ detected: true })
    expect(own.detail).toContain('warning: toolImages.office (registry.example/own/office:2) is not pinned by digest')
    const pinned = `registry.example/own/office@sha256:${'b'.repeat(64)}`
    expect(office(await detectTools(file({ toolImages: { office: pinned } }), deps(run, new Set(), []), { only: ['office'] })).detail).not.toContain('warning')
    expect(office(await detectTools(file(), deps(run, new Set(), []), { only: ['office'] })).detail).not.toContain('warning')
    // tools list (--quick) says it too.
    expect(office(await detectTools(file({ toolImages: { office: 'registry.example/own/office:2' } }), deps(run, new Set(['registry.example/own/office:2']), []), { only: ['office'], quick: true })).detail).toContain('not pinned by digest')
  })
})

describe('build.mjs OFFICE_IMAGE', () => {
  const build = (env: Record<string, string>) =>
    execFileSync(process.execPath, ['build.mjs', '--standalone', '--outdir', tmp.dir], { cwd: join(repo, 'apps/runner'), env: { ...process.env, ...env }, stdio: 'pipe' })

  it('stamps the release\'s office image into the one-file runner, and refuses one not pinned by digest', () => {
    build({ OFFICE_IMAGE: RELEASED })
    expect(readFileSync(join(tmp.dir, 'yoda-runner.mjs'), 'utf8')).toContain(`"${RELEASED}"`)
    expect(() => build({ OFFICE_IMAGE: 'ghcr.io/example/yoda/office:latest' })).toThrow(/OFFICE_IMAGE is not/)
  }, 120_000)
})

// Real: YODA_E2E_OFFICE_IMAGE=<an image built from ops/office> runs detection against it with this machine's Docker
// (nothing leaves the machine: the probe container has no network).
describe.skipIf(!process.env.YODA_E2E_OFFICE_IMAGE)('the office image for real', () => {
  it('detection converts markdown to docx to pdf with a Thai font in the sandbox', async () => {
    const image = process.env.YODA_E2E_OFFICE_IMAGE!
    const r = office(await detectTools(file({ toolImages: { office: image }, verifySandbox: 'docker' }), { env: process.env, platform: process.platform, uid: process.getuid?.(), gid: process.getgid?.() }, { only: ['office'] }))
    expect(r.detail).toMatch(/Thai font/)
    expect(r).toMatchObject({ detected: true, rules: ['sandbox'] })
  }, 300_000)
})
