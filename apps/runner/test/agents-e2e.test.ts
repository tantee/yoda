import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import { codexExecutor } from '../src/executors/codex.js'
import { opencodeExecutor } from '../src/executors/opencode.js'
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
  it('refuses what the runner denies, runs what it allows, never escalates on its own, and keeps its thread', async () => {
    await play([
      [{ call: { name: 'exec_command', args: { cmd: 'git push origin HEAD' } } }, { call: { name: 'exec_command', args: { cmd: 'git status --short' } } }],
      [{ call: { name: 'exec_command', args: { cmd: 'touch ../outside.txt', sandbox_permissions: 'require_escalated', justification: 'test' } } }],
      [{ call: { name: 'ping', namespace: 'mcp__echo', args: { x: '1' } } }],
      [{ text: 'All done.' }],
    ])
    const ex = codexExecutor(cfg({ extraArgs: provider() }), { env: env({ PATH: `${join(codex, '..')}:${process.env.PATH}` }) })
    const r = await ex.run({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 120_000, code: { allow: ['Bash(git status:*)'] }, session: { id: 'e2e-1', resume: false } })
    expect(r.summary).toContain('All done.')
    expect(r.ok, r.summary).toBe(true)
    // Both refusals reached the model as tool output; the allowed call ran.
    const outputs = JSON.stringify(requests().map((q) => q.body?.input ?? null))
    expect(outputs).toContain("Refused by the runner")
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

describe.skipIf(!on)('the real opencode CLI through the runner\'s plugin and gate (opt-in)', () => {
  const opencode = binOf('opencode', process.env.YODA_E2E_OPENCODE)
  it("loads the runner's plugin (not the user's), refuses what the runner denies and runs what it allows", async () => {
    writeFileSync(join(tmp.dir, 'xdg', 'opencode', 'opencode.json'), JSON.stringify({
      provider: { mock: { npm: '@ai-sdk/openai-compatible', name: 'Mock', options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'dummy-key' }, models: { 'mock-model': { name: 'Mock', cost: { input: 3, output: 15 } } } } },
      model: 'mock/mock-model',
      small_model: 'mock/mock-model',
      permission: { '*': 'allow' },
      plugin: ['some-plugin-of-the-user'],
    }))
    await play([
      [{ call: { name: 'bash', args: { command: 'git push origin HEAD', description: 'push' } } }, { call: { name: 'bash', args: { command: 'git status --short', description: 'status' } } }],
      [{ call: { name: 'webfetch', args: { url: 'https://example.invalid/', format: 'text' } } }],
      [{ text: 'All done.' }],
    ])
    const ex = opencodeExecutor(cfg(), { env: env({ PATH: `${join(opencode, '..')}:${process.env.PATH}`, XDG_DATA_HOME: join(tmp.dir, 'data'), XDG_CACHE_HOME: join(tmp.dir, 'cache'), XDG_STATE_HOME: join(tmp.dir, 'state') }) })
    const r = await ex.run({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 120_000, code: { allow: ['Bash(git status:*)'] } })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.summary).toContain('All done.')
    expect(r.denied?.some((d) => d.includes('git push'))).toBe(true)
    expect(r.denied?.some((d) => d.startsWith('webfetch'))).toBe(true)
    const outputs = JSON.stringify(requests().map((q) => q.body?.messages ?? null))
    expect(outputs).toContain('Refused by the runner')
    expect(r.usage).toMatchObject({ model: 'mock/mock-model', inputTokens: expect.any(Number) })
  }, 180_000)
})
