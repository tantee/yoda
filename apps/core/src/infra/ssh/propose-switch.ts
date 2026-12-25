import { eq } from 'drizzle-orm'
import type { Db, Tx } from '../../db/client.js'
import { departmentSettings } from '../../db/schema.js'

/** May the AI write plans after a look (1.128.0)? Its own switch beside looking, and nothing while looking is off. */
export async function proposingOn(db: Db | Tx): Promise<boolean> {
  const [row] = await db.select({ mode: departmentSettings.serverLook, propose: departmentSettings.serverPropose }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  return !!row?.propose && (row.mode === 'readers' || row.mode === 'commands')
}
