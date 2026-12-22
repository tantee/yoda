// A stand-in for `codex exec` (codex-cli 0.179's shape) for the runner's tests: it records its arguments, environment
// and stdin, runs the hooks it was given on the command line the way Codex does (JSON event on stdin, JSON answer on
// stdout), prints `--json` events and writes the last message. The scenario (FAKE_CODEX) lists the tool calls.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const out = process.env.STUB_OUT
writeFileSync(`${out}/codex-args`, args.join('\n'))
writeFileSync(`${out}/codex-env.json`, JSON.stringify(process.env))
writeFileSync(`${out}/codex-stdin`, readFileSync(0, 'utf8'))
const cval = (prefix) => {
  for (let i = 0; i < args.length - 1; i++) if (args[i] === '-c' && args[i + 1].startsWith(prefix)) return args[i + 1].slice(prefix.length)
  return null
}
const hookCommand = (h) => (h ? JSON.parse(/command=("(?:[^"\\]|\\.)*")/.exec(h)[1]) : null)
const pre = hookCommand(cval('hooks.PreToolUse='))
const perm = hookCommand(cval('hooks.PermissionRequest='))
const scenario = process.env.FAKE_CODEX ? JSON.parse(readFileSync(process.env.FAKE_CODEX, 'utf8')) : { calls: [] }
const emit = (e) => process.stdout.write(`${JSON.stringify(e)}\n`)
const runHook = (cmd, ev) => {
  const r = spawnSync('/bin/sh', ['-c', cmd], { input: JSON.stringify(ev), encoding: 'utf8' })
  try {
    return JSON.parse(r.stdout || '{}')
  } catch {
    return { unreadable: r.stdout, stderr: r.stderr }
  }
}
emit({ type: 'thread.started', thread_id: scenario.thread ?? '01a29bb0-0000-7000-8000-000000000001' })
emit({ type: 'turn.started' })
const results = []
for (const c of scenario.calls ?? []) {
  const event = c.event ?? 'PreToolUse'
  if (c.started) emit({ type: 'item.started', item: { id: 'item_1', type: c.started, command: String(c.tool_input?.command ?? ''), status: 'in_progress' } })
  if (c.noHook) {
    results.push(null)
    continue
  }
  const cmd = event === 'PermissionRequest' ? perm : pre
  const ev = { session_id: 's', turn_id: 't', transcript_path: null, cwd: c.cwd ?? process.cwd(), hook_event_name: event, model: 'gpt-test', permission_mode: 'default', tool_name: c.tool_name, tool_input: c.tool_input, tool_use_id: c.id ?? 'call_1' }
  results.push(cmd ? runHook(cmd, ev) : { noHookConfigured: true })
}
writeFileSync(`${out}/codex-hooks.json`, JSON.stringify(results))
const last = args[args.indexOf('--output-last-message') + 1]
if (scenario.last !== null) writeFileSync(last, scenario.last ?? 'Done.')
if (scenario.error) emit({ type: 'turn.failed', error: { message: scenario.error } })
else emit({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 } })
if (scenario.stderr) process.stderr.write(scenario.stderr)
process.exit(scenario.exit ?? 0)
