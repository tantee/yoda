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
import { ensureImage, type ImageReady } from './sandbox-image.js'
import { containerArgs } from './verify.js'

/**
 * 1.99.0: the runner finds the tool tags (§5.2, `agentTools`) this machine can do and opts in to them, so a task that
 * needs one (a UI mockup needs `browser`, a pptx `office`, data analysis `python`) does not wait for a runner nobody
 * told about its tools. Setup, upgrade (install-runner.sh) and `yoda-runner tools detect` run it.
 *
 * - It adds a tag it found (with the commands below) and remembers it in `agentToolsAuto`.
 * - It takes away only a tag it added itself, when the machine no longer can (or the owner opted out), and only while
 *   its commands are still ones it would write. A tag set by hand is never touched.
 * - `agentToolsOff` (`--no-tool`, `yoda-runner tools disable`) keeps a tag out of detection for good.
 *
 * `browser` is tested for real: the container engine must answer, have (or pull) `mockupImage`, and run it headless
 * with the same limits and user mapping as the renderer (no network), and Chromium in it must render a page into the
 * mounted folder as a file the runner's user owns. A binary on PATH is not enough.
 */

/** The tags detection decides; the other known ones (`db-readonly`: a client and credentials) are set by hand. */
export const DETECTABLE_TOOLS = ['browser', 'office', 'python', 'node'] as const
export type DetectableTool = (typeof DETECTABLE_TOOLS)[number]
const isDetectable = (t: string): t is DetectableTool => (DETECTABLE_TOOLS as readonly string[]).includes(t)

/** Every rule detection may write for a tag (a tag whose rules are anything else was edited by hand). */
const OFFICE_COMMANDS = ['soffice', 'libreoffice', 'pandoc'] as const
const AUTO_RULES: Record<DetectableTool, readonly string[]> = {
  browser: [],
  office: OFFICE_COMMANDS.map((c) => `Bash(${c}:*)`),
  python: ['Bash(python3:*)'],
  node: ['Bash(node:*)'],
}

/** How to opt in, per tag, for the people who read why a task waits (the portal says the same). */
export const TOOL_NEEDS: Record<string, string> = {
  browser: 'Docker or Podman that can run the mockup image (mockupImage) headless',
  office: 'LibreOffice (soffice) or pandoc on the PATH',
  python: 'python3 on the PATH',
  node: 'node on the PATH',
  'db-readonly': 'set by hand: a read-only database client and its credentials ("agentTools": { "db-readonly": ["Bash(psql:*)"] })',
}

export type ToolStatus = {
  tag: string
  /** true: the machine can; false: it cannot (`detail` says why); null: not probed (opted out, or not detectable). */
  detected: boolean | null
  detail: string
  /** The commands to allow when it is added. */
  rules: string[]
  /** `browser`: the engine that worked. */
  engine?: 'docker' | 'podman'
}

/** A command run by detection (tests replace it). */
export type DetectRun = (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<ProcessResult>

export type DetectDeps = {
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  run?: DetectRun
  /** Finds or pulls the image (sandbox-image.ts); tests replace it. */
  ensureImage?: (engine: 'docker' | 'podman', image: string, env: NodeJS.ProcessEnv, opts: { timeoutMs?: number }) => Promise<ImageReady>
  /** The runner's user (the probe's files must be theirs). */
  uid?: number
  gid?: number
  /** Progress lines (a first pull of the image takes a while). */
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
}

const def = <K extends keyof typeof RunnerConfig.shape>(k: K) => RunnerConfig.shape[k].parse(undefined)

export function detectSettings(file: RawFile): DetectSettings {
  const sandbox = file.verifySandbox
  return {
    verifySandbox: sandbox === 'docker' || sandbox === 'podman' || sandbox === 'none' ? sandbox : undefined,
    mockupImage: typeof file.mockupImage === 'string' && file.mockupImage ? file.mockupImage : (def('mockupImage') as string),
    verifyMemory: typeof file.verifyMemory === 'string' && /^\d+[kmg]$/i.test(file.verifyMemory) ? file.verifyMemory : (def('verifyMemory') as string),
    verifyCpus: typeof file.verifyCpus === 'number' ? file.verifyCpus : (def('verifyCpus') as number),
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

async function probePython(deps: DetectDeps, run: DetectRun): Promise<ToolStatus> {
  const path = findOnPath('python3', deps.env)
  if (!path) return { tag: 'python', detected: false, detail: 'python3 is not on the PATH', rules: [] }
  // macOS: /usr/bin/python3 is a stub that asks to install the command line tools (a dialog) when they are missing.
  if ((deps.platform ?? process.platform) === 'darwin' && path === '/usr/bin/python3') {
    const clt = await run('xcode-select', ['-p'], { cwd: tmpdir(), env: deps.env, timeoutMs: 10_000 })
    if (clt.spawnError || clt.code !== 0) return { tag: 'python', detected: false, detail: 'python3 is the macOS stub (no command line tools installed)', rules: [] }
  }
  const v = await versionOf('python3', deps, run)
  return v ? { tag: 'python', detected: true, detail: v, rules: [...AUTO_RULES.python] } : { tag: 'python', detected: false, detail: 'python3 does not run', rules: [] }
}

async function probeNode(deps: DetectDeps, run: DetectRun): Promise<ToolStatus> {
  if (!findOnPath('node', deps.env)) return { tag: 'node', detected: false, detail: 'node is not on the PATH', rules: [] }
  const v = await versionOf('node', deps, run)
  return v ? { tag: 'node', detected: true, detail: `node ${v}`, rules: [...AUTO_RULES.node] } : { tag: 'node', detected: false, detail: 'node does not run', rules: [] }
}

async function probeOffice(deps: DetectDeps): Promise<ToolStatus> {
  const found = OFFICE_COMMANDS.filter((c) => findOnPath(c, deps.env))
  if (found.length) return { tag: 'office', detected: true, detail: found.join(', '), rules: found.map((c) => `Bash(${c}:*)`) }
  const app = (deps.platform ?? process.platform) === 'darwin' && existsSync('/Applications/LibreOffice.app/Contents/MacOS/soffice')
  return {
    tag: 'office',
    detected: false,
    detail: app
      ? 'LibreOffice.app is installed but soffice is not on the PATH (link /Applications/LibreOffice.app/Contents/MacOS/soffice into ~/.local/bin)'
      : 'neither LibreOffice (soffice) nor pandoc is on the PATH',
    rules: [],
  }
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

async function probeBrowser(s: DetectSettings, deps: DetectDeps, run: DetectRun): Promise<ToolStatus> {
  const no = (detail: string): ToolStatus => ({ tag: 'browser', detected: false, detail, rules: [] })
  if (s.verifySandbox === 'none') return no('verifySandbox is "none": screens are rendered only in a container (set it to "docker" or "podman")')
  const engines: ('docker' | 'podman')[] = s.verifySandbox ? [s.verifySandbox] : ['docker', 'podman']
  const asContainer: RunContainer = (engine, args, opts) => run(engine, args, { cwd: opts.cwd, env: deps.env, timeoutMs: opts.timeoutMs })
  let probe: EngineProbe | null = null
  const whys: string[] = []
  for (const e of engines) {
    const r = await probeEngine(e, asContainer)
    if (r.ok) {
      probe = r.probe
      break
    }
    whys.push(r.why)
  }
  if (!probe) return no(whys.join('; '))
  const engine = probe.engine
  deps.say?.(`yoda-runner: browser: ${engine}${probe.rootless ? ' (rootless)' : ''} answers; checking the mockup image ${s.mockupImage} (a first pull is about 1 GB)`)
  const img = await (deps.ensureImage ?? ensureImage)(engine, s.mockupImage, deps.env, { timeoutMs: 20 * 60_000 })
  if (!img.ok) return no(img.why)
  const dir = await mkdtemp(join(tmpdir(), 'yoda-runner-probe-'))
  try {
    const args = containerArgs({
      name: `yoda-probe-${randomBytes(4).toString('hex')}`,
      image: s.mockupImage,
      dir,
      readOnly: [],
      network: false,
      memory: s.verifyMemory,
      cpus: s.verifyCpus,
      pass: [],
      command: BROWSER_PROBE,
      ...containerUser(probe, deps.uid, deps.gid),
    })
    const p = await run(engine, args, { cwd: dir, env: { ...deps.env, ...img.env }, timeoutMs: 3 * 60_000 })
    const said = /^YODA_PROBE (.*)$/m.exec(p.stdout)?.[1]
    if (p.spawnError || p.timedOut || p.code !== 0) {
      const why = said ?? firstLine(p.spawnError ?? (p.stderr || p.stdout)) ?? ''
      return no(`${engine} could not run ${s.mockupImage} as the renderer does: ${why || `exit ${p.code}`}${limitsHint(p.stderr)}`)
    }
    const out = join(dir, 'probe.html')
    const st = existsSync(out) ? lstatSync(out) : null
    if (!st?.isFile() || !readFileSync(out, 'utf8').includes('yoda-probe-ok')) return no(`Chromium in ${s.mockupImage} rendered nothing into the mounted folder`)
    if (deps.uid !== undefined && st.uid !== deps.uid) return no(`the container wrote a file this user does not own (uid ${st.uid}, not ${deps.uid}): the engine's user mapping does not fit the renderer`)
    const arch = /^YODA_PROBE_ARCH (\S+)/m.exec(p.stdout)?.[1]
    return { tag: 'browser', detected: true, detail: `${engine}${probe.rootless ? ' (rootless)' : ''} ran ${s.mockupImage} headless${arch ? ` on ${arch}` : ''}`, rules: [], engine }
  } finally {
    await img.cleanup().catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** Rootless engines need the cgroup controllers delegated for `--memory`, `--cpus` and `--pids-limit`. */
function limitsHint(stderr: string): string {
  return /cgroup|controller|resource limits/i.test(stderr)
    ? ' (a rootless engine needs the cpu, memory and pids cgroup controllers delegated to the user: systemd Delegate=, cgroup v2)'
    : ''
}

/** Probes the tags (all detectable ones, or `only`), skipping `skip` (opted out). */
export async function detectTools(file: RawFile, deps: DetectDeps, opts: { only?: string[]; skip?: string[] } = {}): Promise<ToolStatus[]> {
  const run = deps.run ?? realRun
  const s = detectSettings(file)
  const out: ToolStatus[] = []
  for (const tag of DETECTABLE_TOOLS) {
    if (opts.only && !opts.only.includes(tag)) continue
    if (opts.skip?.includes(tag)) {
      out.push({ tag, detected: null, detail: 'opted out', rules: [] })
      continue
    }
    if (tag === 'python') out.push(await probePython(deps, run))
    else if (tag === 'node') out.push(await probeNode(deps, run))
    else if (tag === 'office') out.push(await probeOffice(deps))
    else out.push(await probeBrowser(s, deps, run))
  }
  return out
}

/** What applying detection did to one tag. */
export type ToolChange = {
  tag: string
  /** added / updated / removed: changed by detection; manual: set by hand, left alone; off: opted out; none: neither found nor set. */
  action: 'added' | 'updated' | 'kept' | 'removed' | 'manual' | 'off' | 'none'
  detail: string
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const toolsOf = (file: RawFile): Record<string, string[]> => {
  const t = file.agentTools
  return t && typeof t === 'object' && !Array.isArray(t) ? { ...(t as Record<string, string[]>) } : {}
}

/** Is the tag one detection added and nobody edited since (its commands are all ones detection writes)? */
function isAuto(file: RawFile, tag: string): boolean {
  if (!isDetectable(tag) || !strings(file.agentToolsAuto).includes(tag)) return false
  const rules = toolsOf(file)[tag]
  return Array.isArray(rules) && rules.every((r) => AUTO_RULES[tag].includes(r))
}

function save(file: RawFile, tools: Record<string, string[]>, auto: string[], off: string[]): void {
  file.agentTools = tools
  const a = [...new Set(auto)].filter((t) => t in tools).sort()
  const o = [...new Set(off)].sort()
  if (a.length) file.agentToolsAuto = a
  else delete file.agentToolsAuto
  if (o.length) file.agentToolsOff = o
  else delete file.agentToolsOff
}

/**
 * Applies detection to the file (in place): adds what was found, takes away only what it added itself that is gone
 * or opted out of, never a tag set by hand. `off`: more tags to opt out of (`--no-tool`). Picks `verifySandbox:
 * "podman"` when the file names no engine and only Podman could render.
 */
export function applyDetection(file: RawFile, found: ToolStatus[], opts: { off?: string[] } = {}): ToolChange[] {
  const tools = toolsOf(file)
  const off = [...strings(file.agentToolsOff), ...(opts.off ?? [])]
  const auto = strings(file.agentToolsAuto).filter((t) => isAuto(file, t))
  const changes: ToolChange[] = []
  for (const r of found) {
    const tag = r.tag
    const present = tag in tools
    const mine = auto.includes(tag)
    if (off.includes(tag)) {
      if (present && mine) {
        delete tools[tag]
        changes.push({ tag, action: 'removed', detail: 'opted out' })
      } else if (present) changes.push({ tag, action: 'manual', detail: 'set by hand (kept; opted out of detection only)' })
      else changes.push({ tag, action: 'off', detail: 'opted out' })
      continue
    }
    if (r.detected === null) {
      changes.push({ tag, action: present ? (mine ? 'kept' : 'manual') : 'none', detail: r.detail })
      continue
    }
    if (r.detected) {
      if (!present) {
        tools[tag] = r.rules
        auto.push(tag)
        changes.push({ tag, action: 'added', detail: r.detail })
      } else if (mine) {
        const same = JSON.stringify(tools[tag]) === JSON.stringify(r.rules)
        tools[tag] = r.rules
        changes.push({ tag, action: same ? 'kept' : 'updated', detail: r.detail })
      } else changes.push({ tag, action: 'manual', detail: `set by hand; detected: ${r.detail}` })
      if (tag === 'browser' && r.engine === 'podman' && file.verifySandbox === undefined) {
        file.verifySandbox = 'podman'
        changes.push({ tag, action: 'updated', detail: 'verifySandbox set to "podman" (docker does not answer here)' })
      }
      continue
    }
    if (present && mine) {
      delete tools[tag]
      changes.push({ tag, action: 'removed', detail: `no longer works: ${r.detail}` })
    } else if (present) changes.push({ tag, action: 'manual', detail: `set by hand (kept), but detection says: ${r.detail}` })
    else changes.push({ tag, action: 'none', detail: r.detail })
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
  save(file, toolsOf(file), strings(file.agentToolsAuto), strings(file.agentToolsOff).filter((t) => t !== tag))
}

/** One line per tag for `yoda-runner tools`: the known tags, then any other tag the file has. */
export function toolTable(file: RawFile, found: ToolStatus[]): string[] {
  const tools = toolsOf(file)
  const off = strings(file.agentToolsOff)
  const tags = [...new Set<string>([...KNOWN_RUNNER_TOOLS, ...Object.keys(tools)])]
  const lines = [`${'TAG'.padEnd(12)} ${'ENABLED'.padEnd(14)} ${'DETECTED'.padEnd(9)} DETAIL`]
  for (const tag of tags) {
    const r = found.find((x) => x.tag === tag)
    const enabled = tag in tools ? (isAuto(file, tag) ? 'yes (auto)' : 'yes (by hand)') : off.includes(tag) ? 'no (off)' : 'no'
    const detected = !isDetectable(tag) ? 'n/a' : !r || r.detected === null ? '-' : r.detected ? 'yes' : 'no'
    const detail = r && r.detected !== null ? r.detail : isDetectable(tag) ? (r?.detail ?? '') : (TOOL_NEEDS[tag] ?? 'set by hand')
    lines.push(`${tag.padEnd(12)} ${enabled.padEnd(14)} ${detected.padEnd(9)} ${detail}`)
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
    none: 'not found',
  }
  return changes.map((c) => `yoda-runner: tool ${c.tag}: ${word[c.action]} (${c.detail})`)
}
