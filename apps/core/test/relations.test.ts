import type { DirectoryCard, ProjectRelations, ProjectSurface, RelationView } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HostError } from '../src/code-hosts/host.js'
import { events, notifications, projectAppUrls, projectRelations, projectRepos, projects, releases } from '../src/db/schema.js'
import { apiRefs, fileRole, findFiles, graphqlNames, lockVersions, parseGradle, parsePackageJson, parsePom, scanRepo, touchesRelationFiles, type ScanHost } from '../src/relations/detect.js'
import { evidenceHash, refreshSuggestions, scanProject } from '../src/relations/service.js'
import { relationTools } from '../src/secretary/relation-tools.js'
import { makeProject } from './defect-fixtures.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/** Work across projects phase A (1.105.0): detection, suggestions, relations, the surface and the directory. Local fixtures only. */

/** A fake code host over an in-memory file tree (no network). */
function fakeHost(files: Record<string, string>, reads: string[] = []): ScanHost {
  return {
    async listDir(_r, dir) {
      const prefix = dir ? `${dir}/` : ''
      const out = new Map<string, 'file' | 'dir'>()
      for (const p of Object.keys(files)) {
        if (!p.startsWith(prefix)) continue
        const [head, ...more] = p.slice(prefix.length).split('/')
        out.set(`${prefix}${head}`, more.length ? 'dir' : 'file')
      }
      if (!out.size) throw new HostError('not found', 404, 'not_found')
      return { entries: [...out].map(([path, type]) => ({ path, type })), truncated: false }
    },
    async readFile(_r, path) {
      reads.push(path)
      const t = files[path]
      if (t === undefined) throw new HostError('not found', 404, 'not_found')
      return t
    },
  }
}

const LIB_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: '@ramathibodi/nuxt-commons', version: '2.4.0', dependencies: { vue: '^3.5.0' } }, null, 2),
  'src/runtime/components/FormDate.vue': '<template />',
  'types/index.d.ts': 'export {}',
}
const PORTAL_PKG = JSON.stringify(
  {
    name: 'his-portal',
    private: true,
    dependencies: { '@ramathibodi/nuxt-commons': '^2.1.0', nuxt: '^4.0.0', '@his/shared': 'workspace:*' },
  },
  null,
  2,
)
const PORTAL_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'his-portal-root', private: true, devDependencies: { typescript: '^5.9.0' } }, null, 2),
  'pnpm-lock.yaml': [
    "lockfileVersion: '9.0'",
    'importers:',
    '  .:',
    '    devDependencies:',
    '      typescript:',
    '        specifier: ^5.9.0',
    '        version: 5.9.2',
    '  apps/web:',
    '    dependencies:',
    "      '@ramathibodi/nuxt-commons':",
    '        specifier: ^2.1.0',
    '        version: 2.1.0(vue@3.5.0)',
    '      nuxt:',
    '        specifier: ^4.0.0',
    '        version: 4.0.1',
  ].join('\n'),
  'apps/web/package.json': PORTAL_PKG,
  'apps/web/codegen.ts': "export default { schema: 'https://git.hosp.test/his/his-service/-/raw/main/schema.graphqls', documents: ['src/**/*.gql'] }",
  'apps/web/.env.example': 'NUXT_PUBLIC_GRAPHQL_URL=https://his-service.hosp.test/graphql?token=abc\nDB_PASSWORD=\nPORT=3000\n',
  'apps/web/node_modules/@ramathibodi/nuxt-commons/package.json': '{"name":"@ramathibodi/nuxt-commons"}',
  'apps/web/.env': 'SECRET=not-a-real-secret\n',
  'apps/web/certs/server.pem': 'not a key',
}
const SERVICE_FILES: Record<string, string> = {
  'pom.xml': `<project><parent><groupId>th.ac.mahidol.rama</groupId><artifactId>rama-parent</artifactId><version>1.0</version></parent>
  <artifactId>his-service</artifactId><version>3.2.0</version>
  <dependencies><dependency><groupId>th.ac.mahidol.rama</groupId><artifactId>rama-spring-boot-starter</artifactId><version>1.8.0</version></dependency></dependencies>
  <build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>`,
  'src/main/resources/graphql/schema.graphqls': 'type Query { allergyAlerts(patientId: ID!): [PatientAllergy!]! }\ntype PatientAllergy { id: ID! }\nenum Severity { LOW HIGH }\n',
}
const STARTER_FILES: Record<string, string> = {
  'pom.xml': `<project><groupId>th.ac.mahidol.rama</groupId><artifactId>rama-spring-boot-starter</artifactId><version>1.9.0</version><packaging>jar</packaging></project>`,
}

describe('detection (plain parsers)', () => {
  it('reads package.json, its lock files, pom.xml and build.gradle', () => {
    const m = parsePackageJson(PORTAL_PKG)!
    expect(m).toMatchObject({ name: 'his-portal', private: true })
    expect(m.deps.find((d) => d.name === '@ramathibodi/nuxt-commons')).toEqual({ name: '@ramathibodi/nuxt-commons', range: '^2.1.0', line: 5 })
    expect(parsePackageJson('not json')).toBeNull()

    expect(lockVersions('pnpm-lock', PORTAL_FILES['pnpm-lock.yaml']!, 'apps/web').get('@ramathibodi/nuxt-commons')).toBe('2.1.0')
    expect(lockVersions('pnpm-lock', PORTAL_FILES['pnpm-lock.yaml']!, '').get('typescript')).toBe('5.9.2')
    const npmLock = JSON.stringify({ packages: { '': {}, 'node_modules/@ramathibodi/nuxt-commons': { version: '2.3.1' }, 'node_modules/a/node_modules/b': { version: '9.9.9' } } })
    expect([...lockVersions('npm-lock', npmLock, '')]).toEqual([['@ramathibodi/nuxt-commons', '2.3.1']])
    const yarn = '"@ramathibodi/nuxt-commons@^2.1.0", "@ramathibodi/nuxt-commons@^2.2.0":\n  version "2.2.5"\n  resolved "x"\n\nvue@^3.5.0:\n  version: 3.5.1\n'
    expect(Object.fromEntries(lockVersions('yarn-lock', yarn, ''))).toEqual({ '@ramathibodi/nuxt-commons': '2.2.5', vue: '3.5.1' })

    const app = parsePom(SERVICE_FILES['pom.xml']!)
    expect(app).toMatchObject({ coordinate: 'th.ac.mahidol.rama:his-service', version: '3.2.0', library: false })
    expect(app.deps).toEqual([{ name: 'th.ac.mahidol.rama:rama-spring-boot-starter', range: '1.8.0', line: 3 }])
    expect(parsePom(STARTER_FILES['pom.xml']!)).toMatchObject({ coordinate: 'th.ac.mahidol.rama:rama-spring-boot-starter', library: true })

    const g = parseGradle(`plugins { id 'java-library'; id 'maven-publish' }\ngroup = 'th.ac.mahidol.rama'\nversion = '0.3.0'\ndependencies {\n  implementation("th.ac.mahidol.rama:rama-spring-boot-starter:1.9.0")\n  // implementation 'x:commented:1'\n  testImplementation 'org.junit:junit-bom:5.10.0'\n}`)
    expect(g).toMatchObject({ group: 'th.ac.mahidol.rama', version: '0.3.0', library: true })
    expect(g.deps.map((d) => [d.name, d.range, d.line])).toEqual([
      ['th.ac.mahidol.rama:rama-spring-boot-starter', '1.9.0', 5],
      ['org.junit:junit-bom', '5.10.0', 7],
    ])
  })

  it('keeps hosts and paths of API addresses, never a query, a value of a secret key or a local address', () => {
    expect(apiRefs('env', '.env.example', 'API_BASE_URL=https://his-service.hosp.test/v1?key=abc\nDB_PASSWORD=https://x.hosp.test\nLOCAL_URL=http://localhost:3000\n')).toEqual([
      { kind: 'base_url', value: 'https://his-service.hosp.test', host: 'his-service.hosp.test', path: '.env.example', line: 1 },
    ])
    expect(apiRefs('codegen', 'codegen.yml', "schema:\n  - 'https://user:pw@api.hosp.test/graphql?x=1'\n  - git@git.hosp.test:his/his-service.git\n")).toEqual([
      { kind: 'codegen', value: 'https://api.hosp.test/graphql', host: 'api.hosp.test', path: 'codegen.yml', line: 2 },
      { kind: 'codegen', value: 'https://git.hosp.test/his/his-service', host: 'git.hosp.test', path: 'codegen.yml', line: 3 },
    ])
    expect(graphqlNames(SERVICE_FILES['src/main/resources/graphql/schema.graphqls']!)).toEqual(['PatientAllergy', 'Severity', 'allergyAlerts'])
    expect(fileRole('apps/web/.graphqlrc.yml')).toBe('codegen')
    expect(fileRole('src/main/resources/application-dev.yml')).toBe('config')
    expect(fileRole('README.md')).toBeNull()
    expect(touchesRelationFiles(['src/app.ts', 'apps/web/package.json'])).toBe(true)
    expect(touchesRelationFiles(['src/app.ts'])).toBe(false)
  })

  it('walks the repository (not node_modules), never reads secret files, keeps only names and versions', async () => {
    const reads: string[] = []
    const host = fakeHost(PORTAL_FILES, reads)
    const { files } = await findFiles(host, { externalId: 1, path: 'his/portal' }, 'main')
    expect(files.some((f) => f.includes('node_modules'))).toBe(false)
    const out = await scanRepo(host, { repoId: '00000000-0000-4000-8000-000000000001', repoPath: 'his/portal', webUrl: 'https://git.hosp.test/his/portal', hostKey: 'k', ref: 'main', repo: { externalId: 1, path: 'his/portal' } })
    expect(out.problem).toBeNull()
    expect(reads).not.toContain('apps/web/.env')
    expect(reads).not.toContain('apps/web/certs/server.pem')
    expect(out.published).toEqual([])
    expect(out.uses.find((u) => u.name === '@ramathibodi/nuxt-commons')).toMatchObject({ range: '^2.1.0', resolved: '2.1.0', path: 'apps/web/package.json', line: 5 })
    // Workspace links are the repository's own packages.
    expect(out.uses.some((u) => u.name === '@his/shared')).toBe(false)
    expect(out.apiRefs.map((r) => r.value).sort()).toEqual(['https://git.hosp.test/his/his-service/-/raw/main/schema.graphqls', 'https://his-service.hosp.test'])
    expect(JSON.stringify(out)).not.toContain('token=abc')
    expect(JSON.stringify(out)).not.toContain('not-a-real-secret')
    const noBranch = await scanRepo(host, { repoId: '00000000-0000-4000-8000-000000000001', repoPath: 'x', webUrl: 'https://x', hostKey: 'k', ref: null, repo: { externalId: 1, path: 'x' } })
    expect(noBranch.problem).toBe('no_default_branch')
  })
})

describe('relations between projects', () => {
  let app: FastifyInstance
  let admin: Who
  let portalPm: Who
  let libPm: Who
  let servicePm: Who
  let dev: Who
  let outsider: Who
  let portal: string
  let lib: string
  let service: string
  let starter: string
  const trees = new Map<string, Record<string, string>>()

  const repo = async (projectId: string, path: string, files: Record<string, string>, externalId: number) => {
    const webUrl = `https://git.hosp.test/${path}`
    await app.deps.db.insert(projectRepos).values({ projectId, externalId, pathWithNamespace: path, webUrl, defaultBranch: 'main' })
    trees.set(webUrl, files)
  }
  const scan = (projectId: string) => scanProject(app.deps as never, projectId, { hostFor: async (r) => fakeHost(trees.get(r.webUrl) ?? {}) })
  const tab = async (who: Who, id: string) => {
    const res = await app.inject({ url: `/projects/${id}/relations`, headers: auth(who) })
    expect(res.statusCode, res.body).toBe(200)
    return res.json() as ProjectRelations
  }
  const post = (who: Who, url: string, payload: unknown = {}) => app.inject({ method: 'POST', url, headers: auth(who), payload: payload as never })

  beforeEach(async () => {
    await resetDb(await testDb())
    trees.clear()
    app = await makeApp()
    admin = await login(app, 'boss')
    portalPm = await login(app, 'portal-pm', { staff: true, name: 'Portal PM' })
    libPm = await login(app, 'lib-pm', { staff: true, name: 'Lib PM' })
    servicePm = await login(app, 'svc-pm', { staff: true, name: 'Service PM' })
    dev = await login(app, 'dev', { staff: true })
    outsider = await login(app, 'outsider', { staff: true })
    portal = await makeProject(app, admin, 'his-portal', [[portalPm, ['PM']], [dev, ['DEV']]])
    lib = await makeProject(app, admin, 'nuxt-commons', [[libPm, ['PM']]])
    service = await makeProject(app, admin, 'his-service', [[servicePm, ['PM']]])
    starter = await makeProject(app, admin, 'rama-spring-boot', [[libPm, ['PM']]])
    await repo(portal, 'his/portal', PORTAL_FILES, 1)
    await repo(lib, 'lib/nuxt-commons', LIB_FILES, 2)
    await repo(service, 'his/his-service', SERVICE_FILES, 3)
    await repo(starter, 'lib/rama-spring-boot', STARTER_FILES, 4)
    await app.deps.db.insert(projectAppUrls).values({ projectId: service, pattern: 'https://his-service.hosp.test/*', production: false })
  })
  afterEach(async () => {
    await app.close()
  })

  it('suggests relations from the repositories with evidence; only the consumer PM sees them', async () => {
    for (const p of [lib, service, starter, portal]) await scan(p)
    const t = await tab(portalPm, portal)
    const byProvider = Object.fromEntries(t.suggestions.map((s) => [`${s.provider.name}:${s.kind}`, s]))
    expect(Object.keys(byProvider).sort()).toEqual(['his-service:calls_api', 'nuxt-commons:uses_library'])
    const libSug = byProvider['nuxt-commons:uses_library']!
    expect(libSug.state).toBe('suggested')
    expect(libSug.evidence[0]).toMatchObject({ repoPath: 'his/portal', path: 'apps/web/package.json', line: 5, text: '@ramathibodi/nuxt-commons ^2.1.0' })
    expect(libSug.what.packages[0]).toMatchObject({ name: '@ramathibodi/nuxt-commons', resolved: '2.1.0' })
    const apiSug = byProvider['his-service:calls_api']!
    // Both the codegen schema (the service's repository) and the base URL (its app address) point at it.
    expect(apiSug.evidence.map((e) => e.path).sort()).toEqual(['apps/web/.env.example', 'apps/web/codegen.ts'])
    // The service uses the starter: a Maven library suggestion on the service's side.
    expect((await tab(servicePm, service)).suggestions.map((s) => `${s.provider.name}:${s.kind}`)).toEqual(['rama-spring-boot:uses_library'])
    // A member who is not a PM sees no suggestions; the provider sees none either; a non-member gets 404.
    expect((await tab(dev, portal)).suggestions).toEqual([])
    expect((await tab(libPm, lib)).suggestions).toEqual([])
    expect((await app.inject({ url: `/projects/${portal}/relations`, headers: auth(outsider) })).statusCode).toBe(404)
    // Recorded on the consumer's timeline only.
    const ev = await app.deps.db.select().from(events).where(eq(events.type, 'relation.suggested'))
    expect(new Set(ev.map((e) => e.projectId))).toEqual(new Set([portal, service]))
    // The library's surface lists the package it publishes; the service's its API kind and GraphQL names.
    const surface = (await app.inject({ url: `/projects/${service}/surface`, headers: auth(servicePm) })).json() as ProjectSurface
    expect(surface).toMatchObject({ apiKinds: ['graphql'], apiNames: ['PatientAllergy', 'Severity', 'allergyAlerts'] })
    expect((await tab(libPm, lib)).surface.packages.map((p) => p.name)).toEqual(['@ramathibodi/nuxt-commons'])
  })

  it('a PM confirms a suggestion; the provider PM accepts or declines; either side ends it', async () => {
    for (const p of [lib, service, portal]) await scan(p)
    const sug = (await tab(portalPm, portal)).suggestions.find((s) => s.kind === 'calls_api')!
    expect((await post(dev, `/relations/${sug.id}/confirm`)).statusCode).toBe(403)
    const res = await post(portalPm, `/relations/${sug.id}/confirm`)
    expect(res.statusCode, res.body).toBe(200)
    expect((res.json() as RelationView).state).toBe('proposed')
    // The provider's PM is told and sees it waiting in "used by".
    const [note] = await app.deps.db.select().from(notifications).where(and(eq(notifications.personId, servicePm.id), eq(notifications.kind, 'project_relation')))
    expect(note).toMatchObject({ title: 'his-portal ขอเชื่อมโยงกับโครงการนี้ (เรียก API)', link: `/projects/${service}?tab=relations` })
    expect((await tab(servicePm, service)).usedBy.map((v) => [v.consumer.name, v.state])).toEqual([['his-portal', 'proposed']])
    // Only the provider side answers: the consumer's PM cannot accept their own proposal.
    expect((await post(portalPm, `/relations/${sug.id}/decide`, { accept: true })).statusCode).toBe(404)
    expect((await post(servicePm, `/relations/${sug.id}/decide`, { accept: false })).statusCode).toBe(400)
    const ok = await post(servicePm, `/relations/${sug.id}/decide`, { accept: true })
    expect((ok.json() as RelationView).state).toBe('active')
    expect((await tab(portalPm, portal)).uses.map((v) => [v.provider.name, v.kind, v.state])).toEqual([['his-service', 'calls_api', 'active']])
    // A second declaration of an open relation is refused.
    expect((await post(portalPm, `/projects/${portal}/relations`, { providerProjectId: service, kind: 'calls_api' })).statusCode).toBe(409)
    // The provider names a contact from its members only.
    expect((await app.inject({ method: 'PUT', url: `/relations/${sug.id}/contacts`, headers: auth(servicePm), payload: { personIds: [dev.id] } })).statusCode).toBe(400)
    const c = await app.inject({ method: 'PUT', url: `/relations/${sug.id}/contacts`, headers: auth(servicePm), payload: { personIds: [servicePm.id] } })
    expect((c.json() as RelationView).contacts).toEqual([{ id: servicePm.id, name: 'Service PM' }])
    // Either side ends it with a reason; it leaves both lists.
    expect((await post(portalPm, `/relations/${sug.id}/end`, {})).statusCode).toBe(400)
    const end = await post(portalPm, `/relations/${sug.id}/end`, { reason: 'moved to the new API gateway' })
    expect((end.json() as RelationView)).toMatchObject({ state: 'ended', reason: 'moved to the new API gateway' })
    expect((await tab(servicePm, service)).usedBy).toEqual([])
    const types = (await app.deps.db.select({ type: events.type, projectId: events.projectId }).from(events)).filter((e) => e.type.startsWith('relation.') && e.type !== 'relation.suggested')
    expect(types.filter((e) => e.projectId === service).map((e) => e.type)).toEqual(['relation.proposed', 'relation.activated', 'relation.contacts_changed', 'relation.ended'])

    // A declined proposal shows its reason to the consumer's PM.
    const lib1 = (await tab(portalPm, portal)).suggestions.find((s) => s.kind === 'uses_library')!
    await post(portalPm, `/relations/${lib1.id}/confirm`)
    const no = await post(libPm, `/relations/${lib1.id}/decide`, { accept: false, reason: 'use the v3 package instead' })
    expect((no.json() as RelationView)).toMatchObject({ state: 'declined', reason: 'use the v3 package instead' })
  })

  it('a library open to consumers is active at once; versions in use against the latest release', async () => {
    const s = await app.inject({ method: 'PATCH', url: `/projects/${lib}/surface`, headers: auth(libPm), payload: { openToConsumers: true, defaultContacts: [libPm.id] } })
    expect(s.statusCode, s.body).toBe(200)
    expect((await app.inject({ method: 'PATCH', url: `/projects/${lib}/surface`, headers: auth(portalPm), payload: { unlisted: true } })).statusCode).toBe(404)
    await app.deps.db.insert(releases).values([
      { projectId: lib, version: '2.4.0', state: 'released', releasedAt: new Date() },
      { projectId: lib, version: '2.10.0', state: 'planning' },
      { projectId: lib, version: '2.3.0', state: 'released', releasedAt: new Date() },
    ])
    const res = await post(portalPm, `/projects/${portal}/relations`, { providerProjectId: lib, kind: 'uses_library', packages: ['@ramathibodi/nuxt-commons'] })
    expect(res.statusCode, res.body).toBe(201)
    const v = res.json() as RelationView
    expect(v).toMatchObject({ state: 'active', latestVersion: '2.4.0' })
    expect(v.what.packages).toEqual([{ ecosystem: 'npm', name: '@ramathibodi/nuxt-commons', repoId: null, repoPath: null, range: null, resolved: null }])
    // The next look fills in the repository and the resolved version; it does not touch the state.
    for (const p of [lib, portal]) await scan(p)
    const [after] = (await tab(portalPm, portal)).uses
    expect(after!.state).toBe('active')
    expect(after!.what.packages.map((p) => [p.repoPath, p.resolved])).toEqual([['his/portal', '2.1.0']])
    // The library PM is told (once) that a consumer linked to it.
    expect((await app.deps.db.select().from(notifications).where(eq(notifications.personId, libPm.id))).map((n) => n.title)).toEqual(['his-portal ใช้ไลบรารีของโครงการนี้แล้ว'])
  })

  it('a dismissed suggestion comes back only with new evidence; unlisted providers are never suggested', async () => {
    for (const p of [lib, portal]) await scan(p)
    const libSuggestions = async () => (await tab(portalPm, portal)).suggestions.filter((s) => s.kind === 'uses_library')
    const sug = (await libSuggestions())[0]!
    expect((await post(dev, `/relations/${sug.id}/dismiss`)).statusCode).toBe(403)
    expect((await post(portalPm, `/relations/${sug.id}/dismiss`)).statusCode).toBe(204)
    const [row] = await app.deps.db.select().from(projectRelations).where(eq(projectRelations.id, sug.id))
    expect(row).toMatchObject({ state: 'dismissed', evidenceHash: evidenceHash(row!.evidence) })
    await scan(portal)
    expect(await libSuggestions()).toEqual([])
    // A second app of the portal starts using the library: new evidence, the suggestion is back.
    trees.get('https://git.hosp.test/his/portal')!['apps/admin/package.json'] = JSON.stringify({ name: 'admin', private: true, dependencies: { '@ramathibodi/nuxt-commons': '^2.4.0' } })
    await scan(portal)
    expect((await libSuggestions()).map((s) => [s.id, s.evidence.length])).toEqual([[sug.id, 2]])

    // The library goes unlisted: its suggestions go, and it is out of the directory for outsiders.
    await app.inject({ method: 'PATCH', url: `/projects/${lib}/surface`, headers: auth(libPm), payload: { unlisted: true } })
    await refreshSuggestions(app.deps)
    expect(await libSuggestions()).toEqual([])
    const dir = (await app.inject({ url: '/directory', headers: auth(outsider) })).json() as DirectoryCard[]
    expect(dir.map((c) => c.name)).toEqual(['his-portal', 'his-service', 'rama-spring-boot'])
    expect((await app.inject({ url: `/directory/${lib}`, headers: auth(outsider) })).statusCode).toBe(404)
    expect(((await app.inject({ url: `/directory/${lib}`, headers: auth(libPm) })).json() as DirectoryCard)).toMatchObject({ unlisted: true, member: true })
    // Declaring a relation to an unlisted project one cannot see is a 404.
    expect((await post(portalPm, `/projects/${portal}/relations`, { providerProjectId: lib, kind: 'uses_library' })).statusCode).toBe(404)
  })

  it('two projects linking one repository are suggested as related, either side confirms', async () => {
    const dup = await makeProject(app, admin, 'his-portal-v2', [[servicePm, ['PM']]])
    await repo(dup, 'his/portal', PORTAL_FILES, 1)
    await scan(dup)
    const a = (await tab(portalPm, portal)).suggestions.find((s) => s.kind === 'related')!
    const b = (await tab(servicePm, dup)).suggestions.find((s) => s.kind === 'related')!
    expect(a.id).toBe(b.id)
    expect(a.evidence[0]!.text).toBe('his/portal (same repository)')
    const res = await post(servicePm, `/relations/${a.id}/confirm`, { asProjectId: dup })
    expect((res.json() as RelationView)).toMatchObject({ state: 'proposed', declaredBy: dup })
    // The other side (the portal) accepts; the declaring side cannot.
    expect((await post(servicePm, `/relations/${a.id}/decide`, { accept: true })).statusCode).toBe(404)
    expect(((await post(portalPm, `/relations/${a.id}/decide`, { accept: true })).json() as RelationView).state).toBe('active')
    expect((await tab(portalPm, portal)).related.map((r) => r.state)).toEqual(['active'])
  })

  it('the directory: every staff member, search by name, package and GraphQL type; requesters never', async () => {
    for (const p of [lib, service, starter, portal]) await scan(p)
    const all = (await app.inject({ url: '/directory', headers: auth(outsider) })).json() as DirectoryCard[]
    expect(all.map((c) => c.name)).toEqual(['his-portal', 'his-service', 'nuxt-commons', 'rama-spring-boot'])
    expect(all.find((c) => c.name === 'nuxt-commons')).toMatchObject({ pms: [{ id: libPm.id, name: 'Lib PM' }], packages: [{ ecosystem: 'npm', name: '@ramathibodi/nuxt-commons' }], member: false })
    const q = async (text: string) => ((await app.inject({ url: `/directory?q=${encodeURIComponent(text)}`, headers: auth(outsider) })).json() as DirectoryCard[]).map((c) => [c.name, c.matched])
    expect(await q('@ramathibodi/nuxt-commons')).toEqual([['nuxt-commons', 'package @ramathibodi/nuxt-commons']])
    expect(await q('PatientAllergy')).toEqual([['his-service', 'GraphQL PatientAllergy']])
    expect(await q('rama-spring-boot-starter')).toEqual([['rama-spring-boot', 'package th.ac.mahidol.rama:rama-spring-boot-starter']])
    const requester = await login(app, 'patient-1')
    expect((await app.inject({ url: '/directory', headers: auth(requester) })).statusCode).toBe(403)
    // The archived and the shared space are not in it.
    await app.deps.db.update(projects).set({ status: 'archived' }).where(eq(projects.id, starter))
    expect(((await app.inject({ url: '/directory', headers: auth(outsider) })).json() as DirectoryCard[]).map((c) => c.name)).not.toContain('rama-spring-boot')
  })

  it('find_projects: directory cards for the assistant, never a "do not send to AI" project', async () => {
    for (const p of [lib, service]) await scan(p)
    const me = { id: outsider.id, isStaff: true, isAdmin: false } as never
    const exec = (relationTools(app.deps.db, me).find_projects as unknown as { execute: (i: { query: string }) => Promise<{ projects: { name: string; matched: string | null; pms: string[] }[] }> }).execute
    expect((await exec({ query: 'allergyAlerts' })).projects).toEqual([expect.objectContaining({ name: 'his-service', matched: 'GraphQL allergyAlerts', pms: ['Service PM'] })])
    await app.deps.db.update(projects).set({ noAi: true }).where(eq(projects.id, service))
    expect((await exec({ query: 'allergyAlerts' })).projects).toEqual([])
  })

  it('the scan route: PM only, queues a look', async () => {
    expect((await post(dev, `/projects/${portal}/relations/scan`)).statusCode).toBe(403)
    expect((await post(outsider, `/projects/${portal}/relations/scan`)).statusCode).toBe(404)
    expect((await post(portalPm, `/projects/${portal}/relations/scan`)).statusCode).toBe(202)
  })
})
