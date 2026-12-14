import { describe, expect, it } from 'vitest'
import { HostError } from '../src/code-hosts/host.js'
import { checkEnvImport } from '../src/projects/check-env-import.js'

/** 1.87.0: Import for the environment for checks, from a repository's committed example files (fake host and values). */
const SECRET = 'not-a-real-secret-Zq7Xw2Vt9Ks4'
const FILES: Record<string, string> = {
  '.env.example': 'NODE_ENV=development\nPORT=3000\nDB_PASSWORD=\n',
  'apps/api/.env.sample': 'API_BASE_URL=http://localhost:8080\nJWT_SECRET=changeme\nPORT=9999\n',
  'apps/api/.env': `API_KEY=${SECRET}\nFEATURE_X=true\n`,
  'config/.env.dist': 'LOG_LEVEL=info\n',
  'README.md': 'PORT=1\n',
}
const dirsOf = (dir: string) => {
  const prefix = dir ? `${dir}/` : ''
  const out = new Map<string, 'file' | 'dir'>()
  for (const p of Object.keys(FILES)) {
    if (!p.startsWith(prefix)) continue
    const rest = p.slice(prefix.length)
    const [head, ...more] = rest.split('/')
    out.set(`${prefix}${head}`, more.length ? 'dir' : 'file')
  }
  return [...out].map(([path, type]) => ({ path, type }))
}
const host = (reads: string[] = []) => ({
  async listDir(_r: unknown, dir: string) {
    const entries = dirsOf(dir)
    if (!entries.length) throw new HostError('not found', 404, 'not_found')
    return { entries, truncated: false }
  },
  async readFile(_r: unknown, path: string) {
    reads.push(path)
    const t = FILES[path]
    if (t === undefined) throw new HostError('not found', 404, 'not_found')
    return t
  },
})
const REPO = { externalId: 1, path: 'team/app' }

describe('checkEnvImport', () => {
  it('reads example files (root, common folders, apps/*), warns about a real .env, blanks secrets, never reads other files', async () => {
    const reads: string[] = []
    const out = await checkEnvImport(host(reads) as never, REPO, 'main', [{ name: 'LOG_LEVEL', value: 'warn' }])
    expect(out.problem).toBeNull()
    expect(out.files).toEqual(['.env.example', 'config/.env.dist', 'apps/api/.env.sample', 'apps/api/.env'])
    expect(out.realFiles).toEqual(['apps/api/.env'])
    expect(reads).not.toContain('README.md')
    const by = Object.fromEntries(out.rows.map((r) => [r.name, r]))
    // The root's value wins over a folder's.
    expect(by.PORT).toMatchObject({ value: '3000', checked: true, sources: ['.env.example', 'apps/api/.env.sample'] })
    expect(by.DB_PASSWORD).toMatchObject({ value: '', secret: true, checked: false })
    expect(by.JWT_SECRET).toMatchObject({ value: '', secret: true, checked: false })
    expect(by.LOG_LEVEL).toMatchObject({ status: 'changed', current: 'warn', checked: false })
    expect(by.API_KEY).toMatchObject({ value: '', secret: true, fromReal: true, checked: false })
    expect(by.FEATURE_X).toMatchObject({ value: '', fromReal: true, checked: false })
    expect(JSON.stringify(out)).not.toContain(SECRET)
  })

  it('no default branch, or a host that cannot be reached', async () => {
    expect((await checkEnvImport(host() as never, REPO, null, [])).problem).toBe('no_default_branch')
    const down = { listDir: async () => { throw new HostError('down', 503, 'unavailable') }, readFile: async () => { throw new HostError('down', 503, 'unavailable') } }
    expect(await checkEnvImport(down as never, REPO, 'main', [])).toMatchObject({ problem: 'host_unavailable', rows: [] })
  })
})
