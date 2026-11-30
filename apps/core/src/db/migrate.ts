import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { applyBootstrapFile } from '../config.js'
import { ensureKeycloakDatabase } from '../keycloak/database.js'
import { createDb } from './client.js'
import { runMigrations } from './migrations.js'

export { runMigrations }

// CLI entry: `pnpm --filter @yoda/core db:migrate`, or `node dist/migrate.js` (the production `migrate` service).
// The server imports ./migrations.js instead, so bundling never pulls this entry check into dist/server.js.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // The bundled stack's DATABASE_URL is in the bootstrap volume (the `init` service) unless env sets one.
  applyBootstrapFile(process.env)
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is required')
  const db = createDb(url)
  await runMigrations(db)
  console.log('migrations applied')
  // The built-in Keycloak (docs/operations.md, section 4c): its role and database, before it starts.
  if (process.env.YODA_KEYCLOAK_ENABLED?.trim() === 'true') {
    const file = process.env.YODA_KEYCLOAK_DB_PASSWORD_FILE || '/var/lib/yoda/keycloak/db-password'
    let password: string
    try {
      password = readFileSync(file, 'utf8').trim()
    } catch (err) {
      throw new Error(`keycloak: cannot read ${file} (${(err as { code?: string }).code ?? 'read_error'}); did the init service run with YODA_KEYCLOAK_ENABLED=true?`)
    }
    const client = (db as unknown as { $client: { unsafe(q: string): Promise<Record<string, unknown>[]> } }).$client
    const appDatabase = new URL(url).pathname.replace(/^\//, '') || 'yoda'
    const r = await ensureKeycloakDatabase((q) => client.unsafe(q), password, { appDatabase: decodeURIComponent(appDatabase) })
    console.log(`keycloak: database ${r.createdDatabase ? 'created' : 'ready'}, role ${r.createdRole ? 'created' : 'updated'}`)
  }
  await (db as unknown as { $client: { end(): Promise<void> } }).$client.end()
}
