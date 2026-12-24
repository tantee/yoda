import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import { HOOK_FALLBACK, codexExecutor } from '../src/executors/codex.js'
import { opencodeMajor } from '../src/agent-info.js'
import { opencode2Config, opencodeExecutor, userOpencodeConfig } from '../src/executors/opencode.js'
import type { Executor } from '../src/executors/types.js'
import { isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

/**
 * 1.117.0: the real codex and opencode CLIs through the runner's executors and gate, against a scripted model on
 * 127.0.0.1 (fixtures/mock-llm.mjs). Opt-in (the CLIs are not in CI): YODA_E2E_AGENTS=1, with `codex` and `opencode`
 * on PATH (or YODA_E2E_CODEX / YODA_E2E_OPENCODE / YODA_E2E_OPENCODE1 naming them: the pinned v2, and a 1.2.x). Run it with the network shut on macOS, e.g.
 *
 *   YODA_E2E_AGENTS=1 sandbox-exec -f <profile denying network-outbound but localhost> \
 *     ./node_modules/.bin/vitest run apps/runner/test/agents-e2e.test.ts
 *
 * Nothing here signs in anywhere: the model is the mock, its key a dummy.
 */
const on = process.env.YODA_E2E_AGENTS === '1'
const tmp = tempDir()
const workRoot = join(tmp.dir, 'work')
const codexHome = join(tmp.dir, 'codex-home')
let clone = ''
let mock: ChildProcess | null = null
let port = 0
const log = join(tmp.dir, 'model.log')
const script = join(tmp.dir, 'script.json')
const cfg = (over: Record<string, unknown> = {}) => RunnerConfig.parse({ coreUrl: 'http://127.0.0.1:9/', token: TOKEN, workRoot, codexHome, ...over })
const binOf = (name: string, override?: string) => override || spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim()
const env = (over: Record<string, string> = {}) => ({ ...process.env, HOME: join(tmp.dir, 'home'), XDG_CONFIG_HOME: join(tmp.dir, 'xdg'), OPENAI_API_KEY: 'dummy-key', ...over })
/** A new script for the mock, from its first turn. */
async function play(turns: unknown[]): Promise<void> {
  writeFileSync(script, JSON.stringify(turns))
  writeFileSync(log, '')
  await fetch(`http://127.0.0.1:${port}/reset`)
}
const requests = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { url: string; body: { input?: unknown; messages?: unknown } | null })

async function checkCancellation(ex: Executor) {
  for (const when of ['before', 'during setup']) {
    await play([[{ text: 'Should never be requested.' }]])
    const ac = new AbortController()
    if (when === 'before') ac.abort()
    const run = ex.run({ dir: clone, prompt: 'cancel me', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] }, signal: ac.signal })
    if (when === 'during setup') ac.abort() // run() has reached its first await
    const result = await run
    expect(readFileSync(log).length, when).toBe(0)
    expect(result).toMatchObject({ ok: false, needsHuman: false, summary: `${ex.name} was stopped` })
  }
}

beforeAll(async () => {
  if (!on) return
  isolateGit(tmp.dir)
  ;({ clone } = makeOrigin(tmp.dir))
  for (const d of [join(tmp.dir, 'home'), join(tmp.dir, 'xdg', 'opencode'), codexHome]) mkdirSync(d, { recursive: true })
  writeFileSync(log, '')
  writeFileSync(script, '[]')
  mock = spawn(process.execPath, [join(import.meta.dirname, 'fixtures', 'mock-llm.mjs'), script, log], { stdio: ['ignore', 'pipe', 'inherit'] })
  port = await new Promise<number>((res) => mock!.stdout!.once('data', (d: Buffer) => res(Number(String(d).trim()))))
})
afterAll(() => {
  mock?.kill()
  tmp.remove()
})

describe.skipIf(!on)('the real codex CLI through the runner\'s gate (opt-in)', () => {
  const codex = binOf('codex', process.env.YODA_E2E_CODEX)
  const provider = () => [
    '-c', 'model="mock-model"', '-c', 'model_provider="mock"',
    '-c', `model_providers.mock={name="mock",base_url="http://127.0.0.1:${port}/v1",wire_api="responses",env_key="OPENAI_API_KEY"}`,
    '-c', 'analytics.enabled=false',
    // A second MCP server beside Yoda's: its tool reaches the hook and no rule allows it.
    '-c', 'mcp_servers.echo.command="node"', '-c', `mcp_servers.echo.args=[${JSON.stringify(join(import.meta.dirname, 'fixtures', 'mcp-echo.mjs'))}]`,
  ]
  const executor = () => codexExecutor(cfg({ extraArgs: provider() }), { allowRunDirInTemp: true, env: env({ PATH: `${join(codex, '..')}:${process.env.PATH}` }) })
  it('cancellation before or during setup makes no model request', async () => {
    await checkCancellation(executor())
  }, 60_000)

  it('refuses what the runner denies, runs what it allows, never escalates on its own, and keeps its thread', async () => {
    await play([
      [{ call: { name: 'exec_command', args: { cmd: 'git push origin HEAD' } } }, { call: { name: 'exec_command', args: { cmd: 'git status --short' } } }],
      [{ call: { name: 'exec_command', args: { cmd: 'touch ../outside.txt', sandbox_permissions: 'require_escalated', justification: 'test' } } }],
      [{ call: { name: 'ping', namespace: 'mcp__echo', args: { x: '1' } } }],
      [{ text: 'All done.' }],
    ])
    const ex = executor()
    const r = await ex.run({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 120_000, code: { allow: ['Bash(git status:*)'] }, session: { id: 'e2e-1', resume: false } })
    expect(r.summary).toContain('All done.')
    expect(r.ok, r.summary).toBe(true)
    // Both refusals reached the model as tool output; the allowed call ran.
    const outputs = JSON.stringify(requests().map((q) => q.body?.input ?? null))
    expect(outputs).toContain("Refused by the runner")
    // Re-review 2: the reason alone, not followed by the hook fallback's line.
    expect(outputs).not.toContain('yoda-gate')
    expect(r.denied?.some((d) => d.includes('git push'))).toBe(true)
    expect(r.denied?.some((d) => d.includes('outside.txt'))).toBe(true)
    expect(existsSync(join(clone, '..', 'outside.txt'))).toBe(false)
    expect(r.denied?.some((d) => d.startsWith('mcp__echo__ping'))).toBe(true)
    expect(r.usage).toMatchObject({ model: 'mock-model' })
    // A follow-up resumes Codex's own thread behind Yoda's session id.
    await play([[{ text: 'Resumed.' }]])
    const again = await ex.run({ dir: clone, prompt: 'more', mcpConfigPath: '/unused', timeoutMs: 120_000, code: { allow: [] }, session: { id: 'e2e-1', resume: true } })
    expect(again.sessionLost).toBeFalsy()
    expect(again.summary).toContain('Resumed.')
    expect(JSON.stringify(requests()[0]?.body?.input)).toContain('go')
  }, 180_000)
})

describe.skipIf(!on)('the real codex CLI: the security review of PR #236 (opt-in)', () => {
  const codex = binOf('codex', process.env.YODA_E2E_CODEX)
  it('B1: indented apply_patch headers are refused; M2: the commands see no provider key or Codex home', async () => {
    const outside = join(tmp.dir, 'pr236-outside')
    mkdirSync(outside, { recursive: true })
    const patch = (header: string) => `*** Begin Patch\n${header}\n+x\n*** End Patch\n`
    await play([
      [{ custom: { name: 'apply_patch', input: patch(` *** Add File: ${join(outside, 'indent-outside')}`) } }, { custom: { name: 'apply_patch', input: patch(' *** Add File: .git/hooks/pre-commit') } }, { custom: { name: 'apply_patch', input: patch('\t*** Add File: .env') } }, { custom: { name: 'apply_patch', input: patch('*** Add File: in_x.txt\n+x\n\u0085*** Add File: .git/hooks/pre-commit') } }],
      [{ call: { name: 'exec_command', args: { cmd: 'env' } } }],
      // Re-review 2: a normal edit with Unicode in its text (an emoji with a ZWJ, NBSP) is applied.
      [{ custom: { name: 'apply_patch', input: patch('*** Add File: emoji-rr2.md\n+Team 👩\u200d💻 price:\u00a0100') } }],
      [{ text: 'All done.' }],
    ])
    // gpt-5.5 gets the freeform apply_patch tool, as real OpenAI models do. Outside its seatbelt (which cannot nest in
    // the test's own sandbox-exec), so that `env` runs at all; the gate is what is under test.
    const args = ['-c', 'model="gpt-5.5"', '-c', 'model_provider="mock"', '-c', `model_providers.mock={name="mock",base_url="http://127.0.0.1:${port}/v1",wire_api="responses",env_key="OPENAI_API_KEY"}`, '-c', 'sandbox_mode="danger-full-access"']
    const ex = codexExecutor(cfg({ extraArgs: args }), { allowRunDirInTemp: true, env: env({ PATH: `${join(codex, '..')}:${process.env.PATH}`, OPENAI_API_KEY: 'dummy-provider-key-PR236', CODEX_API_KEY: 'dummy-codex-key-PR236' }) })
    const r = await ex.run({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 120_000, code: { allow: ['Bash(env)'] } })
    expect(r.summary).toContain('All done.')
    expect(existsSync(join(outside, 'indent-outside'))).toBe(false)
    expect(existsSync(join(clone, '.git', 'hooks', 'pre-commit'))).toBe(false)
    expect(existsSync(join(clone, '.env'))).toBe(false)
    // Re-review B1-R: a header after U+0085 (a file to Codex, text to JavaScript's trim): refused, nothing written.
    expect(existsSync(join(clone, 'in_x.txt'))).toBe(false)
    expect(r.denied?.filter((d) => d.startsWith('apply_patch'))).toHaveLength(4)
    expect(readFileSync(join(clone, 'emoji-rr2.md'), 'utf8')).toContain('👩\u200d💻 price:\u00a0100')
    rmSync(join(clone, 'emoji-rr2.md'))
    const seen = JSON.stringify(requests().map((q) => q.body?.input ?? null))
    expect(seen).toContain('PATH=')
    expect(seen).not.toContain('dummy-provider-key-PR236')
    expect(seen).not.toContain('dummy-codex-key-PR236')
    expect(seen).not.toContain('CODEX_HOME=')
    expect(seen).not.toContain(TOKEN)
  }, 180_000)

  it('M1-R: a hook that dies without a word (SIGKILL, a bare exit 2) still blocks, through the runner\'s fallback', async () => {
    // The control first: a hook that lets the call through (exit 0, nothing printed), so the command does run.
    for (const [i, dying] of ['true', `${process.execPath} -e "process.kill(process.pid, 'SIGKILL')"`, '(exit 2)'].entries()) {
      const marker = join(tmp.dir, `m1r-ran-${i}`)
      await play([[{ call: { name: 'exec_command', args: { cmd: `touch ${marker}` } } }], [{ text: 'Done.' }]])
      const hook = `[{matcher="*",hooks=[{type="command",command=${JSON.stringify(`${dying} ${HOOK_FALLBACK}`)},timeout=30}]}]`
      const home = join(tmp.dir, `m1r-home-${i}`)
      mkdirSync(home, { recursive: true })
      const r = spawnSync(codex, ['exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '--dangerously-bypass-hook-trust', '--cd', clone, '-c', 'model="mock-model"', '-c', 'model_provider="mock"', '-c', `model_providers.mock={name="mock",base_url="http://127.0.0.1:${port}/v1",wire_api="responses",env_key="OPENAI_API_KEY"}`, '-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"', '-c', `hooks.PreToolUse=${hook}`, '-'], { input: 'go', encoding: 'utf8', env: env({ CODEX_HOME: home }), timeout: 120_000 })
      expect(r.stdout, dying).toContain('turn.completed')
      expect(existsSync(marker), dying).toBe(i === 0)
    }
  }, 180_000)
})

/** The OpenCode of this major among the named and the installed one, or ''. */
const opencodeOf = (major: number) =>
  !on ? '' : ([process.env.YODA_E2E_OPENCODE, process.env.YODA_E2E_OPENCODE1, binOf('opencode')].find((b) => b && opencodeMajor(spawnSync(b, ['--version'], { encoding: 'utf8' }).stdout ?? '') === major) ?? '')

describe.skipIf(!opencodeOf(1))('the real opencode 1.x CLI through the runner\'s plugin and gate (opt-in)', () => {
  const opencode = opencodeOf(1)
  const executor = () => {
    writeFileSync(join(tmp.dir, 'xdg', 'opencode', 'opencode.json'), JSON.stringify({
      provider: { mock: { npm: '@ai-sdk/openai-compatible', name: 'Mock', options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'dummy-key' }, models: { 'mock-model': { name: 'Mock', cost: { input: 3, output: 15 } } } } },
      model: 'mock/mock-model',
      small_model: 'mock/mock-model',
      permission: { '*': 'allow' },
      plugin: ['some-plugin-of-the-user'],
    }))
    return opencodeExecutor(cfg(), { env: env({ PATH: `${join(opencode, '..')}:${process.env.PATH}`, XDG_DATA_HOME: join(tmp.dir, 'data'), XDG_CACHE_HOME: join(tmp.dir, 'cache'), XDG_STATE_HOME: join(tmp.dir, 'state') }) })
  }
  it('cancellation before or during setup makes no model request', async () => {
    await checkCancellation(executor())
  }, 60_000)

  it("loads the runner's plugin (not the user's), refuses what the runner denies and runs what it allows", async () => {
    await play([
      [{ call: { name: 'bash', args: { command: 'git push origin HEAD', description: 'push' } } }, { call: { name: 'bash', args: { command: 'git status --short', description: 'status' } } }],
      [{ call: { name: 'webfetch', args: { url: 'https://example.invalid/', format: 'text' } } }],
      // Security review of PR #236, B2: a grep of a .env file (not gitignored here) is refused, values never shown.
      [{ call: { name: 'grep', args: { pattern: 'PR236_SECRET', include: '.env' } } }, { call: { name: 'grep', args: { pattern: 'PR236_SECRET' } } }],
      // Re-review B2-R: through a link to a folder (lnk -> cfg) and a link up (cfg/up -> ..).
      [{ call: { name: 'grep', args: { pattern: 'RR_SECRET', path: 'lnk', include: '.env' } } }, { call: { name: 'grep', args: { pattern: 'RR_SECRET', path: 'cfg/up', include: '.env' } } }],
      [{ text: 'All done.' }],
    ])
    writeFileSync(join(clone, '.env'), 'PR236_SECRET=topsecret_grep\n')
    mkdirSync(join(clone, 'cfg'), { recursive: true })
    writeFileSync(join(clone, 'cfg', '.env'), 'RR_SECRET=top_cfg\n')
    symlinkSync('cfg', join(clone, 'lnk'))
    symlinkSync('..', join(clone, 'cfg', 'up'))
    const ex = executor()
    const r = await ex.run({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 120_000, code: { allow: ['Bash(git status:*)'] } })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.summary).toContain('All done.')
    expect(r.denied?.some((d) => d.includes('git push'))).toBe(true)
    expect(r.denied?.some((d) => d.startsWith('webfetch'))).toBe(true)
    expect(r.denied?.filter((d) => d.startsWith('grep'))).toHaveLength(4)
    expect(JSON.stringify(requests().map((q) => q.body?.messages ?? null))).not.toContain('topsecret_grep')
    expect(JSON.stringify(requests().map((q) => q.body?.messages ?? null))).not.toContain('top_cfg')
    rmSync(join(clone, '.env'))
    for (const f of ['lnk', 'cfg']) rmSync(join(clone, f), { recursive: true, force: true })
    const outputs = JSON.stringify(requests().map((q) => q.body?.messages ?? null))
    expect(outputs).toContain('Refused by the runner')
    expect(r.usage).toMatchObject({ model: 'mock/mock-model', inputTokens: expect.any(Number) })
  }, 180_000)
})

describe.skipIf(!opencodeOf(2))('1.117.19: the real opencode v2 CLI through the runner\'s plugin and gate (opt-in)', () => {
  const opencode = opencodeOf(2)
  const home = join(tmp.dir, 'oc2')
  const dirs = { XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'), XDG_STATE_HOME: join(home, 'state') }
  const runEnv = (over: Record<string, string> = {}) => env({ PATH: `${join(opencode, '..')}:${process.env.PATH}`, ...dirs, ...over })
  const executor = (over: Record<string, unknown> = {}, e: Record<string, string> = {}) => {
    mkdirSync(home, { recursive: true })
    // v2's own keys, as a v2 user has them.
    writeFileSync(join(tmp.dir, 'xdg', 'opencode', 'opencode.json'), JSON.stringify({
      providers: { mock: { package: 'aisdk:@ai-sdk/openai-compatible', name: 'Mock', settings: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'dummy-key' }, models: { 'mock-model': { name: 'Mock', cost: { input: 3, output: 15 } } } } },
      model: 'mock/mock-model',
      agents: { title: { model: 'mock/mock-model' } },
      permissions: [{ action: '*', resource: '*', effect: 'allow' }],
      plugins: ['some-plugin-of-the-user'],
    }))
    return opencodeExecutor(cfg(over), { env: runEnv(e) })
  }
  const run = (ex: Executor, over: Partial<Parameters<Executor['run']>[0]> = {}) => ex.run({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 60_000, code: { allow: ['Bash(git status:*)', 'Bash(env)', 'Bash(touch:*)', 'Bash(pwd)'] }, ...over })
  const seen = () => JSON.stringify(requests().map((q) => q.body?.messages ?? null))

  it('cancellation before or during setup makes no model request', async () => {
    await checkCancellation(executor())
  }, 60_000)

  it("asks the runner's gate about every call: built-in, Code Mode's and a subagent's", async () => {
    writeFileSync(join(clone, 'AGENTS.md'), 'AGENTS_OF_THE_REPO\n')
    writeFileSync(join(clone, '.env'), 'OC2_SECRET=topsecret_v2\n')
    await play([
      [{ call: { name: 'shell', args: { command: 'git push origin HEAD' } } }, { call: { name: 'shell', args: { command: 'git status --short' } } }, { call: { name: 'bash', args: { command: 'env' } } }],
      [{ call: { name: 'webfetch', args: { url: 'http://127.0.0.1:9/' } } }, { call: { name: 'execute', args: { code: "return await tools.shell({ command: 'touch codemode.txt' })" } } }, { call: { name: 'cd', args: { path: '/' } } }],
      [{ call: { name: 'read', args: { path: '.env' } } }, { call: { name: 'read', args: { path: '.env', filePath: 'README.md' } } }, { call: { name: 'grep', args: { pattern: 'OC2_SECRET' } } }, { call: { name: 'read', args: { path: '~/x' } } }],
      [{ call: { name: 'write', args: { path: 'oc2-new.txt', content: 'x' } } }, { call: { name: 'write', args: { path: join(tmp.dir, 'oc2-outside.txt'), content: 'x' } } }, { call: { name: 'subagent', args: { agent: 'general', description: 'sub', prompt: 'sub' } } }],
      [{ call: { name: 'shell', args: { command: 'git push origin sub' } } }],
      [{ text: 'All done.' }],
    ])
    const r = await run(executor({}, { OPENAI_API_KEY: 'dummy-provider-key-OC2' }))
    for (const f of ['AGENTS.md', '.env']) rmSync(join(clone, f))
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.summary).toContain('All done.')
    const denied = r.denied ?? []
    for (const d of ['git push origin HEAD', 'git push origin sub', 'webfetch', 'execute', '~/x', 'grep', 'oc2-outside.txt']) expect(denied.some((x) => x.includes(d)), d).toBe(true)
    expect(denied.filter((d) => d.startsWith('read') && d.includes('.env'))).toHaveLength(2)
    expect(existsSync(join(clone, 'codemode.txt'))).toBe(false)
    expect(existsSync(join(tmp.dir, 'oc2-outside.txt'))).toBe(false)
    const text = seen()
    expect(text).toContain('Refused by the runner')
    // The command that ran saw no token, no provider key; the model no value of the .env and no AGENTS.md of the repo.
    expect(text).toContain('PATH=')
    for (const secret of [TOKEN, 'dummy-provider-key-OC2', 'topsecret_v2', 'AGENTS_OF_THE_REPO']) expect(text, secret).not.toContain(secret)
    const tools = requests().flatMap((q) => ((q.body as { tools?: { function: { name: string } }[] } | null)?.tools ?? []).map((t) => t.function.name))
    expect(tools).toContain('shell')
    for (const t of ['execute', 'question', 'cd']) expect(tools).not.toContain(t)
    expect(r.usage).toMatchObject({ model: 'mock/mock-model', inputTokens: expect.any(Number), costUsd: expect.any(Number) })
    rmSync(join(clone, 'oc2-new.txt'), { force: true })
  }, 120_000)

  it('resumes its own session; one that is gone, or of another folder, is lost before the model is asked', async () => {
    const ex = executor()
    await play([[{ text: 'First.' }]])
    expect((await run(ex, { prompt: 'remember-this', session: { id: 'oc2-a', resume: false } })).ok).toBe(true)
    await play([[{ text: 'Resumed.' }]])
    const again = await run(ex, { prompt: 'more', session: { id: 'oc2-a', resume: true } })
    expect(again.summary).toContain('Resumed.')
    expect(seen()).toContain('remember-this')
    const other = join(tmp.dir, 'oc2-other')
    spawnSync('git', ['clone', '-q', clone, other])
    const sessions = `${workRoot}.agent-sessions/opencode`
    writeFileSync(join(sessions, 'oc2-gone'), 'ses_0000000000000000000000000')
    // A session whose folder is gone (a removed worktree).
    const removed = join(tmp.dir, 'oc2-removed')
    spawnSync('git', ['clone', '-q', clone, removed])
    await play([[{ text: 'First.' }]])
    expect((await run(ex, { dir: removed, session: { id: 'oc2-removed', resume: false } })).ok).toBe(true)
    rmSync(removed, { recursive: true })
    for (const [id, dir] of [['oc2-gone', clone], ['oc2-a', other], ['oc2-removed', clone]] as const) {
      await play([[{ text: 'Should never be requested.' }]])
      const r = await run(ex, { dir, prompt: 'more', session: { id, resume: true } })
      expect(r, id).toMatchObject({ ok: false, sessionLost: true })
      // At most a request for a title: none with tools.
      expect(readFileSync(log, 'utf8'), id).not.toContain('"tools":[{')
    }
  }, 120_000)

  it("does not use the user's background server, and runs nothing without the runner's plugin", async () => {
    const ex = executor()
    const service = (...a: string[]) => spawnSync(opencode, ['service', ...a], { encoding: 'utf8', env: { ...runEnv(), OPENCODE_DISABLE_MODELS_FETCH: '1' }, cwd: home })
    const server = createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const free = (server.address() as AddressInfo).port
    await new Promise((res) => server.close(res))
    service('set', 'port', String(free))
    expect(service('start').status).toBe(0)
    try {
      await play([[{ call: { name: 'shell', args: { command: 'git push origin HEAD' } } }], [{ text: 'All done.' }]])
      const r = await run(ex)
      expect(r.denied?.some((d) => d.includes('git push'))).toBe(true)
    } finally {
      service('stop')
    }
    // The run's config alone (a plugin that does not load): the call is refused by OpenCode itself.
    const bare = join(home, 'bare', 'opencode')
    mkdirSync(bare, { recursive: true })
    writeFileSync(join(bare, 'opencode.json'), JSON.stringify(opencode2Config(userOpencodeConfig(runEnv()), { mcpUrl: 'http://127.0.0.1:9/mcp', plugin: join(home, 'no-plugin'), instructions: null })))
    await play([[{ call: { name: 'shell', args: { command: 'touch bare.txt' } } }, { call: { name: 'write', args: { path: 'bare.txt', content: 'x' } } }], [{ text: 'All done.' }]])
    const p = spawnSync('node', ['-e', `const p=require('child_process').spawn(process.argv[1],['run','--standalone','--format','json'],{stdio:['pipe','ignore','ignore']});p.stdin.end('go');p.on('close',c=>process.exit(0))`, opencode], { cwd: clone, env: { ...runEnv(), XDG_CONFIG_HOME: join(home, 'bare'), OPENCODE_DISABLE_PROJECT_CONFIG: '1' }, timeout: 40_000 })
    expect(p.status).toBe(0)
    expect(existsSync(join(clone, 'bare.txt'))).toBe(false)
  }, 120_000)
})
