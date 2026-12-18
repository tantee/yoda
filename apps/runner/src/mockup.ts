import { existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { UI_MOCKUP_INSTALL_MINUTES, UI_MOCKUP_VIEWPORTS, UiMockupScreens } from '@yoda/shared'
import { z } from 'zod'
import type { RunnerConfig } from './config.js'
import { runProcess, type ProcessResult } from './executors/process.js'
import { childEnv } from './executors/types.js'
import { firstError } from './sandbox-image.js'
import { containerArgs } from './verify.js'
import { unzipSafe, zipDir } from './zip.js'

/**
 * UI mockups (1.52): after the agent of a `ui-mockup` task wrote its pages in `mock/` and listed them in
 * `mock/screens.json`, the runner renders every screen headless at desktop and phone widths in a throwaway container
 * (the checks' sandbox: only the run folder mounted, no credentials, no network while rendering), writes the
 * screenshots to `out/`, a click-through video when the agent gave a flow, and `mock/` as `out/prototype.zip`.
 * The runner keeps the run folder and the agent session afterwards, so a revision round continues there.
 */

export type MockupConfig = Pick<RunnerConfig, 'verifySandbox' | 'verifyInstallNetwork' | 'verifyMemory' | 'verifyCpus' | 'mockupImage' | 'mockupPlaywright' | 'workRoot'>

/** How a container command runs; tests pass a fake engine. */
export type RunContainer = (engine: string, args: string[], opts: { cwd: string; timeoutMs: number; signal?: AbortSignal }) => Promise<ProcessResult>

const realRun: RunContainer = (engine, args, opts) => runProcess(engine, args, { cwd: opts.cwd, env: childEnv(process.env), stdin: '', timeoutMs: opts.timeoutMs, signal: opts.signal })

export type MockupCapture = {
  /** Files written to out/ (screenshots, the video, the zip), as names relative to out/. */
  files: string[]
  /** Titles for the result note (file → title). */
  titles: Record<string, string>
  /** What went wrong, in short lines for the report; the run still hands back what it has. */
  problems: string[]
  /** The screens were rendered in a sandbox container. */
  sandboxed: boolean
}

/** The capture script: Playwright's Chromium, file:// pages only (every other request is refused), then the video. */
export const CAPTURE_SCRIPT = String.raw`
import { readFileSync, renameSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const plan = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const { chromium } = await import(plan.playwright)
const browser = await chromium.launch({ args: ['--no-sandbox'] })
const done = []
const guard = async (ctx) => ctx.route('**/*', (r) => (r.request().url().startsWith('file:') || r.request().url().startsWith('data:') ? r.continue() : r.abort()))
for (const s of plan.screens) {
  for (const [name, vp] of Object.entries(plan.viewports)) {
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: name === 'phone' ? 2 : 1, locale: plan.locale, timezoneId: 'Asia/Bangkok' })
    await guard(ctx)
    const page = await ctx.newPage()
    const [file, query] = s.path.split('?')
    const url = pathToFileURL(join(plan.mock, file)).href + (query ? '?' + query : '')
    try {
      await page.goto(url, { waitUntil: 'load', timeout: 20000 })
      await page.waitForTimeout(300)
      const out = join(plan.out, s.key + '-' + name + '.png')
      await page.screenshot({ path: out, fullPage: true })
      done.push({ file: s.key + '-' + name + '.png', ok: true })
    } catch (e) {
      done.push({ file: s.key + '-' + name + '.png', ok: false, error: String(e && e.message || e).slice(0, 300) })
    }
    await ctx.close()
  }
}
if (plan.flow.length) {
  const ctx = await browser.newContext({ viewport: plan.viewports.desktop, recordVideo: { dir: plan.videoDir, size: plan.viewports.desktop }, locale: plan.locale })
  await guard(ctx)
  const page = await ctx.newPage()
  for (const key of plan.flow) {
    const s = plan.screens.find((x) => x.key === key)
    if (!s) continue
    const [file, query] = s.path.split('?')
    try {
      await page.goto(pathToFileURL(join(plan.mock, file)).href + (query ? '?' + query : ''), { waitUntil: 'load', timeout: 20000 })
      await page.waitForTimeout(1500)
    } catch {}
  }
  await ctx.close()
  const v = readdirSync(plan.videoDir).find((f) => f.endsWith('.webm'))
  if (v) { renameSync(join(plan.videoDir, v), join(plan.out, 'flow.webm')); done.push({ file: 'flow.webm', ok: true }) }
}
await browser.close()
console.log('YODA_CAPTURE ' + JSON.stringify(done))
`

const CaptureDone = z.array(z.object({ file: z.string(), ok: z.boolean(), error: z.string().optional() }))

/** Reads and checks `mock/screens.json`: every page inside mock/ and present. */
export async function readScreens(mockDir: string): Promise<{ screens: UiMockupScreens | null; problem: string | null }> {
  let raw: string
  try {
    raw = await readFile(join(mockDir, 'screens.json'), 'utf8')
  } catch {
    return { screens: null, problem: 'mock/screens.json is missing: no screen was rendered' }
  }
  let parsed: UiMockupScreens
  try {
    const r = UiMockupScreens.safeParse(JSON.parse(raw))
    if (!r.success) return { screens: null, problem: `mock/screens.json is not valid: ${r.error.issues[0]?.message ?? 'bad shape'}` }
    parsed = r.data
  } catch {
    return { screens: null, problem: 'mock/screens.json is not JSON' }
  }
  const root = resolve(mockDir)
  const keys = new Set<string>()
  const screens = []
  for (const s of parsed.screens) {
    const file = resolve(root, s.path.split('?')[0]!)
    if (keys.has(s.key) || relative(root, file).startsWith('..') || !existsSync(file)) continue
    keys.add(s.key)
    screens.push(s)
  }
  if (!screens.length) return { screens: null, problem: 'mock/screens.json names no page that exists in mock/' }
  return { screens: { screens, flow: parsed.flow.filter((k) => keys.has(k)) }, problem: null }
}

/** A container engine that answered, and whether it runs rootless (1.99.0). */
export type EngineProbe = { engine: 'docker' | 'podman'; rootless: boolean }

/**
 * Asks the engine itself (not only its CLI): `docker info` needs the daemon, `podman info` the local or remote engine.
 * 1.99.0: `info` (not `version --format {{.Server.Version}}`, which some local Podman versions leave empty) also says
 * whether the engine is rootless, which decides the user the containers run as (`containerUser`).
 */
export async function probeEngine(engine: 'docker' | 'podman', run: RunContainer = realRun): Promise<{ ok: true; probe: EngineProbe } | { ok: false; why: string }> {
  const format = engine === 'docker' ? '{{json .SecurityOptions}}' : '{{.Host.Security.Rootless}}'
  const p = await run(engine, ['info', '--format', format], { cwd: tmpdir(), timeoutMs: 20_000 })
  if (p.spawnError) return { ok: false, why: `${engine} is not installed (or not on the runner's PATH)` }
  if (p.timedOut) return { ok: false, why: `${engine} did not answer within 20 seconds` }
  if (p.code !== 0) return { ok: false, why: `${engine} is installed but its engine does not answer: ${firstError(`${p.stderr}\n${p.stdout}`) || `exit ${p.code}`}` }
  const rootless = engine === 'docker' ? /name=rootless/.test(p.stdout) : p.stdout.trim() === 'true'
  return { ok: true, probe: { engine, rootless } }
}

/**
 * Who the containers run as, so the files they write in the mount belong to the runner's user: rootful engines (and
 * Docker Desktop) `--user <uid>:<gid>`; rootless Docker its root (the runner's user), and a runner that is root
 * itself root, both named (`--user 0:0`) so an image that is not root by default (the office image, 1.99.3) still
 * writes as the runner; rootless Podman the same uid with `--userns=keep-id`.
 */
export function containerUser(probe: EngineProbe, uid?: number, gid?: number): { uid?: number; gid?: number; userns?: 'keep-id'; asRoot?: true } {
  if (uid === undefined) return {}
  if ((probe.rootless && probe.engine === 'docker') || uid === 0) return { asRoot: true }
  if (probe.rootless && probe.engine === 'podman') return { uid, gid, userns: 'keep-id' }
  return { uid, gid }
}

/** Is the container engine there? (the mockup renders only in a sandbox). */
export async function mockupEngine(cfg: Pick<MockupConfig, 'verifySandbox'>, run: RunContainer = realRun): Promise<EngineProbe | null> {
  if (cfg.verifySandbox === 'none') return null
  const r = await probeEngine(cfg.verifySandbox, run)
  return r.ok ? r.probe : null
}

/**
 * Renders the mockup in `runDir/mock` and hands its files to `runDir/out`. Never throws for the agent's mistakes or a
 * missing engine: those become `problems`, and the prototype zip is written whenever mock/ has files.
 */
export async function captureMockups(
  cfg: MockupConfig,
  runDir: string,
  opts: { runId: string; timeoutMs: number; signal?: AbortSignal; run?: RunContainer; thai?: boolean; uid?: number; gid?: number },
): Promise<MockupCapture> {
  const run = opts.run ?? realRun
  const mockDir = join(runDir, 'mock')
  const outDir = join(runDir, 'out')
  await mkdir(outDir, { recursive: true })
  const out: MockupCapture = { files: [], titles: {}, problems: [], sandboxed: false }
  if (!existsSync(mockDir)) {
    out.problems.push('the agent wrote no mock/ folder')
    return out
  }
  // The prototype, always (people can open it in a browser even when nothing rendered).
  const zip = await zipDir(mockDir, 'prototype')
  await writeFile(join(outDir, 'prototype.zip'), zip)
  out.files.push('prototype.zip')
  out.titles['prototype.zip'] = 'ต้นแบบหน้าจอ (prototype)'
  const { screens, problem } = await readScreens(mockDir)
  if (problem) out.problems.push(problem)
  if (!screens) return out
  const probe = await mockupEngine(cfg, run)
  if (!probe) {
    out.problems.push('no sandbox container engine on this runner (docker or podman): the screens were not rendered')
    return out
  }
  // The capture folder is the containers' only writable mount (never the run folder: in/ and the repositories stay
  // out of them). The install sees only it; the capture also reads mock/ (read-only) and writes the shots into it,
  // which the runner then checks and moves to out/.
  const capDir = join(runDir, '.yoda-capture')
  const shotsDir = join(capDir, 'shots')
  await rm(capDir, { recursive: true, force: true })
  await mkdir(join(capDir, 'video'), { recursive: true })
  await mkdir(shotsDir, { recursive: true })
  await writeFile(join(capDir, 'capture.mjs'), CAPTURE_SCRIPT)
  const plan = {
    mock: mockDir,
    out: shotsDir,
    videoDir: join(capDir, 'video'),
    screens: screens.screens,
    flow: screens.flow,
    viewports: UI_MOCKUP_VIEWPORTS,
    locale: opts.thai === false ? 'en-GB' : 'th-TH',
    playwright: 'playwright',
  }
  await writeFile(join(capDir, 'plan.json'), JSON.stringify(plan))
  const base = {
    image: cfg.mockupImage,
    dir: capDir,
    readOnly: [] as string[],
    memory: cfg.verifyMemory,
    cpus: cfg.verifyCpus,
    pass: [],
    ...containerUser(probe, opts.uid, opts.gid),
  }
  const engine = probe.engine
  const name = (step: string) => `yoda-mockup-${opts.runId}-${step}`.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 120)
  // Install Playwright into the capture folder when the image has no package for it (the only step with a network).
  const install = `cd '${capDir}' && (node -e "import('playwright').then(()=>process.exit(0),()=>process.exit(1))" 2>/dev/null || npm install --no-save --no-audit --no-fund --loglevel=error playwright@${cfg.mockupPlaywright})`
  const inst = await run(engine, containerArgs({ ...base, name: name('install'), network: cfg.verifyInstallNetwork, command: install }), { cwd: runDir, timeoutMs: UI_MOCKUP_INSTALL_MINUTES * 60_000, signal: opts.signal })
  if (inst.code !== 0) {
    out.problems.push(`could not prepare the renderer (${engine} ${cfg.mockupImage}): ${(inst.spawnError ?? (inst.stderr || inst.stdout)).trim().slice(-300) || `exit ${inst.code}`}`)
    if (inst.timedOut || inst.aborted) await run(engine, ['rm', '-f', name('install')], { cwd: runDir, timeoutMs: 30_000 })
    return out
  }
  const cap = await run(engine, containerArgs({ ...base, readOnly: [mockDir], name: name('capture'), network: false, command: `cd '${capDir}' && node capture.mjs plan.json` }), {
    cwd: runDir,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
  })
  if (cap.timedOut || cap.aborted) await run(engine, ['rm', '-f', name('capture')], { cwd: runDir, timeoutMs: 30_000 })
  out.sandboxed = true
  const line = /^YODA_CAPTURE (.*)$/m.exec(cap.stdout)?.[1]
  const done = line ? CaptureDone.safeParse(JSON.parse(line)) : null
  if (!done?.success) {
    out.problems.push(`the renderer failed: ${(cap.spawnError ?? (cap.stderr || cap.stdout)).trim().slice(-300) || `exit ${cap.code}`}`)
  } else {
    const titleOf = new Map(screens.screens.map((s) => [s.key, s.title]))
    for (const d of done.data) {
      if (!d.ok) {
        out.problems.push(`${d.file}: ${d.error ?? 'not rendered'}`)
        continue
      }
      // Only the files the plan names, as regular files (never a link the container made), go to out/.
      if (!SHOT_NAME.test(d.file) || !(await takeShot(join(shotsDir, d.file), join(outDir, d.file)))) {
        if (SHOT_NAME.test(d.file)) out.problems.push(`${d.file}: not a file the renderer may hand back`)
        continue
      }
      out.files.push(d.file)
      const m = /^(.+)-(desktop|phone)\.png$/.exec(d.file)
      out.titles[d.file] = d.file === 'flow.webm' ? 'วิดีโอการใช้งาน (click-through)' : m ? `${titleOf.get(m[1]!) ?? m[1]} (${m[2] === 'desktop' ? 'เดสก์ท็อป' : 'มือถือ'})` : d.file
    }
  }
  await rm(capDir, { recursive: true, force: true }).catch(() => undefined)
  return out
}

const SHOT_NAME = /^(?:[a-z0-9][a-z0-9-]{0,39}-(?:desktop|phone)\.png|flow\.webm)$/
const SHOT_MAX_BYTES = 15 * 1024 * 1024

/** Moves one capture output to out/ when it is a regular file of a sane size (false otherwise). */
async function takeShot(from: string, to: string): Promise<boolean> {
  const st = await lstat(from).catch(() => null)
  if (!st || !st.isFile() || st.size > SHOT_MAX_BYTES) return false
  await copyFile(from, to)
  return true
}

/**
 * A revision on a runner that kept nothing of the earlier round: unpacks its prototype zip (from the round's files in
 * in/) into the empty mock/ folder, safely (`unzipSafe`). True when something was unpacked.
 */
export async function unpackPrototype(inDir: string, inputs: string[], mockDir: string, log: (m: string) => void = () => undefined): Promise<boolean> {
  const zipPath = inputs.find((p) => /(^|\/)prototype\.zip$/i.test(p)) ?? inputs.find((p) => p.toLowerCase().endsWith('.zip'))
  if (!zipPath) return false
  try {
    const full = join(inDir, zipPath)
    const st = await lstat(full)
    if (!st.isFile() || st.size > 20 * 1024 * 1024) return false
    if ((await readdir(mockDir)).length) return false
    const r = await unzipSafe(await readFile(full), mockDir, { strip: 'prototype' })
    if (r.skipped.length) log(`the earlier prototype: ${r.skipped.length} entr${r.skipped.length === 1 ? 'y' : 'ies'} left out`)
    log(`unpacked the earlier round's prototype into mock/ (${r.written.length} file(s))`)
    return r.written.length > 0
  } catch (err) {
    log(`could not unpack the earlier prototype: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

/** The rendering problems as a short report section (empty when none). */
export function captureNote(c: MockupCapture): string {
  return c.problems.length ? ['', '### การเรนเดอร์หน้าจอ (rendering)', '', ...c.problems.map((p) => `- ${p}`)].join('\n') : ''
}

// ---------- kept mockup sessions (a revision round continues the folder and the agent session) ----------

const KeptMockup = z.object({ taskId: z.string().uuid(), runKey: z.string().regex(/^[A-Za-z0-9-]{1,64}$/), sessionId: z.string().uuid(), keptAt: z.string() })
export type KeptMockup = z.infer<typeof KeptMockup>
const Index = z.object({ mockups: z.array(KeptMockup).default([]) })

/** Kept mockup folders older than this are removed (a revision then starts fresh from the prototype zip). */
export const KEEP_MOCKUP_DAYS = 7
const indexPath = (cfg: Pick<MockupConfig, 'workRoot'>) => join(cfg.workRoot, 'kept-mockups.json')

async function loadIndex(cfg: Pick<MockupConfig, 'workRoot'>): Promise<KeptMockup[]> {
  try {
    const r = Index.safeParse(JSON.parse(await readFile(indexPath(cfg), 'utf8')))
    return r.success ? r.data.mockups : []
  } catch {
    return []
  }
}

async function saveIndex(cfg: Pick<MockupConfig, 'workRoot'>, mockups: KeptMockup[]): Promise<void> {
  await mkdir(cfg.workRoot, { recursive: true })
  const tmp = `${indexPath(cfg)}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify({ mockups }, null, 1), { mode: 0o600 })
  await rename(tmp, indexPath(cfg))
}

/** Keeps a finished round's folder (`<workRoot>/<runKey>`, mock/ only) and session under its task id; sweeps old ones. */
export async function keepMockup(cfg: Pick<MockupConfig, 'workRoot'>, entry: Omit<KeptMockup, 'keptAt'>, now = new Date()): Promise<void> {
  const dir = join(cfg.workRoot, entry.runKey)
  // Only the mockup and the session stay: in/ and out/ were handed back.
  for (const d of ['in', 'out']) await rm(join(dir, d), { recursive: true, force: true }).catch(() => undefined)
  const all = (await loadIndex(cfg)).filter((m) => m.runKey !== entry.runKey && m.taskId !== entry.taskId)
  const cutoff = now.getTime() - KEEP_MOCKUP_DAYS * 86_400_000
  const keep: KeptMockup[] = []
  for (const m of all) {
    if (Date.parse(m.keptAt) < cutoff) await rm(join(cfg.workRoot, m.runKey), { recursive: true, force: true }).catch(() => undefined)
    else keep.push(m)
  }
  keep.push({ ...entry, keptAt: now.toISOString() })
  await saveIndex(cfg, keep)
}

/** Takes the kept folder of an earlier round (by its task id) when its mock/ is still there; removes it from the index. */
export async function takeMockup(cfg: Pick<MockupConfig, 'workRoot'>, taskId: string): Promise<KeptMockup | null> {
  const all = await loadIndex(cfg)
  const m = all.find((x) => x.taskId === taskId)
  if (!m) return null
  await saveIndex(cfg, all.filter((x) => x !== m))
  const ok = await stat(join(cfg.workRoot, m.runKey, 'mock'))
    .then((s) => s.isDirectory())
    .catch(() => false)
  return ok ? m : null
}

/** The message that continues a kept mockup session with the reviewers' comments (the revision's goal). */
export function revisionPrompt(goal: string): string {
  return [
    'The reviewers looked at the screenshots of your mockup and asked for changes. Your mock/ folder is as you left it; in/ has this round\'s files again and out/ is empty.',
    'Change the pages as they ask below, keep everything else, update mock/screens.json and write out/design-note.md again. The runner renders every screen again when you finish.',
    'Finish with the same summary format as before.',
    '',
    goal,
  ].join('\n')
}

/** Lists files directly under a folder (tests and the runner's log). */
export async function filesIn(dir: string): Promise<string[]> {
  return (await readdir(dir).catch(() => [] as string[])).sort()
}
