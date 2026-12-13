import { z } from 'zod'

/**
 * 1.80.0: supervised approvals of a coding agent's commands (docs/design/runner-supervised-approvals.md).
 *
 * The runner gives Claude Code a permission prompt tool. A call the tool policy neither allows nor denies goes to the
 * runner's supervisor: its own written policy decides the plain cases (reading and git inside the worktree), and the
 * rest goes to core, where a project's standing approvals, then Yoda's AI (low-risk commands only, against a written
 * policy) and then a person (PM, or the runner's owner) decide. Every decision is recorded on the task.
 *
 * This file holds what the runner and core both need: the reading of a shell command (`readCommand`), the wrappers
 * taken off it (`rtk`, `rtk proxy`), and the contract of the runner's tools.
 */

const uuid = z.string().uuid()

/** One simple command of a shell command line: its words (quotes removed) and its redirections. */
export type ShellSegment = {
  argv: string[]
  /** `>`/`>>`/`<` and the like with their target (`2>&1` has target `&1`). */
  redirects: { op: string; target: string }[]
  /** Leading `NAME=value` words (the command runs with them in its environment). */
  assigns: string[]
}

export type ReadCommand =
  | { ok: true; segments: ShellSegment[]; operators: string[] }
  /** A command line this reader does not take apart safely (substitution, subshell, a heredoc but the commit one, …). */
  | { ok: false; why: string }

/**
 * `$(cat <<'EOF' … EOF)`: the heredoc Claude Code writes commit messages with. With a quoted delimiter nothing in it
 * is expanded, so it is literal text. Matched at `$(`; returns the text and how many characters it took.
 */
function literalHeredoc(s: string, at: number): { text: string; length: number } | null {
  const head = /^\$\([ \t]*cat[ \t]+<<(-?)[ \t]*(['"])([A-Za-z_][A-Za-z0-9_]*)\2[ \t]*\n/.exec(s.slice(at))
  if (!head) return null
  const [, dash, , delim] = head
  // Security re-review N2: bash ends a heredoc only on a line that is exactly the delimiter (`<<-`: after leading
  // tabs). A line that is the delimiter with spaces around it, or starts with it, is where a reader and bash could
  // disagree: refused (the caller escalates).
  let i = at + head[0].length
  const lines: string[] = []
  for (;;) {
    const nl = s.indexOf('\n', i)
    if (nl < 0) return null
    const line = s.slice(i, nl)
    const body = dash ? line.replace(/^\t+/, '') : line
    i = nl + 1
    if (body === delim) break
    if (line.trim().startsWith(delim!)) return null
    lines.push(body)
  }
  const close = /^[ \t]*\)/.exec(s.slice(i))
  if (!close) return null
  return { text: lines.join('\n'), length: i + close[0].length - at }
}

const OPERATORS = ['&&', '||', ';', '|', '&', '\n']

/**
 * Takes a shell command line apart the way sh would for the plain cases: words, quotes ('…', "…", backslash), the
 * operators `;`, `&&`, `||`, `|`, `&` and newlines, redirections, and leading `NAME=value` words. Anything that makes
 * the shell run or read something this reader cannot see (`$(…)` and backticks but the literal commit heredoc,
 * `${…}`/`$VAR`, `<(…)`, subshells and groups, heredocs, globs are kept as text) is refused (`ok: false`), so the
 * caller escalates it instead of judging what it does not understand.
 */
export function readCommand(line: string): ReadCommand {
  const segments: ShellSegment[] = []
  const operators: string[] = []
  let cur: ShellSegment = { argv: [], redirects: [], assigns: [] }
  let word: string | null = null
  let pendingRedirect: string | null = null
  const endWord = () => {
    if (word === null) return
    if (pendingRedirect) {
      cur.redirects.push({ op: pendingRedirect, target: word })
      pendingRedirect = null
    } else if (!cur.argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) cur.assigns.push(word)
    else cur.argv.push(word)
    word = null
  }
  const endSegment = (op: string | null) => {
    endWord()
    if (pendingRedirect) return 'a redirection without a target'
    if (cur.argv.length || cur.assigns.length || cur.redirects.length) segments.push(cur)
    else if (op && op !== '\n') return `an empty command before ${op === '\n' ? 'a newline' : op}`
    if (op && op !== '\n') operators.push(op)
    cur = { argv: [], redirects: [], assigns: [] }
    return null
  }
  const s = line
  for (let i = 0; i < s.length; ) {
    const c = s[i]!
    if (c === '\\') {
      if (i + 1 >= s.length) return { ok: false, why: 'a trailing backslash' }
      if (s[i + 1] === '\n') {
        i += 2
        continue
      }
      word = (word ?? '') + s[i + 1]
      i += 2
      continue
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1)
      if (end < 0) return { ok: false, why: 'an unclosed quote' }
      word = (word ?? '') + s.slice(i + 1, end)
      i = end + 1
      continue
    }
    if (c === '"') {
      let j = i + 1
      let text = ''
      for (;;) {
        if (j >= s.length) return { ok: false, why: 'an unclosed quote' }
        const d = s[j]!
        if (d === '"') break
        if (d === '\\' && j + 1 < s.length && '$`"\\\n'.includes(s[j + 1]!)) {
          if (s[j + 1] !== '\n') text += s[j + 1]
          j += 2
          continue
        }
        if (d === '$') {
          const h = s[j + 1] === '(' ? literalHeredoc(s, j) : null
          if (h) {
            text += h.text
            j += h.length
            continue
          }
          if (/[A-Za-z_{(0-9@*#?$!-]/.test(s[j + 1] ?? '')) return { ok: false, why: 'a shell expansion ($…)' }
        }
        if (d === '`') return { ok: false, why: 'a command substitution (`…`)' }
        text += d
        j++
      }
      word = (word ?? '') + text
      i = j + 1
      continue
    }
    if (c === '$') {
      const h = s[i + 1] === '(' ? literalHeredoc(s, i) : null
      if (h) {
        word = (word ?? '') + h.text
        i += h.length
        continue
      }
      // Security review B4: an unquoted $ is always an expansion of some kind (bash's $'…' ANSI-C and $"…" locale
      // quoting included), never taken as text.
      return { ok: false, why: 'a shell expansion ($…)' }
    }
    if (c === '`') return { ok: false, why: 'a command substitution (`…`)' }
    if (c === '(' || c === ')') return { ok: false, why: word === null ? 'a subshell or group' : 'a ( in a word (a glob qualifier or pattern)' }
    // Security review B4: brace expansion ({a,b}, {1..9}) and command groups, globs (*, ?, […], and zsh's ^ and #
    // patterns), tilde and zsh =command expansion: the shell turns them into words this reader cannot see.
    if (c === '{' || c === '}') return { ok: false, why: 'a brace expansion or command group' }
    if (c === '*' || c === '?' || c === '[' || c === ']') return { ok: false, why: 'a glob (*, ?, […])' }
    // bash expands ~ at a word's start and after = or : (`--prefix=~/x`, `a:~/b`); HEAD~3 stays.
    if (c === '~' && (word === null || word.endsWith('=') || word.endsWith(':'))) return { ok: false, why: 'a ~ expansion' }
    if (c === '=' && word === null) return { ok: false, why: 'a word starting with = (zsh runs =command expansion)' }
    // `!` (history expansion, a negated pattern) anywhere, `^` at a word's start (zsh's negated glob); HEAD^ stays.
    if (c === '!' || (c === '^' && word === null)) return { ok: false, why: `a ${c} (a pattern or history expansion in some shells)` }
    // Security review L6: sh splits words on space, tab and newline only; a carriage return or other control
    // character would be read differently by the reader and the shell.
    if (c === '\r' || (c < ' ' && c !== '\t' && c !== '\n')) return { ok: false, why: 'a control character' }
    if (c === '#' && word === null) {
      // A comment runs to the end of the line.
      const nl = s.indexOf('\n', i)
      i = nl < 0 ? s.length : nl
      continue
    }
    const op = OPERATORS.find((o) => s.startsWith(o, i))
    if (op) {
      // `2>&1`, `>&2`, `&>` are redirections, not the `&` operator.
      if (op === '&' && s[i + 1] === '>') {
        endWord()
        pendingRedirect = s[i + 2] === '>' ? '&>>' : '&>'
        i += pendingRedirect.length
        continue
      }
      const why = endSegment(op)
      if (why) return { ok: false, why }
      i += op.length
      continue
    }
    if (c === '<' || c === '>') {
      // An fd number right before it belongs to the redirection (`2>`), not to the words.
      let fd = ''
      if (word !== null && /^\d$/.test(word)) {
        fd = word
        word = null
      } else endWord()
      if (s.startsWith('<<', i)) return { ok: false, why: 'a heredoc' }
      if (s.startsWith('<(', i) || s.startsWith('>(', i)) return { ok: false, why: 'a process substitution' }
      let op = c
      if (s[i + 1] === '>' && c === '>') op = '>>'
      else if (s[i + 1] === '&') op = `${c}&`
      else if (s[i + 1] === '|') op = `${c}|`
      i += op.length
      // `>&1`: the target is the fd itself.
      if (op.endsWith('&')) {
        const m = /^\s*(\d+|-)/.exec(s.slice(i))
        if (!m) return { ok: false, why: 'a redirection without a target' }
        cur.redirects.push({ op: `${fd}${op}`, target: `&${m[1]}` })
        i += m[0].length
        continue
      }
      pendingRedirect = `${fd}${op}`
      continue
    }
    if (c === ' ' || c === '\t') {
      endWord()
      i++
      continue
    }
    word = (word ?? '') + c
    i++
  }
  const why = endSegment(null)
  if (why) return { ok: false, why }
  if (operators.length && operators[operators.length - 1] !== ';' && operators.length >= segments.length) return { ok: false, why: 'a command line that ends with an operator' }
  if (!segments.length) return { ok: false, why: 'an empty command' }
  return { ok: true, segments, operators }
}

/**
 * The command a segment really runs, its wrappers taken off: `rtk proxy <cmd>` and `rtk <cmd>` (a token-saving proxy
 * some developers install with a hook that rewrites every command) run `<cmd>`; `command <cmd>` too. `absolute`: the
 * command was named by an absolute path (`/usr/bin/git`), which skips what the runner put first on the PATH (its git
 * guard), so the runner never allows it as the bare name.
 */
export function unwrapCommand(argv: readonly string[]): { argv: string[]; wrappers: string[]; absolute: boolean } {
  let rest = [...argv]
  const wrappers: string[] = []
  for (let guard = 0; guard < 4 && rest.length; guard++) {
    const head = rest[0]!
    // Security re-review N1: only the bare name, which the shell looks up on the PATH (the owner's rtk). `./rtk` or
    // `sub/rtk` is a program of the worktree, judged by its path like any other.
    if (head === 'rtk' && rest[1] === 'proxy' && rest.length > 2) {
      wrappers.push('rtk proxy')
      rest = rest.slice(2)
    } else if (head === 'rtk' && rest.length > 1 && !rest[1]!.includes('/') && RTK_PASSTHROUGH.has(rest[1]!)) {
      wrappers.push('rtk')
      rest = rest.slice(1)
    } else if (head === 'command' && rest.length > 1 && !rest[1]!.startsWith('-')) {
      wrappers.push('command')
      rest = rest.slice(1)
    } else break
  }
  const head = rest[0] ?? ''
  return { argv: rest, wrappers, absolute: head.startsWith('/') || head.startsWith('~') }
}

/** Commands `rtk <cmd>` runs as `<cmd>` (its filters change only the output). */
const RTK_PASSTHROUGH = new Set(['git', 'ls', 'find', 'grep', 'rg', 'cat', 'head', 'tail', 'wc', 'tree', 'diff', 'npm', 'pnpm', 'yarn', 'npx', 'mvn', 'gradle', 'cargo', 'go', 'pytest', 'python', 'python3', 'node', 'make', 'docker', 'kubectl', 'gh', 'glab', 'curl', 'wget', 'tsc', 'vitest', 'jest', 'eslint', 'prettier', 'ruff', 'pip', 'uv'])

/** A command line as the supervisor shows and binds it: each segment's real command, wrappers off, one line. */
export function normalizedCommand(line: string): string {
  const read = readCommand(line)
  if (!read.ok) return line.replace(/\s+/g, ' ').trim().slice(0, 4000)
  const parts: string[] = []
  read.segments.forEach((seg, i) => {
    const { argv } = unwrapCommand(seg.argv)
    const words = [...seg.assigns, ...argv.map(quoteWord), ...seg.redirects.map((r) => `${r.op}${quoteWord(r.target)}`)]
    parts.push(words.join(' '))
    if (read.operators[i]) parts.push(read.operators[i]!)
  })
  return parts.join(' ').trim().slice(0, 4000)
}

const quoteWord = (w: string) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(w) ? w : `'${w.replaceAll("'", `'\\''`)}'`)

// --- The runner's tools (core 1.80+) --------------------------------------------------------------------------------

export const ToolApprovalStatus = z.enum(['pending', 'approved', 'denied', 'expired'])
export type ToolApprovalStatus = z.infer<typeof ToolApprovalStatus>
/** Who decided: a project's standing approval (`rule`), Yoda's AI (`ai`), a person, or the runner's own policy. */
export const ToolApprovalDecider = z.enum(['rule', 'ai', 'person', 'policy', 'timeout'])
export type ToolApprovalDecider = z.infer<typeof ToolApprovalDecider>
/** A person's answer: allow this call, allow this exact command in this repository from now on, or refuse it. */
export const ToolApprovalAnswer = z.enum(['once', 'always', 'deny'])
export type ToolApprovalAnswer = z.infer<typeof ToolApprovalAnswer>

/**
 * `request_tool_approval` (runner only): the agent of a code run asks to run something the runner's policy does not
 * decide. `requestKey` is the agent's tool call id: asking again with it returns the same approval (a retry after a
 * network error never asks twice). `command` is the exact call (a Bash command line, or the tool and its input as
 * JSON); `normalized` is what it really runs (wrappers off), which a standing approval matches.
 */
export const RequestToolApprovalInput = z.object({
  runId: uuid,
  requestKey: z.string().min(1).max(200),
  repoId: uuid.optional(),
  tool: z.string().min(1).max(80),
  command: z.string().min(1).max(8000),
  normalized: z.string().min(1).max(4000),
  /** Where it runs, relative to the worktree (`.`). */
  cwd: z.string().max(500).default('.'),
  /** What the agent says it is for (Claude Code's `description`). */
  purpose: z.string().max(500).optional(),
  /** Why the runner's policy did not decide it. */
  why: z.string().max(500),
  /** How long the agent waits for an answer, in seconds (shown on the task page). */
  waitSeconds: z.number().int().min(0).max(86400).optional(),
})
export type RequestToolApprovalInput = z.input<typeof RequestToolApprovalInput>

/** `tool_approval_status` (runner only): the answer so far. `expire`: the runner stops waiting (its time ran out). */
export const ToolApprovalStatusInput = z.object({ runId: uuid, approvalId: uuid, expire: z.boolean().optional() })
export type ToolApprovalStatusInput = z.infer<typeof ToolApprovalStatusInput>

export const ToolApprovalState = z.object({
  approvalId: uuid,
  status: ToolApprovalStatus,
  decidedBy: ToolApprovalDecider.nullable(),
  /** The decider's words for the agent (why it was refused, what to do instead). */
  note: z.string().nullable(),
  /** sha256 of the call it binds to (tool, exact command, cwd, run): the runner checks it is the one it asked about. */
  binding: z.string(),
})
export type ToolApprovalState = z.infer<typeof ToolApprovalState>

/**
 * `report_tool_decisions` (runner only): what the runner's own policy decided in a run, once at its end (each distinct
 * call with how many times), so the task records every decision, not only the ones core made.
 */
export const ReportToolDecisionsInput = z.object({
  runId: uuid,
  decisions: z
    .array(
      z.object({
        tool: z.string().min(1).max(80),
        command: z.string().min(1).max(300),
        decision: z.enum(['allow', 'deny']),
        why: z.string().max(300),
        count: z.number().int().min(1).max(100000),
      }),
    )
    .max(200),
})
export type ReportToolDecisionsInput = z.infer<typeof ReportToolDecisionsInput>

/** The binding of an approval: the call, where it runs and the run (sha256 hex, computed by core and the runner alike). */
export const approvalBindingText = (i: { runId: string; tool: string; command: string; cwd: string }) => `${i.runId}\0${i.tool}\0${i.cwd}\0${i.command}`

// --- The task page ---------------------------------------------------------------------------------------------------

export const ToolApprovalView = z.object({
  id: uuid,
  runId: uuid,
  tool: z.string(),
  /** The command as shown (secrets cut out), and what it really runs. */
  command: z.string(),
  normalized: z.string(),
  cwd: z.string(),
  repoPath: z.string().nullable(),
  purpose: z.string().nullable(),
  why: z.string(),
  status: ToolApprovalStatus,
  decidedBy: ToolApprovalDecider.nullable(),
  deciderName: z.string().nullable(),
  /** Yoda's AI's word on it, when it looked: its risk and reason. */
  aiRisk: z.enum(['low', 'medium', 'high']).nullable(),
  aiReason: z.string().nullable(),
  note: z.string().nullable(),
  scope: z.enum(['once', 'always']).nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
  /** The agent waits for an answer until about this time. */
  waitUntil: z.string().nullable(),
  /** May a person approve it for good (not for network, secrets, publishing, containers or root: those stay one by one)? */
  alwaysAllowed: z.boolean(),
})
export type ToolApprovalView = z.infer<typeof ToolApprovalView>

/** A project's standing approval ("always for this project"): an exact command in one repository. */
export const ProjectCommandAllowance = z.object({
  id: uuid,
  repoPath: z.string().nullable(),
  tool: z.string(),
  command: z.string(),
  createdByName: z.string().nullable(),
  createdAt: z.string(),
})
export type ProjectCommandAllowance = z.infer<typeof ProjectCommandAllowance>

export const ToolApprovalList = z.object({
  approvals: z.array(ToolApprovalView),
  /** May the viewer answer pending ones (a PM or lead of the project, an admin, or the run's owner)? */
  canDecide: z.boolean(),
  /** The project's standing approvals, and may the viewer take one back (a PM or admin)? */
  allowances: z.array(ProjectCommandAllowance).default([]),
  canRevoke: z.boolean().default(false),
})
export type ToolApprovalList = z.infer<typeof ToolApprovalList>

export const DecideToolApprovalInput = z.object({ answer: ToolApprovalAnswer, note: z.string().trim().max(500).optional() })
export type DecideToolApprovalInput = z.infer<typeof DecideToolApprovalInput>
