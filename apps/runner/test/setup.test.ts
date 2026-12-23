import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ApiError, normalizeUrl, pairRunner, runnerInfo, type Fetch } from '../src/api.js'
import { linePrompter, type Prompter } from '../src/prompt-io.js'
import { instanceNameFor, parseChoice, runSetup } from '../src/setup.js'
import { tempDir, TOKEN } from './helpers.js'

const RUNNER = { id: '00000000-0000-4000-8000-0000000000d1', name: 'laptop', kind: 'dev-machine', accountType: 'org-plan', capabilities: ['code-change'], mode: 'unattended', maxConcurrent: 2 }
const REPOS = [
  { path: 'group/app', host: 'gitlab.example.invalid', webUrl: 'https://gitlab.example.invalid/group/app', cloneUrl: 'https://gitlab.example.invalid/group/app.git', projects: ['App'] },
  { path: 'group/lib', host: 'gitlab.example.invalid', webUrl: 'https://gitlab.example.invalid/group/lib', cloneUrl: 'https://gitlab.example.invalid/group/lib.git', projects: ['App', 'Lib'] },
]

/** A stand-in for core behind the portal's /api: pairing (code ABCD-2345), and /runner/info for the paired token. */
function fakeCore(opts: { apiPrefix?: string; coreUrl?: string | null; serverSkewMs?: number } = {}) {
  const prefix = opts.apiPrefix ?? '/api'
  const calls: { method: string; url: string; auth?: string; body?: string }[] = []
  const f: Fetch = async (input, init) => {
    const url = new URL(String(input))
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization
    calls.push({ method: init?.method ?? 'GET', url: url.toString(), auth, body: init?.body as string | undefined })
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (!url.pathname.startsWith(prefix)) return new Response('<html>not found</html>', { status: 404 })
    const path = url.pathname.slice(prefix.length)
    if (path === '/runner-pairing' && init?.method === 'POST') {
      const { code } = JSON.parse(String(init.body)) as { code: string }
      if (code.toUpperCase().replace('-', '') !== 'ABCD2345') return json(401, { error: 'invalid_code' })
      return json(200, { token: TOKEN, coreUrl: opts.coreUrl ?? null, runner: RUNNER })
    }
    if (path === '/runner/info') {
      if (auth !== `Bearer ${TOKEN}`) return json(401, { error: 'unauthorized' })
      return json(200, { runner: RUNNER, repos: REPOS, serverTime: new Date(Date.now() + (opts.serverSkewMs ?? 0)).toISOString() })
    }
    return json(404, { error: 'not_found' })
  }
  return { f, calls }
}

/** Scripted answers, one per question, in order. */
function answers(lines: string[]): Prompter {
  const input = new PassThrough()
  input.end(lines.map((l) => `${l}\n`).join(''))
  return linePrompter(input, new PassThrough())
}

let tmp: ReturnType<typeof tempDir>
let path: string
let said: string[]
beforeEach(() => {
  tmp = tempDir()
  path = join(tmp.dir, 'cfg', 'config.json')
  said = []
})
afterEach(() => tmp.remove())

const deps = (prompter: Prompter, f: Fetch, extra: Partial<Parameters<typeof runSetup>[0]> = {}) => ({
  env: { YODA_RUNNER_CONFIG: path },
  prompter,
  say: (l: string) => void said.push(l),
  fetch: f,
  has: (cmd: string) => cmd === 'claude',
  isGitDir: (dir: string) => dir.endsWith('/src/app'),
  ...extra,
})

describe('helpers', () => {
  it('normalizes URLs, names instances after their host, and parses repo choices', () => {
    expect(normalizeUrl('yoda.example.org/')).toBe('https://yoda.example.org')
    expect(normalizeUrl('http://localhost:3000/#x')).toBe('http://localhost:3000')
    expect(() => normalizeUrl('ftp://x')).toThrow(ApiError)
    expect(instanceNameFor('https://Yoda.example.org', [])).toBe('yoda')
    expect(instanceNameFor('https://yoda.example.org', ['yoda'])).toBe('yoda-2')
    expect(instanceNameFor('http://localhost:3000', [])).toBe('default')
    expect(instanceNameFor('http://127.0.0.1:18090', [])).toBe('default')
    expect(parseChoice('', 3)).toEqual([])
    expect(parseChoice('all', 3)).toEqual([0, 1, 2])
    expect(parseChoice('3, 1', 3)).toEqual([0, 2])
    expect(parseChoice('1-2', 3)).toEqual([0, 1])
    expect(parseChoice('4', 3)).toBeNull()
    expect(parseChoice('x', 3)).toBeNull()
  })
})

describe('pairRunner / runnerInfo', () => {
  it('pairs through the portal /api and uses it as core URL unless core names RUNNER_CORE_URL', async () => {
    const a = fakeCore()
    expect(await pairRunner('https://yoda.example.invalid', 'abcd-2345', a.f)).toMatchObject({ token: TOKEN, coreUrl: 'https://yoda.example.invalid/api', runner: { name: 'laptop' } })
    const b = fakeCore({ coreUrl: 'https://yoda-core.example.invalid' })
    expect((await pairRunner('yoda.example.invalid', 'ABCD-2345', b.f)).coreUrl).toBe('https://yoda-core.example.invalid')
  })

  it('falls back to core itself (no /api), and explains a wrong code', async () => {
    const direct = fakeCore({ apiPrefix: '' })
    expect((await pairRunner('http://localhost:4000', 'ABCD-2345', direct.f)).coreUrl).toBe('http://localhost:4000')
    await expect(pairRunner('https://yoda.example.invalid', 'WXYZ-2345', fakeCore().f)).rejects.toThrow(/wrong, used or expired/)
    const nothing: Fetch = async () => new Response('', { status: 404 })
    await expect(pairRunner('https://elsewhere.example.invalid', 'ABCD-2345', nothing)).rejects.toThrow(/no Yoda pairing endpoint/)
    const down: Fetch = async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } })
    }
    await expect(pairRunner('https://gone.example.invalid', 'ABCD-2345', down)).rejects.toThrow(/cannot reach .*ENOTFOUND/)
  })

  it('runnerInfo sends the token and maps 401', async () => {
    const { f, calls } = fakeCore()
    const info = await runnerInfo({ coreUrl: 'https://yoda.example.invalid/api', token: TOKEN }, f)
    expect(info.repos).toHaveLength(2)
    expect(calls[0]!.auth).toBe(`Bearer ${TOKEN}`)
    await expect(runnerInfo({ coreUrl: 'https://yoda.example.invalid/api', token: 'yoda_rt_wrong' }, f)).rejects.toMatchObject({ code: 'unauthorized' })
  })
})

describe('runSetup', () => {
  it('pairs, asks executor, repos and limits, and saves the instance privately', async () => {
    const { f } = fakeCore()
    // name, executor, repos "1,2", app: existing clone, lib: clone, max
    const p = answers(['', '', '1,2', '~/src/app', '', '1'])
    expect(await runSetup(deps(p, f), { url: 'https://yoda.example.invalid', code: 'ABCD-2345' })).toBe(0)
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    expect(saved).toEqual({
      version: 2,
      executor: 'claude',
      instances: [
        {
          name: 'yoda',
          coreUrl: 'https://yoda.example.invalid/api',
          token: TOKEN,
          repos: {
            'gitlab.example.invalid/group/app': { clonePath: '~/src/app' },
            'gitlab.example.invalid/group/lib': { cloneUrl: 'https://gitlab.example.invalid/group/lib.git' },
          },
          maxConcurrent: 1,
        },
      ],
    })
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(said.join('\n')).not.toContain(TOKEN)
    expect(said.join('\n')).toMatch(/connected to .* as "laptop"/)
  })

  it('without a terminal takes the defaults: every repo cloned, the portal limit', async () => {
    const { f } = fakeCore()
    const { defaultsPrompter } = await import('../src/prompt-io.js')
    expect(await runSetup(deps(defaultsPrompter(), f), { url: 'https://yoda.example.invalid', code: 'ABCD-2345' })).toBe(0)
    const inst = JSON.parse(readFileSync(path, 'utf8')).instances[0]
    expect(Object.keys(inst.repos)).toEqual(['gitlab.example.invalid/group/app', 'gitlab.example.invalid/group/lib'])
    expect(inst.maxConcurrent).toBe(2)
  })

  it('adds a second instance next to a migrated one and sets the global cap', async () => {
    writeFileSync(join(tmp.dir, 'x'), '')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(tmp.dir, 'cfg'))
    writeFileSync(path, JSON.stringify({ coreUrl: 'https://old.example.invalid', token: TOKEN, maxConcurrent: 1 }))
    const { f } = fakeCore()
    const p = answers(['lab', '', '1'])
    expect(await runSetup(deps(p, f), { url: 'https://yoda.example.invalid', code: 'ABCD-2345', add: true })).toBe(0)
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    expect(saved.instances.map((i: { name: string }) => i.name)).toEqual(['default', 'lab'])
    expect(saved.maxConcurrent).toBe(3)
    expect(said.join('\n')).toMatch(/moved .* multi-instance/)
  })

  it('rerunning setup on a configured runner offers to change the coding agent and keeps everything else', async () => {
    const { f } = fakeCore()
    const first = {
      version: 2,
      executor: 'claude',
      maxTurnsMinutes: 45,
      codexHome: '/home/runner/.config/yoda-runner/codex-home',
      agentTools: { python: ['sandbox'] },
      instances: [
        {
          name: 'yoda',
          coreUrl: 'https://yoda.example.invalid/api',
          token: TOKEN,
          repos: { 'gitlab.example.invalid/group/app': { clonePath: '/existing/app' } },
          maxConcurrent: 1,
        },
      ],
    }
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(tmp.dir, 'cfg'), { recursive: true })
    writeFileSync(path, JSON.stringify(first, null, 2))
    // Change instance (Enter), URL (default), code, change agent y, codex, repo choice none, max (default)
    const p = answers(['', '', 'ABCD-2345', 'y', 'codex', 'none', ''])
    expect(await runSetup(deps(p, f), {})).toBe(0)
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    expect(saved).toEqual({
      ...first,
      executor: 'codex',
      instances: [
        {
          ...first.instances[0]!,
          name: 'yoda',
          coreUrl: 'https://yoda.example.invalid/api',
          token: TOKEN,
          repos: first.instances[0]!.repos,
          maxConcurrent: 1,
        },
      ],
    })
    const text = said.join('\n')
    expect(text).toContain('coding agent')
    expect(text).toContain('@openai/codex@0.179.0')
    expect(text).toContain('CODEX_HOME=/home/runner/.config/yoda-runner/codex-home codex login')
  })

  it('rerunning pair on a configured runner updates that instance and offers to change the coding agent', async () => {
    const { f } = fakeCore()
    const original = {
      version: 2,
      executor: 'claude',
      extraArgs: ['--model', 'sonnet'],
      instances: [
        {
          name: 'yoda',
          coreUrl: 'https://yoda.example.invalid/api',
          token: TOKEN,
          repos: {
            'gitlab.example.invalid/group/app': { clonePath: '/existing/app' },
            'gitlab.example.invalid/group/lib': { clonePath: '/existing/lib' },
          },
          maxConcurrent: 1,
        },
      ],
    }
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(tmp.dir, 'cfg'), { recursive: true })
    writeFileSync(path, JSON.stringify(original, null, 2))
    // Change agent y, choose codex, max default
    const p = answers(['y', 'codex', ''])
    expect(await runSetup(deps(p, f), { url: 'https://yoda.example.invalid', code: 'ABCD-2345' })).toBe(0)
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    expect(saved.executor).toBe('codex')
    expect(saved.extraArgs).toEqual(['--model', 'sonnet'])
    expect(saved.instances).toHaveLength(1)
    expect(saved.instances[0]).toEqual(original.instances[0])
    expect(said.join('\n')).toContain('sign Codex in')
  })

  it('without a terminal or with --yes a rerun keeps the current coding agent', async () => {
    const { f } = fakeCore()
    const original = {
      version: 2,
      executor: 'claude',
      maxTurnsMinutes: 45,
      instances: [
        {
          name: 'yoda',
          coreUrl: 'https://yoda.example.invalid/api',
          token: TOKEN,
          repos: {
            'gitlab.example.invalid/group/app': { clonePath: '/existing/app' },
            'gitlab.example.invalid/group/lib': { clonePath: '/existing/lib' },
          },
          maxConcurrent: 1,
        },
      ],
    }
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(tmp.dir, 'cfg'), { recursive: true })
    writeFileSync(path, JSON.stringify(original, null, 2))
    const { defaultsPrompter } = await import('../src/prompt-io.js')
    expect(await runSetup(deps(defaultsPrompter(), f), { url: 'https://yoda.example.invalid', code: 'ABCD-2345' })).toBe(0)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(original)
    expect(said.join('\n')).not.toContain('Change the coding agent')
  })

  it('accepts a token typed instead of a code, and reports a rejected one', async () => {
    const { f } = fakeCore()
    const p = answers(['https://yoda.example.invalid', TOKEN, '', '', '', ''])
    expect(await runSetup(deps(p, f))).toBe(0)
    expect(JSON.parse(readFileSync(path, 'utf8')).instances[0].coreUrl).toBe('https://yoda.example.invalid/api')
    said = []
    expect(await runSetup(deps(answers([]), f), { url: 'https://yoda.example.invalid', token: 'yoda_rt_wrong', add: true })).toBe(1)
    expect(said.join('\n')).toMatch(/rejected the runner token/)
  })
})
