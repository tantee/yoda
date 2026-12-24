import { describe, expect, it } from 'vitest'
import { statusFromChecks } from '../src/agent.js'
import { agentChecks, formatChecks, opencodeJsonSignedIn, opencodeTextSignedIn, type RunResult } from '../src/doctor.js'

const cfg = {}

type AuthRun = {
  json?: RunResult
  text?: RunResult
  version?: string
}

/** A fake CLI: `--version`, `opencode auth list --format json` and `opencode auth list`. */
function cli(o: AuthRun = {}) {
  const calls: string[][] = []
  const run = (cmd: string, args: string[]): RunResult => {
    calls.push([cmd, ...args])
    if (cmd === 'opencode' && args[0] === '--version') return { status: 0, stdout: `${o.version ?? 'opencode v2.6.7'}\n`, stderr: '' }
    if (cmd === 'opencode' && args[0] === 'auth' && args.includes('--format')) {
      return o.json ?? { status: 1, stdout: '', stderr: 'unknown flag --format' }
    }
    if (cmd === 'opencode' && args[0] === 'auth') return o.text ?? { status: 0, stdout: '', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { run, calls }
}

const loginOf = (checks: ReturnType<typeof agentChecks>) => checks.find((c) => c.what === 'opencode login')!
const versionOf = (checks: ReturnType<typeof agentChecks>) => checks.find((c) => c.what === 'opencode version')

describe('OpenCode sign-in detection', () => {
  it('reads `opencode auth list --format json` v2 providers with connections and never exposes values', () => {
    const sample = JSON.stringify([
      { id: 'opencode', name: 'OpenCode', connections: [{ type: 'credential', id: 'cred_1', label: 'poompis@yahoo.com', method: 'oauth' }] },
      { id: 'rama-ollama', name: 'Ramathibodi Ollama', connections: [] },
    ])
    expect(opencodeJsonSignedIn(sample)).toBe(true)
    expect(opencodeJsonSignedIn(JSON.stringify([{ id: 'opencode', connections: [] }]))).toBe(false)
    expect(opencodeJsonSignedIn('[]')).toBe(false)
    expect(opencodeJsonSignedIn('{}')).toBe(false)
    expect(opencodeJsonSignedIn('not json')).toBeNull()
    expect(opencodeJsonSignedIn('2 credentials')).toBeNull()
    // Defensive alternative shapes: provider list under an object or a map of provider id -> entry.
    expect(opencodeJsonSignedIn(JSON.stringify({ providers: [{ id: 'x', connections: [{ type: 'key', label: 'API key' }] }] }))).toBe(true)
    expect(opencodeJsonSignedIn(JSON.stringify({ opencode: { connections: [{ type: 'credential' }] } }))).toBe(true)
    expect(opencodeJsonSignedIn(JSON.stringify({ connections: [{ type: 'credential' }] }))).toBe(true)
    expect(opencodeJsonSignedIn(JSON.stringify({ data: [{ connections: [] }] }))).toBe(false)
    const secret = 'sk-ant-super-secret-value'
    const withSecret = JSON.stringify([{ id: 'opencode', connections: [{ type: 'credential', token: secret }] }])
    expect(opencodeJsonSignedIn(withSecret)).toBe(true)
    const checks = agentChecks(
      'opencode',
      cfg,
      {},
      cli({ json: { status: 0, stdout: withSecret, stderr: '' }, version: 'opencode v2.6.7' }).run,
    )
    expect(formatChecks(checks)).not.toContain(secret)
  })

  it('reads 1.2.x "N credentials" text and v2.6.7 "stored" table rows, ignoring headers and logout guidance', () => {
    expect(opencodeTextSignedIn('2 credentials\n')).toBe(true)
    expect(opencodeTextSignedIn('\u001b[0m└  1 credential\n')).toBe(true)
    expect(opencodeTextSignedIn('0 credentials\n')).toBe(false)
    expect(opencodeTextSignedIn('OpenCode            poompis@yahoo.com           stored\n')).toBe(true)
    expect(opencodeTextSignedIn('Ramathibodi Ollama  API key                     stored\n')).toBe(true)
    expect(opencodeTextSignedIn('\u001b[32mOpenCode            poompis@yahoo.com           stored\u001b[0m\n')).toBe(true)
    expect(opencodeTextSignedIn('Provider            Account                     Status\n')).toBe(false)
    expect(opencodeTextSignedIn('No credentials stored\n')).toBe(false)
    expect(opencodeTextSignedIn('Nothing stored\n')).toBe(false)
    expect(opencodeTextSignedIn('stored\n')).toBe(false)
    expect(opencodeTextSignedIn('Logout to remove a stored credential.\n')).toBe(false)
    expect(opencodeTextSignedIn('Run `opencode auth login` to store credentials\n')).toBe(false)
  })

  it('accepts 1.2.26 text when the JSON probe is unsupported or fails', () => {
    const c = cli({
      json: { status: 1, stdout: '', stderr: 'unknown option --format' },
      text: { status: 0, stdout: '2 credentials\n', stderr: '' },
    })
    const checks = agentChecks('opencode', cfg, {}, c.run)
    expect(loginOf(checks)).toMatchObject({ level: 'ok', detail: expect.stringContaining('signed in') })
    expect(versionOf(checks)).toBeUndefined()
    expect(statusFromChecks('opencode', checks)).toMatchObject({ installed: true, version: 'opencode v2.6.7', signedIn: true })
    expect(c.calls.map((x) => x.join(' '))).toEqual(['opencode --version', 'opencode auth list --format json', 'opencode auth list'])
  })

  it('1.117.19: another 1.x or 2.x is information, any other major fails (the executor does not start it)', () => {
    const version = (v: string) => versionOf(agentChecks('opencode', cfg, {}, cli({ version: v }).run))
    for (const v of ['1.2.26', 'opencode v2.9.0']) {
      expect(version(v)).toMatchObject({ level: 'ok', detail: expect.stringMatching(/tested against 2\.6\.7.*npm install -g --prefix ~\/\.local @opencode\/cli@2\.6\.7.*npm uninstall -g --prefix ~\/\.local opencode-ai/) })
    }
    expect(version('opencode v3.0.0')).toMatchObject({ level: 'fail', detail: expect.stringContaining('OpenCode 1.x and 2.x') })
  })

  it('accepts v2.6.7 JSON connections and says nothing about the tested version', () => {
    const json = JSON.stringify([{ id: 'opencode', name: 'OpenCode', connections: [{ type: 'credential', id: 'cred_1', label: 'API key', method: 'key' }] }])
    const c = cli({ json: { status: 0, stdout: json, stderr: '' }, version: 'opencode v2.6.7' })
    const checks = agentChecks('opencode', cfg, {}, c.run)
    expect(loginOf(checks)).toMatchObject({ level: 'ok', detail: expect.stringContaining('signed in') })
    expect(versionOf(checks)).toBeUndefined()
    expect(checks.filter((c) => c.level !== 'ok')).toEqual([])
    expect(statusFromChecks('opencode', checks)).toMatchObject({ installed: true, version: 'opencode v2.6.7', signedIn: true })
    // JSON succeeded, so the text command was not needed.
    expect(c.calls.map((x) => x.join(' '))).toEqual(['opencode --version', 'opencode auth list --format json'])
  })

  it('accepts v2.6.7 stored text rows when --format json is unavailable, without a version note at the pin', () => {
    const c = cli({
      text: { status: 0, stdout: 'OpenCode            poompis@yahoo.com           stored\nRamathibodi Ollama  API key                     stored\n', stderr: '' },
    })
    const checks = agentChecks('opencode', cfg, {}, c.run)
    expect(loginOf(checks).level).toBe('ok')
    expect(versionOf(checks)).toBeUndefined()
  })

  it('warns when JSON has empty connections or the commands fail', () => {
    const empty = cli({
      json: { status: 0, stdout: JSON.stringify([{ id: 'opencode', connections: [] }]), stderr: '' },
      version: 'opencode v2.6.7',
    })
    let checks = agentChecks('opencode', cfg, {}, empty.run)
    expect(loginOf(checks).level).toBe('warn')
    expect(loginOf(checks).detail).toContain('opencode auth login')
    expect(statusFromChecks('opencode', checks).signedIn).toBe(false)
    // Parsed JSON said none: no second command is needed.
    expect(empty.calls.slice(1).map((x) => x.join(' '))).toEqual(['opencode auth list --format json'])

    const failed = cli({
      json: { status: 127, stdout: '', stderr: 'not found' },
      text: { status: 127, stdout: '', stderr: 'not found' },
    })
    checks = agentChecks('opencode', cfg, {}, failed.run)
    expect(loginOf(checks).level).toBe('warn')
    expect(statusFromChecks('opencode', checks).signedIn).toBe(false)

    const garbage = cli({
      json: { status: 0, stdout: '<html>error</html>', stderr: '' },
      text: { status: 0, stdout: 'error: not logged in', stderr: '' },
    })
    checks = agentChecks('opencode', cfg, {}, garbage.run)
    expect(loginOf(checks).level).toBe('warn')
  })

  it('counts a provider API key variable as signed in without running auth list', () => {
    for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY', 'DEEPSEEK_API_KEY', 'XAI_API_KEY']) {
      const c = cli()
      const checks = agentChecks('opencode', cfg, { [key]: 'test-value' }, c.run)
      expect(loginOf(checks)).toMatchObject({ level: 'ok', detail: `${key} is set` })
      expect(formatChecks(checks)).not.toContain('test-value')
      expect(c.calls.map((x) => x.join(' '))).toEqual(['opencode --version'])
    }
  })

  it('still warns on a failing CLI before login', () => {
    const checks = agentChecks('opencode', cfg, {}, () => ({ status: 127, stdout: '', stderr: 'not found' }))
    expect(checks).toHaveLength(1)
    expect(checks[0]!.level).toBe('fail')
  })
})
