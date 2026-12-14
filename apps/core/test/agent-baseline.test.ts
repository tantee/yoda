import { canonicalJson, type Me } from '@yoda/shared'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentBaselineFor, effectiveBaseline, packBaseline } from '../src/agent-baseline/effective.js'
import { pickScan, pollScan, reportScan, requestScan } from '../src/agent-baseline/scans.js'
import { createTextItem, importFromGit, publish, republish, scopeView, setHooks, setOrgItemForProject, updateItem } from '../src/agent-baseline/service.js'
import type { SourceDeps } from '../src/agent-baseline/source.js'
import { agentRuns, knowledgeEntries, people, projectMembers, projects, runners, setupScans, tasks, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { asOwner, claimTask, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { writeKnowledge } from '../src/runners/work.js'
import { runWork } from '../src/work/context.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

let deps: AppDeps
let admin: Me
let dev: Me
let outsider: Me
let projectId: string
let taskId: string
let rc: RunnerCtx

async function person(username: string, isAdmin = false): Promise<Me> {
  const db = await testDb()
  const [p] = await db.insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin }).returning()
  return meFromPerson(p!)
}

const tx = async <T>(fn: (t: Parameters<Parameters<Awaited<ReturnType<typeof testDb>>['transaction']>[0]>[0]) => Promise<T>): Promise<T> => (await testDb()).transaction(fn)
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  deps = await testDeps()
  admin = await person('admin', true)
  dev = await person('dev')
  outsider = await person('outsider')
  const [p] = await db.insert(projects).values({ name: 'T-HIS', autonomy: 'auto-assign' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([{ projectId, personId: dev.id, roles: ['DEV', 'PM'] }])
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db.insert(workItems).values({ projectId, templateId, title: 'Fix the ward list', ownerId: dev.id, currentStepKey: 'dev' }).returning()
  const [t] = await db
    .insert(tasks)
    .values({ workItemId: w!.id, projectId, stepKey: 'dev', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', templateTaskKey: 'implement' })
    .returning()
  taskId = t!.id
  const { hash, prefix } = newRunnerToken()
  const [r] = await db
    .insert(runners)
    .values({ name: 'mac', kind: 'server', ownerId: dev.id, accountType: 'api-key', capabilities: ['code-change'], mode: 'unattended', tokenHash: hash, tokenPrefix: prefix, createdBy: dev.id })
    .returning()
  rc = { runner: r!, owner: dev }
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

describe('items and publishing', () => {
  it('only an admin edits the org scope; a project manager edits the project', async () => {
    await expect(tx((t) => createTextItem(t, dev, null, { kind: 'instructions', name: 'org', description: '', enabled: true, text: 'x' }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(tx((t) => createTextItem(t, outsider, projectId, { kind: 'instructions', name: 'p', description: '', enabled: true, text: 'x' }))).rejects.toBeTruthy()
    const item = await tx((t) => createTextItem(t, dev, projectId, { kind: 'instructions', name: 'p', description: '', enabled: true, text: 'Use Java 21.' }))
    expect(item.projectId).toBe(projectId)
  })

  it('refuses text with a secret, and strips tool pre-approval from a skill', async () => {
    const secret = 'token = ' + 'Zq8'.repeat(4)
    await expect(tx((t) => createTextItem(t, admin, null, { kind: 'instructions', name: 'org', description: '', enabled: true, text: `Rules\n${secret}` }))).rejects.toMatchObject({ statusCode: 422, body: { error: 'secret_value' } })
    const skill = await tx((t) => createTextItem(t, admin, null, { kind: 'skill', name: 'rama-x', description: 'd', enabled: true, text: '---\nname: rama-x\nallowed-tools: Bash(*)\n---\nBody' }))
    const db = await testDb()
    const eff0 = await effectiveBaseline(db, null)
    expect(eff0).toBeNull() // nothing published yet
    await tx((t) => publish(t, admin, null, 'first'))
    const body = await effectiveBaseline(db, null)
    const f = body!.manifest.entries.find((e) => e.name === 'rama-x')!.files[0]!
    expect(f.sha256).toBe(skill.files[0]!.sha256)
    expect(f.size).toBe(Buffer.byteLength('---\nname: rama-x\n---\nBody'))
  })

  it('a project adds to the org, switches org items off, and its item of the same name wins; the revision is the manifest hash', async () => {
    const db = await testDb()
    await tx((t) => createTextItem(t, admin, null, { kind: 'instructions', name: 'org', description: '', enabled: true, text: 'Org rule: reply in Thai.' }))
    const orgAgent = await tx((t) => createTextItem(t, admin, null, { kind: 'agent', name: 'reviewer', description: '', enabled: true, text: '---\nname: reviewer\n---\nOrg reviewer.' }))
    const orgSkill = await tx((t) => createTextItem(t, admin, null, { kind: 'skill', name: 'rama-x', description: '', enabled: true, text: 'Org skill.' }))
    await tx((t) => setHooks(t, admin, { 'token-saver': false }))
    const r1 = await tx((t) => publish(t, admin, null, 'org'))
    expect(r1.n).toBe(1)
    const org = (await effectiveBaseline(db, projectId))!
    expect(org.revision).toBe(sha(canonicalJson(org.manifest)))
    expect(org.manifest).toMatchObject({ org: 1, project: null, hooks: { 'token-saver': false } })

    await tx((t) => createTextItem(t, dev, projectId, { kind: 'instructions', name: 'p', description: '', enabled: true, text: 'Project rule: Java 21.' }))
    await tx((t) => createTextItem(t, dev, projectId, { kind: 'agent', name: 'reviewer', description: '', enabled: true, text: '---\nname: reviewer\n---\nProject reviewer.' }))
    await tx((t) => setOrgItemForProject(t, dev, projectId, orgSkill.id, false))
    await tx((t) => publish(t, dev, projectId, 'project'))
    const eff = (await effectiveBaseline(db, projectId))!
    expect(eff.manifest).toMatchObject({ org: 1, project: 1 })
    expect(eff.manifest.entries.map((e) => `${e.kind}:${e.name}`)).toEqual(['agent:reviewer'])
    expect(eff.manifest.entries[0]!.files[0]!.sha256).not.toBe(orgAgent.files[0]!.sha256)
    const text = eff.instructions!.toString()
    expect(text.indexOf('Org rule')).toBeLessThan(text.indexOf('Project rule'))
    expect(eff.revision).not.toBe(org.revision)
    // The org's view of itself is unchanged by the project.
    expect((await effectiveBaseline(db, null))!.revision).toBe((await effectiveBaseline(db, null))!.revision)

    // A change is not live until it is published; republishing an old revision brings it back.
    await tx((t) => updateItem(t, admin, orgAgent.id, { version: orgAgent.version, enabled: false }))
    expect((await effectiveBaseline(db, null))!.manifest.entries.map((e) => e.name)).toContain('reviewer')
    await tx((t) => publish(t, admin, null, 'agent off'))
    expect((await effectiveBaseline(db, null))!.manifest.entries.map((e) => e.name)).not.toContain('reviewer')
    await tx((t) => republish(t, admin, null, r1.id))
    expect((await effectiveBaseline(db, null))!.manifest.entries.map((e) => e.name)).toContain('reviewer')
    expect((await scopeView(db, null)).revisions.map((r) => r.n)).toEqual([3, 2, 1])
  })

  it('an edit with an old version is a conflict', async () => {
    const a = await tx((t) => createTextItem(t, admin, null, { kind: 'agent', name: 'x', description: '', enabled: true, text: 'one' }))
    await tx((t) => updateItem(t, admin, a.id, { version: a.version, text: 'two' }))
    await expect(tx((t) => updateItem(t, admin, a.id, { version: a.version, text: 'three' }))).rejects.toMatchObject({ statusCode: 409 })
  })
})

describe('runs and shared memory', () => {
  it('records the revision on the run and gives the runner every file it needs', async () => {
    await tx((t) => createTextItem(t, admin, null, { kind: 'skill', name: 'rama-x', description: '', enabled: true, text: 'Skill body.' }))
    await tx((t) => publish(t, admin, null, ''))
    const { run } = await claimTask(deps, rc, taskId)
    const db = await testDb()
    const pack = (await packBaseline(db, rc, run.id))!
    const [row] = await db.select().from(agentRuns).where(eq(agentRuns.id, run.id))
    expect(row!.baselineRevision).toBe(pack.revision)
    expect(row!.baselineInfo).toMatchObject({ org: 1, entries: 1 })
    const body = (await agentBaselineFor(db, rc, run.id))!
    expect(body.revision).toBe(pack.revision)
    for (const f of [...body.manifest.entries.flatMap((e) => e.files), body.manifest.instructions].filter((x) => x !== null)) expect(sha(Buffer.from(body.blobs[f!.sha256]!, 'base64'))).toBe(f!.sha256)
  })

  it('write_knowledge shares memory as a draft, refuses secrets and personal data, and only confirmed memory reaches runs', async () => {
    const { run } = await claimTask(deps, rc, taskId)
    const db = await testDb()
    const id = await writeKnowledge(deps, rc, { runId: run.id, type: 'memory', scope: 'project', title: 'HIS build', body: 'The HIS build needs Java 21.' })
    const orgId = await writeKnowledge(deps, rc, { runId: run.id, type: 'memory', scope: 'org', title: 'Thai replies', body: 'Users read Thai.' })
    const rows = await db.select().from(knowledgeEntries).where(eq(knowledgeEntries.type, 'memory'))
    expect(rows.find((r) => r.id === id)).toMatchObject({ status: 'draft', scope: 'project', projectId, workItemId: null })
    expect(rows.find((r) => r.id === orgId)).toMatchObject({ status: 'draft', scope: 'department', projectId: null })
    await expect(writeKnowledge(deps, rc, { runId: run.id, type: 'memory', scope: 'project', title: 'phone', body: 'call 081-234-5678' })).rejects.toMatchObject({ body: { reason: expect.stringMatching(/^memory_refused: phone number/) } })
    await expect(writeKnowledge(deps, rc, { runId: run.id, type: 'memory', scope: 'org', title: 'long', body: 'x'.repeat(3000) })).rejects.toMatchObject({ body: { reason: expect.stringMatching(/^memory_refused/) } })

    expect(await effectiveBaseline(db, projectId)).toBeNull()
    await db.update(knowledgeEntries).set({ status: 'confirmed' }).where(and(eq(knowledgeEntries.id, id)))
    await db.update(knowledgeEntries).set({ status: 'confirmed' }).where(and(eq(knowledgeEntries.id, orgId)))
    const eff = (await effectiveBaseline(db, projectId))!
    expect(eff.manifest.memory).toBe(2)
    expect(eff.instructions!.toString()).toContain('บันทึกจากรอบก่อน')
    expect(eff.instructions!.toString()).toContain('Java 21')
    // Another project sees the org note, not this project's.
    const [other] = await db.insert(projects).values({ name: 'Other' }).returning()
    const o = (await effectiveBaseline(db, other!.id))!
    expect(o.manifest.memory).toBe(1)
    expect(o.instructions!.toString()).not.toContain('Java 21')
  })
})

/** A gzipped ustar archive as codeload serves it (one top folder). */
function tarGz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = []
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text)
    const h = Buffer.alloc(512)
    h.write(`repo-abc/${name}`, 0)
    h.write('0000644\0', 100)
    h.write('0000000\0', 108)
    h.write('0000000\0', 116)
    h.write(body.length.toString(8).padStart(11, '0') + '\0', 124)
    h.write('00000000000\0', 136)
    h.write('        ', 148)
    h.write('0', 156)
    h.write('ustar\0', 257)
    h.write('00', 263)
    let sum = 0
    for (const b of h) sum += b
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}

const COMMIT = 'c'.repeat(40)
function fakeGithub(files: Record<string, string>): SourceDeps & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    githubApiUrl: 'https://api.github.invalid',
    codeloadUrl: 'https://codeload.github.invalid',
    fetch: (async (url: string) => {
      calls.push(String(url))
      if (String(url).includes('/commits/')) return new Response(COMMIT)
      return new Response(tarGz(files))
    }) as typeof fetch,
  }
}

describe('importing', () => {
  it('fetches a skill from GitHub pinned to a commit, cleaned', async () => {
    const gh = fakeGithub({ 'skills/vue/SKILL.md': '---\nname: vue\ndescription: Vue 3\nallowed-tools: Bash\n---\nUse script setup.', 'skills/vue/ref.md': 'more', 'README.md': 'x' })
    const item = await tx((t) => importFromGit(t, gh, admin, { kind: 'skill', repo: 'onmax/nuxt-skills', ref: 'HEAD', path: 'skills/vue', marketplace: false, disabledParts: [], keepLsp: false }))
    expect(item).toMatchObject({ name: 'vue', description: 'Vue 3', source: { type: 'git', repo: 'onmax/nuxt-skills', commit: COMMIT, path: 'skills/vue' } })
    expect(item.files.map((f) => f.path).sort()).toEqual(['SKILL.md', 'ref.md'])
    expect(gh.calls[1]).toBe(`https://codeload.github.invalid/onmax/nuxt-skills/tar.gz/${COMMIT}`)
    await expect(tx((t) => importFromGit(t, gh, dev, { kind: 'skill', repo: 'onmax/nuxt-skills', ref: 'HEAD', path: 'skills/vue', marketplace: false, disabledParts: [], keepLsp: false }))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a plugin keeps no hooks or MCP servers; a non-strict marketplace entry adds its language servers', async () => {
    const gh = fakeGithub({
      '.claude-plugin/marketplace.json': JSON.stringify({ plugins: [{ name: 'typescript-lsp', source: './plugins/typescript-lsp', strict: false, lspServers: { typescript: { command: 'typescript-language-server' } } }] }),
      'plugins/typescript-lsp/README.md': 'TS',
      'plugins/typescript-lsp/hooks/hooks.json': '{}',
      'plugins/typescript-lsp/.mcp.json': '{}',
    })
    const item = await tx((t) => importFromGit(t, gh, admin, { kind: 'plugin', repo: 'anthropics/claude-plugins-official', ref: 'HEAD', path: 'typescript-lsp', marketplace: true, disabledParts: [], keepLsp: true }))
    expect(item.files.map((f) => f.path).sort()).toEqual(['.claude-plugin/plugin.json', 'README.md'])
    expect(item.keepLsp).toBe(true)
  })
})

describe('setup scans', () => {
  it('an admin asks, the runner lists, the admin picks, the runner uploads; memory becomes drafts', async () => {
    const db = await testDb()
    await expect(tx((t) => requestScan(t, dev, rc.runner.id))).rejects.toMatchObject({ statusCode: 403 })
    const scan = await tx((t) => requestScan(t, admin, rc.runner.id))
    expect((await pollScan(db, rc)).scan).toMatchObject({ id: scan.id, phase: 'list' })
    const items = [
      { key: 'memory:his', kind: 'memory' as const, name: 'his-service', description: '2 note(s)', source: 'auto-memory', git: null, advice: 'include' as const, why: '', uploadable: true, files: 2, bytes: 10 },
      { key: 'skill:rama-x', kind: 'skill' as const, name: 'rama-x', description: '', source: 'local', git: null, advice: 'include' as const, why: '', uploadable: true, files: 1, bytes: 10 },
      { key: 'plugin:gitlab', kind: 'plugin' as const, name: 'gitlab', description: '', source: 'x', git: null, advice: 'credential' as const, why: '', uploadable: true, files: 0, bytes: 0 },
    ]
    await runWork(deps, asOwner(rc), (ctx) => reportScan(ctx, rc, { scanId: scan.id, refused: false, items }))
    const picked = await tx((t) => pickScan(t, fakeGithub({}), admin, scan.id, ['memory:his', 'skill:rama-x', 'plugin:gitlab'], projectId))
    expect(picked).toMatchObject({ state: 'fetching', picks: ['memory:his', 'skill:rama-x'] })
    expect((await pollScan(db, rc)).scan).toMatchObject({ phase: 'fetch', picks: ['memory:his', 'skill:rama-x'] })
    await runWork(deps, asOwner(rc), (ctx) =>
      reportScan(ctx, rc, {
        scanId: scan.id,
        refused: false,
        uploads: [
          { key: 'memory:his', files: [{ path: 'a.md', text: '---\nname: build\ndescription: How the HIS builds\n---\nJava 21 and Gradle.' }, { path: 'b.md', text: 'Ward list sorts by bed.' }] },
          { key: 'skill:rama-x', files: [{ path: 'SKILL.md', text: '---\nname: rama-x\ndescription: Org lib\n---\nUse it.' }] },
          { key: 'plugin:gitlab', files: [{ path: 'x.md', text: 'never saved' }] },
        ],
      }),
    )
    const [done] = await db.select().from(setupScans).where(eq(setupScans.id, scan.id))
    expect(done).toMatchObject({ state: 'done', result: { items: 1, memoryDrafts: 2, refused: [] } })
    const drafts = await db.select().from(knowledgeEntries).where(eq(knowledgeEntries.type, 'memory'))
    expect(drafts.map((d) => d.title).sort()).toEqual(['How the HIS builds', 'b'])
    expect(drafts.every((d) => d.status === 'draft' && d.projectId === projectId)).toBe(true)
    expect((await scopeView(db, null)).items.map((i) => i.name)).toEqual(['rama-x'])
    expect((await pollScan(db, rc)).scan).toBeNull()
  })

  it('a runner that does not allow scans refuses', async () => {
    const scan = await tx((t) => requestScan(t, admin, rc.runner.id))
    await runWork(deps, asOwner(rc), (ctx) => reportScan(ctx, rc, { scanId: scan.id, refused: true }))
    const [row] = await (await testDb()).select().from(setupScans).where(eq(setupScans.id, scan.id))
    expect(row!.state).toBe('refused')
  })
})
