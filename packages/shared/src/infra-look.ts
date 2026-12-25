import { z } from 'zod'
import { HostPath, UnitName, secretLine } from './infra-ssh-ops.js'
import { BundleHost } from './infra-ssh.js'

/**
 * Looking sessions (1.127.0, docs/design/2026-12-25-ai-server-investigation.md): a person asks about one server and
 * confirms once; an AI run of its own reads the server step by step and explains the cause with evidence. It reads through
 * fixed readers, and, where core and the runner both allow it, through commands it writes that run in a sandbox.
 */

/** The runner version that takes looking sessions and the `disk` fact set. */
export const INFRA_LOOK_RUNNER_VERSION = '1.127.0'
export const LOOK_MAX_ITEMS = 30
export const LOOK_SESSION_MINUTES = 20
/** How long the start card's terms stand: what the person saw is what they agree to. */
export const LOOK_TERMS_MINUTES = 10
/** Nobody took the session in this time, or the runner fell silent: it ends. */
export const LOOK_SILENT_SECONDS = 150
/** What one item gives at most, cut on the server. */
export const LOOK_OUTPUT_MAX = 64 * 1024
/** Sessions at once on one runner, beside its other SSH work. */
export const LOOK_PARALLEL = 3
/** Outputs are deleted after this many days; what was run stays in the log. */
export const LOOK_OUTPUT_DAYS = 30
export const LOOK_COMMAND_MAX = 4000

const uuid = z.string().uuid()

/** `off`; Yoda's own readers only; or also commands the AI writes. Core and the runner each have one, and the lower counts. */
export const LookMode = z.enum(['off', 'readers', 'commands'])
export type LookMode = z.infer<typeof LookMode>
export const lowerLookMode = (a: LookMode, b: LookMode): LookMode => LookMode.options[Math.min(LookMode.options.indexOf(a), LookMode.options.indexOf(b))]!

/** What the person ticks on the start card, both off by default. */
export const LookScope = z
  .object({
    /** Container logs, and the journal of every service but a short list of the system's own. */
    appLogs: z.boolean().default(false),
    /** Folder and file names outside the system's own folders: apps, homes, data disks, volumes (totals only without it). */
    names: z.boolean().default(false),
  })
  .strict()
export type LookScope = z.infer<typeof LookScope>

const Path = z.union([z.literal('/'), HostPath]).refine((p) => !/^\/(proc|sys|dev)(\/|$)/.test(p), 'not under /proc, /sys or /dev')
const Container = z.string().regex(/^[0-9a-f]{12,64}$/, 'a container id from the containers list')
const Lines = z.number().int().min(1).max(200).default(50)

/** What the AI may ask a reader for. `strict`: an argument nobody defined is refused, not ignored. */
export const LookReader = z.discriminatedUnion('reader', [
  z.object({ reader: z.literal('disks') }).strict(),
  z.object({ reader: z.literal('folders'), path: Path, depth: z.number().int().min(1).max(4).default(2) }).strict(),
  z.object({ reader: z.literal('files'), path: Path }).strict(),
  z.object({ reader: z.literal('docker'), what: z.enum(['containers', 'images', 'sizes']) }).strict(),
  z.object({ reader: z.literal('container'), id: Container }).strict(),
  z.object({ reader: z.literal('container_log'), id: Container, lines: Lines }).strict(),
  z.object({ reader: z.literal('services') }).strict(),
  z.object({ reader: z.literal('service'), unit: UnitName, lines: Lines }).strict(),
  z.object({ reader: z.literal('processes'), sort: z.enum(['cpu', 'memory']).default('cpu') }).strict(),
])
export type LookReader = z.infer<typeof LookReader>
export const LookCommand = z.object({ command: z.string().min(1).max(LOOK_COMMAND_MAX) }).strict()

/** One reader and its arguments as people read it (the log of the session). */
export function lookText(r: LookReader): string {
  const { reader, ...args } = r
  return [reader, ...Object.values(args).map(String)].join(' ')
}

// --- what must not go out ------------------------------------------------------------------------------------------

/** Control, zero-width and direction characters that could hide or reorder text; tabs and line ends stay. */
// eslint-disable-next-line no-control-regex
const UNSEEN = /\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g
export const HIDDEN_LINE = '[line hidden]'
/** A line that ends with the name of a secret: its value may be on the next line. */
const NAMES_SECRET = /(pass(word|wd|phrase)?|pwd|secret|token|credentials?|(api|private|access)?[ _-]?key)["']?\s*(is|=|:)?\s*[|>]?-?$/i

/**
 * The second layer (the first: what must not go out is not readable). Whole key blocks, lines that name or look like a
 * secret, and the line after a bare name. Characters that hide text go first, so they cannot split a word. A cut output
 * loses its last, partial line: half a secret would not be recognised.
 */
export function maskLook(text: string, cut = false): { text: string; hidden: number } {
  let hidden = 0
  let clean = text.replace(UNSEEN, '')
  if (cut) clean = clean.slice(0, Math.max(0, clean.lastIndexOf('\n')))
  clean = clean.replace(/[^\n]*-----BEGIN [A-Z0-9 ]*-----[\s\S]*?(-----END [A-Z0-9 ]*-----[^\n]*|$)/g, () => {
    hidden++
    return HIDDEN_LINE
  })
  let next = false
  const out = clean.split('\n').map((line) => {
    if (line === HIDDEN_LINE) return line
    const after = next && line.trim() !== ''
    if (line.trim() !== '') next = NAMES_SECRET.test(line.trim())
    if (after || secretLine(line)) {
      hidden++
      return HIDDEN_LINE
    }
    return line
  })
  return { text: out.join('\n'), hidden }
}

/** A Thai national ID: 13 digits (also written 1-2345-67890-12-3) whose last one checks the others. */
function thaiId(digits: string, now: number): boolean {
  if (!/^[1-8]\d{12}$/.test(digits)) return false
  const sum = [...digits.slice(0, 12)].reduce((a, d, i) => a + Number(d) * (13 - i), 0)
  if ((11 - (sum % 11)) % 10 !== Number(digits[12])) return false
  // Logs are full of times in milliseconds, which are 13 digits too: one within a month of now is a time.
  return Math.abs(Number(digits) - now) > 31 * 86_400_000
}

/** A patient number's form as an admin writes it: `#` is a digit, everything else itself (`HN######`). */
export const PatientNumberForm = z
  .string()
  .trim()
  .max(40)
  .refine((v) => v === '' || ((v.match(/#/g)?.length ?? 0) >= 4 && /^[#A-Za-z0-9ก-๙ /:._-]+$/.test(v)), 'at least four # (digits), with letters, digits and - / : . _ only')

/** A form without a letter (`#######`): any number of that length on a server looks like it. */
export const digitsOnlyForm = (form: string): boolean => form.includes('#') && !/[A-Za-zก-ฮ]/.test(form)

const formPattern = (form: string, flags: string) => new RegExp(`(?<![A-Za-z0-9])${form.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&').replace(/#/g, '\\d')}(?!\\d)`, flags)
/** 13 digits in a row, or as printed on the card (1-2345-67890-12-3, one kind of separator): not columns that stand side by side. */
const THAI_ID = /(?<!\d)(?:\d{13}|\d([ -])\d{4}\1\d{5}\1\d{2}\1\d)(?!\d)/g

/** Whether a text holds a Thai ID number or a patient number: then none of it goes to the AI, and the session ends. */
export function personalData(text: string, form = '', now = Date.now()): 'thai_id' | 'patient_number' | null {
  for (const m of text.matchAll(THAI_ID)) if (thaiId(m[0].replace(/\D/g, ''), now)) return 'thai_id'
  return form && formPattern(form, 'i').test(text) ? 'patient_number' : null
}

/** `[pattern of a whole line, what of it is not a number of Yoda's own]`, by the reader's text (`lookText`). */
const NUMBER_COLUMNS: [RegExp, [RegExp, string][]][] = [
  [/^disks$/, [[/^Filesystem\s+Type\s+\d+-blocks\s.*$/, ''], [/^(\S.*?)\s+(?:\d+|-)\s+(?:\d+|-)\s+(?:-?\d+|-)\s+(?:\d+%|-)\s+(\/.*)$/, '$1\t$2']]],
  [/^folders /, [[/^\d+\t(?=[/[])/, ''], [/^\(\d+ (?:smaller ones not listed|folders of apps, homes and data disks counted in their parents, names not shown)\)$/, '']]],
  [/^files /, [[/^\d+\t\d{4}-\d\d-\d\d\t/, ''], [/^\(\d+ (?:more not listed|files, \d+ MB of apps, homes and data disks, names not shown)\)$/, '']]],
  [/^docker sizes$/, [[/^(Images|Containers|Local Volumes|Build Cache)(?:\s+\d+){2}(?:\s+[\d.]+[kMGTP]?B){2}(?:\s+\(\d+%\))?\s*$/, '$1']]],
  [/^processes /, [[/^\s*\d+\s+(\S+)\s+[\d.]+\s+[\d.]+\s+\d+\s+[\d:-]+\s+(.*)$/, '$1\t$2']]],
]
/** Docker's own IDs, which are also folder names: 64 digits and letters a to f. */
const DOCKER_ID = /(?<![A-Za-z0-9])[0-9a-f]{64}(?![A-Za-z0-9])/g

/**
 * The same for one step's output. `reader`: what `lookText` says of a reader, null for a command the AI wrote. A digits-only form is not
 * held against the number columns of Yoda's own readers (sizes, inodes, process ids), or every look would end there. It is against
 * everything else: names, paths, logs, a line that is not as the reader prints it. The Thai ID is looked for in the whole text always.
 */
export function personalInOutput(output: string, form: string, reader: string | null, now = Date.now()): 'thai_id' | 'patient_number' | null {
  const columns = reader !== null && digitsOnlyForm(form) ? NUMBER_COLUMNS.find(([r]) => r.test(reader))?.[1] : undefined
  if (!columns) return personalData(output, form, now)
  const rest = output.split('\n').map((line) => {
    const c = columns.find(([re]) => re.test(line))
    return (c ? line.replace(c[0], c[1]) : line).replace(DOCKER_ID, 'id')
  })
  return personalData(output, '', now) ?? personalData(rest.join('\n'), form, now)
}

/**
 * What the AI wrote, before it is kept. With a digits-only form only the number itself goes: an answer that quotes an inode count
 * would be lost as a whole otherwise. In every other case the whole text does.
 */
export function hidePersonal(text: string, form: string): string {
  const found = personalData(text, form)
  if (!found) return text
  return found === 'patient_number' && digitsOnlyForm(form) ? text.replace(formPattern(form, 'gi'), '[hidden]') : '[hidden]'
}

// --- what the runner and core say to each other ----------------------------------------------------------------------

/** What the runner found when it tried the sandbox: `ok`, or why no AI-written command may run there. */
export const LookSandbox = z.object({
  state: z.enum(['ok', 'off', 'failed', 'old_systemd']),
  version: z.string().max(20),
  systemd: z.number().int().nullable(),
  failed: z.array(z.string().max(40)).max(40),
  /** How many files of /etc its copy holds, and how many were left out. */
  copied: z.number().int().nullable(),
  leftOut: z.number().int().nullable(),
})
export type LookSandbox = z.infer<typeof LookSandbox>

export const LookClaimInput = z.object({ mode: LookMode })
export const LookSessionJob = z.object({ sessionId: uuid, host: BundleHost, expiresAt: z.string(), scope: LookScope, commands: z.boolean(), patientNumber: z.string().max(40) })
export type LookSessionJob = z.infer<typeof LookSessionJob>
export const LookItemJob = z.object({ id: uuid, seq: z.number().int().min(1).max(LOOK_MAX_ITEMS), kind: z.enum(['reader', 'command']), args: z.record(z.string(), z.unknown()) })
export type LookItemJob = z.infer<typeof LookItemJob>
/** `busy`: an item is running; only asks whether the session still stands. */
export const LookNextInput = z.object({ sessionId: uuid, busy: z.boolean() })
export const LookNext = z.object({ active: z.boolean(), item: LookItemJob.nullable() })
export type LookNext = z.infer<typeof LookNext>

export const LookItemStatus = z.enum(['queued', 'running', 'done', 'failed', 'timed_out', 'refused', 'busy', 'withheld', 'cancelled'])
export type LookItemStatus = z.infer<typeof LookItemStatus>
export const LookEndReason = z.enum([
  'done', 'stopped', 'time_limit', 'no_runner', 'runner_lost', 'runner_stopped', 'runner_refused', 'host_failed', 'host_key_changed', 'no_root', 'no_systemd',
  'check_failed', 'log_failed', 'personal_data', 'access_changed', 'turned_off', 'ai_failed',
])
export type LookEndReason = z.infer<typeof LookEndReason>
export const LookReport = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), sessionId: uuid, sandbox: LookSandbox }),
  z.object({
    type: z.literal('item'),
    sessionId: uuid,
    itemId: uuid,
    status: z.enum(['done', 'failed', 'timed_out', 'refused', 'busy', 'withheld']),
    exitCode: z.number().int().nullable(),
    output: z.string().max(LOOK_OUTPUT_MAX * 2),
    cut: z.boolean(),
    hiddenLines: z.number().int().min(0),
    /** SHA-256 of the exact bytes that ran. */
    sha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    /** The unit is gone from the server (false: it could not be confirmed). */
    stopped: z.boolean(),
  }),
  z.object({
    type: z.literal('ended'),
    sessionId: uuid,
    reason: z.enum(['runner_stopped', 'runner_refused', 'host_failed', 'host_key_changed', 'no_root', 'no_systemd', 'check_failed', 'log_failed']),
    detail: z.string().max(200).nullable(),
    seenFingerprint: z.string().max(100).nullable(),
  }),
])
export type LookReport = z.infer<typeof LookReport>

// --- what people send and see -----------------------------------------------------------------------------------------

/** Why a session cannot be started now. */
export const LookProblem = z.enum([
  'off', 'not_allowed', 'needs_ops', 'no_ai', 'patient_data', 'patient_data_linked', 'patient_not_answered', 'patient_signs', 'names_hidden', 'not_ready', 'no_root', 'no_runner', 'runner_too_old', 'runner_off',
  'busy_server', 'busy_person', 'no_model',
])
export type LookProblem = z.infer<typeof LookProblem>

/** The start card: everything the click covers. `terms` binds the click to exactly this, for this person, for 10 minutes. */
export const LookOffer = z.object({
  assetId: uuid,
  assetName: z.string(),
  problems: z.array(LookProblem),
  patient: z.object({ answer: z.enum(['yes', 'no', 'not_answered']), /** "yes" only through what is linked to it. */ linked: z.boolean(), byName: z.string().nullable(), at: z.string().nullable(), signs: z.array(z.string()), /** Its services or its containers were never read, so signs may be missing. */ factsMissing: z.boolean(), canAnswer: z.boolean() }),
  commands: z.boolean(),
  provider: z.string().nullable(),
  maxItems: z.number().int(),
  minutes: z.number().int(),
  outputDays: z.number().int(),
  terms: z.string(),
})
export type LookOffer = z.infer<typeof LookOffer>
export const LookStartInput = z
  .object({ assetId: uuid, offerId: uuid, question: z.string().trim().min(3).max(1000), scope: LookScope, terms: z.string().regex(/^[0-9a-f]{64}$/) })
  .strict()
export type LookStartInput = z.infer<typeof LookStartInput>
export const PatientAnswerInput = z.object({ holds: z.boolean(), signs: z.array(z.string().max(200)).max(50) }).strict()

export const LookFinding = z.object({
  cause: z.string().max(4000),
  /** Each point rests on one step of the session, by its number. */
  evidence: z.array(z.object({ step: z.number().int().min(1).max(LOOK_MAX_ITEMS), shows: z.string().max(1000) })).max(20),
  notSeen: z.string().max(2000),
  next: z.string().max(2000),
})
export type LookFinding = z.infer<typeof LookFinding>
export const LookItemView = z.object({
  id: uuid,
  seq: z.number().int(),
  kind: z.enum(['reader', 'command']),
  text: z.string(),
  why: z.string(),
  status: LookItemStatus,
  exitCode: z.number().int().nullable(),
  output: z.string().nullable(),
  cut: z.boolean(),
  hiddenLines: z.number().int(),
  /** Why there is no output any more: its time passed, or a person deleted it. */
  outputGone: z.enum(['expired', 'deleted']).nullable(),
  stopped: z.boolean().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
})
export type LookItemView = z.infer<typeof LookItemView>
/** Why no plan can be asked for from this look now: the reasons of a look, and its own. */
export const LookProposeProblem = z.enum([...LookProblem.options, 'propose_off', 'not_done', 'too_late', 'outputs_gone', 'busy_plan', 'running', 'runner_too_old_plan', 'no_change_window'])
export type LookProposeProblem = z.infer<typeof LookProposeProblem>
export const LookProposeInput = z.object({ wish: z.string().trim().max(1000).default('') }).strict()
export type LookProposeInput = z.input<typeof LookProposeInput>
export const LookProposalView = z.object({
  id: uuid,
  status: z.enum(['running', 'planned', 'none', 'failed']),
  /** `none`: the AI's words; `failed`: a fixed word. */
  reason: z.string().nullable(),
  wish: z.string(),
  askedByName: z.string().nullable(),
  planId: uuid.nullable(),
  createdAt: z.string(),
})
export type LookProposalView = z.infer<typeof LookProposalView>
/** A folder that was moved aside and waits on the server (the server page). */
export const SetAsideRow = z.object({ id: uuid, path: z.string(), at: z.string(), entries: z.number().int(), bytes: z.number().int(), movedAt: z.string(), planId: uuid, /** False: a removal broke off, so it may be incomplete, gone, or never moved. */ whole: z.boolean(), /** The open plan that puts it back or deletes it. */ openPlanId: uuid.nullable(), canAct: z.boolean() })
export type SetAsideRow = z.infer<typeof SetAsideRow>
export const LookSessionView = z.object({
  id: uuid,
  assetId: uuid,
  assetName: z.string(),
  question: z.string(),
  scope: LookScope,
  status: z.enum(['waiting', 'active', 'ended']),
  endReason: LookEndReason.nullable(),
  endDetail: z.string().nullable(),
  startedByName: z.string().nullable(),
  runnerName: z.string().nullable(),
  model: z.string().nullable(),
  sentChars: z.number().int(),
  commands: z.boolean(),
  sandbox: LookSandbox.nullable(),
  finding: LookFinding.nullable(),
  items: z.array(LookItemView),
  maxItems: z.number().int(),
  canStop: z.boolean(),
  canDelete: z.boolean(),
  /** 1.128.0: the latest time a person asked for a plan, and why nobody may ask now (null: `me` may). */
  proposal: LookProposalView.nullable(),
  proposeProblem: LookProposeProblem.nullable(),
  startedAt: z.string(),
  expiresAt: z.string(),
  endedAt: z.string().nullable(),
})
export type LookSessionView = z.infer<typeof LookSessionView>
export const LookSessionRow = z.object({ id: uuid, question: z.string(), status: z.enum(['waiting', 'active', 'ended']), endReason: LookEndReason.nullable(), startedByName: z.string().nullable(), startedAt: z.string() })
export type LookSessionRow = z.infer<typeof LookSessionRow>
/** `propose` (1.128.0): the AI may write a plan after a look. Its own switch; it does nothing while looking is off. */
export const LookSettings = z.object({ mode: LookMode, patientNumber: PatientNumberForm, propose: z.boolean() }).strict()
export type LookSettings = z.infer<typeof LookSettings>
/** `noPatientNumber`: with an empty form an admin says outright that there is none, or a look cannot be turned on. */
export const LookSettingsInput = LookSettings.extend({ /** Left out (a page from before 1.128.0): as it is. */ propose: z.boolean().optional(), noPatientNumber: z.boolean().default(false) }).strict()
export type LookSettingsInput = z.input<typeof LookSettingsInput>
