import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Fetch } from '../src/api.js'
import { REPO_SYNC_MS, repoSync } from '../src/auto-repos.js'
import { resolveConfig } from '../src/config.js'
import { fakeExecutor } from '../src/executors/index.js'
import { runInstances } from '../src/scheduler.js'
import { FakeCore } from './fake-core.js'
import { tempDir, TOKEN } from './helpers.js'

const HOST = 'gitlab.example.invalid'
const repo = (path: string, projects = ['App']) => ({ path, host: HOST, webUrl: `https://${HOST}/${path}`, cloneUrl: `https://${HOST}/${path}.git`, projects })
const url = (path: string) => ({ cloneUrl: `https://${HOST}/${path}.git` })
const runner = { id: '00000000-0000-4000-8000-0000000000d1', name: 'laptop', kind: 'dev-machine', accountType: 'org-plan', capabilities: ['code-change'], mode: 'unattended', maxConcurrent: 2 }

let tmp: ReturnType<typeof tempDir>
let path: string
let env: NodeJS.ProcessEnv
let lines: string[]
/** Repositories core lists, by the host of the instance's coreUrl. */
let linked: Record<string, ReturnType<typeof repo>[]>
let kind: string
let asked: { url: string; auth?: string }[]
let whileAsking: () => void

beforeEach(() => {
  tmp = tempDir()
  path = join(tmp.dir, 'cfg', 'config.json')
  mkdirSync(join(tmp.dir, 'cfg'))
  env = { YODA_RUNNER_CONFIG: path }
  lines = []
  linked = {}
  kind = 'dev-machine'
  asked = []
  whileAsking = () => undefined
})
afterEach(() => {
  tmp.remove()
})

const core: Fetch = async (input, init) => {
  const u = new URL(String(input))
  asked.push({ url: u.toString(), auth: (init?.headers as Record<string, string>).authorization })
  whileAsking()
  return new Response(JSON.stringify({ runner: { ...runner, kind }, repos: linked[u.hostname] ?? [], serverTime: new Date().toISOString() }), { status: 200 })
}
const log = (l: string) => void lines.push(l)
const instance = (name: string, extra: Record<string, unknown> = {}) => ({ name, coreUrl: `https://${name}.example.invalid`, token: `${TOKEN}${name}`, ...extra })
const save = (file: Record<string, unknown>) => writeFileSync(path, JSON.stringify({ version: 2, ...file }))
const saved = () => JSON.parse(readFileSync(path, 'utf8')) as { [k: string]: unknown; instances: { [k: string]: unknown; repos?: Record<string, unknown> }[] }

describe('repoSync', () => {
  it('adds newly linked repositories to each instance, in memory and in the file, and keeps the rest', async () => {
    const manual = { [`${HOST}/group/app`]: { clonePath: '/src/app' }, 'group/old': { clonePath: '/src/old' }, 'other/unlinked': url('other/unlinked') }
    save({ executor: 'codex', custom: { kept: 1 }, instances: [instance('one', { repos: manual, pollSeconds: 45 }), instance('two')] })
    linked = { 'one.example.invalid': [repo('group/app'), repo('group/old'), repo('group/new', ['App', 'Lib\nfake line'])], 'two.example.invalid': [repo('team/two')] }
    const { instances } = resolveConfig(env)
    const sync = repoSync({ env, fetch: core })
    for (const cfg of instances) await sync(cfg, log)

    expect(asked).toEqual(['one', 'two'].map((n) => ({ url: `https://${n}.example.invalid/runner/info`, auth: `Bearer ${TOKEN}${n}` })))
    expect(instances[0]!.repos).toEqual({ ...manual, [`${HOST}/group/new`]: url('group/new') })
    expect(instances[1]!.repos).toEqual({ [`${HOST}/team/two`]: url('team/two') })
    expect(saved()).toEqual({
      version: 2,
      executor: 'codex',
      custom: { kept: 1 },
      instances: [instance('one', { repos: { ...manual, [`${HOST}/group/new`]: url('group/new') }, pollSeconds: 45 }), instance('two', { repos: { [`${HOST}/team/two`]: url('team/two') } })],
    })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain(`yoda-runner: added repo ${HOST}/group/new (linked to project App, Lib fake line)`)
    expect(lines.join()).not.toContain(TOKEN)

    // Nothing new: no line, and the file is not written.
    const before = statSync(path).ino
    for (const cfg of instances) await sync(cfg, log)
    expect(lines).toHaveLength(2)
    expect(statSync(path).ino).toBe(before)
  })

  it('does nothing when autoRepos is off, in the config or the environment, and reads the config each time', async () => {
    linked = { 'one.example.invalid': [repo('group/new')] }
    save({ autoRepos: false, instances: [instance('one')] })
    const cfg = resolveConfig(env).instances[0]!
    const sync = repoSync({ env, fetch: core })
    await sync(cfg, log)
    save({ instances: [instance('one')] })
    env.YODA_RUNNER_AUTO_REPOS = '0'
    await sync(cfg, log)
    expect([asked, lines, cfg.repos]).toEqual([[], [], {}])

    save({ autoRepos: false, instances: [instance('one')] })
    env.YODA_RUNNER_AUTO_REPOS = '1'
    await sync(cfg, log)
    expect(Object.keys(cfg.repos)).toEqual([`${HOST}/group/new`])
  })

  it('leaves out autoReposOff, clone URLs that are not http(s), and an infra runner', async () => {
    linked = { 'one.example.invalid': [repo('group/a'), repo('group/b'), { ...repo('group/c'), cloneUrl: 'ext::sh -c id' }] }
    save({ autoReposOff: [`${HOST}/group/a`, 'group/b'], instances: [instance('one')] })
    const cfg = resolveConfig(env).instances[0]!
    await repoSync({ env, fetch: core })(cfg, log)
    save({ instances: [instance('one')] })
    kind = 'infra'
    await repoSync({ env, fetch: core })(cfg, log)
    expect([cfg.repos, lines]).toEqual([{}, []])
  })

  it('merges with a change another process made while core answered', async () => {
    linked = { 'one.example.invalid': [repo('group/a'), repo('group/b')] }
    save({ instances: [instance('one')] })
    const cfg = resolveConfig(env).instances[0]!
    whileAsking = () => save({ executor: 'opencode', instances: [instance('one', { repos: { 'group/a': { clonePath: '/src/a' } } })] })
    await repoSync({ env, fetch: core })(cfg, log)
    expect(saved()).toMatchObject({ executor: 'opencode', instances: [{ repos: { 'group/a': { clonePath: '/src/a' }, [`${HOST}/group/b`]: url('group/b') } }] })
    expect(cfg.repos).toEqual({ [`${HOST}/group/a`]: { clonePath: '/src/a' }, [`${HOST}/group/b`]: url('group/b') })
  })

  it('logs an unreachable core or a broken config once, and again after it worked', async () => {
    save({ instances: [instance('one')] })
    const cfg = resolveConfig(env).instances[0]!
    let down = true
    const sync = repoSync({ env, fetch: async (i, o) => (down ? Promise.reject(new Error('ECONNREFUSED')) : core(i, o)) })
    await sync(cfg, log)
    await sync(cfg, log)
    expect(lines).toEqual([expect.stringContaining('cannot look for linked repositories now')])
    down = false
    await sync(cfg, log)
    down = true
    await sync(cfg, log)
    expect(lines).toHaveLength(2)
    writeFileSync(path, `{ "token": "${TOKEN}`)
    await sync(cfg, log)
    await sync(cfg, log)
    expect(lines).toHaveLength(3)
    expect(lines.join()).not.toContain(TOKEN)
  })

  it('works from memory while the config is locked, says so once, and saves later', async () => {
    linked = { 'one.example.invalid': [repo('group/new')] }
    save({ instances: [instance('one')] })
    const cfg = resolveConfig(env).instances[0]!
    const sync = repoSync({ env, fetch: core })
    writeFileSync(`${path}.lock`, '')
    const started = Date.now()
    await sync(cfg, log)
    await sync(cfg, log)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(Object.keys(cfg.repos)).toEqual([`${HOST}/group/new`])
    expect(saved().instances[0]!.repos).toBeUndefined()
    expect(lines).toEqual([expect.stringContaining('added repo'), expect.stringContaining('the config cannot be saved')])
    // A crashed writer's lock is taken over; the repository is saved without a second "added" line.
    utimesSync(`${path}.lock`, new Date(0), new Date(0))
    await sync(cfg, log)
    await sync(cfg, log)
    expect(saved().instances[0]!.repos).toEqual({ [`${HOST}/group/new`]: url('group/new') })
    expect(lines).toHaveLength(2)
  })

  it('makes no config file for an instance that comes from the environment', async () => {
    linked = { 'one.example.invalid': [repo('group/new')] }
    Object.assign(env, { YODA_CORE_URL: 'https://one.example.invalid', YODA_RUNNER_TOKEN: TOKEN })
    const cfg = resolveConfig(env).instances[0]!
    await repoSync({ env, fetch: core })(cfg, log)
    expect(Object.keys(cfg.repos)).toEqual([`${HOST}/group/new`])
    expect(existsSync(path)).toBe(false)
    expect(lines).toHaveLength(1)
  })
})

describe('the poll loop', () => {
  it('advertises a repository linked while it runs, without a restart', async () => {
    save({ executor: 'fake', workRoot: join(tmp.dir, 'work'), instances: [instance('one')] })
    const fake = new FakeCore()
    const stop = new AbortController()
    let clock = 0
    let polls = 0
    const code = await runInstances({
      instances: resolveConfig(env).instances,
      maxConcurrent: 1,
      connect: () => fake.connect(),
      executor: () => fakeExecutor(() => ({ ok: true, summary: 'Done.', needsHuman: false })),
      log,
      signal: stop.signal,
      now: () => clock,
      syncRepos: repoSync({ env, fetch: core }),
      sleep: async () => {
        await new Promise((r) => setTimeout(r, 30))
        polls++
        if (polls === 1) linked = { 'one.example.invalid': [repo('group/new')] }
        if (polls === 2) clock += REPO_SYNC_MS
        if (polls === 4) stop.abort()
      },
    })
    expect(code).toBe(0)
    // Asked at the first poll and again after the interval (poll 3), so poll 4 has it.
    expect(asked).toHaveLength(2)
    expect(fake.named('list_available_tasks').map((c) => (c.args.agent as { repos: string[] }).repos)).toEqual([[], [], [], [`${HOST}/group/new`]])
  })
})
