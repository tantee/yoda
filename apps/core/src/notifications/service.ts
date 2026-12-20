import type { Notification, NotificationKind, ProposalKind } from '@yoda/shared'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { notifications, people, projectMembers, streams, workItemRequesters, workItems } from '../db/schema.js'
import type { WorkCtx } from '../work/context.js'
import { resolveChannels } from './prefs.js'

export type NotifyInput = {
  personId: string
  kind: NotificationKind
  title: string
  body: string
  link: string | null
  /** Notifications with the same key for the same person are created once. */
  dedupeKey: string | null
  /** A meeting invite, update or cancellation (1.68.0): the .ics the email channel attaches. */
  ics?: string | null
  /** 1.98.0: shown in Yoda only, never sent on an outside channel (a teammate removed, the owner changed). */
  inAppOnly?: boolean
}

/**
 * Stores a notification (once per person and dedupe key) and, only when it was newly stored, queues a live
 * event addressed to that person and, when any outside channel applies to them (`resolveChannels`), one
 * `notify-deliver` job. Both go out after the transaction commits (runWork).
 */
export async function notify(ctx: WorkCtx, input: NotifyInput): Promise<void> {
  const { inAppOnly, ...row } = input
  const rows = await ctx.tx
    .insert(notifications)
    .values(row)
    .onConflictDoNothing({
      target: [notifications.personId, notifications.dedupeKey],
      where: sql`${notifications.dedupeKey} is not null`,
    })
    .returning({ id: notifications.id })
  if (!rows.length) return
  ctx.emitted.push({
    type: 'notification.created',
    projectId: null,
    workItemId: null,
    taskId: null,
    conversationId: null,
    personId: input.personId,
  })
  if (!inAppOnly && ctx.channels.length && (await resolveChannels(ctx.tx, ctx.channels, input.personId, input.kind)).length) {
    ctx.jobs.push({ name: 'notify-deliver', id: rows[0]!.id })
  }
}

async function workItemTitle(ctx: WorkCtx, workItemId: string): Promise<string> {
  const [row] = await ctx.tx.select({ title: workItems.title }).from(workItems).where(eq(workItems.id, workItemId))
  return row?.title ?? ''
}

/**
 * A task now belongs to `personId`. Staff get `task_assigned`; the requester (REQUESTER task) gets a
 * `request_update` asking for their action. One notification per task and person, however often it is assigned.
 */
export async function notifyTaskAssigned(
  ctx: WorkCtx,
  t: { taskId: string; workItemId: string; role: string; personId: string; taskTitle: string; testUrl?: string | null },
): Promise<void> {
  const itemTitle = await workItemTitle(ctx, t.workItemId)
  if (t.role === 'REQUESTER') {
    await notify(ctx, {
      personId: t.personId,
      kind: 'request_update',
      title: `รอการดำเนินการจากคุณ: ${t.taskTitle}`,
      body: itemTitle,
      link: `/todo/${t.taskId}`,
      dedupeKey: `request:${t.workItemId}:task:${t.taskId}`,
    })
    return
  }
  await notify(ctx, {
    personId: t.personId,
    kind: 'task_assigned',
    title: `คุณได้รับมอบหมายงาน: ${t.taskTitle}`,
    // A tester's task after the "ready for test" gate names the test site to open.
    body: t.testUrl ? `${itemTitle}\nพร้อมทดสอบที่ระบบทดสอบ: ${t.testUrl}` : itemTitle,
    link: `/todo/${t.taskId}`,
    dedupeKey: `task:${t.taskId}`,
  })
}

/** The request's status changed (done / cancelled) for its requester. */
export async function notifyRequestEnded(
  ctx: WorkCtx,
  item: { id: string; title: string; requesterId: string | null },
  event: 'done' | 'cancelled',
): Promise<void> {
  // Request triage phase C (§12.3): the co-requesters hear it too (D9: only the requester accepted the delivery).
  const cos = await ctx.tx.select({ id: workItemRequesters.personId }).from(workItemRequesters).where(eq(workItemRequesters.workItemId, item.id))
  const to = [...new Set([item.requesterId, ...cos.map((c) => c.id)])].filter((p): p is string => !!p && p !== ctx.actorId)
  for (const personId of to) {
    await notify(ctx, {
      personId,
      kind: 'request_update',
      title: event === 'done' ? 'คำขอของคุณเสร็จสมบูรณ์แล้ว' : 'คำขอของคุณถูกยกเลิก',
      body: item.title,
      link: `/requests/${item.id}`,
      dedupeKey: `request:${item.id}:${event}`,
    })
  }
}

/**
 * The project's PMs; with `workItemId`, also the lead of the item's stream while a member (large projects D2: a lead
 * is told like a PM about its items).
 */
export async function projectPms(ctx: WorkCtx, projectId: string, workItemId?: string | null): Promise<string[]> {
  const rows = await ctx.tx
    .select({ id: projectMembers.personId })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), sql`'PM' = any(${projectMembers.roles})`))
  const ids = rows.map((r) => r.id)
  if (workItemId) {
    const [lead] = await ctx.tx
      .select({ id: streams.leadId })
      .from(workItems)
      .innerJoin(streams, eq(streams.id, workItems.streamId))
      .innerJoin(projectMembers, and(eq(projectMembers.projectId, workItems.projectId), eq(projectMembers.personId, streams.leadId)))
      .where(eq(workItems.id, workItemId))
    if (lead?.id && !ids.includes(lead.id)) ids.push(lead.id)
  }
  return ids
}

async function admins(ctx: WorkCtx): Promise<string[]> {
  const rows = await ctx.tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))
  return rows.map((r) => r.id)
}

/** PMs of any project: they may decide project-less proposals (as PM of the project they choose). */
async function anyProjectPms(ctx: WorkCtx): Promise<string[]> {
  const rows = await ctx.tx
    .selectDistinct({ id: projectMembers.personId })
    .from(projectMembers)
    .where(sql`'PM' = any(${projectMembers.roles})`)
  return rows.map((r) => r.id)
}

/** A requester asked for changes on their delivery: the project's PMs hear about it. */
export async function notifyChangesRequested(
  ctx: WorkCtx,
  t: { projectId: string; workItemId: string; taskId: string; comment: string },
): Promise<void> {
  const itemTitle = await workItemTitle(ctx, t.workItemId)
  for (const personId of await projectPms(ctx, t.projectId, t.workItemId)) {
    await notify(ctx, {
      personId,
      kind: 'request_update',
      title: `ผู้ขอขอให้แก้ไข: ${itemTitle}`,
      body: t.comment,
      link: `/work-items/${t.workItemId}`,
      dedupeKey: `request:${t.workItemId}:changes:${t.taskId}`,
    })
  }
}

/**
 * An `auto-assign` guard rail (G2 repeated rework, G6 daily cap) turned an automatic assignment into a
 * proposed one: the project's PMs confirm it. `reason` is the guard's plain-language (Thai) text.
 */
export async function notifyTaskProposed(
  ctx: WorkCtx,
  t: { projectId: string; workItemId: string; taskId: string; taskTitle: string; reason: string },
): Promise<void> {
  for (const personId of await projectPms(ctx, t.projectId, t.workItemId)) {
    await notify(ctx, {
      personId,
      kind: 'proposal_pending',
      title: `รอยืนยันการมอบหมายงาน: ${t.taskTitle}`,
      body: t.reason,
      link: `/work-items/${t.workItemId}`,
      dedupeKey: `task-proposed:${t.taskId}`,
    })
  }
}

/**
 * The AI completed a work item's intake step from the requester's confirmed chat summary: the project's PMs
 * (admins when it has none) are told, not asked. One notification per work item and person.
 */
export async function notifyIntakeByAi(ctx: WorkCtx, w: { projectId: string; workItemId: string; title: string }): Promise<void> {
  let recipients = await projectPms(ctx, w.projectId)
  if (!recipients.length) recipients = await admins(ctx)
  for (const personId of [...new Set(recipients)].sort()) {
    await notify(ctx, {
      personId,
      kind: 'secretary_message',
      title: `AI รับเรื่องแล้ว: ${w.title}`,
      body: 'ผู้ช่วย AI รับเรื่องจากสรุปที่ผู้ขอยืนยันในแชต งานไปขั้นตอนถัดไปตามกฎของโครงการ (ไม่ต้องตัดสินใจ)',
      link: `/work-items/${w.workItemId}`,
      dedupeKey: `intake-by-ai:${w.workItemId}`,
    })
  }
}

/**
 * A fast-track request (an incident, workflow library D12) started at once, without a PM's confirmation: the
 * project's PMs (admins when it has none) are told, so they can stop it or step in.
 */
export async function notifyFastTrack(ctx: WorkCtx, w: { projectId: string; workItemId: string; title: string }): Promise<void> {
  let recipients = await projectPms(ctx, w.projectId)
  if (!recipients.length) recipients = await admins(ctx)
  for (const personId of [...new Set(recipients)].sort()) {
    await notify(ctx, {
      personId,
      kind: 'secretary_message',
      title: `เหตุขัดข้อง เริ่มดำเนินการแล้ว: ${w.title}`,
      body: 'งานเหตุขัดข้องเริ่มทันทีโดยไม่รอ PM ยืนยัน หากไม่ใช่เหตุขัดข้อง ให้เปลี่ยนขั้นตอนของงานหรือยกเลิกงาน',
      link: `/work-items/${w.workItemId}`,
      dedupeKey: `fast-track:${w.workItemId}`,
    })
  }
}

/** A task past its service level (workflow library §5.4): the assignee is reminded and the PMs told, once each. */
export async function notifySlaBreach(
  ctx: WorkCtx,
  t: { projectId: string; workItemId: string; taskId: string; taskTitle: string; assigneeId: string | null; kind: 'respond' | 'complete' },
): Promise<void> {
  const what = t.kind === 'respond' ? 'ยังไม่เริ่มงานภายในเวลาที่กำหนด' : 'ยังไม่เสร็จภายในเวลาที่กำหนด'
  let pms = await projectPms(ctx, t.projectId, t.workItemId)
  if (!pms.length) pms = await admins(ctx)
  const recipients = new Set([...pms, ...(t.assigneeId ? [t.assigneeId] : [])])
  for (const personId of [...recipients].sort()) {
    await notify(ctx, {
      personId,
      kind: 'secretary_message',
      title: `เกินเวลาที่กำหนด: ${t.taskTitle}`,
      body: `งานย่อยนี้${what} (SLA)`,
      link: `/todo/${t.taskId}`,
      dedupeKey: `sla-${t.kind}:${t.taskId}`,
    })
  }
}

const PROPOSAL_TITLE: Record<ProposalKind, string> = {
  step_advance: 'รอยืนยันการไปขั้นตอนถัดไป',
  priority_change: 'รอยืนยันการเปลี่ยนความสำคัญ',
  create_work_item: 'รอยืนยันการสร้างงานใหม่',
  raise_discussion: 'รอยืนยันการยกประเด็นหารือ',
  record_decision: 'รอยืนยันการบันทึกมติจากบันทึกการประชุม',
  create_project: 'รอยืนยันการสร้างโครงการใหม่',
  switch_workflow: 'รอยืนยันการเปลี่ยนขั้นตอนของงาน',
  adapt_steps: 'รอยืนยันการปรับขั้นของงาน',
  xp_request: 'ร่างคำขอถึงโครงการอื่นรอส่ง',
  xp_question: 'ร่างคำถามถึงโครงการอื่นรอส่ง',
}

/**
 * Deciders of a new proposal: the project's PMs (admins when it has none); for project-less ones, every
 * admin and every PM of any project (each may decide it); a new project, admins only. One notification per
 * person and proposal.
 */
export async function notifyProposalPending(
  ctx: WorkCtx,
  p: {
    id: string
    projectId: string | null
    workItemId: string | null
    kind: ProposalKind
    summary: string
    /** Plain-language reason a guard rail asked the PM (empty otherwise). */
    reason?: string
    onBehalfOf: string | null
  },
): Promise<void> {
  // Step advances and priority changes carry no summary of their own: the work item title says what it is about.
  const itemTitle = p.workItemId ? await workItemTitle(ctx, p.workItemId) : ''
  const body = [itemTitle, p.summary, p.reason ? `เหตุผล: ${p.reason}` : ''].filter(Boolean).join(' - ')
  let recipients: string[]
  if (p.projectId) {
    recipients = await projectPms(ctx, p.projectId, p.workItemId)
    if (!recipients.length) recipients = await admins(ctx)
  } else if (p.kind === 'create_project') {
    // Only administrators create projects.
    recipients = await admins(ctx)
  } else {
    recipients = [...(await admins(ctx)), ...(await anyProjectPms(ctx))]
  }
  for (const personId of [...new Set(recipients)].sort()) {
    if (personId === p.onBehalfOf) continue
    await notify(ctx, {
      personId,
      kind: 'proposal_pending',
      title: PROPOSAL_TITLE[p.kind],
      body,
      link: '/todo',
      dedupeKey: `proposal:${p.id}`,
    })
  }
}

/** Of `ids`, the staff who may still see a discussion of `projectId` (null: a department discussion). */
export async function staffWhoSee(ctx: Pick<WorkCtx, 'tx'> | { tx: Db }, ids: string[], projectId: string | null): Promise<string[]> {
  if (!ids.length) return []
  const rows = await ctx.tx
    .select({ id: people.id })
    .from(people)
    .where(
      and(
        inArray(people.id, ids),
        sql`(${people.isAdmin} or coalesce(${people.staffOverride}, ${people.lastSeenStaff}))`,
        projectId
          ? sql`(${people.isAdmin} or exists (select 1 from ${projectMembers} where ${projectMembers.projectId} = ${projectId} and ${projectMembers.personId} = ${people.id}))`
          : undefined,
      ),
    )
  return rows.map((r) => r.id).sort()
}

type DiscussionRef = { id: string; projectId: string | null; question: string }

/**
 * A new discussion: its deciders hear about it, the project's PMs (admins when it has none); admins for a
 * department discussion. Not the raiser themself.
 */
export async function notifyDiscussionRaised(ctx: WorkCtx, d: DiscussionRef & { raisedBy: string }): Promise<void> {
  // The admin fallback applies when no PM other than the raiser is left (e.g. the sole PM raised it).
  const others = (ids: string[]) => [...new Set(ids)].filter((id) => id !== d.raisedBy)
  let ids = others(d.projectId ? await projectPms(ctx, d.projectId) : [])
  if (!ids.length) ids = others(await admins(ctx))
  for (const personId of await staffWhoSee(ctx, ids, d.projectId)) {
    await notify(ctx, {
      personId,
      kind: 'discussion',
      title: 'มีประเด็นหารือใหม่',
      body: d.question,
      link: `/discussions/${d.id}`,
      dedupeKey: `discussion:${d.id}:raised`,
    })
  }
}

/**
 * A discussion was decided or withdrawn: the raiser and everyone who responded hear about it (not whoever
 * decided / withdrew it). `text` is the decision or the withdrawal reason.
 */
export async function notifyDiscussionEnded(
  ctx: WorkCtx,
  event: 'decided' | 'withdrawn',
  d: DiscussionRef & { raisedBy: string; text: string; responders: string[] },
): Promise<void> {
  const ids = [...new Set([d.raisedBy, ...d.responders])].filter((id) => id !== ctx.actorId)
  for (const personId of await staffWhoSee(ctx, ids, d.projectId)) {
    await notify(ctx, {
      personId,
      kind: 'discussion',
      title: event === 'decided' ? `ได้ข้อสรุปแล้ว: ${d.question}` : `ประเด็นหารือถูกถอน: ${d.question}`,
      body: d.text,
      link: `/discussions/${d.id}`,
      dedupeKey: `discussion:${d.id}:${event}`,
    })
  }
}

/**
 * The brief changed and these voters' options are gone: each is told once per reset (not whoever changed
 * the brief). The dedupe key carries the reset time, so a later reset tells them again.
 */
export async function notifyVotesReset(ctx: WorkCtx, d: DiscussionRef, voters: string[]): Promise<void> {
  const ids = [...new Set(voters)].filter((id) => id !== ctx.actorId)
  if (!ids.length) return
  const [now] = await ctx.tx.execute<{ at: string }>(sql`select to_char(now() at time zone 'UTC', 'YYYYMMDDHH24MISSUS') as at`)
  for (const personId of await staffWhoSee(ctx, ids, d.projectId)) {
    await notify(ctx, {
      personId,
      kind: 'discussion',
      title: `ทางเลือกที่คุณโหวตถูกเปลี่ยน: ${d.question}`,
      body: 'ทางเลือกในบทสรุปถูกแก้ไขหรือนำออก คะแนนเสียงของคุณถูกล้าง กรุณาโหวตใหม่',
      link: `/discussions/${d.id}`,
      dedupeKey: `discussion:${d.id}:vote-reset:${now!.at}`,
    })
  }
}

type Row = typeof notifications.$inferSelect

const toNotification = (r: Row): Notification => ({
  id: r.id,
  kind: r.kind as NotificationKind,
  title: r.title,
  body: r.body,
  link: r.link,
  readAt: r.readAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
})

/** The person's newest 50 notifications (only unread ones with `unread`). */
export async function listNotifications(db: Db, personId: string, unread: boolean): Promise<Notification[]> {
  const rows = await db
    .select()
    .from(notifications)
    .where(and(eq(notifications.personId, personId), unread ? isNull(notifications.readAt) : undefined))
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(50)
  return rows.map(toNotification)
}

/** Marks the person's own notifications read (other people's ids are ignored). Returns how many changed. */
export async function markRead(db: Db, personId: string, sel: { ids?: string[]; all?: boolean }): Promise<number> {
  const rows = await db
    .update(notifications)
    .set({ readAt: sql`now()` })
    .where(
      and(
        eq(notifications.personId, personId),
        isNull(notifications.readAt),
        sel.all ? undefined : inArray(notifications.id, sel.ids ?? []),
      ),
    )
    .returning({ id: notifications.id })
  return rows.length
}

/**
 * Large projects D14: the item was sent back from one step to an earlier one. The people who did the target step
 * last (and the project's PMs) hear the reason; once per send back.
 */
export async function notifySentBack(
  ctx: WorkCtx,
  t: { projectId: string; workItemId: string; toName: string; reason: string; people: string[]; count: number },
): Promise<void> {
  const itemTitle = await workItemTitle(ctx, t.workItemId)
  for (const personId of new Set([...t.people, ...(await projectPms(ctx, t.projectId, t.workItemId))])) {
    await notify(ctx, {
      personId,
      kind: 'request_update',
      title: `ส่งกลับไปขั้น ${t.toName}: ${itemTitle}`,
      body: t.reason,
      link: `/work-items/${t.workItemId}`,
      dedupeKey: `sent-back:${t.workItemId}:${t.count}:${t.toName}`,
    })
  }
}

/** D14: the step an item was sent back to is done; whoever sent it back hears that it is back with them. */
export async function notifyReturned(
  ctx: WorkCtx,
  t: { workItemId: string; personId: string; fromName: string; seq: string },
): Promise<void> {
  const itemTitle = await workItemTitle(ctx, t.workItemId)
  await notify(ctx, {
    personId: t.personId,
    kind: 'request_update',
    title: `งานกลับมาที่ขั้น ${t.fromName} แล้ว: ${itemTitle}`,
    body: 'ขั้นที่ส่งกลับไปทำเสร็จแล้ว งานกลับมาให้ทำต่อ / The step you sent it back to is done; the item is back with you.',
    link: `/work-items/${t.workItemId}`,
    dedupeKey: `returned:${t.workItemId}:${t.seq}`,
  })
}
