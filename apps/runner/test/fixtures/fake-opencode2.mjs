// A stand-in for `opencode run --standalone --format json` (OpenCode 2.6.7's shape) for the runner's tests. It reads the
// run's config, loads the plugins that are folders (v2 skips a file) through their default export's `setup`, and runs a
// scenario (FAKE_OPENCODE) through the hooks in v2's order: session `context` before a step, tool `execute.before`, the
// config's permissions with `permission.evaluate` (not asked about a "deny"), shell `create.before`.
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log(process.env.FAKE_OPENCODE_VERSION ?? 'opencode v2.6.7')
  process.exit(0)
}
const out = process.env.STUB_OUT
writeFileSync(`${out}/opencode-args`, args.join('\n'))
readFileSync(0)
const cfg = JSON.parse(readFileSync(join(process.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'), 'utf8'))
writeFileSync(`${out}/opencode-config.json`, JSON.stringify(cfg))
const scenario = process.env.FAKE_OPENCODE ? JSON.parse(readFileSync(process.env.FAKE_OPENCODE, 'utf8')) : {}
const sessionID = scenario.session ?? 'ses_test2'
const emit = (e) => process.stdout.write(`${JSON.stringify({ timestamp: 1, sessionID, ...e })}\n`)
const fail = (message) => {
  emit({ type: 'error', error: { type: 'unknown', message } })
  process.exit(1)
}
if (scenario.locationGone) fail('Location not found: /gone')

const hooks = {}
const domain = (name) => ({ hook: async (event, fn) => void (hooks[`${name}.${event}`] ??= []).push(fn) })
const trigger = async (name, event) => {
  for (const fn of hooks[name] ?? []) await fn(event)
  return event
}
const ctx = {
  location: { directory: scenario.location ?? process.cwd() },
  tool: domain('tool'), shell: domain('shell'), permission: domain('permission'),
  session: { ...domain('session'), get: async () => ({ id: sessionID, time: { created: scenario.created ?? Date.now() } }) },
}
for (const p of scenario.noPlugin ? [] : cfg.plugins) {
  if (statSync(p).isDirectory()) await (await import(pathToFileURL(join(p, 'index.mjs')).href)).default.setup(ctx)
}

const context = { sessionID, tools: { shell: {}, read: {}, execute: {}, question: {}, cd: {} } }
await trigger('session.context', context).catch((e) => fail(e.message))
emit({ type: 'step_start', part: { type: 'step-start', messageID: 'msg_1' } })
const results = []
for (const c of scenario.calls ?? []) {
  const e = { tool: c.tool, codemode: c.codemode === true, sessionID, id: 'call_1', input: c.input }
  try {
    await trigger('tool.execute.before', e)
    const effect = cfg.permissions.findLast((r) => r.action === '*' || r.action === e.tool)?.effect ?? 'allow'
    const p = effect === 'deny' ? { effect } : await trigger('permission.evaluate', { action: e.tool, resources: ['*'], effect })
    results.push(p.effect === 'allow' ? { ran: true, input: e.input } : { ran: false, permission: p.effect })
  } catch (err) {
    results.push({ ran: false, error: err.message })
  }
  const r = results.at(-1)
  emit({ type: 'tool_use', part: { type: 'tool', tool: c.tool, messageID: 'msg_1', state: r.ran ? { status: 'completed', input: r.input, output: 'ok' } : { status: 'error', input: c.input, error: r.error ?? 'permission' } } })
}
const shell = await trigger('shell.create.before', { command: 'x', cwd: process.cwd(), env: { ...process.env } })
writeFileSync(`${out}/opencode-results.json`, JSON.stringify({ results, shellEnv: shell.env, tools: Object.keys(context.tools) }))
if (scenario.linger) await new Promise((r) => setTimeout(r, scenario.linger))
emit({ type: 'text', part: { type: 'text', messageID: 'msg_1', text: 'Done.' } })
emit({ type: 'step_finish', part: { type: 'step-finish', reason: 'stop', cost: 0.001, tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } } } })
