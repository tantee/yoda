import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { validateDeferredConstraints } from '../src/db/migrations.js'
import { testDb } from './helpers.js'

/**
 * Migration 0102 (the requirements workspace, security re-review of #176 L-1): it runs again on a database that ran the
 * first 0102 (dev and CI databases of the unreleased 1.89.0) and brings it to the current shape; the step-run kind
 * check is validated after the migration, outside drizzle's one transaction.
 */

const statements = () =>
  readFileSync(new URL('../drizzle/0102_requirements_workspace.sql', import.meta.url), 'utf8')
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean)

async function run0102() {
  const db = await testDb()
  await db.transaction(async (tx) => {
    for (const s of statements()) await tx.execute(sql.raw(s))
  })
}

const has = async (q: ReturnType<typeof sql>) => ((await (await testDb()).execute(q)) as unknown[]).length > 0
const column = (table: string, name: string) => has(sql`select 1 from information_schema.columns where table_name = ${table} and column_name = ${name}`)
const constraintDef = async (name: string) =>
  ((await (await testDb()).execute(sql`select pg_get_constraintdef(oid) as def, convalidated from pg_constraint where conname = ${name}`)) as unknown as { def: string; convalidated: boolean }[])[0]

describe('migration 0102', () => {
  it('validates the step-run kind check after the migration', async () => {
    expect((await constraintDef('ai_step_runs_kind_check'))!.convalidated).toBe(true)
  })

  it('runs again on a database that is already current, and on one that ran the first 0102', async () => {
    await run0102()
    // The first 0102: no purpose, no intro, the old source check, no project index.
    const db = await testDb()
    await db.execute(sql.raw(`ALTER TABLE "workspace_messages" DROP COLUMN "purpose"`))
    await db.execute(sql.raw(`ALTER TABLE "workspace_versions" DROP COLUMN "intro"`))
    await db.execute(sql.raw(`ALTER TABLE "workspace_versions" DROP CONSTRAINT "workspace_versions_source_check"`))
    await db.execute(sql.raw(`ALTER TABLE "workspace_versions" ADD CONSTRAINT "workspace_versions_source_check" CHECK (source in ('seed', 'chat', 'edit', 'restore'))`))
    await db.execute(sql.raw(`DROP INDEX "workspaces_project_idx"`))
    expect(await column('workspace_messages', 'purpose')).toBe(false)

    await run0102()
    expect(await column('workspace_messages', 'purpose')).toBe(true)
    expect(await column('workspace_versions', 'intro')).toBe(true)
    expect((await constraintDef('workspace_versions_source_check'))!.def).toContain("'answers'")
    expect(await has(sql`select 1 from pg_indexes where indexname = 'workspaces_project_idx'`)).toBe(true)
    // The kind check comes back NOT VALID; validated after the migration, outside its transaction.
    expect((await constraintDef('ai_step_runs_kind_check'))!.convalidated).toBe(false)
    expect(await validateDeferredConstraints(db)).toEqual(['ai_step_runs_kind_check'])
    expect((await constraintDef('ai_step_runs_kind_check'))!.convalidated).toBe(true)
    expect(await validateDeferredConstraints(db)).toEqual([])
  })
})
