import type { Priority } from '@yoda/shared'

/**
 * The one state → look mapping (proposal §6.5). Every status, health and AI chip in the portal goes through
 * `statusStyle()` (usually via `StatusChip`), so colour, marker and wording stay consistent.
 * Tones are theme colours: `<tone>` for text, `<tone>-soft` for the background, `<tone>-dot` for the dot.
 */
export const STATUS_TONES = ['success', 'warning', 'error', 'info', 'neutral', 'ai'] as const
export type StatusTone = (typeof STATUS_TONES)[number]

export interface StatusStyle {
  tone: StatusTone
  /** An icon instead of the dot. */
  icon?: string
  /** A small spinner instead of the dot (still in progress). */
  spinner?: boolean
  /** i18n key of the chip label: `chip.<kind>.<value>`. */
  labelKey: string
}

type Look = Omit<StatusStyle, 'labelKey'>
const dot = (tone: StatusTone): Look => ({ tone })
const icon = (tone: StatusTone, name: string): Look => ({ tone, icon: name })
const spin = (tone: StatusTone): Look => ({ tone, spinner: true })

const LOOKS = {
  workItem: { active: dot('info'), done: dot('success'), cancelled: icon('neutral', 'mdi-close-circle-outline') },
  task: {
    proposed: dot('warning'),
    open: dot('neutral'),
    in_progress: dot('info'),
    submitted: dot('warning'),
    accepted: dot('success'),
    rejected: dot('error'),
  },
  taskType: {
    ai: icon('ai', 'mdi-creation-outline'),
    human: icon('neutral', 'mdi-account-outline'),
    review: icon('info', 'mdi-eye-check-outline'),
    approval: icon('info', 'mdi-check-decagram-outline'),
  },
  step: { done: dot('success'), current: dot('info'), pending: dot('neutral') },
  request: {
    submitted: dot('neutral'),
    in_progress: dot('info'),
    waiting_for_you: icon('warning', 'mdi-hand-wave-outline'),
    done: dot('success'),
    cancelled: dot('neutral'),
  },
  health: { on_track: dot('success'), at_risk: dot('warning'), blocked: dot('error') },
  aiStatus: { drafting: spin('ai'), failed: icon('error', 'mdi-alert-circle-outline') },
  aiDraft: { low: icon('warning', 'mdi-gauge-low'), normal: icon('ai', 'mdi-creation-outline') },
  waiting: { runner: icon('neutral', 'mdi-server-network-outline'), result: icon('warning', 'mdi-inbox-arrow-down-outline'), ai: icon('ai', 'mdi-creation-outline') },
  run: {
    running: spin('info'),
    succeeded: icon('success', 'mdi-check'),
    failed: icon('error', 'mdi-alert-circle-outline'),
    expired: icon('warning', 'mdi-timer-sand-complete'),
    parked: icon('warning', 'mdi-help-circle-outline'),
    released: icon('neutral', 'mdi-undo'),
  },
  agentTask: {
    proposed: icon('warning', 'mdi-hand-back-right-outline'),
    approval: icon('warning', 'mdi-shield-key-outline'),
    declined: icon('neutral', 'mdi-close'),
    queued: icon('neutral', 'mdi-tray-full'),
    running: spin('info'),
    submitted: icon('warning', 'mdi-file-eye-outline'),
    accepted: icon('success', 'mdi-check'),
    discarded: icon('neutral', 'mdi-close'),
    cancelled: icon('neutral', 'mdi-cancel'),
    failed: icon('error', 'mdi-alert-circle-outline'),
    expired: icon('warning', 'mdi-timer-sand-complete'),
  },
  runner: { active: dot('success'), paused: icon('warning', 'mdi-pause'), revoked: icon('neutral', 'mdi-cancel') },
  sync: { synced: dot('success'), failed: dot('error'), pending: dot('neutral') },
  pipeline: {
    success: icon('success', 'mdi-check'),
    failed: icon('error', 'mdi-alert-circle-outline'),
    running: spin('info'),
    pending: icon('neutral', 'mdi-clock-outline'),
    canceled: icon('neutral', 'mdi-cancel'),
    none: dot('neutral'),
  },
  // Development phases (1.53.0): a phase of a work item.
  phase: {
    planned: dot('neutral'),
    waiting: icon('neutral', 'mdi-clock-outline'),
    running: spin('info'),
    held: icon('warning', 'mdi-pause'),
    done: icon('success', 'mdi-check'),
    cancelled: icon('neutral', 'mdi-cancel'),
  },
  phasePlan: { planning: spin('ai'), proposed: dot('warning'), confirmed: dot('success'), single: dot('neutral') },
  mr: { opened: dot('info'), merged: icon('success', 'mdi-source-merge'), closed: dot('neutral') },
  discussion: {
    open: dot('info'),
    scheduled: icon('info', 'mdi-calendar-text-outline'),
    decided: dot('success'),
    withdrawn: dot('neutral'),
  },
  brief: { pending: spin('ai'), ready: dot('success'), failed: icon('warning', 'mdi-alert-outline') },
  proposal: { pending: dot('warning'), accepted: dot('success'), rejected: dot('error'), superseded: dot('neutral') },
  // Request triage (1.90.0): a request in the team's inbox, and as its requester reads it.
  inbox: {
    new: icon('info', 'mdi-inbox-outline'),
    triaging: icon('info', 'mdi-magnify'),
    needs_info: icon('warning', 'mdi-help-circle-outline'),
    ready: icon('success', 'mdi-check-circle-outline'),
    deferred: icon('neutral', 'mdi-clock-outline'),
    parked: icon('neutral', 'mdi-archive-outline'),
    merged: icon('neutral', 'mdi-call-merge'),
    split: icon('neutral', 'mdi-call-split'),
    converted: icon('success', 'mdi-arrow-right-bold-box-outline'),
    rejected: icon('error', 'mdi-close-circle-outline'),
    withdrawn: dot('neutral'),
  },
  myRequest: {
    received: dot('info'),
    considering: icon('info', 'mdi-magnify'),
    needs_info: icon('warning', 'mdi-hand-wave-outline'),
    deferred: icon('neutral', 'mdi-clock-outline'),
    parked: icon('neutral', 'mdi-archive-outline'),
    started: icon('success', 'mdi-check'),
    rejected: icon('error', 'mdi-close-circle-outline'),
    withdrawn: dot('neutral'),
  },
  // Work across projects (1.109.0): a wait on another project's delivery.
  xpDependency: { waiting: icon('warning', 'mdi-pause-circle-outline'), met: icon('success', 'mdi-check-circle-outline'), blocked: icon('error', 'mdi-alert-circle-outline'), dropped: dot('neutral') },
  knowledge: { draft: dot('neutral'), confirmed: dot('success') },
  // A project file on the Knowledge tab: what the AI's screening made of it.
  knowledgeFile: {
    waiting: icon('neutral', 'mdi-clock-outline'),
    summarized: icon('ai', 'mdi-creation-outline'),
    kept: icon('success', 'mdi-bookmark-check-outline'),
    skipped: dot('neutral'),
    raw: dot('neutral'),
  },
  project: { active: dot('info'), archived: dot('neutral') },
  yesNo: { yes: dot('success'), no: dot('neutral') },
  // A project application URL (Yoda Tester): production sites get stricter capture rules.
  appUrl: { production: icon('error', 'mdi-shield-alert-outline'), test: dot('info') },
  // A work item on its project's test environment (test environments phase 1).
  testEnv: {
    waiting: icon('neutral', 'mdi-clock-outline'),
    ready: icon('success', 'mdi-check'),
    untracked: dot('neutral'),
    unconfirmed: icon('warning', 'mdi-help-circle-outline'),
  },
  // A connected browser (Yoda Tester grant): idle after 7 days without use.
  grant: { active: dot('success'), idle: dot('warning'), revoked: icon('neutral', 'mdi-link-off') },
  // A defect's severity, as the tester stated it (the priority is derived once from it).
  severity: { blocker: icon('error', 'mdi-octagon'), critical: dot('error'), major: dot('warning'), minor: dot('info'), trivial: dot('neutral') },
  // The settings master key (installer proposal §3.5): anything but ok means stored secrets cannot be read.
  masterKey: {
    ok: icon('success', 'mdi-key-outline'),
    missing: icon('error', 'mdi-key-remove'),
    malformed: icon('error', 'mdi-alert-circle-outline'),
    mismatch: icon('error', 'mdi-key-alert-outline'),
  },
  // Infrastructure assets (infra assets §3.6, §10): drift, freshness, expiry and the AI markers.
  infra: {
    retired: icon('neutral', 'mdi-archive-outline'),
    drifted: icon('error', 'mdi-swap-horizontal'),
    missing: icon('error', 'mdi-help-circle-outline'),
    unmanaged: icon('warning', 'mdi-source-branch-remove'),
    due: icon('warning', 'mdi-clock-alert-outline'),
    certExpired: icon('error', 'mdi-certificate-outline'),
    certUrgent: icon('error', 'mdi-certificate-outline'),
    certSoon: icon('warning', 'mdi-certificate-outline'),
    patientData: icon('info', 'mdi-shield-account-outline'),
    noAi: icon('neutral', 'mdi-robot-off-outline'),
  },
  // The last run of an infrastructure source.
  infraSource: { ok: icon('success', 'mdi-check'), failed: icon('error', 'mdi-alert-circle-outline'), never: dot('neutral') },
  // An infra change (infra assets §6.1): plan, dry run, approval, apply, verify, rollback.
  infraChange: {
    planning: spin('ai'),
    dry_run: spin('info'),
    awaiting_approval: dot('warning'),
    approved: dot('info'),
    applying: spin('info'),
    verifying: spin('info'),
    done: icon('success', 'mdi-check'),
    failed: icon('error', 'mdi-alert-circle-outline'),
    rolled_back: icon('warning', 'mdi-undo-variant'),
    rejected: icon('neutral', 'mdi-close-circle-outline'),
    expired: dot('neutral'),
    cancelled: icon('neutral', 'mdi-close-circle-outline'),
    recorded: icon('neutral', 'mdi-alarm-light-outline'),
    merged_unapproved: icon('error', 'mdi-source-merge'),
  },
} as const satisfies Record<string, Record<string, Look>>

export type StatusKind = keyof typeof LOOKS
export type StatusValue<K extends StatusKind> = keyof (typeof LOOKS)[K] & string

export const STATUS_STYLES = Object.fromEntries(
  Object.entries(LOOKS).map(([kind, values]) => [
    kind,
    Object.fromEntries(Object.entries(values).map(([v, look]) => [v, { ...look, labelKey: `chip.${kind}.${v}` }])),
  ]),
) as { [K in StatusKind]: Record<StatusValue<K>, StatusStyle> }

/**
 * Who reads the chip. Requesters get the plain-language glossary (proposal §8.3; wording pending a nurse review):
 * task states from `chip.requesterTask.*` ("รอคุณตอบ", "ตอบแล้ว"); request states are requester wording already.
 */
export type StatusAudience = 'staff' | 'requester'
const REQUESTER_LABELS: Partial<Record<StatusKind, string>> = { task: 'chip.requesterTask' }

/** The look of one state; an unknown value (a newer core) shows neutral with its raw key. */
export function statusStyle(kind: StatusKind, value: string, audience: StatusAudience = 'staff'): StatusStyle {
  const style = (STATUS_STYLES[kind] as Record<string, StatusStyle>)[value] ?? { tone: 'neutral', labelKey: `chip.${kind}.${value}` }
  const requesterKey = audience === 'requester' ? REQUESTER_LABELS[kind] : undefined
  return requesterKey ? { ...style, labelKey: `${requesterKey}.${value}` } : style
}

/** Priority is not a chip: a glyph and a word in text colour, so mostly-normal lists stay quiet. */
export interface PriorityStyle {
  icon: string
  /** A theme colour, or undefined for secondary text. */
  color?: 'error' | 'warning'
  /** Extra classes for the word (weight, emphasis). */
  class: string
  labelKey: string
}

export const PRIORITY_STYLE: Record<Priority, PriorityStyle> = {
  urgent: { icon: 'mdi-chevron-double-up', color: 'error', class: 'font-weight-semibold', labelKey: 'priority.urgent' },
  high: { icon: 'mdi-chevron-up', color: 'warning', class: 'font-weight-medium', labelKey: 'priority.high' },
  normal: { icon: 'mdi-equal', class: 'text-medium-emphasis', labelKey: 'priority.normal' },
  low: { icon: 'mdi-chevron-down', class: 'text-placeholder', labelKey: 'priority.low' },
}

export function priorityStyle(p: Priority): PriorityStyle {
  return PRIORITY_STYLE[p] ?? PRIORITY_STYLE.normal
}
