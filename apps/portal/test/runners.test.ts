import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { AccountType, AgentRunState, capabilitiesForKind, InfraUpdateResult, RunnerCapability, RunnerKind, RunnerMode, validInfraCapabilities } from '@yoda/shared'
import { autoUpdateProblem, capabilityNotes, DEFAULT_CAPABILITIES, heartbeatAgeMinutes, heldInfo, RUNNER_UPGRADE_COMMAND, RUNNER_INSTALL_URL, runnerOutdated, upgradeCommand, runnerStatus, sessionSource, shownTaskState, runnerUsesAi, sortRunners, waitingFor, withinHours, workingRunner } from '../app/utils/runners'
import { isStaffPath, navItemsFor } from '../app/utils/nav'

const load = (f: string) => JSON.parse(readFileSync(new URL(`../i18n/locales/${f}`, import.meta.url), 'utf8'))
const LOCALES = { th: load('th.json'), en: load('en.json') }
const lookup = (o: Record<string, unknown>, key: string): unknown =>
  key.split('.').reduce<unknown>((acc, k) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[k] : undefined), o)

describe('withinHours', () => {
  // 2026-11-25 is a Wednesday (day 3). Bangkok is UTC+7 all year.
  const bkk = (hhmm: string, day = '2026-11-25') => new Date(`${day}T${hhmm}:00+07:00`)
  const weekdays = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' }

  it('no window means any time', () => {
    expect(withinHours(null, bkk('03:00'))).toBe(true)
  })
  it('uses Bangkok time, start inclusive and end exclusive', () => {
    expect(withinHours(weekdays, bkk('09:00'))).toBe(true)
    expect(withinHours(weekdays, bkk('17:59'))).toBe(true)
    expect(withinHours(weekdays, bkk('18:00'))).toBe(false)
    expect(withinHours(weekdays, bkk('08:59'))).toBe(false)
    // 02:30 UTC is 09:30 in Bangkok
    expect(withinHours(weekdays, new Date('2026-11-25T02:30:00Z'))).toBe(true)
  })
  it('the window never crosses midnight: late night is outside', () => {
    expect(withinHours({ days: [0, 1, 2, 3, 4, 5, 6], start: '08:00', end: '23:00' }, bkk('23:30'))).toBe(false)
    expect(withinHours({ days: [0, 1, 2, 3, 4, 5, 6], start: '08:00', end: '23:00' }, bkk('00:30'))).toBe(false)
  })
  it('a day not listed is outside, judged by the Bangkok date', () => {
    expect(withinHours(weekdays, bkk('10:00', '2026-11-28'))).toBe(false) // Saturday
    // Friday 20:00 UTC is Saturday 03:00 in Bangkok
    expect(withinHours({ days: [5], start: '00:00', end: '23:59' }, new Date('2026-11-27T20:00:00Z'))).toBe(false)
    expect(withinHours({ days: [6], start: '00:00', end: '23:59' }, new Date('2026-11-27T20:00:00Z'))).toBe(true)
  })
})

describe('heartbeatAgeMinutes', () => {
  it('whole minutes since the heartbeat, never negative', () => {
    const now = new Date('2026-11-25T10:00:00Z')
    expect(heartbeatAgeMinutes('2026-11-25T09:57:30Z', now)).toBe(2)
    expect(heartbeatAgeMinutes('2026-11-25T10:00:10Z', now)).toBe(0)
  })
})

describe('waitingFor', () => {
  const task = { executor: 'ai' as const, assigneeId: null, state: 'open' as const, aiStatus: null, capability: 'code-change' as const, run: null }
  it('open AI tasks a runner works wait for a runner', () => {
    for (const capability of RunnerCapability.options) expect(waitingFor({ ...task, capability })).toBe('runner')
  })
  it('a runner task whose last run ended waits for a runner again', () => {
    for (const state of ['failed', 'expired', 'released'] as const) {
      expect(waitingFor({ ...task, run: { state, runnerName: 'r', heartbeatAt: '2026-11-25T10:00:00Z', branch: null } })).toBe('runner')
    }
  })
  it("a finished run on a step still open waits for a person to keep its result, not for a runner", () => {
    expect(waitingFor({ ...task, run: { state: 'succeeded', runnerName: 'r', heartbeatAt: '2026-11-25T10:00:00Z', branch: null } })).toBe('result')
  })
  it('a running or parked run is not waiting (the run chip says so)', () => {
    for (const state of ['running', 'parked'] as const) {
      expect(waitingFor({ ...task, run: { state, runnerName: 'r', heartbeatAt: '2026-11-25T10:00:00Z', branch: null } })).toBeNull()
    }
  })
  it('a parked run whose question is cleared waits for a runner again', () => {
    const run = { state: 'parked' as const, runnerName: 'r', heartbeatAt: '2026-11-25T10:00:00Z', branch: null }
    expect(waitingFor({ ...task, run, parked: false })).toBe('runner')
    expect(waitingFor({ ...task, run, parked: true })).toBeNull()
  })
  it('draft-text waits for AI; AI status, assigned, human or closed tasks are not waiting', () => {
    expect(waitingFor({ ...task, capability: 'draft-text' })).toBe('ai')
    expect(waitingFor({ ...task, aiStatus: 'failed' })).toBeNull()
    expect(waitingFor({ ...task, assigneeId: crypto.randomUUID() })).toBeNull()
    expect(waitingFor({ ...task, executor: 'human', capability: null })).toBeNull()
    expect(waitingFor({ ...task, state: 'accepted' })).toBeNull()
  })
})

describe('runners nav', () => {
  const base = { id: crypto.randomUUID(), username: 'u', displayName: 'U', email: null }
  it('staff and admins get Runners; requesters do not', () => {
    expect(navItemsFor({ ...base, isStaff: true, isAdmin: false }).map(i => i.key)).toContain('nav.runners')
    expect(navItemsFor({ ...base, isStaff: true, isAdmin: true }).map(i => i.key)).toContain('nav.runners')
    expect(navItemsFor({ ...base, isStaff: false, isAdmin: false }).map(i => i.key)).not.toContain('nav.runners')
  })
  it('the runners page is staff only', () => {
    expect(isStaffPath('/runners')).toBe(true)
  })
})

describe('runner labels', () => {
  const keys = [
    'nav.runners',
    ...AgentRunState.options.map(s => `runners.state.${s}`),
    ...RunnerKind.options.map(s => `runners.kind.${s}`),
    ...RunnerMode.options.map(s => `runners.mode.${s}`),
    ...AccountType.options.map(s => `runners.accountType.${s}`),
    ...RunnerCapability.options.map(s => `runners.capability.${s}`),
    'runners.tokenOnce',
    'runners.settings.allowPersonalUnattended',
    'runners.settings.personalCaveat',
    'runners.settings.allowUnsandboxedChecks',
    'runners.settings.unsandboxedCaveat',
    'runners.settings.pauseAll',
    'workItems.waitingForRunner',
    'todo.waitingForRunner',
    ...['runner_failed', 'runner_released', 'runner_result', 'runner_revoked', 'mr_effect', 'task_unavailable', 'asked_human', 'lease_expired']
      .map(r => `events.reason.${r}`),
  ]
  it('exist in th and en', () => {
    for (const [name, l] of Object.entries(LOCALES)) {
      for (const k of keys) expect(typeof lookup(l, k), `${name}: ${k}`).toBe('string')
    }
  })
  it('th is the Thai text, not a copy of en', () => {
    expect(lookup(LOCALES.th, 'runners.tokenOnce')).not.toBe(lookup(LOCALES.en, 'runners.tokenOnce'))
    expect(lookup(LOCALES.th, 'runners.settings.personalCaveat')).not.toBe(lookup(LOCALES.en, 'runners.settings.personalCaveat'))
  })
})

describe('runnerStatus and sortRunners', () => {
  const r = (id: string, paused: boolean, revokedAt: string | null) => ({ id, paused, revokedAt })
  it('names the status: revoked over paused over active', () => {
    expect(runnerStatus(r('a', false, null))).toBe('active')
    expect(runnerStatus(r('a', true, null))).toBe('paused')
    expect(runnerStatus(r('a', true, '2026-11-01T00:00:00Z'))).toBe('revoked')
  })
  it('puts revoked runners last and keeps the rest in order', () => {
    const list = [r('x', false, '2026-11-01T00:00:00Z'), r('a', false, null), r('y', false, '2026-11-02T00:00:00Z'), r('b', true, null)]
    expect(sortRunners(list).map(x => x.id)).toEqual(['a', 'b', 'x', 'y'])
  })
})

describe('pairCommands', () => {
  it('gives the one-line install with --pair, and the pair command, for this portal and code', async () => {
    const { pairCommands, RUNNER_INSTALL_URL } = await import('../app/utils/runners')
    expect(pairCommands('https://yoda.example.org', 'ABCD-2345')).toEqual({
      install: `curl -fsSL ${RUNNER_INSTALL_URL} | sh -s -- --pair https://yoda.example.org ABCD-2345`,
      pair: 'yoda-runner pair https://yoda.example.org ABCD-2345',
    })
    expect(RUNNER_INSTALL_URL).toBe('https://github.com/tantee/yoda/releases/latest/download/install-runner.sh')
  })
})

describe('runnerOutdated', () => {
  const seen = { version: '1.20.0', lastSeenAt: '2026-12-01T00:00:00Z', revokedAt: null }
  it('suggests an upgrade for a runner older than core, or seen without a version (before 1.21.2)', () => {
    expect(runnerOutdated(seen, '1.20.1')).toBe(true)
    expect(runnerOutdated({ ...seen, version: null }, '1.20.1')).toBe(true)
    expect(runnerOutdated({ ...seen, version: '1.21.0-rc.1' }, '1.21.0')).toBe(true)
  })
  it('not for a current or newer runner, a dev build, a revoked or never seen runner, or a dev core', () => {
    expect(runnerOutdated({ ...seen, version: '1.20.1' }, '1.20.1')).toBe(false)
    expect(runnerOutdated({ ...seen, version: '1.21.0' }, '1.20.1')).toBe(false)
    expect(runnerOutdated({ ...seen, version: 'dev' }, '1.20.1')).toBe(false)
    expect(runnerOutdated({ ...seen, revokedAt: '2026-12-01T00:00:00Z' }, '1.20.1')).toBe(false)
    expect(runnerOutdated({ ...seen, version: null, lastSeenAt: null }, '1.20.1')).toBe(false)
    expect(runnerOutdated(seen, 'dev')).toBe(false)
    expect(runnerOutdated(seen, '')).toBe(false)
  })
  it('the hint has its text in both languages and the one-line command', () => {
    expect(RUNNER_UPGRADE_COMMAND).toBe('yoda-runner upgrade')
    for (const loc of Object.values(LOCALES)) {
      for (const k of ['chip', 'older', 'olderRelease', 'unknown', 'hint', 'hintInfraOn', 'hintInfraOff', 'hintInfraNone']) expect(lookup(loc, `runners.upgrade.${k}`), k).toBeTruthy()
      for (const k of ['on', 'off', 'stopped', 'none', 'unknown', 'checked', 'problem.overdue', 'problem.behind', ...InfraUpdateResult.options.map((r) => `result.${r}`)]) expect(lookup(loc, `runners.autoUpdate.${k}`), k).toBeTruthy()
    }
  })
  it('1.124.0: an infra runner is also behind the release its own check found, and gets the command its machine has', () => {
    const state = (auto: 'on' | 'off' | 'stopped' | 'none', latest: string | null) => ({ auto, latest, checkedAt: '2026-12-24T00:00:00Z', result: 'current' as const, reportedAt: '2026-12-24T00:00:00Z' })
    const infra = { ...seen, kind: 'infra' as const, version: '1.24.0' }
    expect(runnerOutdated({ ...infra, updateState: state('off', '1.25.0') }, '1.24.0')).toBe(true)
    expect(runnerOutdated({ ...infra, updateState: state('off', '1.24.0') }, '1.24.0')).toBe(false)
    expect(runnerOutdated({ ...infra, updateState: state('on', 'x') }, '1.24.1')).toBe(true)
    for (const auto of ['on', 'off', 'stopped'] as const) expect(upgradeCommand({ kind: 'infra', updateState: state(auto, null) })).toBe('sudo yoda-runner-infra update')
    for (const updateState of [state('none', null), null, undefined]) expect(upgradeCommand({ kind: 'infra', updateState })).toBe(`curl -fsSL ${RUNNER_INSTALL_URL} | sh`)
    expect(upgradeCommand({ kind: 'server', updateState: null })).toBe('yoda-runner upgrade')
    // "On" is not all there is to say (review of #289, S1 and S4).
    const at = (hours: number) => new Date(Date.parse('2026-12-24T00:00:00Z') + hours * 3_600_000)
    expect(autoUpdateProblem(state('on', '1.24.0'), '1.24.0', at(12))).toBeNull()
    expect(autoUpdateProblem(state('on', '1.24.0'), '1.24.0', at(25))).toBe('overdue')
    expect(autoUpdateProblem(state('stopped', '1.24.0'), '1.24.0', at(1))).toBe('overdue')
    expect(autoUpdateProblem(state('on', '1.23.0'), '1.24.0', at(1))).toBe('behind')
    for (const s of [state('off', '1.23.0'), state('none', null), null]) expect(autoUpdateProblem(s, '1.24.0', at(99))).toBeNull()
  })
})

describe('heldInfo', () => {
  const now = new Date('2026-12-02T10:00:00Z')
  const run = { state: 'running' as const, leaseExpiresAt: '2026-12-02T09:00:00Z', holdUntil: '2026-12-03T08:50:00Z' }
  it('is held past the lease and before the hold', () => {
    expect(heldInfo(run, now)).toEqual({ since: run.leaseExpiresAt, until: run.holdUntil })
  })
  it('is not held in contact, past the hold, without a hold, or when the run ended', () => {
    expect(heldInfo({ ...run, leaseExpiresAt: '2026-12-02T10:05:00Z' }, now)).toBeNull()
    expect(heldInfo({ ...run, holdUntil: '2026-12-02T09:30:00Z' }, now)).toBeNull()
    expect(heldInfo({ ...run, holdUntil: run.leaseExpiresAt }, now)).toBeNull()
    expect(heldInfo({ ...run, holdUntil: null }, now)).toBeNull()
    expect(heldInfo({ ...run, state: 'expired' }, now)).toBeNull()
  })
})

describe('runner capabilities (1.41.1)', () => {
  it('a new runner takes read-only agent tasks by default, alongside code changes', () => {
    expect(DEFAULT_CAPABILITIES).toEqual(['code-change', 'agent'])
  })
  it('offers each kind only its own capabilities, and validates the infra rule as core does', () => {
    expect(capabilitiesForKind('infra')).toEqual(['infra', 'infra-apply', 'infra-ssh'])
    expect(capabilitiesForKind('dev-machine')).toEqual(['analyze-repo', 'code-change', 'run-tests', 'agent', 'agent-write'])
    expect(validInfraCapabilities('infra', ['infra', 'infra-apply'])).toBe(true)
    expect(validInfraCapabilities('infra', ['infra-apply'])).toBe(false)
    expect(validInfraCapabilities('infra', ['infra', 'infra-ssh'])).toBe(true)
    expect(validInfraCapabilities('server', ['agent', 'infra-ssh'])).toBe(false)
    expect(validInfraCapabilities('server', ['agent', 'infra'])).toBe(false)
    expect(validInfraCapabilities('server', ['agent'])).toBe(true)
  })
  it('warns what a ticked capability still needs: agent-write builds on agent; versions', () => {
    expect(capabilityNotes(['code-change', 'agent'], '1.20.0')).toEqual([])
    expect(capabilityNotes(['agent-write'], '1.38.0')).toEqual([{ capability: 'agent-write', code: 'requires', requires: 'agent' }])
    expect(capabilityNotes(['agent', 'agent-write'], '1.26.3')).toEqual([{ capability: 'agent-write', code: 'version', version: '1.27' }])
    expect(capabilityNotes(['agent', 'agent-write'], null)).toEqual([{ capability: 'agent-write', code: 'version', version: '1.27' }])
    expect(capabilityNotes(['infra', 'infra-apply'], '1.29.0')).toEqual([])
  })
  it('explains every capability in Thai and English', () => {
    for (const l of Object.values(LOCALES)) {
      for (const c of RunnerCapability.options) expect(typeof lookup(l, `runners.capabilityHelp.${c}`)).toBe('string')
      for (const k of ['title', 'highlight', 'history', 'action.edit', 'action.created', 'action.updated', 'action.revoked', 'invalid.noCapability', 'invalid.infra', 'modeHint.on-demand', 'modeHint.unattended']) {
        expect(typeof lookup(l, `runners.edit.${k}`)).toBe('string')
      }
    }
  })
})

describe('a step task whose runner works on it (1.47.2)', () => {
  const run = (state: 'running' | 'held' | 'finished', agentTaskId?: string) =>
    ({ state, runnerName: 'MacBook Claude', heartbeatAt: null, branch: null, error: null, ...(agentTaskId ? { agentTaskId } : {}) }) as never
  const agentId = '00000000-0000-4000-8000-000000000001'

  it('shows an open task as in progress with the runner while its run runs', () => {
    expect(shownTaskState({ state: 'open', run: run('running', agentId) })).toBe('in_progress')
    expect(shownTaskState({ state: 'open', run: run('held') })).toBe('open')
    expect(shownTaskState({ state: 'open', run: null })).toBe('open')
    expect(shownTaskState({ state: 'accepted', run: run('running') })).toBe('accepted')
    expect(workingRunner({ executor: 'ai', run: run('running', agentId) })).toBe('MacBook Claude')
    expect(workingRunner({ executor: 'ai', run: run('held') })).toBeNull()
    expect(workingRunner({ executor: 'human', run: run('running') })).toBeNull()
  })

  it('opens the agent task session when the run belongs to the step agent task', () => {
    expect(sessionSource({ id: 't1', run: run('running', agentId) })).toEqual({ kind: 'agentTask', id: agentId })
    expect(sessionSource({ id: 't1', run: run('running') })).toEqual({ kind: 'task', id: 't1' })
    expect(sessionSource({ id: 't1', run: null })).toEqual({ kind: 'task', id: 't1' })
  })

  it('has the working-runner label in both locales', () => {
    for (const l of Object.values(LOCALES)) expect(lookup(l, 'workItems.workingRunner')).toMatch(/\{name\}/)
  })
})

describe('an infra runner and the AI account (1.116.3)', () => {
  it('only task runners have an account type: the add dialog hides it for an infra runner and sends none', () => {
    expect(runnerUsesAi('infra')).toBe(false)
    expect(runnerUsesAi('server')).toBe(true)
    expect(runnerUsesAi('dev-machine')).toBe(true)
    const dialog = readFileSync(new URL('../app/components/runner/RunnerDialog.vue', import.meta.url), 'utf8')
    expect(dialog).toContain('<v-select v-if="usesAi" v-model="accountType"')
    expect(dialog).toContain('...(usesAi.value ? { accountType: accountType.value } : {})')
    // The list shows a dash for a runner without one.
    const page = readFileSync(new URL('../app/pages/runners.vue', import.meta.url), 'utf8')
    expect(page).toContain("r.accountType ? t(`runners.accountType.${r.accountType}`) : '—'")
  })
})
