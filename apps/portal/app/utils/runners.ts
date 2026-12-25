import { olderVersion, RUNNER_CAPABILITY_NEEDS, RunnerCapability, type Runner, type RunnerKind, type Task, type TaskRunSummary, type WorkingHours, UPDATE_CHECK_OVERDUE_MS } from '@yoda/shared'

/** Bangkok has no daylight saving: UTC+7 all year. */
const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000

/**
 * Whether `now` falls in the runner's working hours, in Asia/Bangkok (days 0 = Sunday to 6; start
 * inclusive, end exclusive; the window never crosses midnight). No window means any time.
 * Only for the portal's "outside working hours" hint: core decides claims.
 */
export function withinHours(h: WorkingHours | null, now: Date): boolean {
  if (!h) return true
  const bkk = new Date(now.getTime() + BANGKOK_OFFSET_MS)
  if (!h.days.includes(bkk.getUTCDay())) return false
  const hhmm = `${String(bkk.getUTCHours()).padStart(2, '0')}:${String(bkk.getUTCMinutes()).padStart(2, '0')}`
  return hhmm >= h.start && hhmm < h.end
}

/**
 * A running run whose lease has passed is held for its silent runner (network down, asleep, restarting) until
 * `holdUntil` (core 1.22+): since when it is silent and until when it waits. Null when it is not held.
 */
export function heldInfo(
  run: Pick<TaskRunSummary, 'state' | 'leaseExpiresAt' | 'holdUntil'>,
  now: Date,
): { since: string; until: string } | null {
  if (run.state !== 'running' || !run.leaseExpiresAt || !run.holdUntil) return null
  const lease = new Date(run.leaseExpiresAt).getTime()
  const hold = new Date(run.holdUntil).getTime()
  if (!(lease <= now.getTime() && now.getTime() < hold && hold > lease)) return null
  return { since: run.leaseExpiresAt, until: run.holdUntil }
}

/** Whole minutes since a run's last heartbeat. */
export function heartbeatAgeMinutes(iso: string, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 60000))
}

export type RunnerStatus = 'active' | 'paused' | 'revoked'

export function runnerStatus(r: Pick<Runner, 'paused' | 'revokedAt'>): RunnerStatus {
  return r.revokedAt ? 'revoked' : r.paused ? 'paused' : 'active'
}

/** Revoked runners last (proposal §8.2 runners); otherwise the server order. */
export function sortRunners<T extends Pick<Runner, 'paused' | 'revokedAt'>>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => Number(!!a.revokedAt) - Number(!!b.revokedAt))
}

const RUNNER_CAPS: readonly string[] = RunnerCapability.options

type WaitingTask = Pick<Task, 'executor' | 'assigneeId' | 'state' | 'aiStatus' | 'capability' | 'run' | 'parked'>

/**
 * What an open, unassigned AI task is waiting for: 'runner' for the capabilities runners work (unless a run
 * is going, or parked on a question still open, which the run chip shows), 'ai' for core's drafting; null when
 * not waiting. A parked run whose question was decided waits for a runner again; without `parked` (an older
 * core) a parked run counts as still waiting on its question.
 */
export function waitingFor(t: WaitingTask): 'runner' | 'result' | 'ai' | null {
  if (t.executor !== 'ai' || t.assigneeId || t.state !== 'open' || t.aiStatus) return null
  if (t.capability && RUNNER_CAPS.includes(t.capability)) {
    if (t.run?.state === 'running') return null
    // A workflow agent step whose run finished: its result waits for a person to keep it (เก็บไว้), not for a runner.
    if (t.run?.state === 'succeeded') return 'result'
    if (t.run?.state === 'parked' && t.parked !== false) return null
    return 'runner'
  }
  return 'ai'
}

/**
 * The state a task shows (1.47.2): an open task whose runner run is going shows as in progress. A workflow agent
 * step's runner works the agent task the step opened, so its step task stays `open` (core completes it from the
 * agent's result) while the run goes; without this it read "ยังไม่เริ่ม" during the run.
 */
export function shownTaskState(t: Pick<Task, 'state' | 'run'>): Task['state'] {
  return t.state === 'open' && t.run?.state === 'running' ? 'in_progress' : t.state
}

/** Who works an AI task right now: the runner of its live run, else null (1.47.2). */
export function workingRunner(t: Pick<Task, 'executor' | 'run'>): string | null {
  return t.executor === 'ai' && t.run?.state === 'running' ? t.run.runnerName : null
}

/** The runs to show for a task's session: the agent task's when its run came from one (a workflow agent step). */
export function sessionSource(t: Pick<Task, 'id' | 'run'>): { kind: 'task' | 'agentTask'; id: string } {
  return t.run?.agentTaskId ? { kind: 'agentTask', id: t.run.agentTaskId } : { kind: 'task', id: t.id }
}

/** Where install-runner.sh is published (an internal mirror serves its own copy: docs/guides/install.md). */
export const RUNNER_INSTALL_URL = 'https://github.com/tantee/yoda/releases/latest/download/install-runner.sh'

/** The commands that pair a machine with a code: a new machine (install, then pair), or one with the runner. */
export function pairCommands(origin: string, code: string): { install: string; pair: string } {
  return {
    install: `curl -fsSL ${RUNNER_INSTALL_URL} | sh -s -- --pair ${origin} ${code}`,
    pair: `yoda-runner pair ${origin} ${code}`,
  }
}

/** Upgrades a runner in place (the config is kept; rerunning the install one-liner does the same). */
export const RUNNER_UPGRADE_COMMAND = 'yoda-runner upgrade'

/**
 * The command that upgrades this runner on its machine. An infra runner (1.124.0): its own updater when it reported one,
 * else the installer, which upgrades it, whichever other runner the machine has, and offers the updater.
 */
export function upgradeCommand(r: Pick<Runner, 'kind' | 'updateState'>): string {
  if (r.kind !== 'infra') return RUNNER_UPGRADE_COMMAND
  const auto = r.updateState?.auto
  return auto && auto !== 'none' ? 'sudo yoda-runner-infra update' : `curl -fsSL ${RUNNER_INSTALL_URL} | sh`
}

/**
 * What an infra runner's update report leaves to look at although it says "on" (1.124.0): its timer does not run or its last
 * check is over a day old (`overdue`), or the newest release it knows is older than Yoda (`behind`: a mirror nobody updates).
 */
export function autoUpdateProblem(s: Runner['updateState'], coreVersion: string, now: Date): 'overdue' | 'behind' | null {
  if (!s || s.auto === 'none' || s.auto === 'off') return null
  if (s.auto === 'stopped' || (s.checkedAt && now.getTime() - Date.parse(s.checkedAt) > UPDATE_CHECK_OVERDUE_MS)) return 'overdue'
  return s.result === 'current' && s.latest && /^\d+\.\d+\.\d+$/.test(coreVersion) && olderVersion(s.latest, coreVersion) ? 'behind' : null
}

/** The release a runner is compared with: core's, or a newer one an infra runner's own check found (1.124.0). */
export function newestKnown(r: Pick<Runner, 'kind' | 'updateState'>, coreVersion: string): string {
  const latest = r.kind === 'infra' ? r.updateState?.latest : null
  return latest && /^\d+\.\d+\.\d+$/.test(latest) && olderVersion(coreVersion, latest) ? latest : coreVersion
}

/**
 * Whether the portal suggests upgrading a runner: it reports a release older than core's, or it was seen but reports
 * no version (runners before 1.21.2). Never for a revoked runner, a runner never seen, a dev build, or a dev core.
 */
export function runnerOutdated(r: Pick<Runner, 'version' | 'lastSeenAt' | 'revokedAt'> & Partial<Pick<Runner, 'kind' | 'updateState'>>, coreVersion: string | null | undefined): boolean {
  if (r.revokedAt || !r.lastSeenAt || !coreVersion || !/^\d+\.\d+\.\d+/.test(coreVersion)) return false
  if (r.version === null) return true
  return olderVersion(r.version, r.kind ? newestKnown({ kind: r.kind, updateState: r.updateState }, coreVersion) : coreVersion)
}

/** The add-runner default (1.41.1): workflow code changes and read-only agent tasks (chat "ให้ runner ช่วย"). */
export const DEFAULT_CAPABILITIES: RunnerCapability[] = ['code-change', 'agent']

export type CapabilityNote =
  | { capability: RunnerCapability; code: 'requires'; requires: RunnerCapability }
  | { capability: RunnerCapability; code: 'version'; version: string }

/**
 * What a ticked capability still needs to be offered work (the edit dialog's warnings): the capability it builds on
 * (agent-write needs agent), and a runner version (the one it last reported; unknown counts as too old).
 * Core saves the ticks anyway: these are claim gates, not save rules.
 */
export function capabilityNotes(capabilities: readonly RunnerCapability[], version: string | null): CapabilityNote[] {
  const out: CapabilityNote[] = []
  for (const c of capabilities) {
    const need = RUNNER_CAPABILITY_NEEDS[c]
    if (need.requires && !capabilities.includes(need.requires)) out.push({ capability: c, code: 'requires', requires: need.requires })
    if (need.minVersion && (!version || olderVersion(version, need.minVersion))) out.push({ capability: c, code: 'version', version: need.minVersion.replace(/\.0$/, '') })
  }
  return out
}

/** Whether a runner of this kind runs an AI coding agent (and so has an account type): an infra runner does not (1.116.3). */
export const runnerUsesAi = (kind: RunnerKind): boolean => kind !== 'infra'
