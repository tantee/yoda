// A stand-in for `opencode run --format json` (opencode 1.2.26's shape) for the runner's tests: it reads the run's
// config from $XDG_CONFIG_HOME/opencode/opencode.json, loads its plugins the way OpenCode does (each export called,
// then `config`), checks OpenCode's permission before each tool call, calls `tool.execute.before` and `shell.env`, and
// prints `--format json` events. The scenario (FAKE_OPENCODE) lists the tool calls.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log(process.env.FAKE_OPENCODE_VERSION ?? '1.2.26')
  process.exit(0)
}
const out = process.env.STUB_OUT
writeFileSync(`${out}/opencode-args`, args.join('\n'))
writeFileSync(`${out}/opencode-env.json`, JSON.stringify(process.env))
writeFileSync(`${out}/opencode-stdin`, readFileSync(0, 'utf8'))
const cfgDir = join(process.env.XDG_CONFIG_HOME, 'opencode')
const cfg = JSON.parse(readFileSync(join(cfgDir, 'opencode.json'), 'utf8'))
writeFileSync(`${out}/opencode-config.json`, JSON.stringify(cfg))
const scenario = process.env.FAKE_OPENCODE ? JSON.parse(readFileSync(process.env.FAKE_OPENCODE, 'utf8')) : { calls: [] }
const config = structuredClone(cfg)
const hooks = []
if (!scenario.noPlugin) {
  for (const p of cfg.plugin ?? []) {
    const mod = await import(p)
    for (const fn of Object.values(mod)) hooks.push(await fn({ directory: process.cwd(), worktree: process.cwd() }))
  }
}
for (const h of hooks) await h.config?.(config)
const trigger = async (name, input, output) => {
  for (const h of hooks) if (h[name]) await h[name](input, output)
  return output
}
const results = []
for (const c of scenario.calls ?? []) {
  const perm = config.permission?.[c.tool] ?? config.permission?.['*']
  if (perm !== 'allow') {
    results.push({ ran: false, permission: perm })
    continue
  }
  const output = { args: structuredClone(c.args) }
  try {
    await trigger('tool.execute.before', { tool: c.tool, sessionID: 'ses_test1', callID: 'call_1' }, output)
    results.push({ ran: true, args: output.args })
  } catch (e) {
    results.push({ ran: false, error: e instanceof Error ? e.message : String(e) })
  }
}
const shellEnv = await trigger('shell.env', { cwd: process.cwd() }, { env: {} })
// A change made past the plugin (re-review 2 of PR #236, L4): `writes`, relative to the cwd.
for (const w of scenario.writes ?? []) {
  mkdirSync(dirname(resolve(w.path)), { recursive: true })
  writeFileSync(resolve(w.path), w.content)
}
writeFileSync(`${out}/opencode-results.json`, JSON.stringify({ results, shellEnv: shellEnv.env }))
const emit = (e) => process.stdout.write(`${JSON.stringify({ timestamp: 1, sessionID: scenario.session ?? 'ses_test1', ...e })}\n`)
emit({ type: 'step_start', part: { type: 'step-start', messageID: 'msg_1' } })
for (const [i, r] of results.entries()) {
  const c = scenario.calls[i]
  emit({ type: 'tool_use', part: { type: 'tool', tool: c.tool, messageID: 'msg_1', state: r.ran ? { status: 'completed', input: r.args, output: 'ok' } : { status: 'error', input: c.args, error: r.error ?? `permission ${r.permission}` } } })
}
emit({ type: 'step_finish', part: { type: 'step-finish', reason: 'tool-calls', tokens: { input: 50, output: 10, reasoning: 2, cache: { read: 30, write: 0 } }, cost: 0.002 } })
if (scenario.error) emit({ type: 'error', error: { name: 'UnknownError', data: { message: scenario.error } } })
else {
  emit({ type: 'step_start', part: { type: 'step-start', messageID: 'msg_2' } })
  emit({ type: 'text', part: { type: 'text', messageID: 'msg_2', text: scenario.last ?? 'Done.' } })
  emit({ type: 'step_finish', part: { type: 'step-finish', reason: 'stop', tokens: { input: 60, output: 8, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.001 } })
}
if (scenario.stderr) process.stderr.write(scenario.stderr)
process.exit(scenario.exit ?? 0)
