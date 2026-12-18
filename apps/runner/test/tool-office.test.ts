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
  })

  it('the Dockerfile pins its base by digest, installs LibreOffice headless, pandoc and Thai fonts, and maps the Thai Office fonts', () => {
    const df = readFileSync(join(repo, 'ops/office/Dockerfile'), 'utf8')
    expect(df).toMatch(/^FROM debian:12\.[0-9]+-slim@sha256:[0-9a-f]{64}$/m)
    for (const p of ['libreoffice-writer-nogui', 'libreoffice-calc-nogui', 'libreoffice-impress-nogui', 'pandoc', 'fonts-thai-tlwg', 'fonts-noto-core']) expect(df).toContain(p)
    const fonts = readFileSync(join(repo, 'ops/office/fonts.conf'), 'utf8')
    expect(fonts).toContain('<family>TH Sarabun New</family><prefer><family>Laksaman</family>')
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
