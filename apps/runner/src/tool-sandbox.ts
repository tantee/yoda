import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { containerPrefix, ENGINE_ENV, installCheckTool, RUN_SLOT, TOOLCHAIN_IMAGE, type Baked, type CheckTool } from './check-tool.js'
import type { RunnerConfig } from './config.js'
import { childEnv } from './executors/types.js'
import { OFFICE_IMAGE } from './office-image.js'
import { EnvironmentError } from './git.js'
import { containerUser, probeEngine, type RunContainer } from './mockup.js'
import { ensureImage, type ImageReady } from './sandbox-image.js'
import { containerArgs } from './verify.js'

/**
 * 1.99.0 (security review of PR #194, B1): the tool tags whose commands run code (`python`, `node`, `office`) run them
 * in the checks' sandbox container, never on this machine, unless the owner set host commands by hand.
 *
 * A tag is sandboxed when its rules are exactly `["sandbox"]` (what detection writes). The agent of a task that needs
 * it gets `yoda-check run <command>` (check-tool.ts, the same tool and container as a code run's `yoda-check run`):
 *
 * - the tag's image (`toolImages`, default: the digest-pinned toolchain image), no network, no capabilities, the
 *   checks' memory, CPU, process and time limits, the runner's user;
 * - the run folder read-only (with its checkouts), only `out/` writable; no home, credentials or git directories;
 *   the run's .env files masked as for a code run.
 *
 * A tag with any other rules is set by hand: its commands run on this machine, and only for a task that may run
 * commands (`project.agentExec`), as the agent's other commands do.
 */
export const SANDBOX_RULE = 'sandbox'

/** The tags that can be sandboxed, and the command(s) each gives inside the image. */
export const SANDBOX_COMMANDS: Record<string, readonly string[]> = {
  python: ['python3'],
  node: ['node'],
  office: ['soffice', 'pandoc'],
}

export const isSandboxed = (rules: readonly string[] | undefined): boolean => !!rules && rules.length === 1 && rules[0] === SANDBOX_RULE

/**
 * The image a sandboxed tag runs in: the owner's (`toolImages`), else the pinned toolchain image; office the image a
 * release built (1.99.3, office-image.ts), none from source.
 */
export function toolImage(cfg: Pick<RunnerConfig, 'toolImages'> | { toolImages?: Record<string, string> }, tag: string): string | null {
  const own = cfg.toolImages?.[tag]
  if (own) return own
  if (tag === 'python') return TOOLCHAIN_IMAGE.python ?? null
  if (tag === 'node') return TOOLCHAIN_IMAGE.node ?? null
  if (tag === 'office') return OFFICE_IMAGE || null
  return null
}

/**
 * The task's tags split: `sandboxed` (run with `yoda-check run`) and the hand-set rules that apply on this machine
 * (only when the task may run commands: `exec`, i.e. the preset allows it and the project has `agentExec`).
 */
export function splitToolRules(needs: readonly string[], agentTools: Record<string, string[]> | undefined, exec: boolean): { sandboxed: string[]; host: string[]; heldBack: string[] } {
  const sandboxed: string[] = []
  const host: string[] = []
  const heldBack: string[] = []
  for (const tag of needs) {
    const rules = agentTools?.[tag]
    if (!rules) continue
    if (isSandboxed(rules)) sandboxed.push(tag)
    else if (exec) host.push(...rules)
    else if (rules.length) heldBack.push(tag)
  }
  return { sandboxed, host, heldBack }
}

/**
 * 1.99.1 (re-review of PR #194, N3): the tags a runner reports. A sandboxed tag needs the runner's own settings (its
 * `yoda-check` on the agent's PATH, the gate below as its one hook): Claude Code with agentSettings "isolated", or
 * (1.117.0) Codex and OpenCode, whose every call goes through the runner's gate, which runs this gate too. Elsewhere it
 * is not reported, so no task that needs it comes here.
 */
export function advertisedTools(cfg: { executor?: string; agentSettings?: string; agentTools?: Record<string, string[]> }): string[] {
  const ex = cfg.executor ?? 'claude'
  const sandboxOk = ex === 'codex' || ex === 'opencode' || (cfg.agentSettings ?? 'isolated') === 'isolated'
  return Object.entries(cfg.agentTools ?? {})
    .filter(([, rules]) => sandboxOk || !isSandboxed(rules))
    .map(([tag]) => tag)
}

/**
 * 1.99.1 (re-review of PR #194, N4): the runner's own check of a Bash line that names `yoda-check`, besides Claude
 * Code's rule `Bash(yoda-check run:*)`: one plain command, `yoda-check run …` and nothing around it the host shell
 * would act on (no `;`, `&`, `|`, redirect, subshell, `$`, backquote, newline, variable before it). Null when it is;
 * else why not. Self-contained: it is also written into the gate hook as source.
 */
export function gateCommand(command: string): string | null {
  if (!command.includes('yoda-check')) return null
  const words: string[] = []
  let word = ''
  let inWord = false
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (quote === "'") {
      if (c === "'") quote = null
      else word += c
      continue
    }
    if (quote === '"') {
      if (c === '"') quote = null
      else if (c === '$' || c === '`') return 'a "$" or a backquote in double quotes (the host shell would expand it): use single quotes'
      else if (c === '\\') {
        const n = command[i + 1]
        if (n === undefined || n === '\n') return 'a line continuation'
        word += n
        i++
      } else word += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      inWord = true
    } else if (c === '\\') {
      const n = command[i + 1]
      if (n === undefined || n === '\n' || n === '\r') return 'a line continuation'
      word += n
      inWord = true
      i++
    } else if (c === ' ' || c === '\t') {
      if (inWord) words.push(word)
      word = ''
      inWord = false
    } else if (';&|<>()`$\n\r'.includes(c)) {
      return `"${c === '\n' ? '\\n' : c === '\r' ? '\\r' : c}" outside quotes (one plain command only: no chains, pipes, redirects, subshells or expansions)`
    } else {
      word += c
      inWord = true
    }
  }
  if (quote) return 'an unterminated quote'
  if (inWord) words.push(word)
  if (words[0] !== 'yoda-check') return 'yoda-check must be the command itself (no variables or other command before it)'
  if (words[1] !== 'run') return 'only yoda-check run <command> is allowed'
  return null
}

/** The gate as a Claude Code PreToolUse hook: exit 2 (refused, the reason to the agent) or 0 (the rules decide). */
const GATE_SOURCE = (fn: string) => `const gateCommand = ${fn}
let text = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => (text += d))
process.stdin.on('end', () => {
  let cmd = ''
  try {
    const j = JSON.parse(text)
    if (j.tool_name !== 'Bash') process.exit(0)
    cmd = String((j.tool_input && j.tool_input.command) || '')
  } catch {
    process.stderr.write('yoda-runner: refused: the hook could not read the call\\n')
    process.exit(2)
  }
  const why = gateCommand(cmd)
  if (why) {
    process.stderr.write('yoda-runner: refused: ' + why + '. Run it as: yoda-check run <command> <args…>\\n')
    process.exit(2)
  }
  process.exit(0)
})
`

export type ToolSandbox = {
  tool: CheckTool
  commands: string[]
  image: string
  /** The gate hook's command line (claude.ts puts it in the agent's settings). */
  gate: string
  cleanup: () => Promise<void>
}

/**
 * Prepares `yoda-check run` for an agent task's sandboxed tags. Throws an `EnvironmentError` (the task goes back for
 * another runner) when this machine cannot: no engine, the image cannot be pulled, or the tags need different images.
 */
export async function prepareToolSandbox(
  cfg: Pick<RunnerConfig, 'verifySandbox' | 'verifyMemory' | 'verifyCpus' | 'verifyTimeoutMinutes' | 'pullCheckImage' | 'workRoot'> & { toolImages?: Record<string, string>; toolOutputMaxMb?: number },
  o: {
    runId: string
    runDir: string
    tags: string[]
    /** The checkouts in the run folder (read-only in the sandbox like the rest of it). */
    readOnly?: string[]
    uid?: number
    gid?: number
    env?: NodeJS.ProcessEnv
    run?: RunContainer
    ensure?: (engine: 'docker' | 'podman', image: string, env: NodeJS.ProcessEnv) => Promise<ImageReady>
    log?: (line: string) => void
  },
): Promise<ToolSandbox> {
  const fail = (why: string) => new EnvironmentError(`the sandbox for the tool tag(s) ${o.tags.join(', ')} is not available: ${why}`)
  if (cfg.verifySandbox === 'none') throw fail('verifySandbox is "none"')
  const images = [...new Set(o.tags.map((t) => toolImage(cfg, t)))]
  if (images.includes(null)) throw fail(`no image for ${o.tags.filter((t) => !toolImage(cfg, t)).join(', ')} (set toolImages)`)
  if (images.length > 1) throw fail(`the tags run in different images (${images.join(', ')}); set toolImages so they share one`)
  const image = images[0]!
  const env = o.env ?? process.env
  const engine = await probeEngine(cfg.verifySandbox, o.run)
  if (!engine.ok) throw fail(engine.why)
  let engineEnv: Record<string, string> = {}
  let imageCleanup: () => Promise<void> = async () => undefined
  if (cfg.pullCheckImage) {
    const ready = await (o.ensure ?? ensureImage)(cfg.verifySandbox, image, childEnv(env))
    if (!ready.ok) throw fail(ready.why)
    if (ready.pulled) o.log?.(`pulled the tool image ${image}`)
    engineEnv = ready.env
    imageCleanup = ready.cleanup
  }
  const out = join(o.runDir, 'out')
  await mkdir(out, { recursive: true })
  const keep: Record<string, string> = {}
  for (const k of ENGINE_ENV) if (env[k] !== undefined) keep[k] = env[k]!
  Object.assign(keep, engineEnv)
  const runKey = o.runId.slice(0, 8)
  const baked: Baked = {
    name: 'run',
    command: RUN_SLOT,
    fetch: false,
    image,
    env: keep,
    envScan: [o.runDir],
    outLimit: { dir: out, bytes: (cfg.toolOutputMaxMb ?? 1024) * 1024 * 1024 },
    steps: [
      {
        argv: [
          cfg.verifySandbox,
          'run',
          '--init',
          ...containerArgs({
            name: `${containerPrefix(runKey)}tool`.slice(0, 100),
            image,
            dir: o.runDir,
            dirReadOnly: true,
            readOnly: o.readOnly ?? [],
            writable: [out],
            network: false,
            memory: cfg.verifyMemory ?? '4g',
            cpus: cfg.verifyCpus ?? 2,
            pass: [],
            command: RUN_SLOT,
            ...containerUser(engine.probe, o.uid, o.gid),
          }).slice(1),
        ],
      },
    ],
  }
  let tool: CheckTool | null
  try {
    tool = await installCheckTool([baked], {
      log: join(cfg.workRoot, o.runId, 'agent-tools.log'),
      timeoutMs: Math.max(60_000, cfg.verifyTimeoutMinutes * 60_000),
      where: 'container',
      engine: cfg.verifySandbox,
      runKey,
    })
  } catch (err) {
    await imageCleanup().catch(() => undefined)
    throw err
  }
  if (!tool) {
    await imageCleanup().catch(() => undefined)
    throw fail('the sandbox tool could not be installed')
  }
  const t = tool
  const gatePath = join(t.bin, 'yoda-tool-gate.mjs')
  await writeFile(gatePath, GATE_SOURCE(gateCommand.toString()), { mode: 0o400 })
  const q = (w: string) => `'${w.replaceAll("'", `'\\''`)}'`
  return {
    tool: t,
    image,
    gate: `${q(process.execPath)} ${q(gatePath)}`,
    commands: [...new Set(o.tags.flatMap((tag) => SANDBOX_COMMANDS[tag] ?? []))],
    cleanup: async () => {
      await t.cleanup().catch(() => undefined)
      await imageCleanup().catch(() => undefined)
    },
  }
}
