import { BASELINE_LIMITS, screenText, type Me } from '@yoda/shared'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { canManageProject } from '../projects/access.js'

/**
 * 1.83.0: the one gate for shared memory (docs/design/runner-agent-baseline.md, 4.3 and D3/D8; security review of PR
 * #164, B2 and M3). A `memory` entry of a project or the department is put into the system prompt of every run of that
 * project (or of every project), so whatever path writes it (`/knowledge`, a runner's `write_knowledge`, a proposed
 * version, the import from a runner's machine):
 * - its text is screened: secrets and personal or patient data are refused, and one entry is at most 2 KB;
 * - a person who writes, edits, confirms, accepts or drops it is the project's PM (project) or an admin (department);
 * - a person does not confirm a draft their own runner wrote, unless they are an admin (D8: another person reviews it).
 */

type MemoryRow = { type: string; projectId: string | null; workItemId: string | null }

/** Shared memory: a `memory` entry of a project or the department (not one on a work item). */
export const isSharedMemory = (row: MemoryRow) => row.type === 'memory' && row.workItemId === null

/** Refuses memory text with a secret or personal data, or longer than one entry may be. */
export function screenMemory(title: string, body: string): void {
  if (Buffer.byteLength(body, 'utf8') > BASELINE_LIMITS.memoryEntryBytes) throw invalidState(`memory_refused: one fact per entry, at most ${BASELINE_LIMITS.memoryEntryBytes} bytes`)
  const { blocked } = screenText(`${title}\n${body}`)
  if (blocked.length) throw invalidState(`memory_refused: ${[...new Set(blocked.map((b) => b.label))].join(', ')}`)
}

/** A person changing shared memory must be the project's PM, or an admin for the department's. */
export async function assertMemoryEditor(tx: Db | Tx, me: Me | null, row: MemoryRow): Promise<void> {
  if (!me || !isSharedMemory(row)) return
  if (!me.isStaff) throw forbidden()
  if (row.projectId === null) {
    if (!me.isAdmin) throw forbidden()
  } else if (!(await canManageProject(tx, me, row.projectId))) throw notFound()
}

/** A draft an AI wrote on behalf of `me` (their runner) is not confirmed by `me`, unless `me` is an admin. */
export function assertNotOwnDraft(me: Me | null, draft: MemoryRow & { sourceKind: string; createdBy: string | null }): void {
  if (!me || me.isAdmin || !isSharedMemory(draft)) return
  if (draft.sourceKind === 'ai' && draft.createdBy === me.id) throw invalidState('memory_own_draft')
}
