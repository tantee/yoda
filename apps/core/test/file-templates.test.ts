import type { FastifyInstance } from 'fastify'
import { beforeEach, describe, expect, it } from 'vitest'
import type { FileTemplateList, FileTemplateView } from '@yoda/shared'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let projectId: string

function multipart(fields: Record<string, string>, file?: { name: string; data: Buffer }) {
  const b = '----yodaTemplateBoundary'
  const parts: Buffer[] = []
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`))
  if (file) {
    parts.push(
      Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      file.data,
      Buffer.from('\r\n'),
    )
  }
  parts.push(Buffer.from(`--${b}--\r\n`))
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${b}` } }
}

const send = (who: Who, method: 'POST' | 'PUT', url: string, fields: Record<string, string>, file?: { name: string; data: Buffer }) => {
  const m = multipart(fields, file)
  return app.inject({ method, url, headers: { ...auth(who), ...m.headers }, payload: m.payload })
}

const md = (s: string) => ({ name: 'report.md', data: Buffer.from(s) })

beforeEach(async () => {
  await resetDb(await testDb())
  app = await makeApp()
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  const created = await app.inject({ method: 'POST', url: '/projects', headers: auth(admin), payload: { name: 'Lab' } })
  projectId = created.json().id
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']]] as [Who, string[]][]) {
    const r = await app.inject({ method: 'PUT', url: `/projects/${projectId}/members/${who.id}`, headers: auth(admin), payload: { roles } })
    expect(r.statusCode).toBe(200)
  }
})

describe('template library', () => {
  it('admins keep department templates; others only list them', async () => {
    const res = await send(admin, 'POST', '/admin/file-templates', { key: 'test-report', name: 'รายงานผลทดสอบ', description: 'แบบฟอร์มกลาง' }, md('# Test report\n'))
    expect(res.statusCode, res.body).toBe(201)
    const t = res.json() as FileTemplateView
    expect(t).toMatchObject({ key: 'test-report', scope: 'department', format: 'md', fileName: 'report.md', version: 1, noAi: false })
    const marked = await send(admin, 'PUT', `/admin/file-templates/${t.id}`, { key: 'test-report', name: 'รายงานผลทดสอบ', noAi: 'true' })
    expect(marked.statusCode, marked.body).toBe(200)
    expect(marked.json()).toMatchObject({ noAi: true, version: 1 })

    expect((await send(pm, 'POST', '/admin/file-templates', { key: 'other', name: 'x' }, md('x'))).statusCode).toBe(403)
    const list = (await app.inject({ url: '/admin/file-templates', headers: auth(dev) })).json() as FileTemplateList
    expect(list.canEdit).toBe(false)
    expect(list.templates.map((x) => x.key)).toEqual(['test-report'])

    const dl = await app.inject({ url: `/file-templates/${t.id}/download`, headers: auth(dev) })
    expect(dl.statusCode).toBe(200)
    expect(dl.body).toBe('# Test report\n')
  })

  it('PMs keep project templates; a project template with the same key wins over the department one', async () => {
    await send(admin, 'POST', '/admin/file-templates', { key: 'test-report', name: 'Department' }, md('dept'))
    expect((await send(dev, 'POST', `/projects/${projectId}/file-templates`, { key: 'test-report', name: 'x' }, md('x'))).statusCode).toBe(403)
    const res = await send(pm, 'POST', `/projects/${projectId}/file-templates`, { key: 'test-report', name: 'Project' }, md('project'))
    expect(res.statusCode, res.body).toBe(201)
    const list = (await app.inject({ url: `/projects/${projectId}/file-templates`, headers: auth(pm) })).json() as FileTemplateList
    expect(list.canEdit).toBe(true)
    expect(list.templates.map((x) => [x.scope, x.name])).toEqual([
      ['project', 'Project'],
      ['department', 'Department'],
    ])
  })

  it('limits template uploads per person (review of 1.76.0, L1)', async () => {
    for (let i = 0; i < 20; i++) expect((await send(admin, 'POST', '/admin/file-templates', { key: `k${i}`, name: `T${i}` }, md('x'))).statusCode).toBe(201)
    const over = await send(admin, 'POST', '/admin/file-templates', { key: 'late', name: 'Late' }, md('x'))
    expect(over.statusCode).toBe(429)
    expect(over.headers['retry-after']).toBeDefined()
  })

  it('refuses a duplicate live key, an unknown format and a key change; archiving frees the key', async () => {
    const first = (await send(admin, 'POST', '/admin/file-templates', { key: 'brief', name: 'Brief' }, md('a'))).json() as FileTemplateView
    const dup = await send(admin, 'POST', '/admin/file-templates', { key: 'brief', name: 'Again' }, md('b'))
    expect(dup.statusCode).toBe(409)
    expect(dup.json().reason).toBe('duplicate_key')
    const exe = await send(admin, 'POST', '/admin/file-templates', { key: 'tool', name: 'Tool' }, { name: 'tool.exe', data: Buffer.from('MZ') })
    expect(exe.statusCode).toBe(422)
    expect(exe.json().reason).toBe('template_format')

    const renamed = await send(admin, 'PUT', `/admin/file-templates/${first.id}`, { key: 'other', name: 'Brief' })
    expect(renamed.statusCode).toBe(422)
    expect(renamed.json().reason).toBe('key_fixed')
    const edited = await send(admin, 'PUT', `/admin/file-templates/${first.id}`, { key: 'brief', name: 'Brief v2' }, md('new'))
    expect(edited.statusCode, edited.body).toBe(200)
    expect(edited.json()).toMatchObject({ name: 'Brief v2', version: 2 })

    expect((await app.inject({ method: 'DELETE', url: `/admin/file-templates/${first.id}`, headers: auth(admin) })).statusCode).toBe(204)
    expect((await send(admin, 'POST', '/admin/file-templates', { key: 'brief', name: 'Brief' }, md('c'))).statusCode).toBe(201)
  })
})
