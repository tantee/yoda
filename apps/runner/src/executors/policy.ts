import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { bashRuleMatches, readCommand } from '@yoda/shared'
import { canon } from '../supervisor.js'

/**
 * 1.117.0: Claude Code's permission rules, read by the runner for the agents that have no such rules of their own
 * (Codex, OpenCode). docs/design/coding-agents-parity.md.
 *
 * The Claude executor hands its rules to Claude Code (`--allowedTools`, `--disallowedTools`, `--permission-mode`) and
 * Claude Code enforces them. Codex and OpenCode get the very same rule lists (`claudeRules` in claude.ts); the runner's
 * gate (gate.ts) asks every tool call of theirs here first, after the call was put in Claude Code's terms
 * (`toClaudeCall`). Nothing here is looser than Claude Code: a Bash rule allows a command only when every simple
 * command in it matches an allow rule and nothing else in the line (a substitution, a redirection to a file, a
 * variable) could run something the rule did not name; a deny rule refuses a command when any part of it matches.
 */

/** A tool call in Claude Code's terms (tool names `Bash`, `Read`, `Write`, `Edit`, `Grep`, `Glob`, `LS`, `mcp__…`). */
export type ClaudeCall = { tool_name: string; input: Record<string, unknown>; tool_use_id?: string }

export type Rules = { allowed: readonly string[]; disallowed: readonly string[]; mode: string }

export type RuleContext = {
  /** The agent's working folder (Claude Code's cwd): relative paths and `./` rules start here. */
  cwd: string
  /** Folders added beside it (Claude Code's `--add-dir`): reads there need no rule, as in the cwd. */
  dirs?: string[]
  home?: string
  /** 1.122.2: an agent task's checkouts: a command may start with a `cd` into one (Codex and OpenCode name a folder that way). */
  repos?: string[]
}

export type RuleDecision = { decision: 'allow' | 'deny' | 'ask'; why: string }

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead'])
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const toolClass = (t: string) => (READ_TOOLS.has(t) ? 'read' : EDIT_TOOLS.has(t) ? 'edit' : t)

/** The path a file tool's call names (Claude Code's field names). */
export function callPath(input: Record<string, unknown>): string | null {
  for (const k of ['file_path', 'notebook_path', 'path']) if (typeof input[k] === 'string' && input[k]) return input[k] as string
  return null
}

const caseFold = process.platform === 'darwin' || process.platform === 'win32'

/** A Claude Code path pattern (gitignore-like, anchored) as a regular expression on an absolute path. */
export function pathPattern(spec: string, ctx: RuleContext, fold = false): RegExp {
  const home = ctx.home ?? homedir()
  let p: string
  if (spec.startsWith('//')) p = spec.slice(1)
  else if (spec === '~' || spec.startsWith('~/')) p = home + spec.slice(1)
  else if (spec.startsWith('/')) p = resolve(ctx.cwd, `.${spec}`)
  else p = resolve(ctx.cwd, spec)
  // `resolve` drops a trailing `/**`'s slash only when nothing follows: keep the pattern's own tail.
  if (/\/\*\*$/.test(spec) && !p.endsWith('/**')) p = `${p.replace(/\/+$/, '')}/**`
  let re = ''
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!
    if (c === '*' && p[i + 1] === '*') {
      if (p[i + 2] === '/') {
        re += '(?:.*/)?'
        i += 2
      } else {
        re += '.*'
        i += 1
      }
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, fold ? 'i' : '')
}

/** Does a path rule's spec name this path (as written, or where its links lead)? */
function pathMatches(spec: string, path: string, ctx: RuleContext, mode: 'allow' | 'deny'): boolean {
  const abs = isAbsolute(path) ? resolve(path) : resolve(ctx.cwd, path.startsWith('~/') ? (ctx.home ?? homedir()) + path.slice(1) : path)
  const real = canon(abs)
  if (mode === 'allow') return pathPattern(spec, { ...ctx, cwd: canon(ctx.cwd) }).test(real)
  // A refusal holds for the path as written and for where it leads, in any case spelling on a file system that ignores case.
  const forms = [abs, real]
  return forms.some((f) => pathPattern(spec, ctx, caseFold).test(f) || pathPattern(spec, { ...ctx, cwd: canon(ctx.cwd) }, caseFold).test(f))
}

/** A redirection a Bash allow rule may carry: to /dev/null or into another stream only. */
const harmlessRedirect = (r: { op: string; target: string }) => r.target === '/dev/null' || /^&\d$/.test(r.target)

type Read = Extract<ReturnType<typeof readCommand>, { ok: true }>
/** The commands of a line a rule must name: all of them, but for a first plain `cd <a checkout> &&`. */
function withoutRepoCd(read: Read, ctx: RuleContext): Read['segments'] {
  const [first, ...rest] = read.segments
  if (!ctx.repos?.length || !rest.length || read.operators[0] !== '&&') return read.segments
  if (first!.argv.length !== 2 || first!.argv[0] !== 'cd' || first!.assigns.length || first!.redirects.length) return read.segments
  const to = first!.argv[1]!
  if (!to || /^[-~]/.test(to)) return read.segments
  const there = canon(isAbsolute(to) ? to : resolve(ctx.cwd, to))
  return ctx.repos.some((r) => there === canon(r) || there.startsWith(`${canon(r)}/`)) ? rest : read.segments
}

/** Does one rule name this call? `mode` says which way: a deny rule matches any part of a command line, an allow rule all of it. */
export function ruleMatches(rule: string, call: ClaudeCall, ctx: RuleContext, mode: 'allow' | 'deny'): boolean {
  const tool = call.tool_name
  const open = rule.indexOf('(')
  const name = open < 0 ? rule : rule.slice(0, open)
  const spec = open < 0 ? null : rule.slice(open + 1, rule.endsWith(')') ? -1 : undefined)
  // MCP: `mcp__server` names every tool of the server, `mcp__server__tool` one (a pattern never matches).
  if (name.startsWith('mcp__')) return spec === null && (tool === name || tool.startsWith(`${name}__`))
  if (name === 'Bash') {
    if (tool !== 'Bash') return false
    const command = typeof call.input.command === 'string' ? call.input.command : ''
    if (spec === null || spec === '' || spec === '*') return true
    const read = readCommand(command)
    if (mode === 'deny') {
      if (bashRuleMatches(rule, command)) return true
      if (!read.ok) return false
      return read.segments.some((s) => s.argv.length > 0 && bashRuleMatches(rule, s.argv.join(' ')))
    }
    // Allow: one simple command (or a chain of them), each matching, nothing in it the rule does not name.
    if (!read.ok || read.operators.includes('&')) return false
    return withoutRepoCd(read, ctx).every((s) => s.argv.length > 0 && !s.assigns.length && s.redirects.every(harmlessRedirect) && bashRuleMatches(rule, s.argv.join(' ')))
  }
  const cls = toolClass(name)
  if (cls !== toolClass(tool)) return false
  // A bare name: `Read` and `Edit` stand for every reading or editing tool (as in Claude Code); `Write`,
  // `MultiEdit` and `NotebookEdit` for themselves only (a bare NotebookEdit denial does not refuse Write).
  if (spec === null && name !== tool && name !== 'Read' && name !== 'Edit') return false
  if (spec === null || spec === '' || spec === '**') return true
  if (cls === 'read' || cls === 'edit') {
    const p = callPath(call.input) ?? '.'
    return pathMatches(spec, p, ctx, mode)
  }
  // Another tool with a pattern (WebFetch(domain:…)): only a refusal is taken from it.
  return mode === 'deny'
}

/**
 * Claude Code's decision for one call: a deny rule wins, then an allow rule, then what the mode lets through without
 * a rule (reads in the working folders always; edits there with `acceptEdits`; everything with `bypassPermissions`).
 * `ask` is what Claude Code would ask its permission prompt tool (the supervisor) about, or refuse in `dontAsk` mode.
 */
export function decideByRules(rules: Rules, call: ClaudeCall, ctx: RuleContext): RuleDecision {
  const deny = rules.disallowed.find((r) => ruleMatches(r, call, ctx, 'deny'))
  if (deny) return { decision: 'deny', why: `denied by the runner's rule ${deny}` }
  const allow = rules.allowed.find((r) => ruleMatches(r, call, ctx, 'allow'))
  if (allow) return { decision: 'allow', why: `allowed by the runner's rule ${allow}` }
  if (rules.mode === 'bypassPermissions') return { decision: 'allow', why: 'the runner runs its agent with bypassPermissions' }
  const cls = toolClass(call.tool_name)
  if (cls === 'read' || (cls === 'edit' && rules.mode === 'acceptEdits')) {
    const p = callPath(call.input) ?? '.'
    const real = canon(isAbsolute(p) ? p : resolve(ctx.cwd, p))
    const roots = [ctx.cwd, ...(ctx.dirs ?? [])].map((d) => canon(d))
    if (roots.some((r) => real === r || real.startsWith(`${r}/`))) return { decision: 'allow', why: cls === 'read' ? 'a read in the working folders' : 'an edit in the working folders (acceptEdits)' }
  }
  return { decision: 'ask', why: 'no rule allows it' }
}

// ---------------------------------------------------------------------------------------------------------------
// The agents' tool calls in Claude Code's terms

/** One file an `apply_patch` envelope changes: added, updated, deleted, or moved (the new name is changed too). */
export type PatchFile = { path: string; op: 'add' | 'update' | 'delete' }

/**
 * Re-review of PR #236, B1-R: Rust's `str::trim` (Codex) and JavaScript's `trim` disagree on U+0085 (and U+FEFF), so a
 * line one reads as a file header the other reads as text. Rather than match another parser character for character,
 * the runner refuses an unusual character wherever it could change how a line is read: any control character but a
 * tab, and any white space or invisible character beyond the ASCII space (U+0085, U+00A0, U+2028, U+FEFF, zero-width
 * and direction marks, …).
 *
 * Re-review 2 (usability): only where the structure is. A line's first character after its spaces and tabs, every
 * character of a line that reads as a marker (`*`, `@`, `<`: `*** …`, `@@ …`, a heredoc) and of the envelope's first
 * and last lines. The content of an added, removed or kept line may hold any Unicode (emoji with a ZWJ, NBSP,
 * bidirectional text), and a line may end in CRLF.
 */
const PATCH_ODD = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00A0\u00AD\u034F\u061C\u115F\u1160\u1680\u17B4\u17B5\u180B-\u180F\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3000\u3164\uFEFF\uFFA0\uFFF0-\uFFFB\u{E0000}-\u{E007F}]/u
const code = (c: string) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`

/** The first character a patch may not hold where it holds it (B1-R), as `U+XXXX`, or null. */
export function patchOddChar(text: string): string | null {
  const lines = text.split('\n')
  const firstLast = new Set([lines.findIndex((l) => l.trim() !== ''), lines.length - 1 - [...lines].reverse().findIndex((l) => l.trim() !== '')])
  for (const [i, line] of lines.entries()) {
    const body = line.endsWith('\r') ? line.slice(0, -1) : line
    const lead = /^[ \t]*/.exec(body)![0].length
    const first = body.slice(lead, lead + 2)
    if (first && PATCH_ODD.test(String.fromCodePoint(first.codePointAt(0)!))) return code(String.fromCodePoint(first.codePointAt(0)!))
    if (firstLast.has(i) || /^[*@<]/.test(body.slice(lead))) {
      const m = PATCH_ODD.exec(body)
      if (m) return code(m[0])
    }
  }
  return null
}

/** Trim by Unicode's White_Space set (Rust's `str::trim`), not JavaScript's (which leaves U+0085 and takes U+FEFF). */
const WS = '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]'
const WS_TRIM = new RegExp(`^${WS}+|${WS}+$`, 'g')
export const wsTrim = (s: string): string => s.replace(WS_TRIM, '')

/**
 * The files a Codex / OpenCode `apply_patch` envelope (`*** Begin Patch` … `*** End Patch`) changes, read the way
 * Codex's own parser reads it (codex-rs `apply-patch`, 0.179): the text trimmed, an optional `<<EOF` heredoc around
 * it, every line trimmed before its marker is looked at, so ` *** Add File: x` and `\t*** Update File: x` are headers.
 *
 * Security review of PR #236, B1: anything the runner cannot read for certain is null (the call is refused): a line
 * starting with `***` that is not one of the markers, a change line before any file header or under a deleted file,
 * `*** Move to:` anywhere but right after `*** Update File:`, a path with spaces around it, or an envelope with no file.
 */
export function patchFiles(text: string): PatchFile[] | null {
  if (patchOddChar(text)) return null
  let lines = wsTrim(text).split('\n')
  const heredoc = /^(?:apply_patch\s+)?<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1$/.exec(wsTrim(lines[0] ?? ''))
  if (heredoc) {
    if (lines.length < 2 || wsTrim(lines[lines.length - 1]!) !== heredoc[2]) return null
    lines = lines.slice(1, -1)
  }
  if (lines.length < 2 || wsTrim(lines[0]!) !== '*** Begin Patch' || wsTrim(lines[lines.length - 1]!) !== '*** End Patch') return null
  const out: PatchFile[] = []
  let current: PatchFile | null = null
  let afterUpdateHeader = false
  for (const line of lines.slice(1, -1)) {
    const t = wsTrim(line)
    if (t.startsWith('***')) {
      const m = /^\*\*\* (Add|Update|Delete) File: (.*)$/.exec(t)
      const mv = /^\*\*\* Move to: (.*)$/.exec(t)
      const raw = m ? m[2]! : mv ? mv[1]! : null
      if (raw !== null && (!raw || raw !== wsTrim(raw))) return null
      if (m) {
        current = { path: raw!, op: m[1] === 'Add' ? 'add' : m[1] === 'Update' ? 'update' : 'delete' }
        out.push(current)
        afterUpdateHeader = current.op === 'update'
        continue
      }
      if (mv) {
        if (!afterUpdateHeader) return null
        out.push({ path: raw!, op: 'add' })
        afterUpdateHeader = false
        continue
      }
      if (t === '*** End of File' && current?.op === 'update') {
        afterUpdateHeader = false
        continue
      }
      return null
    }
    afterUpdateHeader = false
    // A change line needs a file it changes (and a deleted file has none).
    if (!current || current.op === 'delete') {
      if (t === '') continue
      return null
    }
  }
  return out.length ? out : null
}

/** Why a patch was refused (patchFiles gave null). */
export function patchRefusal(text: string): string {
  const odd = patchOddChar(text)
  if (odd) return `a patch with ${odd} at the start of a line or in a *** / @@ line (a control character, or white space or an invisible character other than a space or a tab): the runner cannot be sure how the agent reads that line; such characters may only stand inside a changed line's text`
  return 'a patch the runner cannot read for certain (one *** Begin Patch … *** End Patch, a file header before every change, no other *** lines)'
}

/** A call the gate translated: one or more Claude Code calls (a patch is one per file), or a decision of its own. */
export type Translated = { calls: ClaudeCall[] } | { decision: 'allow' | 'deny'; why: string }

const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

/** A shell command run in another folder than the agent's cwd, written as a `cd` first (what the runner judges). */
export function withCd(command: string, from: string | null, cwd: string): string {
  if (!from) return command
  const there = canon(isAbsolute(from) ? from : resolve(cwd, from))
  return there === canon(cwd) ? command : `cd ${shq(there)} && ${command}`
}

/**
 * Codex's hook events (PreToolUse, PermissionRequest; checked with codex-cli 0.179): `Bash` (`exec_command`, the
 * command in `command`, run in the hook's `cwd`), `apply_patch` (the envelope in `command`), `mcp__server__tool`, and
 * Codex's own tools. Codex's web search is off in its config and its MCP servers are only Yoda's.
 */
export function codexCall(tool: string, input: Record<string, unknown>, cwd: string, hookCwd: string | null, id?: string): Translated {
  const base = id ? { tool_use_id: id } : {}
  if (tool === 'Bash' || tool === 'exec_command' || tool === 'shell' || tool === 'local_shell' || tool === 'unified_exec') {
    const raw = input.command ?? input.cmd
    const command = Array.isArray(raw) ? raw.map((w) => shq(String(w))).join(' ') : typeof raw === 'string' ? raw : ''
    const dir = typeof input.workdir === 'string' ? input.workdir : hookCwd
    return { calls: [{ tool_name: 'Bash', input: { command: withCd(command, dir, cwd) }, ...base }] }
  }
  if (tool === 'apply_patch') {
    const text = typeof input.command === 'string' ? input.command : typeof input.input === 'string' ? input.input : ''
    const files = patchFiles(text)
    if (!files) return { decision: 'deny', why: patchRefusal(text) }
    const dir = hookCwd ?? cwd
    return { calls: files.map((f) => ({ tool_name: f.op === 'add' ? 'Write' : 'Edit', input: { file_path: isAbsolute(f.path) ? f.path : resolve(dir, f.path) }, ...base })) }
  }
  if (tool.startsWith('mcp__')) return { calls: [{ tool_name: tool, input, ...base }] }
  if (tool === 'write_stdin') {
    // Polling a running command's output is fine; typing into it would run what the runner never judged.
    const chars = input.chars ?? input.input
    return chars === undefined || chars === '' ? { decision: 'allow', why: 'reads a running command\'s output' } : { decision: 'deny', why: 'typing into a running command is not supervised: run each command on its own' }
  }
  if (tool === 'view_image') return { calls: [{ tool_name: 'Read', input: { file_path: String(input.path ?? '') }, ...base }] }
  // Security review of PR #236, L1: the rest of what codex-cli 0.179 offers (subagents, waits, tool search, code mode's
  // clock, Yoda's MCP resources). A subagent's own calls come through the hook again.
  if (['update_plan', 'message_user', 'goals', 'list_agent_models', 'multi_agent_v1', 'spawn_agent', 'send_input', 'wait', 'wait_agent', 'resume_agent', 'close_agent', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'tool_search', 'clock__curr_time'].includes(tool))
    return { decision: 'allow', why: 'bookkeeping (no shell, file or network)' }
  if (tool === 'request_user_input') return { decision: 'deny', why: 'nobody answers questions in a run: call ask_human (Yoda) instead' }
  return { decision: 'deny', why: `${tool} is not one of the tools the runner supervises` }
}

/** OpenCode's tools (checked with opencode 1.2.26) and MCP tools (`<server>_<tool>`, here only `yoda_<tool>`). */
export function opencodeCall(tool: string, args: Record<string, unknown>, cwd: string, mcpTools: readonly string[], id?: string): Translated {
  const base = id ? { tool_use_id: id } : {}
  const s = (k: string) => (typeof args[k] === 'string' ? (args[k] as string) : undefined)
  switch (tool) {
    case 'bash':
      return { calls: [{ tool_name: 'Bash', input: { command: withCd(s('command') ?? '', s('workdir') ?? null, cwd), ...(s('description') ? { description: s('description') } : {}) }, ...base }] }
    case 'read':
      return { calls: [{ tool_name: 'Read', input: { file_path: s('filePath') ?? '' }, ...base }] }
    case 'write':
      return { calls: [{ tool_name: 'Write', input: { file_path: s('filePath') ?? '' }, ...base }] }
    case 'edit':
      return { calls: [{ tool_name: 'Edit', input: { file_path: s('filePath') ?? '' }, ...base }] }
    case 'multiedit':
      return { calls: [{ tool_name: 'MultiEdit', input: { file_path: s('filePath') ?? '' }, ...base }] }
    case 'glob':
      return { calls: [{ tool_name: 'Glob', input: { pattern: s('pattern') ?? '', ...(s('path') ? { path: s('path') } : {}) }, ...base }] }
    case 'grep':
      return { calls: [{ tool_name: 'Grep', input: { pattern: s('pattern') ?? '', ...(s('path') ? { path: s('path') } : {}), ...(s('include') ? { glob: s('include') } : {}) }, ...base }] }
    case 'list':
      return { calls: [{ tool_name: 'LS', input: { path: s('path') ?? cwd }, ...base }] }
    case 'patch':
    case 'apply_patch': {
      const text = s('patchText') ?? s('patch') ?? s('input') ?? ''
      const files = patchFiles(text)
      if (!files) return { decision: 'deny', why: patchRefusal(text) }
      return { calls: files.map((f) => ({ tool_name: f.op === 'add' ? 'Write' : 'Edit', input: { file_path: isAbsolute(f.path) ? f.path : resolve(cwd, f.path) }, ...base })) }
    }
    case 'webfetch':
      return { calls: [{ tool_name: 'WebFetch', input: { url: s('url') ?? '' }, ...base }] }
    case 'websearch':
    case 'codesearch':
      return { calls: [{ tool_name: 'WebSearch', input: { query: s('query') ?? '' }, ...base }] }
    case 'todowrite':
    case 'todoread':
    case 'task':
    case 'skill':
    case 'invalid':
      return { decision: 'allow', why: 'bookkeeping (no shell, file or network; a subagent\'s own calls come here again)' }
    case 'question':
      return { decision: 'deny', why: 'nobody answers questions in a run: call ask_human (Yoda) instead' }
  }
  if (tool.startsWith('yoda_')) {
    const name = tool.slice('yoda_'.length)
    return mcpTools.includes(name) ? { calls: [{ tool_name: `mcp__yoda__${name}`, input: args, ...base }] } : { decision: 'deny', why: `${tool} is not a Yoda tool this runner knows` }
  }
  return { decision: 'deny', why: `${tool} is not one of the tools the runner supervises` }
}

/**
 * OpenCode v2's tools (checked with 2.6.7). Other names than 1.x (`shell`, `patch`, `subagent`) and other arguments
 * (`path` for the file). Read on their own, never mixed with 1.x's: OpenCode drops an argument it does not know, so a
 * call with both `path` and `filePath` must be judged by the one it uses. Refused besides 1.x's refusals:
 *
 * - `execute` (Code Mode, a program that calls other tools), `cd` (moves the session's folder, which every relative
 *   path is judged against) and every tool not named here;
 * - a path v2 would not read as the runner does: `~` (the run's empty home) or a prefix (`skill://`, a machine);
 * - a read of a file that is not there: v2 then opens a sibling whose name differs in Unicode form only;
 * - a command that outlives the run (`persistent`).
 */
export function opencode2Call(tool: string, args: Record<string, unknown>, cwd: string, mcpTools: readonly string[], id?: string): Translated {
  const base = id ? { tool_use_id: id } : {}
  const s = (k: string) => (typeof args[k] === 'string' ? (args[k] as string) : undefined)
  const odd = (p: string | undefined) => p !== undefined && (p.startsWith('~') || /^[A-Za-z][A-Za-z0-9+._-]*:/.test(p))
  const oddPath = (p: string): Translated => ({ decision: 'deny', why: `the runner cannot be sure which file ${p.slice(0, 100)} is: use an absolute path, or one relative to the working folder` })
  switch (tool) {
    case 'shell': {
      const dir = s('workdir')
      if (odd(dir)) return oddPath(dir!)
      if (args.persistent !== undefined && args.persistent !== false) return { decision: 'deny', why: 'a command that keeps running after the run is not supervised' }
      return { calls: [{ tool_name: 'Bash', input: { command: withCd(s('command') ?? '', dir ?? null, cwd) }, ...base }] }
    }
    case 'read':
    case 'write':
    case 'edit': {
      const p = s('path') ?? ''
      if (odd(p)) return oddPath(p)
      if (tool === 'read' && !existsSync(isAbsolute(p) ? p : resolve(cwd, p))) return { decision: 'deny', why: `there is no file ${p.slice(0, 200)}` }
      return { calls: [{ tool_name: tool === 'read' ? 'Read' : tool === 'write' ? 'Write' : 'Edit', input: { file_path: p }, ...base }] }
    }
    case 'glob':
    case 'grep':
      if (odd(s('path'))) return oddPath(s('path')!)
      return opencodeCall(tool, args, cwd, mcpTools, id)
    case 'patch': {
      const files = patchFiles(s('patchText') ?? '')
      const bad = files?.find((f) => odd(f.path))
      return bad ? oddPath(bad.path) : opencodeCall('patch', { patchText: s('patchText') ?? '' }, cwd, mcpTools, id)
    }
    case 'subagent':
      return { decision: 'allow', why: 'bookkeeping (a subagent\'s own calls come here again)' }
    case 'webfetch':
    case 'websearch':
    case 'todowrite':
    case 'skill':
    case 'question':
      return opencodeCall(tool, args, cwd, mcpTools, id)
  }
  if (tool.startsWith('yoda_')) return opencodeCall(tool, args, cwd, mcpTools, id)
  return { decision: 'deny', why: `${tool} is not one of the tools the runner supervises` }
}

/** OpenCode v2's arguments from a call the runner changed. */
export function opencode2Args(tool: string, updated: Record<string, unknown>): Record<string, unknown> {
  if (tool === 'shell') return { command: updated.command, workdir: null }
  if (tool === 'read') return { path: updated.file_path }
  return tool === 'grep' || tool === 'glob' ? opencodeArgs(tool, updated) : {}
}

/** OpenCode's arguments from a call the runner changed (a masked .env copy, a command through the token saver). */
export function opencodeArgs(tool: string, updated: Record<string, unknown>): Record<string, unknown> {
  switch (tool) {
    case 'bash':
      return { command: updated.command, workdir: null }
    case 'read':
      return { filePath: updated.file_path }
    case 'grep':
      return { pattern: updated.pattern, ...(updated.path !== undefined ? { path: updated.path } : {}), ...(updated.glob !== undefined ? { include: updated.glob } : {}) }
    case 'glob':
      return { pattern: updated.pattern, ...(updated.path !== undefined ? { path: updated.path } : {}) }
    default:
      return {}
  }
}
