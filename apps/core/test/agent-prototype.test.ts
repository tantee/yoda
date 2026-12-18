import type { Me } from '@yoda/shared'
import { Readable } from 'node:stream'
import { eq } from 'drizzle-orm'
import { strToU8, zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentAttachArtifact } from '../src/agent-tasks/artifact-tools.js'
import { clearPrototypeCache, prototypeBuildLoad, prototypeClickThroughs, prototypeScreen } from '../src/agent-tasks/prototype.js'
import { claimAgentTask, agentSubmit } from '../src/agent-tasks/runs.js'
import { createAgentTask } from '../src/agent-tasks/service.js'
import { attachments, people, projectMembers, projects, runners, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

// The mockup viewer's "เปิดต้นแบบ" (1.100.1): one screen of a UI mockup's prototype zip as a page for the sandboxed
// mock frame, sanitized like a design workspace round, links between pages turned into click-throughs.

let deps: AppDeps
let sa: Me
let outsider: Me
let projectId: string
let itemId: string

async function person(username: string): Promise<Me> {
  const db = await testDb()
  const [p] = await db.insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true }).returning()
  return meFromPerson(p!)
}

async function runner(who: Me): Promise<RunnerCtx> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({ name: 'r', kind: 'dev-machine', ownerId: who.id, accountType: 'api-key', capabilities: ['agent'], mode: 'unattended', maxConcurrent: 2, tokenHash: hash, tokenPrefix: prefix, createdBy: who.id, version: '1.99.0', lastSeenAt: new Date() })
    .returning()
  return { runner: r!, owner: who }
}

const PROTO = {
  'prototype/screens.json': strToU8(
    JSON.stringify({
      screens: [
        { key: 'list', title: 'รายการคำขอ', path: 'index.html' },
        { key: 'form', title: 'แบบฟอร์ม', path: 'pages/form.html' },
        { key: 'form-error', title: 'แบบฟอร์ม (ผิดพลาด)', path: 'pages/form.html?state=error' },
      ],
    }),
  ),
  'prototype/style.css': strToU8('.title{color:#0B2545}'),
  'prototype/index.html': strToU8(
    '<!doctype html><html><head><link rel="stylesheet" href="style.css"><script>alert(1)</script></head><body><h1 class="title">คำขอเตียง</h1><a href="pages/form.html">ขอเตียง</a> <a href="https://example.com/x">ภายนอก</a><p>ผู้ขอ sa@example.org</p><img src="x" onerror="alert(2)"></body></html>',
  ),
  'prototype/pages/form.html': strToU8('<!doctype html><html><body><a href="../index.html">กลับ</a><a href="form.html?state=error">ส่ง</a></body></html>'),
}

async function mockupWithPrototype(files: Record<string, Uint8Array> = PROTO): Promise<string> {
  const id = await createAgentTask(deps, sa, itemId, { presetKey: 'ui-mockup', goal: 'ออกแบบหน้าขอเตียง' })
  const rc = await runner(sa)
  const { runId } = await claimAgentTask(deps, rc, id)
  await agentAttachArtifact(deps, rc, { runId, fileName: 'list-desktop.png', title: 'รายการคำขอ (เดสก์ท็อป)', contentBase64: Buffer.from('89504e470d0a1a0a', 'hex').toString('base64') })
  await agentAttachArtifact(deps, rc, { runId, fileName: 'prototype.zip', contentBase64: Buffer.from(zipSync(files)).toString('base64') })
  await agentSubmit(deps, rc, { runId, text: 'ออกแบบ\n<!--yoda-result {"summary":"หน้ารายการ","confidence":"high"}-->' })
  return id
}

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  clearPrototypeCache()
  deps = await testDeps()
  sa = await person('sa')
  outsider = await person('outsider')
  const [p] = await db.insert(projects).values({ name: 'Ward', autonomy: 'propose' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([{ projectId, personId: sa.id, roles: ['SA'] }])
  await db.update(people).set({ email: 'sa@example.org' }).where(eq(people.id, sa.id))
  const templateId = (await latestTemplate(db, 'new-feature'))!.id
  const [w] = await db.insert(workItems).values({ projectId, templateId, title: 'Bed request page', ownerId: sa.id, currentStepKey: 'sa' }).returning()
  itemId = w!.id
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

describe('prototypeClickThroughs', () => {
  it('turns links to listed pages into click-throughs, the ?state= screen first; leaves the others', () => {
    const screens = [{ path: 'index.html' }, { path: 'pages/form.html' }, { path: 'pages/form.html?state=error' }]
    const out = prototypeClickThroughs('<a class="b" href="form.html?state=error">x</a><a href="form.html#top">y</a><a href="../index.html">z</a><a href="other.html">w</a><a href="/abs.html">v</a>', 'pages/form.html', screens)
    expect(out).toBe('<a class="b" data-goto="S-3">x</a><a data-goto="S-2">y</a><a data-goto="S-1">z</a><a href="other.html">w</a><a href="/abs.html">v</a>')
    // Built to be slow (many unclosed tags): still quick, nothing changed.
    const bomb = '<a '.repeat(200_000)
    const t0 = Date.now()
    expect(prototypeClickThroughs(bomb, 'index.html', screens)).toBe(bomb)
    expect(Date.now() - t0).toBeLessThan(2000)
  })
})

describe('GET /agent-tasks/:id/prototype', () => {
  it('serves a screen sanitized and wrapped for the mock frame, the first by default, with the screen list', async () => {
    const id = await mockupWithPrototype()
    const first = await prototypeScreen(deps, sa, id, null)
    expect(first.key).toBe('list')
    expect(first.screens).toEqual([
      { key: 'list', title: 'รายการคำขอ' },
      { key: 'form', title: 'แบบฟอร์ม' },
      { key: 'form-error', title: 'แบบฟอร์ม (ผิดพลาด)' },
    ])
    // Yoda's CSP first; the runner's script and handler gone; the stylesheet inlined; the link a click-through.
    expect(first.doc).toMatch(/Content-Security-Policy/)
    expect(first.doc).not.toMatch(/alert\(/)
    expect(first.doc).toMatch(/color:\s*#0B2545/i)
    // The page rides in the document as JSON (Yoda's script builds it): attribute quotes come escaped.
    expect(first.doc).toMatch(/data-goto=\\"S-2\\"/)
    // A team member's email on the page is masked.
    expect(first.doc).not.toMatch(/sa@example\.org/)
    const form = await prototypeScreen(deps, sa, id, 'form')
    expect(form.key).toBe('form')
    expect(form.doc).toMatch(/data-goto=\\"S-1\\"/)
    expect(form.doc).toMatch(/data-goto=\\"S-3\\"/)
  })

  it('is cached per file and screen; 404 for an unknown screen, a task without a prototype, or someone who cannot see the project', async () => {
    const id = await mockupWithPrototype()
    const gets = vi.spyOn(deps.storage, 'get')
    await prototypeScreen(deps, sa, id, 'form')
    await prototypeScreen(deps, sa, id, 'form')
    expect(gets).toHaveBeenCalledTimes(1)
    // An unknown screen is answered from the kept list (security review of #199, B1): the zip is not read again.
    for (const k of ['nope', 'x1', 'x2']) await expect(prototypeScreen(deps, sa, id, k)).rejects.toMatchObject({ statusCode: 404 })
    await prototypeScreen(deps, sa, id, 'list')
    expect(gets).toHaveBeenCalledTimes(1)
    await expect(prototypeScreen(deps, outsider, id, 'form')).rejects.toMatchObject({ statusCode: 404 })
    const plain = await createAgentTask(deps, sa, itemId, { presetKey: 'ui-mockup', goal: 'อีกงาน' })
    await expect(prototypeScreen(deps, sa, plain, null)).rejects.toMatchObject({ statusCode: 404 })
    // A purged prototype is gone, even after it was served.
    await deps.db.update(attachments).set({ purgedAt: new Date() }).where(eq(attachments.fileName, 'prototype.zip'))
    await expect(prototypeScreen(deps, sa, id, 'form')).rejects.toMatchObject({ statusCode: 404 })
  })

  it('refuses a page larger than a stored mock page (422 mock_too_large), and keeps the refusal', async () => {
    const id = await mockupWithPrototype({ ...PROTO, 'prototype/index.html': strToU8(`<p>${'x'.repeat(500 * 1024)}</p>`) })
    const gets = vi.spyOn(deps.storage, 'get')
    await expect(prototypeScreen(deps, sa, id, 'list')).rejects.toMatchObject({ statusCode: 422, body: { reason: 'mock_too_large' } })
    await expect(prototypeScreen(deps, sa, id, 'list')).rejects.toMatchObject({ statusCode: 422, body: { reason: 'mock_too_large' } })
    // The other screens of the same zip still show, from the same read.
    expect((await prototypeScreen(deps, sa, id, 'form')).key).toBe('form')
    expect(gets).toHaveBeenCalledTimes(1)
  })

  it('a zip that inflates past its limits is refused once and the refusal kept', async () => {
    const big = { ...PROTO, 'prototype/huge.html': new Uint8Array(48 * 1024 * 1024) }
    const id = await mockupWithPrototype(big)
    const gets = vi.spyOn(deps.storage, 'get')
    await expect(prototypeScreen(deps, sa, id, null)).rejects.toMatchObject({ statusCode: 422, body: { reason: 'mock_too_large' } })
    await expect(prototypeScreen(deps, sa, id, 'form')).rejects.toMatchObject({ statusCode: 422 })
    expect(gets).toHaveBeenCalledTimes(1)
  })

  it('re-review 2 R1: a refused zip stays refused while more zips than the cache holds are viewed', async () => {
    const bad = await mockupWithPrototype({ ...PROTO, 'prototype/huge.html': new Uint8Array(48 * 1024 * 1024) })
    const good: string[] = []
    for (let i = 0; i < 9; i++) good.push(await mockupWithPrototype())
    const gets = vi.spyOn(deps.storage, 'get')
    await expect(prototypeScreen(deps, sa, bad, null)).rejects.toMatchObject({ statusCode: 422 })
    for (const id of good) await prototypeScreen(deps, sa, id, null)
    await expect(prototypeScreen(deps, sa, bad, null)).rejects.toMatchObject({ statusCode: 422 })
    // The bad zip was read once; the good ones once each.
    expect(gets).toHaveBeenCalledTimes(10)
    expect(prototypeBuildLoad().refusalsKept).toBe(1)
  }, 90_000)

  it('re-review 2 N1: one person builds one page at a time, so someone else still gets a place', async () => {
    const other = await person('other')
    await deps.db.insert(projectMembers).values({ projectId, personId: other.id, roles: ['SA'] })
    const id = await mockupWithPrototype()
    const status = (p: Promise<unknown>) => p.then(() => 200, (e: { statusCode?: number }) => e.statusCode ?? 500)
    const [a, b, c] = await Promise.all([status(prototypeScreen(deps, sa, id, 'form')), status(prototypeScreen(deps, sa, id, 'form-error')), status(prototypeScreen(deps, other, id, 'list'))])
    expect([a, b].sort()).toEqual([200, 429])
    expect(c).toBe(200)
    expect(prototypeBuildLoad()).toMatchObject({ users: 0, pages: 0 })
  }, 30_000)

  it("masks a team member's email added after the page was first shown (L3)", async () => {
    const id = await mockupWithPrototype({ ...PROTO, 'prototype/pages/form.html': strToU8('<p>ผู้ตรวจ newbie@example.org</p>') })
    expect((await prototypeScreen(deps, sa, id, 'form')).doc).toContain('newbie@example.org')
    const nb = await person('newbie')
    await deps.db.update(people).set({ email: 'newbie@example.org' }).where(eq(people.id, nb.id))
    await deps.db.insert(projectMembers).values({ projectId, personId: nb.id, roles: ['DEV'] })
    expect((await prototypeScreen(deps, sa, id, 'form')).doc).not.toContain('newbie@example.org')
  })

  it('re-review M1: zips are read one at a time in the worker\'s turn, once each while building; a person builds at most two at once', async () => {
    const ids: string[] = []
    for (let i = 0; i < 9; i++) ids.push(await mockupWithPrototype())
    const read = deps.storage.get.bind(deps.storage)
    let reading = 0
    let most = 0
    const reads = new Map<string, number>()
    vi.spyOn(deps.storage, 'get').mockImplementation(async (key: string) => {
      reads.set(key, (reads.get(key) ?? 0) + 1)
      reading++
      most = Math.max(most, reading)
      try {
        await new Promise((r) => setTimeout(r, 100))
        const chunks: Buffer[] = []
        for await (const c of await read(key)) chunks.push(Buffer.from(c as Uint8Array))
        return Readable.from([Buffer.concat(chunks)])
      } finally {
        reading--
      }
    })
    const status = (p: Promise<unknown>) => p.then(() => 200, (e: { statusCode?: number }) => e.statusCode ?? 500)
    // Three rounds over nine zips at once, from one person (the script of the re-review's M1).
    const got = await Promise.all(Array.from({ length: 27 }, (_, i) => status(prototypeScreen(deps, sa, ids[i % 9]!, null))))
    expect(got.every((c) => c === 200 || c === 429)).toBe(true)
    expect(got.filter((c) => c === 429).length).toBeGreaterThan(0)
    // Never two zips in memory at once, never one zip read twice, never more than two builds for one person.
    expect(most).toBe(1)
    expect([...reads.values()].every((n) => n === 1)).toBe(true)
    expect(prototypeBuildLoad()).toMatchObject({ users: 0, pages: 0 })
    // Asked one after another, every prototype is served.
    for (const id of ids) expect((await prototypeScreen(deps, sa, id, null)).key).toBe('list')
    expect(most).toBe(1)
  }, 90_000)

  it('404 when screens.json is missing or names no page in the zip', async () => {
    const id = await mockupWithPrototype({ 'prototype/index.html': strToU8('<p>x</p>'), 'prototype/screens.json': strToU8('{"screens":[{"key":"a","title":"A","path":"gone.html"}]}') })
    await expect(prototypeScreen(deps, sa, id, null)).rejects.toMatchObject({ statusCode: 404 })
  })
})
