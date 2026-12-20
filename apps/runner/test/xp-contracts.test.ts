import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { safeJoin, writeXpContracts } from '../src/xp-contracts.js'

/** Phase C (core 1.112.0): contract files of related projects, written read-only beside the worktree. */
describe('xp contracts', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'xp-contracts-'))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('safeJoin keeps paths inside the folder', () => {
    expect(safeJoin(root, 'schema.graphql')).toBe(join(root, 'schema.graphql'))
    expect(safeJoin(root, 'api/v1/openapi.yml')).toBe(join(root, 'api/v1/openapi.yml'))
    expect(safeJoin(root, '../escape')).toBeNull()
    expect(safeJoin(root, 'a/../../escape')).toBeNull()
    expect(safeJoin(root, '/etc/passwd')).toBeNull()
    expect(safeJoin(root, 'a\0b')).toBeNull()
    expect(safeJoin(root, '')).toBeNull()
  })

  it('writes each repository read-only; unsafe paths become missing', async () => {
    const out = await writeXpContracts(root, [
      {
        projectId: '00000000-0000-4000-8000-000000000001',
        projectName: 'nuxt-commons',
        relation: 'uses_library',
        repos: [{ repoPath: 'dept/nuxt-commons', ref: 'v2.4.0', files: [{ path: 'types/index.d.ts', content: 'export {}' }, { path: '../x', content: 'no' }], missing: ['big.graphql'] }],
      },
    ])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ label: 'nuxt-commons / dept/nuxt-commons', ref: 'v2.4.0', files: ['types/index.d.ts'], missing: ['big.graphql', '../x'] })
    expect(out[0]!.dir).toBe(join(root, 'nuxt-commons--dept-nuxt-commons'))
    const file = join(out[0]!.dir, 'types/index.d.ts')
    expect(await readFile(file, 'utf8')).toBe('export {}')
    expect((await stat(file)).mode & 0o222).toBe(0)
  })
})
