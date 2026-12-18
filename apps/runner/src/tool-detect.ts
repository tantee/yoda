import { accessSync, constants as fsConstants, existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { KNOWN_RUNNER_TOOLS } from '@yoda/shared'
import { RunnerConfig, type RawFile } from './config.js'
import { runProcess, type ProcessResult } from './executors/process.js'
import { childEnv } from './executors/types.js'
import { containerUser, probeEngine, type EngineProbe, type RunContainer } from './mockup.js'
import { OFFICE_PROBE } from './office-image.js'
import { ensureImage, type ImageReady } from './sandbox-image.js'
import { advertisedTools, isSandboxed, SANDBOX_RULE, toolImage } from './tool-sandbox.js'
import { containerArgs } from './verify.js'

/**
 * 1.99.0: the runner finds the tool tags (§5.2, `agentTools`) this machine can do and opts in to them, so a task that
 * needs one (a UI mockup needs `browser`, a pptx `office`, data analysis `python`) does not wait for a runner nobody
 * told about its tools. Setup and `yoda-runner tools detect` run the full probes; the upgrade (install-runner.sh) and
 * `yoda-runner tools` only look (security review of PR #194, M2): nothing is downloaded and no container is run.
 *
 * Only tags whose commands run sandboxed are turned on by themselves (security review of PR #194, B1):
 *
 * - `browser`: the renderer, in the container engine with no network. Tested for real: the engine must answer, have
 *   (or pull) `mockupImage`, and Chromium in it must render a page into the mounted folder as a file the runner's
 *   user owns. A binary on PATH is not enough.
 * - `python`, `node`, `office`: written as `["sandbox"]`. Their commands run in the checks' sandbox container
 *   (`yoda-check run`, tool-sandbox.ts), never on this machine. The full probe runs the command in the image.
 *
 * A python3, node, soffice or pandoc on this machine is reported, never enabled: `yoda-runner tools enable <tag>
 * --host` sets it by hand (the agent then runs it as the owner, only in projects that allow agent commands).
 *
 * - It adds a tag it found and remembers it in `agentToolsAuto`.
 * - It takes away only a tag it added itself, when the machine no longer can (or the owner opted out), and only while
 *   its rules are exactly the ones it wrote. A tag set or changed by hand is never touched (M1).
 * - An auto tag the owner deleted from `agentTools` is an opt-out: it goes to `agentToolsOff` (M1).
 * - `agentToolsOff` (`--no-tool`, `yoda-runner tools disable`) keeps a tag out of detection for good.
 */

/** The tags detection decides; the other known ones (`db-readonly`: a client and credentials) are set by hand. */
export const DETECTABLE_TOOLS = ['browser', 'office', 'python', 'node'] as const
export type DetectableTool = (typeof DETECTABLE_TOOLS)[number]
const isDetectable = (t: string): t is DetectableTool => (DETECTABLE_TOOLS as readonly string[]).includes(t)

/** The exact rules detection writes for a tag (a tag whose rules are anything else was set or edited by hand). */
const AUTO_RULES: Record<DetectableTool, readonly string[]> = {
  browser: [],
  office: [SANDBOX_RULE],
  python: [SANDBOX_RULE],
  node: [SANDBOX_RULE],
}

/**
 * `yoda-runner tools enable <tag> --host`: the commands on this machine, unsandboxed (by hand only). 1.99.1 (re-review
 * of PR #194, N1): none for office. Its commands are no narrower than python's: pandoc runs Lua filters, and
 * `soffice --convert-to <any extension> --outdir <any folder>` (or a profile of the agent's, `-env:`) writes any file
 * as the owner, so office runs only in the sandbox (1.99.3: the release's office image, or `toolImages.office`).
 */
export const HOST_RULES: Partial<Record<DetectableTool, readonly string[]>> = {
  python: ['Bash(python3:*)'],
  node: ['Bash(node:*)'],
}

/** What the host rules let an agent do, said before they are written. */
export const hostWarning = (tag: string) =>
  `${tag} --host lets an agent task that needs ${tag} run ${(HOST_RULES[tag as DetectableTool] ?? []).join(', ')} on this machine as you, unsandboxed (your files, your network), in projects that allow agent commands (agentExec)`

/** How to opt in, per tag, for the people who read why a task waits (the portal says the same). */
export const TOOL_NEEDS: Record<string, string> = {
  browser: 'Docker or Podman that can run the mockup image (mockupImage) headless',
  office: 'Docker or Podman (LibreOffice, pandoc and Thai fonts run in the sandbox image the release names, or your own: "toolImages": { "office": "<image>" }); office runs only in the sandbox',
  python: 'Docker or Podman (python3 runs in the sandbox image), or by hand on this machine: yoda-runner tools enable python --host',
  node: 'Docker or Podman (node runs in the sandbox image), or by hand on this machine: yoda-runner tools enable node --host',
  'db-readonly': 'set by hand: a read-only database client and its credentials ("agentTools": { "db-readonly": ["Bash(psql:*)"] })',
}

export type ToolStatus = {
  tag: string
  /** true: the machine can; false: it cannot (`detail` says why); null: not probed, or not known without the full probe. */
  detected: boolean | null
  detail: string
  /** The rules to write when it is added. */
  rules: string[]
  /** The engine that worked. */
  engine?: 'docker' | 'podman'
  /** The command found on this machine (reported, never enabled: `tools enable <tag> --host`). */
  host?: string
}

/** A command run by detection (tests replace it). */
export type DetectRun = (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<ProcessResult>

export type DetectDeps = {
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  run?: DetectRun
  /** Finds or pulls the image (sandbox-image.ts); tests replace it. */
  ensureImage?: (engine: 'docker' | 'podman', image: string, env: NodeJS.ProcessEnv, opts: { timeoutMs?: number; noPull?: boolean }) => Promise<ImageReady>
  /** The runner's user (the probe's files must be theirs). */
  uid?: number
  gid?: number
  /** Progress lines (a first pull of an image takes a while). */
  say?: (line: string) => void
}

const realRun: DetectRun = (cmd, args, opts) => runProcess(cmd, args, { cwd: opts.cwd, env: childEnv(opts.env), stdin: '', timeoutMs: opts.timeoutMs })

/** The settings detection reads from the file (the shared part), with the runner's defaults. */
export type DetectSettings = {
  /** Undefined when the file does not set it: detection may then pick podman when docker does not answer. */
  verifySandbox?: 'docker' | 'podman' | 'none'
  mockupImage: string
  verifyMemory: string
  verifyCpus: number
  toolImages: Record<string, string>
}

const def = <K extends keyof typeof RunnerConfig.shape>(k: K) => RunnerConfig.shape[k].parse(undefined)

export function detectSettings(file: RawFile): DetectSettings {
  const sandbox = file.verifySandbox
  const images: Record<string, string> = {}
  const t = file.toolImages
  if (t && typeof t === 'object' && !Array.isArray(t)) for (const [k, v] of Object.entries(t)) if (typeof v === 'string' && v) images[k] = v
  return {
    verifySandbox: sandbox === 'docker' || sandbox === 'podman' || sandbox === 'none' ? sandbox : undefined,
    mockupImage: typeof file.mockupImage === 'string' && file.mockupImage ? file.mockupImage : (def('mockupImage') as string),
    verifyMemory: typeof file.verifyMemory === 'string' && /^\d+[kmg]$/i.test(file.verifyMemory) ? file.verifyMemory : (def('verifyMemory') as string),
    verifyCpus: typeof file.verifyCpus === 'number' ? file.verifyCpus : (def('verifyCpus') as number),
    toolImages: images,
  }
}

/** An executable on PATH (no shell, nothing run). */
export function findOnPath(cmd: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const p = join(dir, cmd)
    try {
      if (statSync(p).isFile()) {
        accessSync(p, fsConstants.X_OK)
        return p
      }
    } catch {
      // not here
    }
  }
  return null
}

const firstLine = (s: string) => s.trim().split('\n')[0]?.trim().slice(0, 120) ?? ''

/** Runs `cmd --version`: its first line, or null when it does not run. */
async function versionOf(cmd: string, deps: DetectDeps, run: DetectRun): Promise<string | null> {
  const p = await run(cmd, ['--version'], { cwd: tmpdir(), env: deps.env, timeoutMs: 30_000 })
  if (p.spawnError || p.timedOut || p.code !== 0) return null
  return firstLine(p.stdout || p.stderr) || cmd
}

/** The tag's command on this machine (only reported: it is never enabled by detection). */
async function hostCommand(tag: DetectableTool, deps: DetectDeps, run: DetectRun): Promise<string | null> {
  if (tag === 'python') {
    const path = findOnPath('python3', deps.env)
    if (!path) return null
    // macOS: /usr/bin/python3 is a stub that asks to install the command line tools (a dialog) when they are missing.
    if ((deps.platform ?? process.platform) === 'darwin' && path === '/usr/bin/python3') {
      const clt = await run('xcode-select', ['-p'], { cwd: tmpdir(), env: deps.env, timeoutMs: 10_000 })
      if (clt.spawnError || clt.code !== 0) return null
    }
    const v = await versionOf('python3', deps, run)
    return v ? `${v} (${path})` : null
  }
  if (tag === 'node') {
    const path = findOnPath('node', deps.env)
    const v = path ? await versionOf('node', deps, run) : null
    return v ? `node ${v} (${path})` : null
  }
  if (tag === 'office') {
    const found = ['soffice', 'libreoffice', 'pandoc'].map((c) => findOnPath(c, deps.env)).filter((p): p is string => !!p)
    return found.length ? found.join(', ') : null
  }
  return null
}

/**
 * The probe the browser tag needs: Node.js and Playwright's Chromium in the image, Chromium headless rendering a
 * page (no network, `--no-sandbox` as the renderer runs it) into a file in the mounted folder.
 */
export const BROWSER_PROBE = [
  `node --version >/dev/null 2>&1 || { echo 'YODA_PROBE the image has no Node.js'; exit 3; }`,
  `c=$(ls -d "\${PLAYWRIGHT_BROWSERS_PATH:-/ms-playwright}"/chromium-*/chrome-linux/chrome 2>/dev/null | head -n 1)`,
  `[ -n "$c" ] || { echo "YODA_PROBE the image has no Playwright Chromium (\${PLAYWRIGHT_BROWSERS_PATH:-/ms-playwright})"; exit 3; }`,
  `"$c" --headless --no-sandbox --disable-gpu --no-first-run --user-data-dir=/tmp/yoda-probe --dump-dom 'data:text/html,<p>yoda-probe-ok</p>' >probe.html 2>/tmp/yoda-probe.err || { echo "YODA_PROBE Chromium did not start: $(tail -n 2 /tmp/yoda-probe.err | tr '\\n' ' ')"; exit 4; }`,
  `echo "YODA_PROBE_ARCH $(uname -m)"`,
].join('\n')

/** What each sandboxed tag's probe runs in its image (the output goes to probe.html in the mounted folder). */
export const SANDBOX_PROBE: Record<'python' | 'node' | 'office', string> = {
  python: `python3 --version >probe.html 2>&1 || { echo 'YODA_PROBE the image has no python3'; exit 3; }`,
  node: `node --version >probe.html 2>&1 || { echo 'YODA_PROBE the image has no node'; exit 3; }`,
  office: OFFICE_PROBE,
}

type Engine = { ok: true; probe: EngineProbe } | { ok: false; why: string }

/** The engine detection uses: the file's `verifySandbox`, else docker, then podman. */
async function findEngine(s: DetectSettings, deps: DetectDeps, run: DetectRun): Promise<Engine> {
  if (s.verifySandbox === 'none') return { ok: false, why: 'verifySandbox is "none": these tools run only in a container (set it to "docker" or "podman")' }
  const engines: ('docker' | 'podman')[] = s.verifySandbox ? [s.verifySandbox] : ['docker', 'podman']
  const asContainer: RunContainer = (engine, args, opts) => run(engine, args, { cwd: opts.cwd, env: deps.env, timeoutMs: opts.timeoutMs })
  const whys: string[] = []
  for (const e of engines) {
    const r = await probeEngine(e, asContainer)
    if (r.ok) return r
    whys.push(r.why)
  }
  return { ok: false, why: whys.join('; ') }
}

/**
 * Runs `command` in `image` as the sandbox does (no network, the limits, the runner's user) in a fresh folder, and
 * returns probe.html's text (it must be a file the runner's user owns) or why not.
 */
async function runProbe(
  probe: EngineProbe,
  image: string,
  command: string,
  s: DetectSettings,
  deps: DetectDeps,
  run: DetectRun,
  imageEnv: Record<string, string>,
): Promise<{ ok: true; text: string; stdout: string } | { ok: false; why: string }> {
  const engine = probe.engine
  const dir = await mkdtemp(join(tmpdir(), 'yoda-runner-probe-'))
  try {
    const args = containerArgs({
      name: `yoda-probe-${randomBytes(4).toString('hex')}`,
      image,
      dir,
      readOnly: [],
      network: false,
      memory: s.verifyMemory,
      cpus: s.verifyCpus,
      pass: [],
      command,
      ...containerUser(probe, deps.uid, deps.gid),
    })
    const p = await run(engine, args, { cwd: dir, env: { ...deps.env, ...imageEnv }, timeoutMs: 3 * 60_000 })
    const said = /^YODA_PROBE (.*)$/m.exec(p.stdout)?.[1]
    if (p.spawnError || p.timedOut || p.code !== 0) {
      const why = said ?? firstLine(p.spawnError ?? (p.stderr || p.stdout)) ?? ''
      return { ok: false, why: `${engine} could not run ${image} as the sandbox does: ${why || `exit ${p.code}`}${limitsHint(p.stderr)}` }
    }
    const out = join(dir, 'probe.html')
    const st = existsSync(out) ? lstatSync(out) : null
    if (!st?.isFile()) return { ok: false, why: `the container wrote nothing into the mounted folder` }
    if (deps.uid !== undefined && st.uid !== deps.uid) return { ok: false, why: `the container wrote a file this user does not own (uid ${st.uid}, not ${deps.uid}): the engine's user mapping does not fit the sandbox` }
    return { ok: true, text: readFileSync(out, 'utf8'), stdout: p.stdout }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** Rootless engines need the cgroup controllers delegated for `--memory`, `--cpus` and `--pids-limit`. */
function limitsHint(stderr: string): string {
  return /cgroup|controller|resource limits/i.test(stderr)
    ? ' (a rootless engine needs the cpu, memory and pids cgroup controllers delegated to the user: systemd Delegate=, cgroup v2)'
    : ''
}

/** A rough size per image, said before a full probe may download it. */
const size = (tag: DetectableTool) => (tag === 'office' ? 'about 300 MB' : 'about 1 GB')

/**
 * One container tag: `browser` (mockupImage, the render probe) or a sandboxed one (its tool image, the command's
 * `--version`). `quick`: the engine answers and the image is here, nothing pulled or run; an unknown answer is null
 * (the upgrade then changes nothing).
 */
async function probeContainerTag(tag: DetectableTool, s: DetectSettings, engine: Engine, deps: DetectDeps, run: DetectRun, quick: boolean): Promise<ToolStatus> {
  const status = await probeContainerTagIn(tag, s, engine, deps, run, quick)
  // Security review of PR #198, L4: an owner's image named by tag can change under the runner (any later pull).
  const own = tag === 'browser' ? undefined : s.toolImages[tag]
  if (own && !PINNED.test(own)) status.detail += `; warning: toolImages.${tag} (${own}) is not pinned by digest, so a later pull can change what tasks run: name it as <image>@sha256:<digest>`
  // Re-review of PR #198, N2: a runner that is root on a rootful engine runs its sandboxes as the host's root (all
  // capabilities dropped, no new privileges): a container escape would land as root. Said, not changed.
  if (deps.uid === 0 && engine.ok && !engine.probe.rootless && status.detected !== false) status.detail += `; warning: this runner runs as root, so its sandbox containers run as the host's root (capabilities dropped): run the runner as a normal user, or use rootless Docker or Podman`
  return status
}

/** An image named by digest (what a pull cannot change). */
export const PINNED = /@sha256:[0-9a-f]{64}$/

async function probeContainerTagIn(tag: DetectableTool, s: DetectSettings, engine: Engine, deps: DetectDeps, run: DetectRun, quick: boolean): Promise<ToolStatus> {
  const rules = [...AUTO_RULES[tag]]
  const no = (detail: string): ToolStatus => ({ tag, detected: false, detail, rules: [] })
  const unknown = (detail: string): ToolStatus => ({ tag, detected: null, detail, rules: [] })
  const image = tag === 'browser' ? s.mockupImage : toolImage({ toolImages: s.toolImages }, tag)
  if (!image) return no(`no sandbox image for ${tag}: this runner was not built by a release ("toolImages": { "${tag}": "<an image with LibreOffice, pandoc and Thai fonts>" })`)
  if (!engine.ok) return quick && s.verifySandbox !== 'none' ? unknown(`not checked: ${engine.why}`) : no(engine.why)
  const probe = engine.probe
  const name = `${probe.engine}${probe.rootless ? ' (rootless)' : ''}`
  const ensure = deps.ensureImage ?? ensureImage
  if (quick) {
    const img = await ensure(probe.engine, image, deps.env, { noPull: true })
    if (!img.ok) return unknown(`not checked: ${img.why}`)
    await img.cleanup().catch(() => undefined)
    return { tag, detected: true, detail: `${name} has ${image} (not run: yoda-runner tools detect tests it)`, rules, engine: probe.engine }
  }
  deps.say?.(`yoda-runner: ${tag}: ${name} answers; checking ${image} (downloads ${size(tag)} the first time)`)
  const img = await ensure(probe.engine, image, deps.env, { timeoutMs: 20 * 60_000 })
  if (!img.ok) return no(img.why)
  try {
    const r = await runProbe(probe, image, tag === 'browser' ? BROWSER_PROBE : SANDBOX_PROBE[tag], s, deps, run, img.env)
    if (!r.ok) return no(r.why)
    if (tag === 'browser') {
      if (!r.text.includes('yoda-probe-ok')) return no(`Chromium in ${image} rendered nothing into the mounted folder`)
      const arch = /^YODA_PROBE_ARCH (\S+)/m.exec(r.stdout)?.[1]
      return { tag, detected: true, detail: `${name} ran ${image} headless${arch ? ` on ${arch}` : ''}`, rules, engine: probe.engine }
    }
    return { tag, detected: true, detail: `${firstLine(r.text) || tag} in ${image}, sandboxed (${name}, no network)`, rules, engine: probe.engine }
  } finally {
    await img.cleanup().catch(() => undefined)
  }
}

/**
 * Probes the tags (all detectable ones, or `only`), skipping `skip` (opted out). `quick` (the upgrade, `tools list`):
 * no download, no container run (security review of PR #194, M2).
 */
export async function detectTools(file: RawFile, deps: DetectDeps, opts: { only?: string[]; skip?: string[]; quick?: boolean } = {}): Promise<ToolStatus[]> {
  const run = deps.run ?? realRun
  const s = detectSettings(file)
  const out: ToolStatus[] = []
  let engine: Engine | null = null
  for (const tag of DETECTABLE_TOOLS) {
    if (opts.only && !opts.only.includes(tag)) continue
    if (opts.skip?.includes(tag)) {
      out.push({ tag, detected: null, detail: 'opted out', rules: [] })
      continue
    }
    engine ??= await findEngine(s, deps, run)
    const r = await probeContainerTag(tag, s, engine, deps, run, !!opts.quick)
    if (!r.detected) {
      const host = await hostCommand(tag, deps, run)
      if (host) r.host = host
    }
    out.push(r)
  }
  return out
}

/** What applying detection did to one tag. */
export type ToolChange = {
  tag: string
  /**
   * added / updated / removed: changed by detection; manual: set by hand, left alone; off: opted out; host: found on
   * this machine only (not enabled: `tools enable <tag> --host`); none: neither found nor set.
   */
  action: 'added' | 'updated' | 'kept' | 'removed' | 'manual' | 'off' | 'host' | 'none'
  detail: string
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const toolsOf = (file: RawFile): Record<string, string[]> => {
  const t = file.agentTools
  return t && typeof t === 'object' && !Array.isArray(t) ? { ...(t as Record<string, string[]>) } : {}
}
const same = (a: readonly string[] | undefined, b: readonly string[]) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i])

/** Is the tag one detection added and nobody edited since (its rules exactly the ones detection writes: M1)? */
function isAuto(file: RawFile, tag: string): boolean {
  if (!isDetectable(tag) || !strings(file.agentToolsAuto).includes(tag)) return false
  return same(toolsOf(file)[tag], AUTO_RULES[tag])
}

/** Writes the tool keys. An auto tag no longer in `tools` was deleted by hand: it goes to the opted-out ones (M1). */
function save(file: RawFile, tools: Record<string, string[]>, auto: string[], off: string[]): void {
  file.agentTools = tools
  const a = [...new Set(auto)].filter((t) => t in tools).sort()
  const o = [...new Set([...off, ...auto.filter((t) => !(t in tools))])].sort()
  if (a.length) file.agentToolsAuto = a
  else delete file.agentToolsAuto
  if (o.length) file.agentToolsOff = o
  else delete file.agentToolsOff
}

const byHand = (tag: string) =>
  HOST_RULES[tag as DetectableTool]
    ? `To let agents run it here unsandboxed, in projects that allow agent commands: yoda-runner tools enable ${tag} --host`
    : `${tag} runs only in the sandbox container: yoda-runner tools enable ${tag} tests its image (the release's, or "toolImages": { "${tag}": "<image>" })`
const hostLine = (tag: string, r: ToolStatus) => `${r.host} on this machine; not enabled: ${r.detected === false ? `no sandbox (${r.detail})` : r.detail}. ${byHand(tag)}`

/**
 * Applies detection to the file (in place): adds what was found, takes away only what it added itself that is gone
 * or opted out of, never a tag set or changed by hand. An auto tag the owner deleted is an opt-out (M1). `off`: more
 * tags to opt out of (`--no-tool`). Picks `verifySandbox: "podman"` when the file names no engine and only Podman
 * answered.
 */
export function applyDetection(file: RawFile, found: ToolStatus[], opts: { off?: string[] } = {}): ToolChange[] {
  const tools = toolsOf(file)
  const changes: ToolChange[] = []
  // M1: an auto tag no longer in agentTools was deleted by hand (detection's own removals leave the auto list too).
  const deleted = strings(file.agentToolsAuto).filter((t) => !(t in tools) && !strings(file.agentToolsOff).includes(t))
  const off = [...strings(file.agentToolsOff), ...(opts.off ?? []), ...deleted]
  const auto = strings(file.agentToolsAuto).filter((t) => isAuto(file, t))
  for (const tag of deleted) changes.push({ tag, action: 'off', detail: `deleted from agentTools by hand: kept off (yoda-runner tools enable ${tag} lets detection decide again)` })
  let podman = false
  for (const r of found) {
    const tag = r.tag
    const present = tag in tools
    const mine = auto.includes(tag)
    if (off.includes(tag)) {
      if (deleted.includes(tag)) continue
      if (present && mine) {
        delete tools[tag]
        changes.push({ tag, action: 'removed', detail: 'opted out' })
      } else if (present) changes.push({ tag, action: 'manual', detail: 'set by hand (kept; opted out of detection only)' })
      else changes.push({ tag, action: 'off', detail: 'opted out' })
      continue
    }
    if (r.detected) {
      if (!present) {
        tools[tag] = r.rules
        auto.push(tag)
        changes.push({ tag, action: 'added', detail: r.detail })
      } else if (mine) {
        const was = same(tools[tag], r.rules)
        tools[tag] = r.rules
        changes.push({ tag, action: was ? 'kept' : 'updated', detail: r.detail })
      } else changes.push({ tag, action: 'manual', detail: `set by hand; detected: ${r.detail}` })
      if (r.engine === 'podman' && (!present || mine)) podman = true
      continue
    }
    if (r.detected === false && present && mine) {
      delete tools[tag]
      changes.push({ tag, action: 'removed', detail: `no longer works: ${r.detail}` })
    } else if (present) changes.push({ tag, action: mine ? 'kept' : 'manual', detail: mine ? r.detail : `set by hand (kept)${r.detected === false ? `, but detection says: ${r.detail}` : ''}` })
    else if (r.host) changes.push({ tag, action: 'host', detail: hostLine(tag, r) })
    else changes.push({ tag, action: 'none', detail: r.detail })
  }
  if (podman && file.verifySandbox === undefined) {
    file.verifySandbox = 'podman'
    changes.push({ tag: 'sandbox', action: 'updated', detail: 'verifySandbox set to "podman" (docker does not answer here; the checks use it too)' })
  }
  save(file, tools, auto.filter((t) => t in tools), off)
  return changes
}

/** `yoda-runner tools disable <tag>`: out of `agentTools` (even when set by hand: the owner asked) and out of detection. */
export function disableTool(file: RawFile, tag: string): boolean {
  const tools = toolsOf(file)
  const had = tag in tools
  delete tools[tag]
  save(file, tools, strings(file.agentToolsAuto).filter((t) => t !== tag), [...strings(file.agentToolsOff), tag])
  return had
}

/** `yoda-runner tools enable <tag>`: no longer opted out (detection then decides). */
export function undisableTool(file: RawFile, tag: string): void {
  const tools = toolsOf(file)
  save(file, tools, strings(file.agentToolsAuto).filter((t) => t !== tag || tag in tools), strings(file.agentToolsOff).filter((t) => t !== tag))
}

/** `yoda-runner tools enable <tag> --host`: the host rules, set by hand (detection never touches them). */
export function enableHostTool(file: RawFile, tag: DetectableTool): string[] | null {
  const rules = HOST_RULES[tag]
  if (!rules) return null
  const tools = toolsOf(file)
  tools[tag] = [...rules]
  save(file, tools, strings(file.agentToolsAuto).filter((t) => t !== tag), strings(file.agentToolsOff).filter((t) => t !== tag))
  return [...rules]
}

/** How a tag is on: sandboxed or on this machine, by detection or by hand. */
function enabledAs(file: RawFile, tag: string): string {
  const rules = toolsOf(file)[tag]
  if (!rules) return strings(file.agentToolsOff).includes(tag) ? 'no (off)' : 'no'
  const how = isAuto(file, tag) ? 'auto' : 'by hand'
  if (isSandboxed(rules)) return `sandbox (${how})`
  return isDetectable(tag) && tag !== 'browser' && rules.length ? `host (${how})` : `yes (${how})`
}

/** One line per tag for `yoda-runner tools`: the known tags, then any other tag the file has. */
export function toolTable(file: RawFile, found: ToolStatus[]): string[] {
  const tools = toolsOf(file)
  const tags = [...new Set<string>([...KNOWN_RUNNER_TOOLS, ...Object.keys(tools)])]
  const lines = [`${'TAG'.padEnd(12)} ${'ENABLED'.padEnd(18)} ${'DETECTED'.padEnd(9)} DETAIL`]
  for (const tag of tags) {
    const r = found.find((x) => x.tag === tag)
    const detected = !isDetectable(tag) ? 'n/a' : !r || r.detected === null ? '-' : r.detected ? 'yes' : 'no'
    let detail = r && r.detected !== null ? r.detail : isDetectable(tag) ? (r?.detail ?? '') : (TOOL_NEEDS[tag] ?? 'set by hand')
    if (r?.host && !(tag in tools)) detail += `; on this machine: ${r.host} (${HOST_RULES[tag as DetectableTool] ? `yoda-runner tools enable ${tag} --host` : 'sandbox only'})`
    if (isSandboxed(tools[tag]) && !advertisedTools({ ...(file as { executor?: string; agentSettings?: string }), agentTools: { [tag]: tools[tag]! } }).length)
      detail += '; not reported to Yoda: sandboxed tags need the claude executor and agentSettings "isolated"'
    lines.push(`${tag.padEnd(12)} ${enabledAs(file, tag).padEnd(18)} ${detected.padEnd(9)} ${detail}`)
  }
  return lines
}

/** The lines detection prints (setup, upgrade, `tools detect`). */
export function changeLines(changes: ToolChange[]): string[] {
  const word: Record<ToolChange['action'], string> = {
    added: 'enabled',
    updated: 'updated',
    kept: 'enabled',
    removed: 'removed',
    manual: 'kept',
    off: 'off',
    host: 'not enabled',
    none: 'not found',
  }
  return changes.map((c) => `yoda-runner: tool ${c.tag}: ${word[c.action]} (${c.detail})`)
}
