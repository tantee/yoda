import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import type { CoreClient } from '../src/core.js'
import { fakeExecutor } from '../src/executors/index.js'
import type { ProcessResult } from '../src/executors/process.js'
import { captureMockups, keepMockup, readScreens, takeMockup, unpackPrototype, type RunContainer } from '../src/mockup.js'
import { workTask } from '../src/work.js'
import { crc32, safeEntryName, unzipSafe, zipDir, zipStore } from '../src/zip.js'
import { FakeCore } from './fake-core.js'
import { isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

// UI mockups (1.52): the runner renders mock/ headless in a sandbox container, hands back the screenshots, the video
// and the prototype zip, and keeps the folder and agent session so a revision round continues there.

const TASK_ID = '00000000-0000-4000-8000-0000000000c7'
const MOCK_TASK = '00000000-0000-4000-8000-0000000000d1'
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')

let tmp: ReturnType<typeof tempDir>
let workRoot: string

beforeEach(() => {
  tmp = tempDir()
  workRoot = join(tmp.dir, 'work')
})
afterEach(() => tmp.remove())

const ok = (stdout = ''): ProcessResult => ({ code: 0, signal: null, stdout, stderr: '', timedOut: false, aborted: false, spawnError: null })

/**
 * A fake docker: `info` answers; the install step succeeds; the capture step reads the plan the runner wrote and
 * "renders" each screen at both widths (a PNG header), the flow as a video, and prints the result line.
 */
function fakeEngine(calls: string[][], opts: { failScreen?: string; noEngine?: boolean; linkScreen?: string } = {}): RunContainer {
  return async (_engine, args) => {
    calls.push(args)
    if (args[0] === 'info') return opts.noEngine ? { ...ok(), code: 1, spawnError: 'ENOENT' } : ok('["name=seccomp,profile=builtin"]')
    if (args[0] === 'rm') return ok()
    const command = args.at(-1)!
    if (!command.includes('capture.mjs')) return ok()
    const capDir = /cd '([^']+)'/.exec(command)![1]!
    const plan = JSON.parse(readFileSync(join(capDir, 'plan.json'), 'utf8')) as { out: string; screens: { key: string }[]; flow: string[] }
    const done: { file: string; ok: boolean; error?: string }[] = []
    for (const s of plan.screens) {
      for (const w of ['desktop', 'phone']) {
        const file = `${s.key}-${w}.png`
        if (s.key === opts.failScreen) done.push({ file, ok: false, error: 'net::ERR_FILE_NOT_FOUND' })
        else if (s.key === opts.linkScreen) {
          // A hostile page or renderer: the "screenshot" is a link to a file elsewhere on the host.
          symlinkSync('/etc/hosts', join(plan.out, file))
          done.push({ file, ok: true })
        } else {
          writeFileSync(join(plan.out, file), PNG)
          done.push({ file, ok: true })
        }
      }
    }
    if (plan.flow.length) {
      writeFileSync(join(plan.out, 'flow.webm'), 'webm')
      done.push({ file: 'flow.webm', ok: true })
    }
    return ok(`chromium started\nYODA_CAPTURE ${JSON.stringify(done)}\n`)
  }
}

const mockCfg = (extra: Record<string, unknown> = {}) => RunnerConfig.parse({ coreUrl: 'https://core.example.invalid', token: TOKEN, executor: 'fake', pullCheckImage: false, workRoot, ...extra })

function writeMock(runDir: string, screens: unknown = { screens: [{ key: 'list', title: 'รายการคำขอ', path: 'list.html' }, { key: 'form', title: 'แบบฟอร์มคำขอ', path: 'form.html?state=error' }], flow: ['list', 'form'] }) {
  mkdirSync(join(runDir, 'mock', 'assets'), { recursive: true })
  writeFileSync(join(runDir, 'mock', 'list.html'), '<!doctype html><title>รายการ</title><h1>รายการคำขอ</h1>')
  writeFileSync(join(runDir, 'mock', 'form.html'), '<!doctype html><title>ฟอร์ม</title><form></form>')
  writeFileSync(join(runDir, 'mock', 'assets', 'app.css'), 'body{font-family:sans-serif}')
  writeFileSync(join(runDir, 'mock', 'screens.json'), JSON.stringify(screens))
}

describe('readScreens', () => {
  it('needs screens.json, valid keys and pages inside mock/', async () => {
    const run = join(tmp.dir, 'r1')
    mkdirSync(join(run, 'mock'), { recursive: true })
    expect((await readScreens(join(run, 'mock'))).problem).toMatch(/missing/)
    writeFileSync(join(run, 'mock', 'screens.json'), '{"screens":[{"key":"Bad Key","title":"x","path":"a.html"}]}')
    expect((await readScreens(join(run, 'mock'))).problem).toMatch(/not valid/)
    writeFileSync(join(run, 'mock', 'screens.json'), '{"screens":[{"key":"up","title":"x","path":"../secret.html"}]}')
    expect((await readScreens(join(run, 'mock'))).screens).toBeNull()
    writeMock(run, { screens: [{ key: 'list', title: 'รายการ', path: 'list.html' }, { key: 'gone', title: 'หาย', path: 'gone.html' }], flow: ['gone', 'list'] })
    const r = await readScreens(join(run, 'mock'))
    expect(r.screens?.screens.map((s) => s.key)).toEqual(['list'])
    expect(r.screens?.flow).toEqual(['list'])
  })
})

describe('captureMockups', () => {
  it('renders every screen at desktop and phone widths in a sandbox container with no network, plus the video and the zip', async () => {
    const run = join(tmp.dir, 'run-1')
    writeMock(run)
    const calls: string[][] = []
    const c = await captureMockups(mockCfg(), run, { runId: 'run-1', timeoutMs: 60_000, run: fakeEngine(calls), uid: 501, gid: 20 })
    expect(c.problems).toEqual([])
    expect(c.sandboxed).toBe(true)
    expect(c.files).toEqual(['prototype.zip', 'list-desktop.png', 'list-phone.png', 'form-desktop.png', 'form-phone.png', 'flow.webm'])
    expect(c.titles['form-phone.png']).toBe('แบบฟอร์มคำขอ (มือถือ)')
    expect(c.titles['list-desktop.png']).toBe('รายการคำขอ (เดสก์ท็อป)')
    const [install, capture] = calls.filter((a) => a[0] === 'run')
    // Install may use the network (the registry) and sees only the capture folder; the capture never has a network and
    // also reads mock/ (read-only). Neither mounts the run folder (in/, the repositories).
    const cap = join(run, '.yoda-capture')
    const mounts = (args: string[]) => args.filter((a, i) => args[i - 1] === '-v')
    expect(install!.join(' ')).toContain('--network bridge')
    expect(install!.join(' ')).toContain('playwright@1.49.1')
    expect(mounts(install!)).toEqual([`${cap}:${cap}`])
    expect(install![install!.indexOf('-w') + 1]).toBe(cap)
    expect(capture!.join(' ')).toContain('--network none')
    expect(capture).toContain('mcr.microsoft.com/playwright:v1.49.1-noble')
    expect(capture).toContain('--cap-drop')
    expect(mounts(capture!)).toEqual([`${cap}:${cap}`, `${join(run, 'mock')}:${join(run, 'mock')}:ro`])
    expect(capture).toContain('501:20')
    expect(existsSync(join(run, '.yoda-capture'))).toBe(false)
    // The prototype zip holds mock/ (the agent's pages and assets).
    const zip = join(tmp.dir, 'p.zip')
    writeFileSync(zip, readFileSync(join(run, 'out', 'prototype.zip')))
    const listing = execFileSync('python3', ['-I', '-c', 'import sys, zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))', zip], { encoding: 'utf8' }).trim().split('\n').sort()
    expect(listing).toEqual(['prototype/assets/app.css', 'prototype/form.html', 'prototype/list.html', 'prototype/screens.json'])
  })

  it('without a container engine: no screenshots, the zip only and a problem for the report', async () => {
    const run = join(tmp.dir, 'run-2')
    writeMock(run)
    const c = await captureMockups(mockCfg(), run, { runId: 'run-2', timeoutMs: 60_000, run: fakeEngine([], { noEngine: true }) })
    expect(c.files).toEqual(['prototype.zip'])
    expect(c.sandboxed).toBe(false)
    expect(c.problems[0]).toMatch(/no sandbox container engine/)
  })

  it('never renders on the host: verifySandbox none skips the screens', async () => {
    const run = join(tmp.dir, 'run-3')
    writeMock(run)
    const calls: string[][] = []
    const c = await captureMockups(mockCfg({ verifySandbox: 'none' }), run, { runId: 'run-3', timeoutMs: 60_000, run: fakeEngine(calls) })
    expect(calls).toEqual([])
    expect(c.files).toEqual(['prototype.zip'])
  })

  it('a screen that fails to load is reported; the others are handed back; no install network when the runner forbids it', async () => {
    const run = join(tmp.dir, 'run-4')
    writeMock(run)
    const calls: string[][] = []
    const c = await captureMockups(mockCfg({ verifyInstallNetwork: false }), run, { runId: 'run-4', timeoutMs: 60_000, run: fakeEngine(calls, { failScreen: 'form' }) })
    expect(c.files).toEqual(['prototype.zip', 'list-desktop.png', 'list-phone.png', 'flow.webm'])
    expect(c.problems).toEqual(['form-desktop.png: net::ERR_FILE_NOT_FOUND', 'form-phone.png: net::ERR_FILE_NOT_FOUND'])
    expect(calls.find((a) => a[0] === 'run')!.join(' ')).toContain('--network none')
  })
})

describe('captureMockups: what the container hands back', () => {
  it('takes only regular files it named from the capture folder: a link the container made is refused', async () => {
    const run = join(tmp.dir, 'run-5')
    writeMock(run)
    const c = await captureMockups(mockCfg(), run, { runId: 'run-5', timeoutMs: 60_000, run: fakeEngine([], { linkScreen: 'form' }) })
    expect(c.files).toEqual(['prototype.zip', 'list-desktop.png', 'list-phone.png', 'flow.webm'])
    expect(c.problems).toEqual(['form-desktop.png: not a file the renderer may hand back', 'form-phone.png: not a file the renderer may hand back'])
    expect(existsSync(join(run, 'out', 'form-desktop.png'))).toBe(false)
  })
})

describe('kept mockups', () => {
  it('keeps a round under its task id, hands it back once, and sweeps folders older than a week', async () => {
    const cfg = mockCfg()
    mkdirSync(join(workRoot, 'old-run', 'mock'), { recursive: true })
    await keepMockup(cfg, { taskId: '00000000-0000-4000-8000-0000000000e1', runKey: 'old-run', sessionId: '00000000-0000-4000-8000-0000000000e2' }, new Date('2026-11-20T00:00:00Z'))
    mkdirSync(join(workRoot, 'run-a', 'mock'), { recursive: true })
    mkdirSync(join(workRoot, 'run-a', 'out'), { recursive: true })
    await keepMockup(cfg, { taskId: MOCK_TASK, runKey: 'run-a', sessionId: '00000000-0000-4000-8000-0000000000e3' }, new Date('2026-12-06T00:00:00Z'))
    expect(existsSync(join(workRoot, 'old-run'))).toBe(false)
    expect(existsSync(join(workRoot, 'run-a', 'out'))).toBe(false)
    expect(await takeMockup(cfg, MOCK_TASK)).toMatchObject({ runKey: 'run-a', sessionId: '00000000-0000-4000-8000-0000000000e3' })
    expect(await takeMockup(cfg, MOCK_TASK)).toBeNull()
  })
})

describe('zip entry names (L2)', () => {
  it('refuses backslashes, colons, control characters, absolute paths and dot segments', () => {
    for (const ok of ['prototype/list.html', 'prototype/assets/app.css', 'p/หน้าแรก.html']) expect(safeEntryName(ok), ok).toBe(true)
    for (const bad of ['', '/etc/passwd', 'p/../x', 'p/./x', 'p//x', 'p\\x.html', 'C:x', 'p/a:b', 'p/a\u0001b', 'p/a\nb', 'p/a\u007fb'])
      expect(safeEntryName(bad), JSON.stringify(bad)).toBe(false)
    expect(() => zipStore([{ path: 'p\\evil.html', data: Buffer.from('x') }])).toThrow(/unsafe zip entry name/)
  })

  it('zipDir leaves out files whose names another system would read differently', async () => {
    const dir = join(tmp.dir, 'names')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ok.html'), 'ok')
    writeFileSync(join(dir, 'a\\b.html'), 'backslash')
    writeFileSync(join(dir, 'c:d.html'), 'colon')
    writeFileSync(join(dir, 'e\u0001f.html'), 'control')
    const zip = join(tmp.dir, 'names.zip')
    writeFileSync(zip, await zipDir(dir, 'prototype'))
    const listing = execFileSync('python3', ['-I', '-c', 'import sys, zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))', zip], { encoding: 'utf8' }).trim()
    expect(listing).toBe('prototype/ok.html')
  })
})

describe('unzipSafe and unpackPrototype (L1)', () => {
  /** A zip made by Python, with whatever names and file types an attacker likes. */
  function hostileZip(path: string): void {
    const script = [
      'import sys, zipfile, stat',
      'z = zipfile.ZipFile(sys.argv[1], "w")',
      'z.writestr("prototype/list.html", "<h1>list</h1>")',
      'z.writestr(zipfile.ZipInfo("prototype/assets/app.css"), "body{}", compress_type=zipfile.ZIP_DEFLATED)',
      'z.writestr("prototype/../escape.html", "x")',
      'z.writestr("../../escape.html", "x")',
      'z.writestr("/abs.html", "x")',
      'z.writestr("prototype/a\\\\b.html", "x")',
      'z.writestr("other/outside.html", "x")',
      'l = zipfile.ZipInfo("prototype/link.html"); l.create_system = 3; l.external_attr = (stat.S_IFLNK | 0o777) << 16',
      'z.writestr(l, "/etc/hosts")',
      'z.close()',
    ].join('\n')
    execFileSync('python3', ['-I', '-c', script, path])
  }

  it('unpacks stored and deflated files inside the folder only, never a link, a parent path or another folder', async () => {
    const zip = join(tmp.dir, 'hostile.zip')
    hostileZip(zip)
    const dest = join(tmp.dir, 'u', 'mock')
    const r = await unzipSafe(readFileSync(zip), dest, { strip: 'prototype' })
    expect(r.written.sort()).toEqual(['assets/app.css', 'list.html'])
    expect(r.skipped.sort()).toEqual(['../../escape.html', '/abs.html', 'other/outside.html', 'prototype/../escape.html', 'prototype/a\\b.html', 'prototype/link.html'])
    expect(readFileSync(join(dest, 'assets', 'app.css'), 'utf8')).toBe('body{}')
    expect(existsSync(join(tmp.dir, 'u', 'escape.html'))).toBe(false)
    expect(existsSync(join(tmp.dir, 'escape.html'))).toBe(false)
    expect(existsSync(join(dest, 'link.html'))).toBe(false)
  })

  it('stops at the size and count limits, and refuses a damaged archive', async () => {
    const zip = zipStore([
      { path: 'prototype/a.html', data: Buffer.alloc(600, 97) },
      { path: 'prototype/b.html', data: Buffer.alloc(600, 98) },
      { path: 'prototype/c.html', data: Buffer.from('c') },
    ])
    const r = await unzipSafe(zip, join(tmp.dir, 'lim'), { strip: 'prototype', maxBytes: 1000, maxFiles: 2 })
    expect(r.written).toEqual(['a.html', 'c.html'])
    expect(r.skipped).toEqual(['prototype/b.html'])
    await expect(unzipSafe(Buffer.from('not a zip'), join(tmp.dir, 'bad'))).rejects.toThrow(/not a zip/)
    const broken = Buffer.from(zip)
    broken[50] = broken[50]! ^ 0xff
    await expect(unzipSafe(broken, join(tmp.dir, 'bad2'), { strip: 'prototype' })).rejects.toThrow(/damaged/)
  })

  it('unpackPrototype fills an empty mock/ from the round\'s prototype zip in in/, and only an empty one', async () => {
    const run = join(tmp.dir, 'fresh')
    mkdirSync(join(run, 'in'), { recursive: true })
    mkdirSync(join(run, 'mock'), { recursive: true })
    writeFileSync(join(run, 'in', 'prototype.zip'), zipStore([{ path: 'prototype/list.html', data: Buffer.from('<h1>รายการ</h1>') }, { path: 'prototype/screens.json', data: Buffer.from('{}') }]))
    expect(await unpackPrototype(join(run, 'in'), ['design-note.md', 'prototype.zip'], join(run, 'mock'))).toBe(true)
    expect(readdirSync(join(run, 'mock')).sort()).toEqual(['list.html', 'screens.json'])
    expect(await unpackPrototype(join(run, 'in'), ['prototype.zip'], join(run, 'mock'))).toBe(false)
    expect(await unpackPrototype(join(run, 'in'), ['design-note.md'], join(run, 'mock'))).toBe(false)
  })
})

describe('zipStore', () => {
  it('writes a valid stored archive with UTF-8 names', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926)
    const zip = join(tmp.dir, 'a.zip')
    writeFileSync(zip, zipStore([{ path: 'p/หน้าแรก.html', data: Buffer.from('<h1>สวัสดี</h1>') }]))
    const read = "import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; sys.stdout.write(z.read(sys.argv[2]).decode())"
    expect(execFileSync('python3', ['-I', '-c', read, zip, 'p/หน้าแรก.html'], { encoding: 'utf8' })).toBe('<h1>สวัสดี</h1>')
  })
})

describe('workTask: a ui-mockup task', () => {
  let fake: FakeCore
  let core: CoreClient
  let clone: string
  beforeEach(async () => {
    isolateGit(tmp.dir)
    ;({ clone } = makeOrigin(tmp.dir))
    fake = new FakeCore()
    core = await fake.connect()
    fake.capability = 'agent'
    fake.code = { ...fake.code, branch: 'yoda/abcd1234-agent' }
  })
  afterEach(async () => core.close())

  const cfg = () =>
    RunnerConfig.parse({ coreUrl: 'https://core.example.invalid', token: TOKEN, executor: 'fake', pullCheckImage: false, workRoot, repos: { 'group/demo': { clonePath: clone } }, agentTools: { browser: [] } })

  it('the agent writes mock/ (read-only repos), the runner renders it, attaches the screens titled, and keeps the folder and session', async () => {
    fake.agent = { presetKey: 'ui-mockup', outputs: ['report', 'artifact'], exec: false, timeoutMinutes: 45, maxCostUsd: 3, artifactFormat: 'png', needs: ['browser'], mockup: { taskId: MOCK_TASK, round: 1, revisionOf: null } }
    let seen: { prompt: string; agent: unknown; session: unknown } | undefined
    const calls: string[][] = []
    const res = await workTask(
      {
        cfg: cfg(),
        core,
        container: fakeEngine(calls),
        executor: fakeExecutor((input) => {
          seen = { prompt: input.prompt, agent: input.agent, session: input.session }
          writeMock(input.dir)
          writeFileSync(join(input.dir, 'out', 'design-note.md'), '# บันทึกการออกแบบ')
          return { ok: true, summary: 'ออกแบบ 2 หน้าจอ\n<!--yoda-result {"summary":"2 screens","confidence":"high","artifacts":[{"file":"out/design-note.md","title":"บันทึกการออกแบบ"}]}-->', needsHuman: false }
        }),
      },
      { taskId: TASK_ID },
    )
    expect(res).toMatchObject({ status: 'submitted' })
    expect(seen!.agent).toMatchObject({ files: true, mockup: true, exec: false, write: null })
    expect(seen!.prompt).toContain('./mock/')
    expect(seen!.prompt).toContain('mock/screens.json')
    const attached = fake.named('attach_artifact').map((c) => c.args as { fileName: string; title?: string })
    expect(attached.map((a) => a.fileName).sort()).toEqual(['design-note.md', 'flow.webm', 'form-desktop.png', 'form-phone.png', 'list-desktop.png', 'list-phone.png', 'prototype.zip'])
    expect(attached.find((a) => a.fileName === 'list-phone.png')?.title).toBe('รายการคำขอ (มือถือ)')
    expect(attached.find((a) => a.fileName === 'design-note.md')?.title).toBe('บันทึกการออกแบบ')
    const submit = fake.named('submit_result')[0]!.args as { agent: { summary: string; partial: string | null } }
    expect(submit.agent).toMatchObject({ summary: '2 screens', partial: null })
    // Kept for a revision: the run folder with mock/ (in/ and out/ gone), its session in the index.
    const runId = (fake.named('submit_result')[0]!.args as { runId: string }).runId
    expect(readdirSync(join(workRoot, runId))).toContain('mock')
    expect(existsSync(join(workRoot, runId, 'out'))).toBe(false)
    const index = JSON.parse(readFileSync(join(workRoot, 'kept-mockups.json'), 'utf8')) as { mockups: { taskId: string; runKey: string; sessionId: string }[] }
    expect(index.mockups).toEqual([expect.objectContaining({ taskId: MOCK_TASK, runKey: runId, sessionId: runId })])

    // Round 2 on this runner: same folder, the session resumed with the reviewers' comments.
    fake.agent = { ...fake.agent, mockup: { taskId: '00000000-0000-4000-8000-0000000000d2', round: 2, revisionOf: MOCK_TASK } }
    let second: { dir: string; session: unknown; prompt: string; hadMock: boolean } | undefined
    const res2 = await workTask(
      {
        cfg: cfg(),
        core,
        container: fakeEngine([]),
        executor: fakeExecutor((input) => {
          second = { dir: input.dir, session: input.session, prompt: input.prompt, hadMock: existsSync(join(input.dir, 'mock', 'list.html')) }
          return { ok: true, summary: 'แก้ตามคอมเมนต์แล้ว', needsHuman: false }
        }),
      },
      { taskId: TASK_ID },
    )
    expect(res2).toMatchObject({ status: 'submitted' })
    expect(second!.dir).toBe(join(workRoot, runId))
    expect(second!.hadMock).toBe(true)
    expect(second!.session).toEqual({ id: runId, resume: true })
    expect(second!.prompt).toContain('The reviewers looked at the screenshots')
  })

  it('a revision this runner did not keep: the earlier prototype from the round\'s files is unpacked into mock/ before a fresh session', async () => {
    const ZIP = '00000000-0000-4000-8000-0000000000f7'
    fake.files.set(ZIP, { fileName: 'prototype.zip', bytes: zipStore([{ path: 'prototype/list.html', data: Buffer.from('<h1>รอบ 1</h1>') }, { path: 'prototype/screens.json', data: Buffer.from('{"screens":[{"key":"list","title":"รายการ","path":"list.html"}]}') }]) })
    fake.agent = {
      presetKey: 'ui-mockup',
      outputs: ['report', 'artifact'],
      exec: false,
      timeoutMinutes: 45,
      maxCostUsd: 3,
      artifactFormat: 'png',
      needs: ['browser'],
      inputs: [{ id: ZIP, fileName: 'prototype.zip' }],
      mockup: { taskId: '00000000-0000-4000-8000-0000000000d3', round: 2, revisionOf: '00000000-0000-4000-8000-0000000000d9' },
    }
    let seen: { prompt: string; session: unknown; page: string | null } | undefined
    const res = await workTask(
      {
        cfg: cfg(),
        core,
        container: fakeEngine([]),
        executor: fakeExecutor((input) => {
          const page = join(input.dir, 'mock', 'list.html')
          seen = { prompt: input.prompt, session: input.session, page: existsSync(page) ? readFileSync(page, 'utf8') : null }
          return { ok: true, summary: 'แก้แล้ว', needsHuman: false }
        }),
      },
      { taskId: TASK_ID },
    )
    expect(res).toMatchObject({ status: 'submitted' })
    expect(seen!.page).toBe('<h1>รอบ 1</h1>')
    expect(seen!.prompt).toContain("The earlier round's prototype is already unpacked in ./mock/")
    expect(seen!.session).toMatchObject({ resume: false })
  })
})
