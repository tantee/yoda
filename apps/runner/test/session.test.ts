import { describe, expect, it } from 'vitest'
import { claudeStream, filterStep, SessionSink, summarizeArgs, type SessionStep } from '../src/session.js'

type Call = { url: string; body: { events: { kind: string; text: string; tool: string | null; ok: boolean | null; at: string }[] }; auth: string }

/** A fetch that records calls and answers with `answer(n)` (n = call number from 0); a thrown answer is a network error. */
function fakeFetch(answer: (n: number) => Response | Error) {
  const calls: Call[] = []
  const f = (async (url: string, init: RequestInit) => {
    const n = calls.length
    calls.push({ url, body: JSON.parse(String(init.body)), auth: (init.headers as Record<string, string>).authorization })
    const a = answer(n)
    if (a instanceof Error) throw a
    return a
  }) as unknown as typeof fetch
  return { f, calls }
}
const okRes = (full = false) => new Response(JSON.stringify({ stored: 1, full }), { status: 200, headers: { 'content-type': 'application/json' } })
const sink = (f: typeof fetch, over: Record<string, unknown> = {}) =>
  new SessionSink({ coreUrl: 'http://core.test/api/', token: 'yoda_rt_secret', runId: 'run-1', fetch: f, flushMs: 5, retryMs: 1, ...over })

describe('filterStep', () => {
  it('redacts secrets and personal identifiers before anything leaves the runner', () => {
    // Fake secrets are assembled at run time so the repository's secret scan does not flag them.
    const j = (...parts: string[]) => parts.join('')
    const cases: [string, string][] = [
      ['Authorization: Bearer abc.def.ghijklmnop', 'abc.def'],
      ['curl -H "authorization: token ghp_abcdefghijklmnopqrstuvwxyz0123"', 'ghp_abc'],
      ['export OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz', 'sk-proj-abc'],
      ['DB_PASSWORD=hunter22', 'hunter22'],
      ['{"client_secret": "s3cr3t-value"}', 's3cr3t-value'],
      [j('git clone https://oauth2:', 'glpat', '-ABCDEFGHIJKLMNOPQRST@git.example.org/x.git'), 'ABCDEFGHIJKLMNOPQRST'],
      ['postgres://yoda:pa55word@db:5432/yoda', 'pa55word'],
      [j('-----BEGIN OPENSSH ', 'PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH ', 'PRIVATE KEY-----'), 'b3BlbnNzaC1rZXk'],
      [j('-----BEGIN RSA ', 'PRIVATE KEY-----\nMIIEowIBAAKCAQEA (cut'), 'MIIEow'],
      [j('AWS key ', 'AKIA', 'ABCDEFGHIJKLMNOP here'), 'ABCDEFGHIJKLMNOP'],
      [j('jwt ', 'eyJ', 'hbGciOiJIUzI1NiJ9.', 'eyJ', 'zdWIiOiIxMjM0NSJ9.abcdefghijklmnop'), 'zdWIi'],
      ['runner yoda_rt_ABCDEFGHIJKLMNOP', 'ABCDEFGHIJKLMNOP'],
      ['patient 1-2345-67890-12-3 seen', '67890'],
      ['HN: 4455667 admitted', '4455667'],
    ]
    for (const [raw, secret] of cases) {
      const out = filterStep({ kind: 'tool_result', tool: 'Bash', ok: true, text: raw }).text
      expect(out, raw).not.toContain(secret)
    }
    // Ordinary text stays.
    expect(filterStep({ kind: 'text', text: 'Ran 12 tests, all passed in src/auth.ts' }).text).toBe('Ran 12 tests, all passed in src/auth.ts')
  })

  it('cuts large outputs by kind', () => {
    expect([...filterStep({ kind: 'tool_result', ok: true, text: 'x'.repeat(100_000) }).text].length).toBeLessThanOrEqual(400)
    expect([...filterStep({ kind: 'tool_call', tool: 'Bash', text: 'y'.repeat(5000) }).text].length).toBeLessThanOrEqual(240)
    expect([...filterStep({ kind: 'text', text: 'z'.repeat(5000) }).text].length).toBeLessThanOrEqual(1500)
  })
})

describe('summarizeArgs', () => {
  it('never shows written file contents, and picks the telling keys', () => {
    expect(summarizeArgs('Write', { file_path: 'src/a.ts', content: 'SECRET FILE BODY' })).toBe('src/a.ts')
    expect(summarizeArgs('Edit', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' })).toBe('src/a.ts')
    expect(summarizeArgs('Grep', { pattern: 'login', path: 'src' })).toBe('src · pattern: login')
    expect(summarizeArgs('mcp__yoda__post_progress', { runId: 'r', note: 'half' })).toBe('runId: r · note: half')
    expect(summarizeArgs('mcp__other__x', { a: 1, b: 'two', nested: { c: 3 } })).toBe('a: 1 · b: two')
  })
})

describe('claudeStream', () => {
  it('reports a failed result as an error step and keeps the event', () => {
    const steps: SessionStep[] = []
    const s = claudeStream((x) => steps.push(x))
    s.line('{"type":"result","subtype":"error_max_turns","is_error":true}')
    s.line('')
    s.line('[1,2]')
    expect(steps).toEqual([{ kind: 'error', text: 'claude ended: error_max_turns', ok: false }])
    expect(s.result).toMatchObject({ subtype: 'error_max_turns' })
  })
})

describe('SessionSink', () => {
  it('batches filtered steps to the runner endpoint with the runner token', async () => {
    const { f, calls } = fakeFetch(() => okRes())
    const s = sink(f)
    s.push({ kind: 'text', text: 'one' })
    s.push({ kind: 'tool_call', tool: 'Bash', text: 'echo DB_PASSWORD=hunter22' })
    await s.close()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://core.test/api/runner/runs/run-1/session')
    expect(calls[0]!.auth).toBe('Bearer yoda_rt_secret')
    expect(calls[0]!.body.events.map((e) => [e.kind, e.text, e.tool])).toEqual([
      ['text', 'one', null],
      ['tool_call', 'echo DB_PASSWORD=[redacted]', 'Bash'],
    ])
    expect(s.sent).toBe(2)
  })

  it('retries briefly, then drops a batch; gives up on core after repeated failures', async () => {
    const { f, calls } = fakeFetch(() => new Error('ECONNREFUSED'))
    const s = sink(f, { retries: 1 })
    for (let i = 0; i < 3; i++) {
      s.push({ kind: 'text', text: `step ${i}` })
      await new Promise((r) => setTimeout(r, 30))
    }
    await s.close(200)
    expect(calls.length).toBe(6) // 3 batches × (1 try + 1 retry)
    expect(s.disabled).toBe(true)
    expect(s.dropped).toBe(3)
    // Off for good: nothing more is sent, and push never throws.
    s.push({ kind: 'text', text: 'late' })
    expect(calls.length).toBe(6)
  })

  it('stops at once for a core without the endpoint (404) or a full session', async () => {
    const old = fakeFetch(() => new Response('{"error":"not_found"}', { status: 404 }))
    const a = sink(old.f)
    a.push({ kind: 'text', text: 'x' })
    await a.close()
    expect(old.calls).toHaveLength(1)
    expect(a.disabled).toBe(true)

    const full = fakeFetch(() => okRes(true))
    const b = sink(full.f)
    b.push({ kind: 'text', text: 'x' })
    await new Promise((r) => setTimeout(r, 30))
    b.push({ kind: 'text', text: 'y' })
    await b.close()
    expect(full.calls).toHaveLength(1)
  })

  it('never holds the run up: close returns by its deadline while core hangs', async () => {
    const f = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch
    const s = sink(f, { timeoutMs: 60_000 })
    s.push({ kind: 'text', text: 'x' })
    const t = Date.now()
    await s.close(50)
    expect(Date.now() - t).toBeLessThan(1000)
  })

  it('keeps only the newest steps when the buffer overflows', async () => {
    const { f, calls } = fakeFetch(() => okRes())
    const s = sink(f, { bufferMax: 3, flushMs: 10_000 })
    for (let i = 0; i < 5; i++) s.push({ kind: 'text', text: `s${i}` })
    await s.close()
    expect(calls[0]!.body.events.map((e) => e.text)).toEqual(['s2', 's3', 's4'])
    expect(s.dropped).toBe(2)
  })
})

describe('1.82.0: the permission mode a session started in', () => {
  it('reads it from the init event', () => {
    const s = claudeStream()
    expect(s.permissionMode).toBeNull()
    s.line(JSON.stringify({ type: 'system', subtype: 'init', permissionMode: 'auto', session_id: 'x' }))
    expect(s.permissionMode).toBe('auto')
  })
})
