import {
  mentionsSecretary,
  NEW_CONVERSATION_TITLE,
  type ActionCard,
  type Attachment,
  type AuthorKind,
  type ChatTrace,
  type CardAnswer,
  type Conversation,
  type ConversationCreate,
  type ConversationPatch,
  type Me,
  type Message,
  type MessageSource,
  type OwnConversationCreate,
} from '@yoda/shared'
import { isUniqueViolation } from '../defects/upload.js'
import { and, asc, desc, eq, ilike, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { HttpError, invalidState, notFound } from '../auth/plugin.js'
import { attachmentsByIds, notTaskDraftFile } from '../attachments/service.js'
import type { Db, Tx } from '../db/client.js'
import { attachments, channelChatPrefs, conversationReads, conversations, messages, people, projectBots, projectMembers, projects, workItems } from '../db/schema.js'
import { avatarUrl, botName } from '../project-bots/service.js'
import { OWN_KINDS, type ConversationRow } from './audience.js'
import type { WorkCtx } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'

type Conn = Db | Tx
export type { ConversationRow }

/** Title of a person's first assistant conversation (the one from before multiple conversations); kept as named. */
export const PERSONAL_TITLE = 'ผู้ช่วยของฉัน'
export { OWN_KINDS }

/**
 * Does a person's message get a secretary reply? Always in personal/intake threads; in project/work_item
 * threads only when it mentions the secretary (`@ai` / `@ผู้ช่วย`).
 */
export function secretaryAnswers(kind: string, text: string): boolean {
  return (OWN_KINDS as readonly string[]).includes(kind) || mentionsSecretary(text)
}

const ownKind = (me: Me) => (me.isStaff ? 'personal' : 'intake')
const own = (me: Me) => and(eq(conversations.ownerId, me.id), inArray(conversations.kind, [...OWN_KINDS]))
/** The person's own conversations with the main assistant (not with a project bot, 1.72.0). */
const ownMain = (me: Me) => and(own(me), isNull(conversations.botProjectId))
const activity = sql`coalesce(${conversations.lastMessageAt}, ${conversations.createdAt})`

/**
 * The caller's current assistant conversation: their most recently active own conversation that is not archived,
 * created on first use (`personal` for staff, `intake` for requesters). Serialized per person with an advisory lock,
 * so two first messages never make two conversations.
 */
export async function ensurePersonalConversation(db: Db, me: Me): Promise<string> {
  const find = async (c: Conn) =>
    (
      await c
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(ownMain(me), isNull(conversations.archivedAt)))
        .orderBy(desc(activity), desc(conversations.id))
        .limit(1)
    )[0]?.id
  const found = await find(db)
  if (found) return found
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`personal-conversation:${me.id}`}))`)
    const again = await find(tx)
    if (again) return again
    const [row] = await tx
      .insert(conversations)
      .values({ kind: ownKind(me), ownerId: me.id, title: NEW_CONVERSATION_TITLE, titleAuto: true })
      .returning({ id: conversations.id })
    return row!.id
  })
}

/**
 * The own conversation LINE / Telegram messages go to: the one the person switched to there (`/new`, `/chats`) while
 * it is theirs and not archived, else their current one (`ensurePersonalConversation`).
 */
export async function activeConversation(db: Db, me: Me): Promise<string> {
  const [row] = await db
    .select({ id: conversations.id })
    .from(channelChatPrefs)
    .innerJoin(conversations, eq(conversations.id, channelChatPrefs.activeConversationId))
    .where(and(eq(channelChatPrefs.personId, me.id), ownMain(me), isNull(conversations.archivedAt)))
  return row?.id ?? ensurePersonalConversation(db, me)
}

/** Makes an own conversation the one LINE / Telegram messages go to (null: back to the most recent). */
export async function setActiveConversation(db: Conn, me: Me, conversationId: string | null): Promise<void> {
  await db
    .insert(channelChatPrefs)
    .values({ personId: me.id, activeConversationId: conversationId })
    .onConflictDoUpdate({ target: channelChatPrefs.personId, set: { activeConversationId: conversationId, updatedAt: sql`now()` } })
}

/**
 * A project the person may name as an own conversation's focus: any active project not marked "do not send to AI"
 * (directory information only: the name; its data still follows membership). Null otherwise.
 */
async function focusable(db: Conn, projectId: string): Promise<{ id: string; name: string } | null> {
  const [p] = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.status, 'active'), eq(projects.noAi, false)))
  return p ?? null
}

/** A new own conversation with the assistant; the AI titles it after the first answer unless `title` is given. */
export async function createOwnConversation(db: Db, me: Me, body: OwnConversationCreate): Promise<string> {
  if (body.focusProjectId && !(await focusable(db, body.focusProjectId))) throw notFound()
  const [row] = await db
    .insert(conversations)
    .values({
      kind: ownKind(me),
      ownerId: me.id,
      title: body.title ?? NEW_CONVERSATION_TITLE,
      titleAuto: !body.title,
      focusProjectId: body.focusProjectId ?? null,
    })
    .returning({ id: conversations.id })
  return row!.id
}

/** The caller's own conversation, else 404 (team threads are not renamed, pinned or archived here). */
export async function requireOwnConversation(db: Conn, me: Me, id: string): Promise<ConversationRow> {
  const c = await visibleConversation(db, me, id)
  if (!c || c.ownerId !== me.id || !(OWN_KINDS as readonly string[]).includes(c.kind)) throw notFound()
  return c
}

/** Rename (the AI then leaves the title alone), pin, archive / unarchive, or set the focus project. */
export async function patchOwnConversation(db: Conn, me: Me, id: string, patch: ConversationPatch): Promise<void> {
  const c = await requireOwnConversation(db, me, id)
  const set: Partial<typeof conversations.$inferInsert> = {}
  if (patch.title !== undefined) {
    set.title = patch.title
    set.titleAuto = false
  }
  if (patch.pinned !== undefined) set.pinned = patch.pinned
  if (patch.archived !== undefined) set.archivedAt = patch.archived ? new Date() : null
  if (patch.focusProjectId !== undefined) {
    // A project bot's conversation stays on its project.
    if (c.botProjectId) throw new HttpError(409, { error: 'invalid_state', reason: 'bot_conversation' })
    if (patch.focusProjectId && !(await focusable(db, patch.focusProjectId))) throw notFound()
    set.focusProjectId = patch.focusProjectId
  }
  try {
    await db.update(conversations).set(set).where(eq(conversations.id, id))
  } catch (err) {
    // An older bot conversation unarchived while another with the same bot is open (one open per person and bot).
    if (isUniqueViolation(err, 'conversations_bot_open_unique')) throw new HttpError(409, { error: 'invalid_state', reason: 'bot_conversation_open' })
    throw err
  }
}

/** The conversation when `me` may see it, else null. */
export async function visibleConversation(db: Conn, me: Me, conversationId: string): Promise<ConversationRow | null> {
  const [c] = await db.select().from(conversations).where(eq(conversations.id, conversationId))
  if (!c) return null
  // Only personal/intake threads belong to their owner; team threads need current access, even for their
  // creator (a staff member removed from the project loses the threads they started there).
  if ((OWN_KINDS as readonly string[]).includes(c.kind)) {
    if (c.ownerId !== me.id) return null
    // A project bot's conversation: only while the person is still a member (or an admin).
    if (c.botProjectId && !(me.isStaff && (await canSeeProject(db, me, c.botProjectId)))) return null
    return c
  }
  if (c.kind !== 'project' && c.kind !== 'work_item') return null
  // Requesters are never project members; checked anyway so a stray membership can't open project threads.
  if (me.isStaff && c.projectId && (await canSeeProject(db, me, c.projectId))) return c
  if (c.kind === 'work_item' && c.workItemId) {
    const [w] = await db.select({ requesterId: workItems.requesterId }).from(workItems).where(eq(workItems.id, c.workItemId))
    if (w?.requesterId === me.id) return c
  }
  return null
}

/**
 * Personal and intake conversations: the owner only. `project` threads: staff project members and admins;
 * `work_item` threads: the same, plus the work item's requester. Creating a team thread grants nothing.
 */
export async function canSeeConversation(db: Conn, me: Me, conversationId: string): Promise<boolean> {
  return (await visibleConversation(db, me, conversationId)) !== null
}

export async function requireConversation(db: Conn, me: Me, conversationId: string): Promise<ConversationRow> {
  const c = await visibleConversation(db, me, conversationId)
  if (!c) throw notFound()
  return c
}

/** SQL mirror of `visibleConversation`, for listing. */
function visibleWhere(db: Conn, me: Me): SQL {
  const threads = inArray(conversations.kind, ['project', 'work_item'])
  const staff = me.isStaff
    ? me.isAdmin
      ? threads
      : and(
          threads,
          inArray(
            conversations.projectId,
            db.select({ id: projectMembers.projectId }).from(projectMembers).where(eq(projectMembers.personId, me.id)),
          ),
        )
    : undefined
  const asRequester = and(
    eq(conversations.kind, 'work_item'),
    inArray(conversations.workItemId, db.select({ id: workItems.id }).from(workItems).where(eq(workItems.requesterId, me.id))),
  )
  const botOk = me.isAdmin
    ? undefined
    : or(
        isNull(conversations.botProjectId),
        me.isStaff ? inArray(conversations.botProjectId, db.select({ id: projectMembers.projectId }).from(projectMembers).where(eq(projectMembers.personId, me.id))) : sql`false`,
      )
  // A project bot's group conversations stay out of the web (the group is where they are read; PR #152 review).
  const own = and(eq(conversations.ownerId, me.id), inArray(conversations.kind, [...OWN_KINDS]), botOk, isNull(conversations.botGroup))
  return or(own, staff, asRequester)!
}

/** `archived`: only archived (true), only not archived (false), or both ('any'); unset: not archived unless searching. */
export type ConversationFilter = { q?: string; archived?: boolean | 'any'; ownOnly?: boolean }

async function queryConversations(db: Conn, me: Me, extra?: SQL, filter: ConversationFilter = {}): Promise<Conversation[]> {
  const lastRead = sql`coalesce(${conversationReads.lastReadSeq}, 0)`
  const focus = alias(projects, 'focus')
  const q = filter.q?.trim()
  const like = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null
  const rows = await db
    .select({
      c: conversations,
      ownerName: people.displayName,
      focusName: focus.name,
      botDisplayName: projectBots.displayName,
      botAvatarVersion: projectBots.avatarVersion,
      botHasAvatar: sql<boolean>`${projectBots.avatar} is not null`,
      botProjectName: sql<string | null>`(select p.name from ${projects} p where p.id = ${conversations.botProjectId})`,
      unread: sql<number>`(select count(*)::int from ${messages} m
        where m.conversation_id = ${conversations.id} and m.seq > ${lastRead}
        and m.author_id is distinct from ${me.id})`,
    })
    .from(conversations)
    .innerJoin(people, eq(people.id, conversations.ownerId))
    .leftJoin(focus, eq(focus.id, conversations.focusProjectId))
    .leftJoin(projectBots, eq(projectBots.projectId, conversations.botProjectId))
    .leftJoin(
      conversationReads,
      and(eq(conversationReads.conversationId, conversations.id), eq(conversationReads.personId, me.id)),
    )
    .where(
      and(
        visibleWhere(db, me),
        extra,
        filter.ownOnly ? own(me) : undefined,
        // Archived own conversations only when asked for (or when searching); team threads are never archived.
        filter.archived === 'any' ? undefined : filter.archived === undefined ? (like ? undefined : isNull(conversations.archivedAt)) : filter.archived ? sql`${conversations.archivedAt} is not null` : isNull(conversations.archivedAt),
        like
          ? or(
              ilike(conversations.title, like),
              sql`exists (select 1 from ${messages} m where m.conversation_id = ${conversations.id} and m.author_kind <> 'system' and m.text ilike ${like})`,
            )
          : undefined,
      ),
    )
    .orderBy(desc(conversations.pinned), desc(activity), desc(conversations.id))
  // Requesters never see staff names: only their own name on threads they own.
  const hideOwner = (ownerId: string) => !me.isStaff && ownerId !== me.id
  return rows.map(({ c, ownerName, focusName, unread, botDisplayName, botAvatarVersion, botHasAvatar, botProjectName }) => ({
    id: c.id,
    kind: c.kind as Conversation['kind'],
    ownerId: c.ownerId,
    ownerName: hideOwner(c.ownerId) ? null : ownerName,
    projectId: c.projectId,
    workItemId: c.workItemId,
    title: c.title,
    lastMessageAt: c.lastMessageAt?.toISOString() ?? null,
    unread: Number(unread),
    pinned: c.pinned,
    archived: c.archivedAt !== null,
    focusProject: c.focusProjectId && focusName ? { id: c.focusProjectId, name: focusName } : null,
    hasSummary: !!c.summary,
    bot: c.botProjectId ? { projectId: c.botProjectId, name: botName({ displayName: botDisplayName }, botProjectName ?? ''), avatarUrl: avatarUrl({ projectId: c.botProjectId, avatar: botHasAvatar, avatarVersion: botAvatarVersion ?? 0 }) } : null,
  }))
}

/** Mine plus the project and work-item threads I can see, pinned first then most recently active, with unread counts. */
export function listConversations(db: Conn, me: Me, filter: ConversationFilter = {}): Promise<Conversation[]> {
  return queryConversations(db, me, undefined, filter)
}

export async function getConversation(db: Conn, me: Me, id: string): Promise<Conversation> {
  const [c] = await queryConversations(db, me, eq(conversations.id, id), { archived: 'any' })
  if (!c) throw notFound()
  return c
}

/** Staff only (the route checks). `work_item` threads take the item's project; a different `projectId` → 404. */
export async function createConversation(db: Db, me: Me, body: ConversationCreate): Promise<string> {
  let projectId: string
  let workItemId: string | null = null
  let title: string
  if (body.kind === 'project') {
    const [p] = await db.select({ id: projects.id, name: projects.name, status: projects.status }).from(projects).where(eq(projects.id, body.projectId!))
    if (!p || !(await canSeeProject(db, me, p.id))) throw notFound()
    if (p.status !== 'active') throw invalidState('project_archived')
    projectId = p.id
    title = p.name
  } else {
    const [w] = await db
      .select({ id: workItems.id, projectId: workItems.projectId, title: workItems.title })
      .from(workItems)
      .where(eq(workItems.id, body.workItemId!))
    if (!w || !(await canSeeProject(db, me, w.projectId))) throw notFound()
    if (body.projectId && body.projectId !== w.projectId) throw notFound()
    const [p] = await db.select({ status: projects.status }).from(projects).where(eq(projects.id, w.projectId))
    if (!p || p.status !== 'active') throw invalidState('project_archived')
    projectId = w.projectId
    workItemId = w.id
    title = w.title
  }
  const [row] = await db
    .insert(conversations)
    .values({ kind: body.kind, ownerId: me.id, projectId, workItemId, title: body.title ?? title })
    .returning({ id: conversations.id })
  return row!.id
}

/**
 * Files that may be shared into the thread besides its own uploads: the whole project in `project` threads,
 * only the work item's files in `work_item` threads (the requester sees those), none in personal/intake.
 */
function shareableScope(c: ConversationRow): SQL | undefined {
  if (c.kind === 'project' && c.projectId) return and(eq(attachments.projectId, c.projectId), notTaskDraftFile())
  if (c.kind === 'work_item' && c.projectId && c.workItemId) {
    return and(eq(attachments.projectId, c.projectId), eq(attachments.workItemId, c.workItemId), notTaskDraftFile())
  }
  return undefined
}

/**
 * Message attachments must be files uploaded to this conversation or, for staff who can see the project,
 * files in the thread's shareable scope. Anything else → 404 (never confirms other ids).
 */
export async function checkMessageAttachments(db: Conn, me: Me, c: ConversationRow, ids: string[]): Promise<void> {
  const set = [...new Set(ids)]
  if (!set.length) return
  const staffShares = me.isStaff && c.projectId && (await canSeeProject(db, me, c.projectId))
  const rows = await db
    .select({ id: attachments.id })
    .from(attachments)
    .where(
      and(
        inArray(attachments.id, set),
        or(eq(attachments.conversationId, c.id), staffShares ? shareableScope(c) : undefined),
      ),
    )
  if (rows.length !== set.length) throw notFound()
}

/**
 * True when the attachment belongs to the conversation: uploaded there, or posted in one of its messages and
 * still within the thread's shareable scope (so a work-item thread never serves another item's files).
 */
export async function attachmentInConversation(db: Conn, c: ConversationRow, attachmentId: string): Promise<boolean> {
  const scope = shareableScope(c)
  const [row] = await db
    .select({ id: attachments.id })
    .from(attachments)
    .where(
      and(
        eq(attachments.id, attachmentId),
        or(
          eq(attachments.conversationId, c.id),
          scope
            ? and(
                scope,
                sql`exists (select 1 from ${messages} m where m.conversation_id = ${c.id}
                  and ${attachmentId}::uuid = any(m.attachment_ids))`,
              )
            : undefined,
        ),
      ),
    )
  return !!row
}

/**
 * Posts a message: bumps `last_message_at`, pushes a live `message.created` event for the conversation and,
 * for person-authored messages the secretary answers (`secretaryAnswers`), enqueues its reply. Callers check
 * permissions.
 */
export async function postMessage(
  ctx: WorkCtx,
  input: {
    conversationId: string
    authorKind: AuthorKind
    authorId: string | null
    text: string
    attachmentIds?: string[]
    actions?: ActionCard[]
    /** The card button a person message answers (bound to its offer/question); null for typed text. */
    cardAnswer?: CardAnswer | null
    /** Secretary replies: the person message answered. */
    replyToId?: string | null
    /** Where the message was written (`web` unless it came from LINE / Telegram). */
    source?: MessageSource
    /** The channel's own message id, for LINE / Telegram redeliveries. */
    externalId?: string | null
    /** Secretary replies: the plan, steps and stats of the turn. */
    trace?: ChatTrace | null
    /**
     * False: no secretary reply is queued for this person message now. LINE / Telegram messages are collected
     * and answered as one turn once the person stops writing (channel-chat/flush.ts).
     */
    answer?: boolean
  },
): Promise<string> {
  const { tx } = ctx
  const [c] = await tx
    .select({ kind: conversations.kind, projectId: conversations.projectId, workItemId: conversations.workItemId })
    .from(conversations)
    .where(eq(conversations.id, input.conversationId))
  if (!c) throw notFound()
  const [m] = await tx
    .insert(messages)
    .values({
      conversationId: input.conversationId,
      authorKind: input.authorKind,
      authorId: input.authorId,
      text: input.text,
      attachmentIds: [...new Set(input.attachmentIds ?? [])],
      actions: input.actions ?? [],
      cardAnswer: input.cardAnswer ?? null,
      replyToId: input.replyToId ?? null,
      source: input.source ?? 'web',
      externalId: input.externalId ?? null,
      trace: input.trace ?? null,
    })
    .returning({ id: messages.id })
  // greatest() ignores the null of a first message; concurrent posts never move it backwards.
  await tx
    .update(conversations)
    .set({
      lastMessageAt: sql`greatest(${conversations.lastMessageAt}, (select created_at from ${messages} where id = ${m!.id}))`,
    })
    .where(eq(conversations.id, input.conversationId))
  ctx.emitted.push({
    type: 'message.created',
    conversationId: input.conversationId,
    projectId: c.projectId,
    workItemId: c.workItemId,
    taskId: null,
    personId: null,
  })
  if (input.authorKind === 'person' && input.answer !== false && secretaryAnswers(c.kind, input.text)) ctx.jobs.push({ name: 'secretary-chat', id: m!.id })
  return m!.id
}

/**
 * Messages as `me` sees them. Requesters see no staff identities (as on their task pages): another person's
 * `authorId`/`authorName` are null, and attachment `uploadedById` null / `uploadedByName` blank unless they
 * uploaded the file.
 */
async function queryMessages(
  db: Conn,
  me: Me,
  where: SQL,
  opts: { limit?: number } = {},
): Promise<Message[]> {
  const q = db
    .select({ m: messages, authorName: people.displayName })
    .from(messages)
    .leftJoin(people, eq(people.id, messages.authorId))
    .where(where)
    .orderBy(desc(messages.seq))
  const rows = (opts.limit ? await q.limit(opts.limit) : await q).reverse()
  const files = await attachmentsByIds(
    db,
    rows.flatMap((r) => r.m.attachmentIds),
  )
  const asRequester = !me.isStaff
  const file = (a: Attachment): Attachment =>
    asRequester && a.uploadedById !== me.id ? { ...a, uploadedById: null, uploadedByName: '' } : a
  const other = (authorId: string | null) => asRequester && authorId !== me.id
  return rows.map(({ m, authorName }) => ({
    id: m.id,
    conversationId: m.conversationId,
    seq: Number(m.seq),
    authorKind: m.authorKind as AuthorKind,
    authorId: other(m.authorId) ? null : m.authorId,
    authorName: other(m.authorId) ? null : (authorName ?? null),
    text: m.text,
    attachments: m.attachmentIds.flatMap((id) => {
      const a = files.get(id)
      return a ? [file(a)] : []
    }),
    actions: m.actions as ActionCard[],
    source: m.source as MessageSource,
    trace: (m.trace as ChatTrace | null) ?? null,
    createdAt: m.createdAt.toISOString(),
  }))
}

/** Newest page (before `before` when given), in ascending order. Callers check visibility. */
export function listMessages(
  db: Conn,
  me: Me,
  conversationId: string,
  page: { before?: number; limit: number },
): Promise<Message[]> {
  return queryMessages(
    db,
    me,
    and(eq(messages.conversationId, conversationId), page.before ? lt(messages.seq, page.before) : undefined)!,
    { limit: page.limit },
  )
}

export async function getMessage(db: Conn, me: Me, id: string): Promise<Message> {
  const [m] = await queryMessages(db, me, eq(messages.id, id))
  if (!m) throw notFound()
  return m
}

/**
 * Moves `me`'s read marker forward to `seq` (never backwards), clamped to the conversation's last message so
 * a too-large seq can't pre-read future messages. Callers check visibility.
 */
export async function markRead(db: Conn, me: Me, conversationId: string, seq: number): Promise<void> {
  const [{ max }] = await db
    .select({ max: sql<number>`coalesce(max(${messages.seq}), 0)::bigint` })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
  await db
    .insert(conversationReads)
    .values({ conversationId, personId: me.id, lastReadSeq: Math.min(seq, Number(max)) })
    .onConflictDoUpdate({
      target: [conversationReads.conversationId, conversationReads.personId],
      set: { lastReadSeq: sql`greatest(${conversationReads.lastReadSeq}, excluded.last_read_seq)` },
    })
}
