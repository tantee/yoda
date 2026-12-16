import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import type { Db } from './client.js'

// src/db/migrations.ts (dev/test) or dist/*.js (built image): find the drizzle folder either way.
const migrationsFolder = ['../../drizzle', '../drizzle']
  .map((p) => fileURLToPath(new URL(p, import.meta.url)))
  .find((p) => existsSync(p)) as string

/**
 * CHECKs a migration adds NOT VALID because drizzle runs every pending migration in one transaction (a VALIDATE there
 * would scan the table under the exclusive lock of the change). Validated here, after the migration, each in its own
 * statement: VALIDATE takes SHARE UPDATE EXCLUSIVE, so writes to the table go on while it scans.
 */
export const DEFERRED_VALIDATIONS = [{ table: 'ai_step_runs', constraint: 'ai_step_runs_kind_check' }] as const

export async function validateDeferredConstraints(db: Db): Promise<string[]> {
  const done: string[] = []
  for (const c of DEFERRED_VALIDATIONS) {
    const rows = await db.execute(sql`select 1 from pg_constraint where conname = ${c.constraint} and not convalidated`)
    if (!rows.length) continue
    await db.execute(sql.raw(`ALTER TABLE "${c.table}" VALIDATE CONSTRAINT "${c.constraint}"`))
    done.push(c.constraint)
  }
  return done
}

export async function runMigrations(db: Db): Promise<void> {
  await migrate(db, { migrationsFolder })
  await validateDeferredConstraints(db)
  // One-time data steps a migration left pending (they need code, e.g. URL match patterns).
  const { releaseStoredTesterFiles } = await import('../defects/production.js')
  await releaseStoredTesterFiles(db)
}
