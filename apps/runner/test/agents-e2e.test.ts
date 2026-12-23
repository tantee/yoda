import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import { HOOK_FALLBACK, codexExecutor } from '../src/executors/codex.js'
import { opencodeExecutor } from '../src/executors/opencode.js'
import type { Executor } from '../src/executors/types.js'
import { isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

/**
 * 1.117.0: the real codex and opencode CLIs through the runner's executors and gate, against a scripted model on
 * 127.0.0.1 (fixtures/mock-llm.mjs). Opt-in (the CLIs are not in CI): YODA_E2E_AGENTS=1, with `codex` and `opencode`
 * on PATH (or YODA_E2E_CODEX / YODA_E2E_OPENCODE naming them). Run it with the network shut on macOS, e.g.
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

describe.skipIf(!on)('the real opencode CLI through the runner\'s plugin and gate (opt-in)', () => {
  const opencode = binOf('opencode', process.env.YODA_E2E_OPENCODE)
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
