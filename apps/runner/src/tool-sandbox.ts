import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { containerPrefix, ENGINE_ENV, installCheckTool, RUN_SLOT, TOOLCHAIN_IMAGE, type Baked, type CheckTool } from './check-tool.js'
import type { RunnerConfig } from './config.js'
import { childEnv } from './executors/types.js'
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

/** The image a sandboxed tag runs in: the owner's (`toolImages`), else the pinned toolchain image; office has none. */
export function toolImage(cfg: Pick<RunnerConfig, 'toolImages'> | { toolImages?: Record<string, string> }, tag: string): string | null {
  const own = cfg.toolImages?.[tag]
  if (own) return own
  if (tag === 'python') return TOOLCHAIN_IMAGE.python ?? null
  if (tag === 'node') return TOOLCHAIN_IMAGE.node ?? null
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

export type ToolSandbox = { tool: CheckTool; commands: string[]; image: string; cleanup: () => Promise<void> }

/**
 * Prepares `yoda-check run` for an agent task's sandboxed tags. Throws an `EnvironmentError` (the task goes back for
 * another runner) when this machine cannot: no engine, the image cannot be pulled, or the tags need different images.
 */
export async function prepareToolSandbox(
  cfg: Pick<RunnerConfig, 'verifySandbox' | 'verifyMemory' | 'verifyCpus' | 'verifyTimeoutMinutes' | 'pullCheckImage' | 'workRoot'> & { toolImages?: Record<string, string> },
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
  return {
    tool: t,
    image,
    commands: [...new Set(o.tags.flatMap((tag) => SANDBOX_COMMANDS[tag] ?? []))],
    cleanup: async () => {
      await t.cleanup().catch(() => undefined)
      await imageCleanup().catch(() => undefined)
    },
  }
}
