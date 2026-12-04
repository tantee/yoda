import { SHARED_SPACE_NAME, type Me, type ProjectWorkflowSettings } from '@yoda/shared'
import { and, asc, eq, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { people, projectMembers, projects } from '../db/schema.js'
import { runWork, type WorkDeps } from '../work/context.js'
import { unassignMemberTasks } from '../work/engine.js'

/**
 * The department's shared space, "งานส่วนกลาง" / "Shared work" (1.43.0): a built-in project for work that belongs to
 * no project. Exactly one exists (`projects.kind = 'shared'`, a unique index); migration 0059 creates it on existing
 * installs and `ensureSharedSpace` at every start, so a new install has one too. It is never archived or deleted (a
 * check and a trigger). Every staff member is a member of it (`MEMBER`, or `PM` for administrators, its default
 * coordinators "ผู้ดูแลงานส่วนกลาง"), and only staff: `syncSharedMember` keeps it so, and seeing it or acting on its
 * tasks checks staff status too (`canSeeProject`, `requireCanActOn`). So every rule that reads project membership (seeing it, creating items,
 * chat focus, agent tasks) covers it without special cases. It has no repositories by default; code workflows are
 * off until the coordinator links a repository and turns them on.
 */

type Conn = Db | Tx

/** Keep in step with the INSERT in drizzle/0059_shared_space.sql. */
export const SHARED_SPACE_DEFAULTS = {
  name: SHARED_SPACE_NAME.th,
  description:
    'งานที่ไม่อยู่ในโครงการใด: งานทั่วไป ขอข้อมูล/รายงาน ศึกษา/สืบค้น เอกสาร/การประชุม และขอสิทธิ์ ย้ายเข้าโครงการได้ภายหลัง',
  aliases: [SHARED_SPACE_NAME.en, 'ส่วนกลาง'],
  /** Code-changing workflows need a repository: off until one is linked and the coordinator turns them on. */
  workflowSettings: {
    disabled: ['bug-fix', 'new-feature', 'quick-change', 'release', 'software-change'],
    defaults: { bug: 'quick-task', 'small-change': 'quick-task', change: 'quick-task', feature: 'quick-task' },
  } satisfies ProjectWorkflowSettings,
}

/** The shared space's id, or null when there is none (a test database after a reset). */
export async function sharedSpaceId(db: Conn): Promise<string | null> {
  const [row] = await db.select({ id: projects.id }).from(projects).where(eq(projects.kind, 'shared'))
  return row?.id ?? null
}

/** Whether `projectId` is the shared space. */
export async function isSharedSpace(db: Conn, projectId: string): Promise<boolean> {
  const [row] = await db.select({ kind: projects.kind }).from(projects).where(eq(projects.id, projectId))
  return row?.kind === 'shared'
}

/**
 * Create the shared space when it is missing, and make every staff member a member of it. Idempotent; run at start-up
 * after the migrations. Returns its id. Only adds: `syncSharedSpace` (once the services are up) also takes out people
 * who are no longer staff and steps down coordinators who are no longer administrators.
 */
export async function ensureSharedSpace(db: Db): Promise<string> {
  const d = SHARED_SPACE_DEFAULTS
  await db.execute(sql`
    INSERT INTO projects (name, description, kind, aliases, autonomy, workflow_settings)
    VALUES (${d.name}, ${d.description}, 'shared', ${sql`ARRAY[${sql.join(d.aliases.map((a) => sql`${a}`), sql`, `)}]::text[]`}, 'propose',
      ${JSON.stringify(d.workflowSettings)}::jsonb)
    ON CONFLICT (kind) WHERE kind = 'shared' DO NOTHING
  `)
  const id = (await sharedSpaceId(db))!
  await db.execute(sql`
    INSERT INTO project_members (project_id, person_id, roles, auto_roles)
    SELECT ${id}::uuid, x.id, CASE WHEN x.is_admin THEN ARRAY['PM'] ELSE ARRAY['MEMBER'] END, true
    FROM people x
    WHERE x.is_admin OR coalesce(x.staff_override, x.last_seen_staff)
    ON CONFLICT DO NOTHING
  `)
  memberSeen.clear()
  return id
}

/** A person's standing for the sync: administrators count as staff. */
export interface SharedStanding {
  id: string
  isAdmin: boolean
  isStaff: boolean
}

/** The roles the sync keeps for a person: none when not staff; `PM` (coordinator) for administrators; else `MEMBER`. */
const wantedRoles = (p: SharedStanding): string[] | null => (p.isAdmin ? ['PM'] : p.isStaff ? ['MEMBER'] : null)

const sameRoles = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((r) => b.includes(r))

/**
 * Bring one person's membership of the shared space in line with their standing (review of 1.43.0):
 * - staff with no row join it (`PM` for administrators, else `MEMBER`);
 * - a person who is no longer staff leaves it, whatever their roles, and their tasks there go back to the coordinators;
 * - roles the sync set itself (`auto_roles`) follow administrator status: an administrator becomes a coordinator, and
 *   one who is no longer an administrator steps down to `MEMBER` (their PM tasks go back). Roles a coordinator or an
 *   administrator set by hand (Edit roles) are left alone, so a coordinator made on purpose stays one.
 * Returns whether anything changed. Reads first and opens a work transaction only for a change.
 */
export async function syncSharedMember(deps: WorkDeps, person: SharedStanding): Promise<boolean> {
  const { db } = deps
  const id = await sharedSpaceId(db)
  if (!id) return false
  const want = wantedRoles(person)
  const [row] = await db
    .select({ roles: projectMembers.roles, auto: projectMembers.autoRoles })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, id), eq(projectMembers.personId, person.id)))
  if (!row) {
    if (!want) return false
    const added = await db
      .insert(projectMembers)
      .values({ projectId: id, personId: person.id, roles: want, autoRoles: true })
      .onConflictDoNothing()
      .returning({ id: projectMembers.personId })
    return added.length > 0
  }
  if (!want) {
    await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      await ctx.tx.delete(projectMembers).where(and(eq(projectMembers.projectId, id), eq(projectMembers.personId, person.id)))
      // After the delete, as when an administrator removes a member: work in flight that still sees them is waited for.
      await unassignMemberTasks(ctx, id, person.id)
    })
    return true
  }
  if (!row.auto || sameRoles(row.roles, want)) return false
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const done = await ctx.tx
      .update(projectMembers)
      .set({ roles: want })
      .where(and(eq(projectMembers.projectId, id), eq(projectMembers.personId, person.id), eq(projectMembers.autoRoles, true)))
      .returning({ id: projectMembers.personId })
    const lost = row.roles.filter((r) => !want.includes(r) && r !== 'MEMBER')
    if (done.length && lost.length) await unassignMemberTasks(ctx, id, person.id, lost)
  })
  return true
}

/**
 * Sync everyone (start-up, and after an administrator changes a person's staff or administrator status): standing
 * from the stored columns, as the People page shows it. Clears the per-request cache.
 */
export async function syncSharedSpace(deps: WorkDeps, personId?: string): Promise<void> {
  const rows = await deps.db
    .select({ id: people.id, isAdmin: people.isAdmin, staffOverride: people.staffOverride, lastSeenStaff: people.lastSeenStaff })
    .from(people)
    .where(personId ? eq(people.id, personId) : undefined)
    .orderBy(asc(people.id))
  for (const r of rows) {
    await syncSharedMember(deps, { id: r.id, isAdmin: r.isAdmin, isStaff: r.isAdmin || (r.staffOverride ?? r.lastSeenStaff) })
  }
  if (personId) memberSeen.delete(personId)
  else memberSeen.clear()
}

/** People already synced this process (by id; ids never repeat): their standing then, and when. */
const memberSeen = new Map<string, { at: number; standing: string }>()
const MEMBER_RECHECK_MS = 10 * 60_000

/**
 * Keep the person making a request in step with the shared space (the auth hook, every request): staff join it,
 * people who are no longer staff leave it, coordinators who are no longer administrators step down. Checked at most
 * every ten minutes per person, and at once when their standing in this request differs from the last check.
 */
export async function joinSharedSpace(deps: WorkDeps, me: Me): Promise<void> {
  const standing = `${me.isStaff}:${me.isAdmin}`
  const seen = memberSeen.get(me.id)
  if (seen && seen.standing === standing && Date.now() - seen.at < MEMBER_RECHECK_MS) return
  await syncSharedMember(deps, { id: me.id, isAdmin: me.isAdmin, isStaff: me.isStaff || me.isAdmin })
  memberSeen.set(me.id, { at: Date.now(), standing })
}

/**
 * Roles as stored for a member: `MEMBER` only in the shared space and only alone (a real role replaces it); in the
 * shared space an empty set becomes `MEMBER`. Null when the roles are not allowed (`MEMBER` in an ordinary project).
 */
export function normaliseMemberRoles(roles: readonly string[], shared: boolean): string[] | null {
  const real = [...new Set(roles.filter((r) => r !== 'MEMBER'))]
  if (!shared) return roles.includes('MEMBER') ? null : real
  return real.length ? real : ['MEMBER']
}
