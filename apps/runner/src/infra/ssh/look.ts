import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  LOOK_OUTPUT_MAX,
  LOOK_PARALLEL,
  LookCommand,
  LookReader,
  lookText,
  maskLook,
  maskValues,
  personalInOutput,
  secretLine,
  type LookItemJob,
  type LookMode,
  type LookReport,
  type LookSandbox,
  type LookSessionJob,
} from '@yoda/shared'
import { McpToolError, type CoreClient } from '../../core.js'
import { connectHost, reason, seenFingerprint, type Connected, type SshJobDeps } from './jobs.js'
import { BUSY, NOT_BUSY, hideCommandLines, hideNames, readerBody } from './look-readers.js'
import { CHECK_FAILED, COMMAND_MIN_SYSTEMD, COMMAND_SECONDS, CONTROLS, READER_SECONDS, SANDBOX_VERSION, cleanupScript, commandScript, controlScript, prepareScript, readCommandOutput, readerScript, stopScript, unitName } from './look-sandbox.js'
import { becomeCommand } from './ops.js'
import { pruneOpsLog } from './ops-log.js'
import type { RunResult } from './exec.js'

/**
 * A looking session on this runner (design §2): one server, one connection setup, one item at a time, beside the runner's
 * other SSH work. The runner enforces its own limits, whatever core sends: its own switch and server list
 * (`infra.look`), root without a password on the wire, the sandbox check, masking, and a log it must be able to write.
 */

export type LookConfig = { mode: LookMode; servers: readonly string[] }
export type LookCore = Pick<CoreClient, 'infraLookClaim' | 'infraLookNext' | 'infraLookReport'>
export type LookDeps = SshJobDeps & { look: LookConfig }
type Timing = { sleep: (ms: number, signal?: AbortSignal) => Promise<void>; signal?: AbortSignal; pollMs?: number }

/** Seconds of disk reading (folder sizes, large files, Docker's count) one session may cause. */
const DISK_BUDGET_SECONDS = 240
const sha256 = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex')

/** The session's log, 0600, kept 30 days. Every write must work: a session that cannot be logged does not go on. */
export function lookLog(dir: string, sessionId: string, now = new Date()): (entry: Record<string, unknown>) => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  pruneOpsLog(dir, now)
  const day = join(dir, now.toISOString().slice(0, 10))
  mkdirSync(day, { recursive: true, mode: 0o700 })
  const file = join(day, `look-${sessionId}.jsonl`)
  return (entry) => appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 })
}

const cutOf = (r: RunResult) => Buffer.byteLength(r.stdout, 'utf8') > LOOK_OUTPUT_MAX

/** Masks what a unit printed: this login's own secrets first, then everything that names or looks like one. */
export function cleanOutput(text: string, cut: boolean, secrets: readonly string[]): { text: string; hidden: number } {
  const own = maskValues(text, secrets)
  return maskLook(hideCommandLines(hideNames(own, secretLine)), cut)
}

type Root = (script: string, opts?: { stdin?: string; timeoutMs?: number }) => Promise<RunResult>

/** Makes the sandbox and tries it with Yoda's own command: only `ok` lets an AI-written one run on this server. */
export async function trySandbox(root: Root, sessionId: string): Promise<LookSandbox> {
  const out: LookSandbox = { state: 'failed', version: SANDBOX_VERSION, systemd: null, failed: [], copied: null, leftOut: null }
  const made = await root(prepareScript(sessionId), { timeoutMs: 60_000 })
  const n = (key: string) => {
    const m = new RegExp(`^${key} (\\d+)$`, 'm').exec(made.stdout)
    return m ? Number(m[1]) : null
  }
  out.systemd = n('systemd')
  if ((out.systemd ?? 0) < COMMAND_MIN_SYSTEMD) return { ...out, state: 'old_systemd' }
  if (made.code !== 0 || !/^ready$/m.test(made.stdout)) return { ...out, failed: ['prepare'] }
  out.copied = n('files')
  out.leftOut = n('left')
  // Each probe must work outside the sandbox, or its refusal inside would prove nothing.
  const outside = (await root(controlScript(sessionId), { timeoutMs: 20_000 })).stdout.split('\n')
  const dead = CONTROLS.filter((c) => !outside.includes(c))
  if (dead.length) return { ...out, failed: dead.map((c) => `control-${c}`) }
  const nonce = randomBytes(16).toString('hex')
  const word = randomBytes(8).toString('hex')
  const r = await root(commandScript(sessionId, unitName(sessionId, 0), nonce), { stdin: `echo ${word}\n`, timeoutMs: 40_000 })
  const read = readCommandOutput(r.stdout, nonce)
  if (!read.ok) return { ...out, failed: read.failed }
  return read.output.trim() === word ? { ...out, state: 'ok' } : { ...out, failed: ['echo'] }
}

type Ended = Extract<LookReport, { type: 'ended' }>['reason']
class SessionEnd extends Error {
  constructor(
    readonly why: Ended | 'gone',
    readonly detail: string | null = null,
  ) {
    super(why)
  }
}

/** Runs one claimed session to its end. Never throws. */
export async function runLook(core: LookCore, deps: LookDeps, job: LookSessionJob, t: Timing): Promise<void> {
  const { sessionId, host } = job
  const id = sessionId.slice(0, 8)
  const say = (l: string) => deps.log(`yoda-runner: look ${id}: ${l}`)
  let conn: Connected | null = null
  let root: Root | null = null
  let prepared = false
  let log: ((e: Record<string, unknown>) => void) | null = null
  const write = (e: Record<string, unknown>) => {
    try {
      if (!log) throw new Error('no log')
      log(e)
    } catch (e2) {
      throw new SessionEnd('log_failed', e2 instanceof Error ? e2.message.slice(0, 80) : null)
    }
  }
  let end: SessionEnd | null = null
  let seen: string | null = null
  try {
    if (deps.look.mode === 'off') throw new SessionEnd('runner_refused', 'infra.look.mode is off')
    if (deps.look.servers.length && !deps.look.servers.includes(host.address)) throw new SessionEnd('runner_refused', 'the server is not in infra.look.servers')
    // The sudo password is written to standard input, where an AI-written command goes too: never both (security review, M4).
    if (host.sudoMode !== 'nopasswd' && host.sudoMode !== 'root' && host.login.loginUser !== 'root') throw new SessionEnd('no_root')
    if (!deps.opsLogDir) throw new SessionEnd('log_failed', 'no log folder')
    try {
      log = lookLog(deps.opsLogDir, sessionId)
    } catch (e) {
      throw new SessionEnd('log_failed', e instanceof Error ? e.message.slice(0, 80) : null)
    }
    write({ session: sessionId, assetId: host.assetId, scope: job.scope, commands: job.commands, sandbox: SANDBOX_VERSION })
    const opened = await connectHost(deps, { ...host, sudo: null }, 25 * 60)
    if (!opened.ok) {
      if (opened.outcome === 'host_key_changed') {
        seen = (await seenFingerprint(host, deps.tools)) ?? null
        throw new SessionEnd('host_key_changed')
      }
      throw new SessionEnd('host_failed', opened.outcome)
    }
    conn = opened.c
    const session = conn.session
    root = async (script, o = {}) => {
      const b = becomeCommand(host, script, false)
      if (!b || b.stdinPassword) return { code: 126, stdout: '', stderr: 'this login cannot become root', timedOut: false }
      return session.exec(b.command, { stdin: o.stdin, timeoutMs: o.timeoutMs ?? 30_000 })
    }
    const base = await root('[ "$(id -u)" = 0 ] || exit 9; [ -d /run/systemd/system ] && command -v systemd-run >/dev/null && echo systemd')
    if (base.code !== 0) throw new SessionEnd('no_root')
    if (!base.stdout.includes('systemd')) throw new SessionEnd('no_systemd')
    let sandbox: LookSandbox = { state: 'off', version: SANDBOX_VERSION, systemd: null, failed: [], copied: null, leftOut: null }
    if (job.commands && deps.look.mode === 'commands') {
      prepared = true
      sandbox = await trySandbox(root, sessionId)
      say(`sandbox ${sandbox.state}${sandbox.failed.length ? ` (${sandbox.failed.join(', ')})` : ''}`)
    }
    write({ sandbox })
    await core.infraLookReport({ type: 'ready', sessionId, sandbox })

    const used = { disk: 0, dockerSizes: false }
    while (!t.signal?.aborted) {
      if (Date.now() > Date.parse(job.expiresAt)) throw new SessionEnd('gone')
      const next = await core.infraLookNext({ sessionId, busy: false })
      if (!next.active) throw new SessionEnd('gone')
      if (!next.item) {
        await t.sleep(t.pollMs ?? 1500, t.signal)
        continue
      }
      await runItem({ core, deps, job, root, sandbox, used, write, secrets: conn.secrets, t }, next.item)
    }
    throw new SessionEnd('runner_stopped')
  } catch (e) {
    end = e instanceof SessionEnd ? e : new SessionEnd('host_failed', reason(e))
  }
  try {
    if (prepared && root) await root(cleanupScript(sessionId), { timeoutMs: 30_000 })
  } catch {
    say('could not remove its folder under /run (it goes with the next session or restart)')
  }
  await conn?.session.close().catch(() => undefined)
  if (conn) conn.secrets.length = 0
  try {
    log?.({ ended: end.why, detail: end.detail })
  } catch {
    // The end itself: nothing runs after it.
  }
  say(`ended (${end.why})`)
  if (end.why !== 'gone') await core.infraLookReport({ type: 'ended', sessionId, reason: end.why, detail: end.detail, seenFingerprint: seen }).catch(() => undefined)
}

type ItemCtx = {
  core: LookCore
  deps: LookDeps
  job: LookSessionJob
  root: Root
  sandbox: LookSandbox
  used: { disk: number; dockerSizes: boolean }
  write: (e: Record<string, unknown>) => void
  secrets: readonly string[]
  t: Timing
}
type ItemResult = Omit<Extract<LookReport, { type: 'item' }>, 'type' | 'sessionId' | 'itemId'>
const refused = (output: string): ItemResult => ({ status: 'refused', exitCode: null, output, cut: false, hiddenLines: 0, sha256: null, stopped: true })

/** One item in a unit of its own. Stop, the time limit and a lost connection each end the unit on the server itself. */
export async function runItem(x: ItemCtx, item: LookItemJob): Promise<void> {
  const { core, job, root } = x
  const sessionId = job.sessionId
  const unit = unitName(sessionId, item.seq)
  const report = async (r: ItemResult) => {
    x.write({ item: item.seq, kind: item.kind, ...r, output: r.status === 'withheld' ? '' : r.output })
    await core.infraLookReport({ type: 'item', sessionId, itemId: item.id, ...r })
  }

  let script: string
  let stdin: string | undefined
  let nonce = ''
  let shown: string
  let seconds: number
  let disk = false
  if (item.kind === 'command') {
    const c = LookCommand.safeParse(item.args)
    if (!c.success) return report(refused('not a command'))
    if (x.deps.look.mode !== 'commands' || !job.commands) return report(refused('this runner does not run commands the AI writes'))
    if (x.sandbox.state !== 'ok') return report(refused('the sandbox did not pass its check on this server'))
    nonce = randomBytes(16).toString('hex')
    script = `${NOT_BUSY}\n${commandScript(sessionId, unit, nonce)}`
    stdin = c.data.command
    shown = c.data.command
    seconds = COMMAND_SECONDS
  } else {
    const r = LookReader.safeParse(item.args)
    if (!r.success) return report(refused('not a reader, or arguments it does not take'))
    disk = r.data.reader === 'folders' || r.data.reader === 'files' || (r.data.reader === 'docker' && r.data.what === 'sizes')
    if (disk && x.used.disk >= DISK_BUDGET_SECONDS) return report(refused('this session has read the disks long enough'))
    if (r.data.reader === 'docker' && r.data.what === 'sizes') {
      if (x.used.dockerSizes) return report(refused('Docker counts its sizes once in a session; use the earlier answer'))
      x.used.dockerSizes = true
    }
    const body = readerBody(r.data, job.scope)
    script = readerScript(unit, body)
    shown = lookText(r.data)
    seconds = READER_SECONDS
  }
  // Written before it runs: what cannot be logged does not run.
  const sha = sha256(stdin ?? script)
  x.write({ item: item.seq, kind: item.kind, text: maskLook(shown).text, sha256: sha })

  let finished = false
  let gone = false
  const started = Date.now()
  const run = root(script, { stdin, timeoutMs: (seconds + 20) * 1000 }).finally(() => {
    finished = true
  })
  const stop = async () => {
    for (let i = 0; i < 3; i++) {
      const r = await root(stopScript(unit), { timeoutMs: 20_000 }).catch(() => null)
      if (r?.stdout.includes('gone')) return true
      await x.t.sleep(2000)
    }
    x.deps.log(`yoda-runner: look ${sessionId.slice(0, 8)}: could not confirm that ${unit} ended; systemd ends it after ${seconds} s`)
    return false
  }
  let stopped = true
  const watch = (async () => {
    let failures = 0
    while (!finished) {
      await Promise.race([x.t.sleep(x.t.pollMs ?? 1500), run.catch(() => undefined)])
      if (finished) break
      const still = await core.infraLookNext({ sessionId, busy: true }).then((n) => ((failures = 0), n.active), () => ++failures < 10)
      if (!still || x.t.signal?.aborted) {
        gone = !still
        stopped = await stop()
        break
      }
    }
  })()
  const r = await run.catch((): RunResult => ({ code: 255, stdout: '', stderr: '', timedOut: false }))
  await watch
  if (disk) x.used.disk += (Date.now() - started) / 1000
  // The ssh client gave up or was cut off: the unit may still run there.
  if (!gone && (r.timedOut || r.code === 255)) stopped = await stop()
  if (gone) {
    x.write({ item: item.seq, stopped })
    throw new SessionEnd('gone')
  }

  let text = r.stdout
  if (item.kind === 'command') {
    const read = readCommandOutput(r.stdout, nonce)
    // Asked before the unit: with no check line, nothing started.
    if (!read.ok && r.code === BUSY) return report({ ...refused('the server is too busy now'), status: 'busy', exitCode: BUSY, sha256: sha, stopped })
    if (!read.ok) {
      await report({ ...refused(`the check in the unit failed: ${read.failed.join(', ')}`), exitCode: r.code ?? CHECK_FAILED, sha256: sha, stopped })
      throw new SessionEnd('check_failed', read.failed.join(', ').slice(0, 200))
    }
    text = read.output
  }
  const cut = cutOf(r)
  const clean = cleanOutput(text, cut, x.secrets)
  // Looked for before masking too: a hidden line must not hide the reason to stop.
  const reader = item.kind === 'reader' ? shown : null
  const personal = personalInOutput(text, job.patientNumber, reader) ?? personalInOutput(clean.text, job.patientNumber, reader)
  if (personal) return report({ status: 'withheld', exitCode: r.code, output: personal, cut: false, hiddenLines: 0, sha256: sha, stopped })
  // systemd ends a unit over its time with a signal; `timeout` inside a reader says 124.
  const late = r.timedOut || Date.now() - started > (seconds - 1) * 1000
  const status = late ? 'timed_out' : item.kind === 'reader' && r.code === BUSY ? 'busy' : r.code === 0 || item.kind === 'command' ? 'done' : 'failed'
  await report({ status, exitCode: r.code, output: clean.text, cut, hiddenLines: clean.hidden, sha256: sha, stopped })
}

/**
 * Takes looking sessions beside the runner's other work: a session lasts up to 20 minutes, and a revoke or an urgent job must not
 * wait for it. Core older than 1.127.0 has no sessions: asked again every hour.
 */
export async function lookLoop(core: LookCore, deps: LookDeps, t: Timing & { slots?: { enter: () => boolean; leave: () => void } }): Promise<void> {
  const running = new Set<Promise<void>>()
  // Switched off here: asked only so that core knows it.
  const idle = deps.look.mode === 'off' ? 60_000 : 5000
  let failing = ''
  while (!t.signal?.aborted) {
    let wait = idle
    if (running.size < LOOK_PARALLEL && !deps.pause?.() && (!t.slots || t.slots.enter())) {
      let held = true
      const leave = () => {
        if (held) t.slots?.leave()
        held = false
      }
      try {
        const { session } = await core.infraLookClaim({ mode: deps.look.mode })
        failing = ''
        if (session) {
          deps.log(`yoda-runner: look ${session.sessionId.slice(0, 8)}: started`)
          const p: Promise<void> = runLook(core, deps, session, t).finally(() => {
            running.delete(p)
            leave()
          })
          running.add(p)
          wait = 0
        } else leave()
      } catch (err) {
        leave()
        if (err instanceof McpToolError && (err.code === 'unauthorized' || err.code === 'runner_revoked')) break
        if (err instanceof McpToolError && err.code === 'unknown_tool') wait = 3_600_000
        else {
          const why = err instanceof McpToolError ? err.message : reason(err)
          if (why !== failing) deps.log(`yoda-runner: look: ${why}; retrying`)
          failing = why
          wait = Math.max(idle, 30_000)
        }
      }
    }
    if (wait) await t.sleep(wait, t.signal)
  }
  await Promise.all(running)
}
