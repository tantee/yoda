import { AwayCreate, FREE_TIME_MAX_DAYS, FREE_TIME_MAX_PEOPLE, MEETING_MAX_ATTENDEES, MEETING_MINUTES_DEFAULT, type ActionCard, type Me, type MeetingDraft } from '@yoda/shared'
import { tool, type ToolSet } from 'ai'
import { and, asc, eq, ilike, inArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { HttpError } from '../auth/plugin.js'
import type { Db } from '../db/client.js'
import { agendas, discussions, meetingAttendees, people, personalEntries, projectMembers, projects } from '../db/schema.js'
import { isUndecided } from '../discussions/service.js'
import { requireDiscussionVisible } from '../discussions/queries.js'
import { ToolRefusal, type PendingAction } from '../secretary/tools.js'
import { addDays, daysBetween, noAiAgendas, today } from '../timesheet/service.js'
import { agendaProjects } from '../timesheet/tools.js'
import { canSeeProject } from '../work/queries.js'
import { findFreeTime } from './availability.js'
import { calendarEvents } from './calendar.js'
import { addAway } from './planning.js'
import { meetingConflicts, meetingTimes, staffAmong, whenText } from './service.js'

const uuid = z.string().uuid()
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)

/** Most days `my_calendar` reads at once. */
const MY_CALENDAR_MAX_DAYS = 31
const WITHHELD = { th: 'ประชุม (ไม่ส่งให้ AI)', en: 'Meeting (not sent to AI)' }

/** propose_meeting's input. */
const ProposeInput = z.object({
    title: z.string().trim().min(1).max(200),
    date: isoDate,
    start: hhmm,
    end: hhmm.optional().describe('default start + 60 minutes'),
    attendeeIds: z.array(uuid).max(MEETING_MAX_ATTENDEES),
    optionalIds: z.array(uuid).max(MEETING_MAX_ATTENDEES).optional(),
    projectId: uuid.optional(),
    location: z.string().trim().max(200).optional(),
    onlineUrl: z.string().trim().max(1000).optional(),
    description: z.string().trim().max(2000).optional(),
    topicIds: z.array(uuid).max(10).optional(),
  })

const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`

/** A Bangkok wall-clock date and time as an instant. */
export const bangkokInstant = (date: string, time: string): Date => new Date(`${date}T${time}:00+07:00`)

function explain(err: unknown): never {
  if (err instanceof ToolRefusal) throw err
  if (err instanceof HttpError) {
    switch (err.body.reason) {
      case 'time_range':
        throw new ToolRefusal('The end must be after the start, and a meeting is at most 12 hours.')
      case 'not_invited':
        throw new ToolRefusal('The person is not invited to that meeting, so there is nothing to answer.')
      case 'cancelled':
        throw new ToolRefusal('That meeting is cancelled.')
      case 'range_too_long':
        throw new ToolRefusal('That range is too long.')
    }
    if (err.statusCode === 404 || err.statusCode === 403) throw new ToolRefusal('Not found, or you do not have access to it.')
  }
  console.warn(`meeting tool failed: ${err instanceof Error ? err.message.split('\n')[0] : 'error'}`)
  throw new ToolRefusal('Something went wrong while doing that.')
}

const guard =
  <I, O>(fn: (input: I) => Promise<O>) =>
  async (input: I): Promise<O> => {
    try {
      return await fn(input)
    } catch (err) {
      explain(err)
    }
  }

/** The refusal for a meeting, person or project outside a project bot's project. */
const OTHER_PROJECT = "This conversation is about one project only: other projects' meetings and people outside the project are not used here. The person can use the calendar page or the main Yoda chat."

/**
 * The secretary's meeting tools (§4.10, §6): staff, the person's own conversation only. `propose_meeting` only
 * prepares a card: the meeting is booked and invites go out when the person taps นัดเลย. Nothing of a project marked
 * "do not send to AI" is read or offered (its meetings show without a title).
 * `projectId` (a project bot's conversation, PR #152 review): hard-scoped to that project in code: only its meetings,
 * deadlines and members are read or used, a meeting is always the project's, and set_away (personal) is left out.
 */
export async function meetingTools(db: Db, me: Me, pending: PendingAction[], ctx: { thai: boolean; projectId?: string | null }): Promise<ToolSet> {
  if (!me.isStaff) return {}
  const only = ctx.projectId ?? null
  /** Scoped: refuses any id that is not a member of the project. */
  async function requireMembers(ids: string[]): Promise<void> {
    if (!only || !ids.length) return
    const rows = await db.select({ id: projectMembers.personId }).from(projectMembers).where(and(eq(projectMembers.projectId, only), inArray(projectMembers.personId, [...new Set(ids)])))
    if (rows.length !== new Set(ids).size) throw new ToolRefusal(OTHER_PROJECT)
  }
  let proposed = false
  /** Invitations answered on this reply (one card each, at most 3). */
  const answered = new Set<string>()
  let awaySaved = 0
  const noAi = new Set((await db.select({ id: projects.id }).from(projects).where(eq(projects.noAi, true))).map((r) => r.id))

  /** The card for propose_meeting (checked: time, project, people, topics; conflicts listed). */
  async function prepare(input: z.infer<typeof ProposeInput>) {
    const startAt = bangkokInstant(input.date, input.start)
    const { start, end } = meetingTimes(startAt, input.end ? bangkokInstant(input.date, input.end) : new Date(startAt.getTime() + MEETING_MINUTES_DEFAULT * 60_000))
    if (start.getTime() < Date.now()) throw new ToolRefusal('That time has passed. Ask for a time from now on.')
    if (input.onlineUrl && !/^https:\/\/\S+$/i.test(input.onlineUrl)) throw new ToolRefusal('The online link must be an https address.')
    let projectName: string | null = null
    if (only) {
      if (input.projectId && input.projectId !== only) throw new ToolRefusal(OTHER_PROJECT)
      input = { ...input, projectId: only }
      await requireMembers([...input.attendeeIds, ...(input.optionalIds ?? [])])
    }
    if (input.projectId) {
      if (noAi.has(input.projectId)) throw new ToolRefusal('That project is marked "do not send to AI": the person can book it on the calendar page.')
      const [p] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, input.projectId))
      if (!p || !(await canSeeProject(db, me, input.projectId))) throw new ToolRefusal('Not found, or you do not have access to it.')
      projectName = p.name
    }
    const required = await staffAmong(db, input.attendeeIds)
    const optional = (await staffAmong(db, input.optionalIds ?? [])).filter((id) => !required.includes(id))
    const dropped = input.attendeeIds.length + (input.optionalIds?.length ?? 0) - required.length - optional.length
    const ids = [...required, ...optional]
    const names = ids.length ? new Map((await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, ids))).map((p) => [p.id, p.name])) : new Map<string, string>()
    const topics: MeetingDraft['topics'] = []
    for (const id of input.topicIds ?? []) {
      const [d] = await db.select().from(discussions).where(eq(discussions.id, id))
      if (only && d && d.projectId !== only) throw new ToolRefusal(OTHER_PROJECT)
      const ok = d && (!d.projectId || !noAi.has(d.projectId)) && (await requireDiscussionVisible(db, me, d).then(() => true, () => false)) && isUndecided(d.state)
      if (!ok) throw new ToolRefusal('One of the topics is not an open discussion the person can see.')
      topics.push({ id: d.id, question: d.question })
    }
    // Conflicts of everyone invited and the person (titles of meetings withheld from the AI never shown).
    const conflicts = await meetingConflicts(db, me, { personIds: [...new Set([me.id, ...ids])], meetingAt: start.toISOString(), endsAt: end.toISOString() })
    const withheld = await noAiAgendas(db, conflicts.map((c) => c.agendaId))
    // Scoped: another project's (or a department) meeting shows as busy, without its title.
    const meetingProject = only ? await agendaProjects(db, conflicts.map((c) => c.agendaId)) : null
    const titled = (agendaId: string | null) => !!agendaId && !withheld.has(agendaId) && (!meetingProject || meetingProject.get(agendaId) === only)
    const lines = conflicts.map((c) => `${c.name}: ${c.title && titled(c.agendaId) ? c.title : ctx.thai ? 'ไม่ว่าง' : 'busy'} ${whenText(new Date(c.meetingAt), new Date(c.endsAt))}`)
    const draft: MeetingDraft = {
      title: input.title,
      meetingAt: start.toISOString(),
      endsAt: end.toISOString(),
      projectId: input.projectId ?? null,
      projectName,
      location: input.location ?? '',
      onlineUrl: input.onlineUrl ?? null,
      description: input.description ?? '',
      attendees: ids.map((id) => ({ id, name: names.get(id) ?? '', optional: optional.includes(id) })),
      topics,
      conflicts: lines.slice(0, 20),
    }
    pending.push(async () => ({ type: 'meeting_proposal', draft, agendaId: null }))
    return {
      status: 'prepared',
      note: 'A meeting card is attached to your reply. Nothing is booked or sent until the person taps นัดเลย on it; say so in one short sentence and mention any conflicts.',
      when: whenText(start, end),
      conflicts: lines,
      ...(dropped > 0 ? { dropped: `${dropped} id(s) were not staff and were left out.` } : {}),
    }
  }

  const tools: ToolSet = {
    find_people: tool({
      description:
        "Find staff to invite: by name, nickname or username (query), or a project's members (projectId, optionally only its PMs). Returns ids for propose_meeting. When a name fits several people, ask which one with ask_meeting_choice.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(80).optional(),
        projectId: uuid.optional(),
        pmOnly: z.boolean().optional(),
      }),
      execute: guard(async ({ query, projectId, pmOnly }) => {
        if (only && projectId && projectId !== only) throw new ToolRefusal(OTHER_PROJECT)
        // Scoped: always among the project's members.
        if (only) projectId = only
        if (!query && !projectId) throw new ToolRefusal('Give a name or a projectId.')
        if (projectId) {
          if (noAi.has(projectId)) throw new ToolRefusal('That project is marked "do not send to AI".')
          if (!(await canSeeProject(db, me, projectId))) throw new ToolRefusal('Not found, or you do not have access to it.')
        }
        const staff = sql`(${people.isAdmin} or coalesce(${people.staffOverride}, ${people.lastSeenStaff}))`
        const rows = projectId
          ? await db
              .select({ id: people.id, name: people.displayName, username: people.username, roles: projectMembers.roles })
              .from(projectMembers)
              .innerJoin(people, eq(people.id, projectMembers.personId))
              .where(and(eq(projectMembers.projectId, projectId), staff, pmOnly ? sql`'PM' = any(${projectMembers.roles})` : undefined, query ? or(ilike(people.displayName, like(query)), ilike(people.username, like(query))) : undefined))
              .orderBy(asc(people.displayName))
              .limit(40)
          : await db
              .select({ id: people.id, name: people.displayName, username: people.username })
              .from(people)
              .where(and(staff, or(ilike(people.displayName, like(query!)), ilike(people.username, like(query!)))))
              .orderBy(asc(people.displayName))
              .limit(10)
        return { people: rows.map((r) => ({ id: r.id, name: r.name, username: r.username, ...('roles' in r ? { roles: r.roles } : {}) })) }
      }),
    }),

    ask_meeting_choice: tool({
      description:
        'Ask one question about a meeting or a calendar entry with 2 to 6 buttons (which person, which time, which meeting or entry). Each button sends its label as the person\'s next message. Write the question in your reply text. One question per reply.',
      inputSchema: z.object({ choices: z.array(z.string().trim().min(1).max(80)).min(2).max(6) }),
      execute: async ({ choices }) => {
        if (proposed) throw new ToolRefusal('Only one question or meeting card per reply.')
        proposed = true
        const card: ActionCard = { type: 'choice', purpose: 'meeting', choices: [...new Set(choices)] }
        pending.push(async () => card)
        return { status: 'prepared', note: 'The buttons are attached to your reply. Ask the question in one short sentence.' }
      },
    }),

    my_calendar: tool({
      description:
        "The person's own calendar for a range (Asia/Bangkok dates, up to 31 days): meetings they are in (with agendaId, time, their answer), their own personal entries (kind personal, with entryId and, when repeating, occurrence = that day's date), deadlines of their work items, release train departures and cutoffs of their projects, their topic actions due, the days they are away (kind away, end = last day) and public holidays. Use it for \"what do I have today / this week\" and to find an entry to change.",
      inputSchema: z.object({ from: isoDate.optional().describe('default today'), to: isoDate.optional().describe('default from + 6 days') }),
      execute: guard(async ({ from, to }) => {
        const start = from ?? today()
        const end = to ?? addDays(start, 6)
        if (end < start || daysBetween(start, end) + 1 > MY_CALENDAR_MAX_DAYS) throw new ToolRefusal('Use a range of 1 to 31 days.')
        // No staff and competency cycle dates: they go to the department's model, which HR AI may not allow (L1).
        const events = await calendarEvents(db, me, { from: start, to: end, scope: 'me' }, { hr: false })
        const withheld = await noAiAgendas(db, events.filter((e) => e.kind === 'meeting').map((e) => e.key.slice('meeting:'.length)))
        // นัดหมายส่วนตัว (1.71.0): the person's own entries, notes included (their own data, for their own question).
        const entryIds = [...new Set(events.flatMap((e) => (e.personal ? [e.personal.entryId] : [])))]
        const notes = entryIds.length ? new Map((await db.select({ id: personalEntries.id, notes: personalEntries.notes }).from(personalEntries).where(and(inArray(personalEntries.id, entryIds), eq(personalEntries.personId, me.id)))).map((r) => [r.id, r.notes])) : new Map<string, string>()
        return {
          today: today(),
          events: events
            .filter((e) => !(e.kind !== 'meeting' && e.projectId && noAi.has(e.projectId)))
            // Scoped: the project's meetings, deadlines and trains, the person's own away days and public holidays.
            .filter((e) => !only || e.projectId === only || e.kind === 'holiday' || e.kind === 'away')
            .map((e) => {
              const agendaId = e.kind === 'meeting' ? e.key.slice('meeting:'.length) : null
              const hidden = !!agendaId && withheld.has(agendaId)
              return {
                kind: e.kind,
                ...(agendaId ? { agendaId } : {}),
                title: hidden ? (ctx.thai ? WITHHELD.th : WITHHELD.en) : e.title,
                start: e.start,
                end: e.end,
                project: hidden ? null : e.projectName,
                ...(e.kind === 'meeting' ? { myResponse: e.response, state: e.state } : {}),
                ...(e.kind === 'away' && e.away ? { part: e.away.part, awayKind: e.away.kind } : {}),
                ...(e.personal
                  ? {
                      entryId: e.personal.entryId,
                      ...(e.personal.occurrence ? { occurrence: e.personal.occurrence, repeating: true } : {}),
                      ...(e.personal.location ? { location: e.personal.location } : {}),
                      ...(notes.get(e.personal.entryId) ? { notes: notes.get(e.personal.entryId)!.slice(0, 300) } : {}),
                      busy: e.personal.busy,
                    }
                  : {}),
              }
            }),
        }
      }),
    }),

    find_free_time: tool({
      description:
        'Find times when the person and the given staff are all free (Asia/Bangkok office hours, lunch and public holidays left out, away days counted), from Yoda\'s own calendar only. Required people must be free; a slot may miss optional people (named in `missing`). Range up to 14 days, default the next 7 days from today. Ids come from find_people.',
      inputSchema: z.object({
        personIds: z.array(uuid).max(FREE_TIME_MAX_PEOPLE),
        optionalIds: z.array(uuid).max(FREE_TIME_MAX_PEOPLE).optional(),
        minutes: z.number().int().min(15).max(480).describe('meeting length, default 60').optional(),
        from: isoDate.optional().describe('default today'),
        to: isoDate.optional().describe('default from + 6 days'),
      }),
      execute: guard(async ({ personIds, optionalIds, minutes, from, to }) => {
        const start = from ?? today()
        const end = to ?? addDays(start, 6)
        if (end < start || daysBetween(start, end) + 1 > FREE_TIME_MAX_DAYS) throw new ToolRefusal('Use a range of 1 to 14 days.')
        await requireMembers([...personIds, ...(optionalIds ?? [])])
        const slots = await findFreeTime(db, me, { personIds, optionalIds: optionalIds ?? [], minutes: minutes ?? MEETING_MINUTES_DEFAULT, from: start, to: end })
        return {
          note: 'Only Yoda\'s calendar is read; say so if the person relies on another calendar.',
          slots: slots.map((s) => ({ when: whenText(new Date(s.start), new Date(s.end)), start: s.start, end: s.end, ...(s.missing.length ? { missing: s.missing.map((m) => m.name) } : {}) })),
        }
      }),
    }),

    set_away: tool({
      description:
        "Record that the person themself will be away (ไม่อยู่): a planning marker that shows on calendars and is counted when finding free time, not a leave request. Dates are Asia/Bangkok; part is full, am (morning) or pm (afternoon, one day only); kind is leave, training, offsite or other. Saved at once: repeat what was saved in your reply. Never for anyone else.",
      inputSchema: z.object({
        startDate: isoDate,
        endDate: isoDate.optional().describe('default startDate'),
        part: z.enum(['full', 'am', 'pm']).optional(),
        kind: z.enum(['leave', 'training', 'offsite', 'other']).optional(),
        note: z.string().trim().max(300).optional(),
      }),
      execute: guard(async (input) => {
        if (awaySaved >= 3) throw new ToolRefusal('At most 3 away periods per reply: the person adds more on the calendar page.')
        const parsed = AwayCreate.safeParse({ startDate: input.startDate, endDate: input.endDate ?? input.startDate, part: input.part, kind: input.kind, note: input.note })
        if (!parsed.success) throw new ToolRefusal('Check the dates: the end is on or after the start, and a half day is a single day.')
        awaySaved++
        const saved = await addAway(db, me, parsed.data)
        return { status: 'saved', away: { startDate: saved.startDate, endDate: saved.endDate, part: saved.part, kind: saved.kind, note: saved.note }, note: 'Saved. It can be removed on the calendar page (ไม่อยู่).' }
      }),
    }),

    propose_meeting: tool({
      description:
        'Prepare a meeting for the person to book: a card with the title, time, people, place and topics, and any conflicts. Nothing is created or sent until the person taps นัดเลย on the card. Date and times are Asia/Bangkok; attendees are ids from find_people (staff only); topics are open discussion ids of the project. Never guess a time: ask when none was given.',
      inputSchema: ProposeInput,
      execute: async (input) => {
        if (proposed) throw new ToolRefusal('Only one question or meeting card per reply.')
        // Claimed before any await: tool calls of one step run concurrently, and only the first may prepare a card.
        proposed = true
        return prepare(input).catch((err) => {
          proposed = false
          return explain(err)
        })
      },
    }),

    respond_meeting: tool({
      description:
        "Prepare the person's own answer to a meeting they are invited to: accepted, tentative or declined, with an optional short comment (e.g. the reason). Use the agendaId from my_calendar, and only for a meeting the person asked about in their own message; when several meetings could be meant, ask which with ask_meeting_choice. Nothing is saved until the person confirms the card; the chair then hears when someone declines.",
      inputSchema: z.object({ agendaId: uuid, response: z.enum(['accepted', 'declined', 'tentative']), comment: z.string().trim().max(500).optional() }),
      execute: guard(async ({ agendaId, response, comment }) => {
        const [row] = await db
          .select({ id: agendas.id, title: agendas.title, state: agendas.state, meetingAt: agendas.meetingAt, endsAt: agendas.endsAt })
          .from(agendas)
          .innerJoin(meetingAttendees, and(eq(meetingAttendees.agendaId, agendas.id), eq(meetingAttendees.personId, me.id)))
          .where(eq(agendas.id, agendaId))
        if (!row) throw new ToolRefusal('The person is not invited to that meeting. Use an agendaId from my_calendar.')
        if (row.state === 'cancelled') throw new ToolRefusal('That meeting is cancelled.')
        if (only && (await agendaProjects(db, [agendaId])).get(agendaId) !== only) throw new ToolRefusal(OTHER_PROJECT)
        const hidden = (await noAiAgendas(db, [agendaId])).has(agendaId)
        if (hidden) throw new ToolRefusal('That meeting is withheld from the assistant: the person can answer on the meeting page.')
        if (answered.size >= 3) throw new ToolRefusal('At most 3 answers per reply: the person answers the others on the meeting pages.')
        if (answered.has(agendaId)) throw new ToolRefusal('An answer to that meeting is already on this reply.')
        answered.add(agendaId)
        pending.push(async () => ({
          type: 'meeting_response',
          agendaId,
          title: row.title,
          meetingAt: row.meetingAt.toISOString(),
          endsAt: row.endsAt.toISOString(),
          response,
          comment: comment ?? '',
          done: false,
        }))
        return {
          status: 'prepared',
          note: 'An answer card is attached to your reply. Nothing is saved until the person taps ยืนยัน on it; say so in one short sentence.',
          meeting: row.title,
          when: whenText(row.meetingAt, row.endsAt),
        }
      }),
    }),
  }
  // The person's own away days are personal, not the project's.
  if (only) delete tools.set_away
  return tools
}
