import { describe, expect, it } from 'vitest'
import { ensureKeycloakDatabase } from '../src/keycloak/database.js'

// The migrate service's part for the built-in Keycloak: its role and database, idempotent.
function fakeExec(existing: { role: boolean; db: boolean }) {
  const sent: string[] = []
  return {
    sent,
    exec: async (q: string) => {
      sent.push(q)
      if (q.includes('from pg_roles')) return existing.role ? [{ x: 1 }] : []
      if (q.includes('from pg_database')) return existing.db ? [{ x: 1 }] : []
      return []
    },
  }
}

// A placeholder of the generated form (A-Z a-z 0-9, 32 characters).
const PASSWORD = 'Ab0'.repeat(10) + 'Ab'

describe('ensureKeycloakDatabase', () => {
  it('creates the role and the database on a fresh Postgres, and keeps other roles out', async () => {
    const f = fakeExec({ role: false, db: false })
    const r = await ensureKeycloakDatabase(f.exec, PASSWORD, { appDatabase: 'yoda' })
    expect(r).toEqual({ createdRole: true, createdDatabase: true })
    expect(f.sent).toContain(`create role "keycloak" login password '${PASSWORD}'`)
    expect(f.sent).toContain('create database "keycloak" owner "keycloak"')
    expect(f.sent).toContain('revoke all on database "keycloak" from public')
    // The keycloak role cannot connect to Yoda's own database.
    expect(f.sent).toContain('revoke connect on database "yoda" from public')
  })

  it('on a later run: the password follows the file, nothing is created again', async () => {
    const f = fakeExec({ role: true, db: true })
    const r = await ensureKeycloakDatabase(f.exec, PASSWORD, { appDatabase: 'yoda' })
    expect(r).toEqual({ createdRole: false, createdDatabase: false })
    expect(f.sent.some((q) => q.startsWith('alter role "keycloak" with login nosuperuser'))).toBe(true)
    expect(f.sent.some((q) => q.startsWith('create '))).toBe(false)
  })

  it('refuses a password that would need quoting (never builds SQL from it)', async () => {
    const f = fakeExec({ role: false, db: false })
    await expect(ensureKeycloakDatabase(f.exec, "x'; drop table people; --xxxxxxxx", { appDatabase: 'yoda' })).rejects.toThrow(/A-Z a-z 0-9/)
    expect(f.sent).toEqual([])
  })
})
