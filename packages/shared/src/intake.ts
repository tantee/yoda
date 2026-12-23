import { z } from 'zod'
import { IntakeRequestType, LocalizedText, Priority } from './work.js'
import { IntakeWorkflow } from './workflows.js'

const uuid = z.string().uuid()

/** At most this many questions per request: then the secretary summarises with what it has. */
export const MAX_INTAKE_QUESTIONS = 6

/** The answer that means "skip this / I don't know" (a button under every question). */
export const INTAKE_SKIP = { th: 'ข้าม / ไม่ทราบ', en: "Skip / I don't know" } as const
/** The two buttons under a summary. */
export const INTAKE_CONFIRM = { th: 'ยืนยันส่ง', en: 'Confirm and send' } as const
export const INTAKE_EDIT = { th: 'แก้ไข', en: 'Edit' } as const

/** One field of a summary: the person's words (quoted as given) or skipped. */
export const IntakeSummaryField = z.object({
  key: z.string(),
  label: LocalizedText,
  value: z.string(),
  skipped: z.boolean().default(false),
})
export type IntakeSummaryField = z.infer<typeof IntakeSummaryField>

/**
 * What the person confirms before anything is created, and what becomes the work item's description. Field
 * values are the person's own words; only `title` and `description` are the secretary's wording.
 */
export const IntakeSummary = z.object({
  title: z.string().min(1).max(200),
  type: IntakeRequestType,
  typeLabel: LocalizedText,
  templateKey: z.string(),
  projectId: uuid.nullable(),
  projectName: z.string().nullable(),
  description: z.string().max(4000),
  fields: z.array(IntakeSummaryField),
  urgency: Priority.nullable(),
  attachments: z.array(z.object({ id: uuid, fileName: z.string() })),
  /** Every required field has an answer (not skipped). */
  complete: z.boolean(),
  /** The secretary's own confidence that it understood the request. */
  confidence: z.enum(['high', 'low']),
  /** What the secretary says is still unclear. */
  missing: z.array(z.string()),
  /** The workflow the request will use, as the AI chose it (workflow library §7.1); null on older summaries. */
  workflow: IntakeWorkflow.nullable().default(null),
})
export type IntakeSummary = z.infer<typeof IntakeSummary>

/**
 * `waiting` (1.116.4): one of several requests in the same conversation, kept until its turn; at most one is
 * `collecting` (asked about now), any number may be `summarised` (each its own card to confirm).
 */
export const IntakeState = z.enum(['collecting', 'waiting', 'summarised', 'confirmed', 'cancelled'])
/** The states of a request the person has neither sent nor dropped. */
export const OPEN_INTAKE_STATES = ['collecting', 'waiting', 'summarised'] as const satisfies readonly z.infer<typeof IntakeState>[]
/** At most this many requests may be open in one conversation. */
export const MAX_OPEN_INTAKES = 6
export type IntakeState = z.infer<typeof IntakeState>

/** `GET /conversations/:id/intake`: the conversation's current (or last) intake, for the cards' buttons. */
export const IntakeView = z.object({
  id: uuid,
  state: IntakeState,
  version: z.number().int(),
  type: IntakeRequestType.nullable(),
  questionsAsked: z.number().int(),
  maxQuestions: z.number().int(),
  summary: IntakeSummary.nullable(),
  workItemId: uuid.nullable(),
  proposalId: uuid.nullable(),
})
export type IntakeView = z.infer<typeof IntakeView>

/** `POST /conversations/:id/intake/:intakeId/confirm` and `/edit`: the summary version the person saw. */
export const IntakeDecide = z.object({ version: z.number().int().min(1) })
export type IntakeDecide = z.infer<typeof IntakeDecide>

/** Card data of an intake question: the question's suggested answers (the skip button is always added). */
export const IntakeQuestionCard = z.object({
  type: z.literal('intake_question'),
  intakeId: uuid,
  /** Identifies the live question: an old question's buttons do not answer a newer one. */
  questionId: uuid.optional(),
  field: z.string(),
  choices: z.array(z.string().min(1).max(80)).max(6),
  /** The question itself, shown with its buttons (1.116.4; empty on older cards, whose message asks it). */
  question: z.string().max(500).default(''),
  /** Which request it is about, when several are open. */
  about: z.string().max(200).nullable().default(null),
})

/** Card data of a summary awaiting the person's confirm / edit. */
export const IntakeSummaryCard = z.object({
  type: z.literal('intake_summary'),
  intakeId: uuid,
  version: z.number().int(),
  summary: IntakeSummary,
})

/** A stored answer: `person` (their words), `choice` (a button), `inferred` (from files / earlier messages / a report), `skipped`. */
export const IntakeFieldValue = z.object({
  value: z.string(),
  by: z.enum(['person', 'choice', 'inferred', 'skipped']),
})
export type IntakeFieldValue = z.infer<typeof IntakeFieldValue>

/** The open question: its identity, field, the buttons offered, and the seq after which the answer comes. */
export type IntakeLastQuestion = { questionId?: string; field: string; choices: string[]; afterSeq: number; question?: string }

/** `work_items.intake`: the summary the requester confirmed and what the AI did with the intake step. */
export const WorkItemIntake = z.object({
  sessionId: uuid,
  text: z.string(),
  complete: z.boolean(),
  confidence: z.enum(['high', 'low']),
  missing: z.array(z.string()),
  confirmedBy: uuid,
  /** The AI completes the intake step (auto-assign, allowed, complete and confident, not high/urgent). */
  completeByAi: z.boolean(),
  /** Why the AI did not complete it (Thai, for the PM), when it could not. */
  heldReason: z.string().nullable(),
})
export type WorkItemIntake = z.infer<typeof WorkItemIntake>
