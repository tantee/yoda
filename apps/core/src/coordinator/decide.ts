import {
  ACTION_CLASS,
  COORDINATOR_LIMITS,
  COORDINATOR_THRESHOLDS,
  type CoordinatorAskReason,
  type CoordinatorChoice,
} from '@yoda/shared'

/**
 * The phase coordinator, phase B ("act and ask"; docs/design/phase-coordinator-proposal.md §4.3, §7, D2, D7): what to
 * do about each running phase, as a pure function over facts read from the database. It never merges, releases or
 * tags (people only), never acts on a held phase or one handed to a person, and asks instead of acting when the
 * project's autonomy says so or a loop limit is used up. The caller re-checks every precondition under the locks.
 */

export type RunNow = {
  runId: string
  taskId: string
  runnerId: string
  runnerName: string
  runnerOwnerId: string
  /** Minutes since its runner was last heard from (core's view of the runner). */
  offlineMinutes: number
  /** Minutes the run has been silent past its lease (held for its runner, 1.25); 0 when not held. */
  heldMinutes: number
  /** Minutes since the run's agent last reported a step (or since it started). */
  quietMinutes: number
}

export type PhaseActFacts = {
  id: string
  number: number
  state: string
  /** Held (by the coordinator while it asks, or by a person): no action until it is resumed. */
  held: boolean
  /** Handed to a person (a `take_over` answer): the coordinator no longer acts on it. */
  manual: boolean
  run: RunNow | null
  /** The highest attempt of the phase item's AI tasks in its step (1 = first try). */
  attempts: number
  /** How often failed checks were raised on the phase. */
  checksFailed: number
  /** Runs already nudged, re-queued or asked about (so each happens once per run). */
  nudged: Set<string>
  askedRuns: Set<string>
  notedRuns: Set<string>
  retriesToday: number
  moves: number
  /** An open or waiting question about this phase. */
  asking: boolean
  /** The counts when a person last answered "stuck" for this phase: ask again only when it got worse. */
  baseline: { attempts: number; checks: number } | null
  /** Another runner could take its work now. */
  otherRunner: boolean
}

export type ItemActFacts = {
  mode: 'propose' | 'auto-assign'
  /** Questions open or waiting on the item. */
  openAsks: number
}

export type Intent =
  | { action: 'nudge' | 'retry' | 'move'; phaseId: string; run: RunNow }
  | { action: 'ask'; phaseId: string; reason: CoordinatorAskReason; run: RunNow | null; hold: boolean }
  | { action: 'skip'; phaseId: string; why: 'no_runner' | 'question_limit'; run: RunNow | null }

/** Ask about a phase whose work keeps failing, unless a person already answered at the same counts. */
function stuck(p: PhaseActFacts): CoordinatorAskReason | null {
  const L = COORDINATOR_LIMITS
  const b = p.baseline
  if (p.attempts >= L.stuckAttempts && p.attempts > (b?.attempts ?? 0)) return 'repeated_rework'
  if (p.checksFailed >= L.sameFailure && p.checksFailed > (b?.checks ?? 0)) return 'checks_failing'
  return null
}

export function decide(item: ItemActFacts, phases: PhaseActFacts[]): Intent[] {
  const L = COORDINATOR_LIMITS
  const T = COORDINATOR_THRESHOLDS
  const out: Intent[] = []
  let asks = item.openAsks
  const ask = (p: PhaseActFacts, reason: CoordinatorAskReason, run: RunNow | null, hold: boolean) => {
    if (asks >= L.openQuestionsPerItem) {
      if (!run || !p.notedRuns.has(run.runId)) out.push({ action: 'skip', phaseId: p.id, why: 'question_limit', run })
      return
    }
    asks++
    out.push({ action: 'ask', phaseId: p.id, reason, run, hold })
  }
  for (const p of phases) {
    if (p.state !== 'running' || p.held || p.manual || p.asking) continue
    const why = stuck(p)
    if (why) {
      ask(p, why, p.run, true)
      continue
    }
    const r = p.run
    if (!r) continue
    const gone = Math.max(r.offlineMinutes, r.heldMinutes) >= L.moveAfterMinutes
    if (gone) {
      if (p.askedRuns.has(r.runId)) continue
      if (p.moves >= L.movesPerPhase) ask(p, 'moves_used', r, true)
      else if (!p.otherRunner) {
        if (!p.notedRuns.has(r.runId)) out.push({ action: 'skip', phaseId: p.id, why: 'no_runner', run: r })
      } else if (ACTION_CLASS[item.mode].move === 'auto') out.push({ action: 'move', phaseId: p.id, run: r })
      else ask(p, 'runner_gone', r, false)
      continue
    }
    // In touch but no step: nudge its owner, then re-queue it (within the daily limit), then ask.
    if (r.offlineMinutes < T.runnerOfflineMinutes && r.heldMinutes === 0 && r.quietMinutes >= T.noProgressMinutes) {
      if (!p.nudged.has(r.runId)) out.push({ action: 'nudge', phaseId: p.id, run: r })
      else if (r.quietMinutes >= L.retryAfterMinutes) {
        if (p.retriesToday < L.retriesPerPhasePerDay) out.push({ action: 'retry', phaseId: p.id, run: r })
        else if (!p.askedRuns.has(r.runId)) ask(p, 'retries_used', r, true)
      }
    }
  }
  return out
}

/**
 * The choices a question offers, and the rules' recommendation by situation (used when the AI is not asked or fails).
 * A person taking the work over is the heavy choice: recommended only when the work is clearly beyond the AI (many
 * rounds of changes or failed checks), never by default.
 */
export function choicesFor(
  reason: CoordinatorAskReason,
  opts: { sendBack: boolean; split: boolean; attempts?: number; checks?: number; fixAgain?: boolean; improving?: boolean },
): { choices: CoordinatorChoice[]; recommended: CoordinatorChoice } {
  const L = COORDINATOR_LIMITS
  const tail = (xs: CoordinatorChoice[]) => [...xs, ...(opts.sendBack ? (['send_back'] as const) : [])]
  switch (reason) {
    case 'runner_gone':
      return { choices: ['move_now', 'wait'], recommended: 'move_now' }
    // Runner trouble, not the work: wait for the runner (or its owner) rather than take the work away.
    case 'moves_used':
      return { choices: tail(['wait', 'take_over']), recommended: 'wait' }
    // Re-queued twice today with no step: one more try is cheap.
    case 'retries_used':
      return { choices: tail(['retry', 'take_over']), recommended: 'retry' }
    case 'repeated_rework': {
      const choices = [...tail(['retry', 'take_over']), ...(opts.split ? (['split'] as const) : [])].slice(0, 4)
      // Round after round of changes: the design is the likely problem; very many rounds, a person.
      const recommended: CoordinatorChoice =
        (opts.attempts ?? 0) >= L.handOverAttempts ? 'take_over' : choices.includes('send_back') ? 'send_back' : choices.includes('split') ? 'split' : 'retry'
      return { choices, recommended }
    }
    case 'checks_failing': {
      const choices = [...tail(['retry', 'take_over']), ...(opts.split ? (['split'] as const) : [])].slice(0, 4)
      // The AI fixes failed checks on its next round; when they keep failing, a person.
      return { choices, recommended: (opts.checks ?? 0) >= L.handOverChecks ? 'take_over' : 'retry' }
    }
    // Phase C: the last review round still found problems. Fewer than the first round: one more fix round is likely
    // to finish it (allowed once); otherwise the person's review decides with the findings in front of them.
    case 'review_limit': {
      const choices: CoordinatorChoice[] = ['person_review', ...(opts.fixAgain ? (['fix_again'] as const) : []), ...(opts.split ? (['split'] as const) : []), 'take_over']
      return { choices: choices.slice(0, 4), recommended: opts.fixAgain && opts.improving ? 'fix_again' : 'person_review' }
    }
    // Phase D: a revised plan (the AI's), applied or kept by a planner.
    case 'replan':
      return { choices: ['apply_replan', 'keep_plan'], recommended: 'apply_replan' }
  }
}
