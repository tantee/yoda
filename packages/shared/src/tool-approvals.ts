import { z } from 'zod'
import { PinnedTokenSaver, TOKEN_SAVERS, TokenSaverName, unwrapTokenSaver } from './token-savers.js'

/**
 * 1.80.0: supervised approvals of a coding agent's commands (docs/design/runner-supervised-approvals.md).
 *
 * The runner gives Claude Code a permission prompt tool. A call the tool policy neither allows nor denies goes to the
 * runner's supervisor: its own written policy decides the plain cases (reading and git inside the worktree), and the
 * rest goes to core, where a project's standing approvals, then Yoda's AI (low-risk commands only, against a written
 * policy) and then a person (PM, or the runner's owner) decide. Every decision is recorded on the task.
 *
 * This file holds what the runner and core both need: the reading of a shell command (`readCommand`), the wrappers
 * taken off it (`command`, and the token saver the runner pinned: `rtk`, `rtk proxy`), and the contract of the
 * runner's tools.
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
  /** A command line this reader does not take apart safely (substitution, subshell, a heredoc, …). */
  | { ok: false; why: string }

// Security re-review 2, R1: no heredoc is read as text. bash 3.2 (macOS's /bin/bash) ends `$(…)` at the first `)`
// in a heredoc's body, so the reader and the shell could not agree on where it ends: any heredoc goes to supervision.
// The agent commits with `git commit -m … -m …` (prompt rule C4).

const OPERATORS = ['&&', '||', ';', '|', '&', '\n']

/**
 * Takes a shell command line apart the way sh would for the plain cases: words, quotes ('…', "…", backslash), the
 * operators `;`, `&&`, `||`, `|`, `&` and newlines, redirections, and leading `NAME=value` words. Anything that makes
 * the shell run or read something this reader cannot see (`$(…)` and backticks,
 * `${…}`/`$VAR`, `<(…)`, subshells and groups, heredocs, globs are kept as text) is refused (`ok: false`), so the
 * caller escalates it instead of judging what it does not understand.
 */
/** After `>&` / `<&`: a stream (fd digits or `-`) only when the word ends there. */
export const REDIRECT_FD = /^[ \t]*(\d+|-)(?=$|[ \t\n;&|<>)])/
/** In double quotes, a `$` before one of these (or at the end) is text in bash; anything else may expand. */
export const DOLLAR_AS_TEXT = /^(?:$|[ \t\n"\/.,:=+%])/

export function readCommand(line: string): ReadCommand {
  const segments: ShellSegment[] = []
  const operators: string[] = []
  let cur: ShellSegment = { argv: [], redirects: [], assigns: [] }
  let word: string | null = null
  let pendingRedirect: string | null = null
  /** Where in the current word the first quote or backslash came (an assignment's name is never quoted). */
  let quotedAt: number | null = null
  const quoting = () => {
    quotedAt ??= (word ?? '').length
  }
  /** The current word is a variable assignment before the command (`NAME=…`, the name unquoted). */
  // Security re-review 2 of PR #191 (M3): `NAME+=value` and `NAME[i]=value` are assignments too (bash sets an unset
  // variable by `+=`), never a command name.
  const assigning = () => word !== null && !pendingRedirect && !cur.argv.length && /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(word) && (quotedAt === null || quotedAt > word.indexOf('='))
  const endWord = () => {
    if (word === null) return
    if (pendingRedirect) {
      cur.redirects.push({ op: pendingRedirect, target: word })
      pendingRedirect = null
    } else if (assigning()) cur.assigns.push(word)
    else cur.argv.push(word)
    word = null
    quotedAt = null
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
      quoting()
      word = (word ?? '') + s[i + 1]
      i += 2
      continue
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1)
      if (end < 0) return { ok: false, why: 'an unclosed quote' }
      quoting()
      word = (word ?? '') + s.slice(i + 1, end)
      i = end + 1
      continue
    }
    if (c === '"') {
      quoting()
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
        // Security review of PR #163, B2: a $ in double quotes is text only before a character that starts no
        // expansion (`"$"`, `"a$ b"`); `$[…]` (old arithmetic, whose subscripts run $(…)) and anything else refused.
        if (d === '$' && !DOLLAR_AS_TEXT.test(s[j + 1] ?? '')) return { ok: false, why: 'a shell expansion ($…)' }
        if (d === '`') return { ok: false, why: 'a command substitution (`…`)' }
        text += d
        j++
      }
      word = (word ?? '') + text
      i = j + 1
      continue
    }
    if (c === '$') {
      // Security review B4: an unquoted $ is always an expansion of some kind (bash's $'…' ANSI-C and $"…" locale
      // quoting included), never taken as text.
      return { ok: false, why: 'a shell expansion ($…)' }
    }
    if (c === '`') return { ok: false, why: 'a command substitution (`…`)' }
    if (c === '(' || c === ')') return { ok: false, why: word === null ? 'a subshell or group' : 'a ( in a word (a glob qualifier or pattern)' }
    // Security review B4: brace expansion ({a,b}, {1..9}) and command groups, globs (*, ?, […], and zsh's ^ and #
    // patterns), tilde and zsh =command expansion: the shell turns them into words this reader cannot see.
    if (c === '{' || c === '}') return { ok: false, why: 'a brace expansion or command group' }
    // 1.82.0: an assignment's value is never globbed (`GLOB=src/**/*.graphqls pnpm run codegen`).
    if ((c === '*' || c === '?' || c === '[' || c === ']') && !assigning()) return { ok: false, why: 'a glob (*, ?, […])' }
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
        // Security review of PR #163, B1: only a whole word of digits or `-` is a stream (`>&2`, `<&-`); bash reads
        // any other word (`>&2/../x`, `>&2y`, `>& 2/y`) as a file, the same as `&>word`.
        const m = REDIRECT_FD.exec(s.slice(i))
        if (!m) return { ok: false, why: 'a >& or <& redirection to a file' }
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
 * The command a segment really runs, its wrappers taken off: `command <cmd>`, and since 1.81.0 a token saver only
 * when it is the one the runner pinned for the run (`pinned`): `<pinned> proxy <cmd>` and `<pinned> <cmd>` run
 * `<cmd>` (token-savers.ts). Without a pinned saver, `rtk git status` is the program `rtk`, as `./rtk` always is
 * (security re-review N1). `absolute`: the command was named by an absolute path (`/usr/bin/git`), which skips what
 * the runner put first on the PATH (its git guard), so the runner never allows it as the bare name.
 */
export function unwrapCommand(argv: readonly string[], pinned: readonly PinnedTokenSaver[] = []): { argv: string[]; wrappers: string[]; absolute: boolean } {
  let rest = [...argv]
  const wrappers: string[] = []
  for (let guard = 0; guard < 4 && rest.length; guard++) {
    const head = rest[0]!
    const saver = unwrapTokenSaver(rest, pinned)
    if (saver) {
      wrappers.push(saver.wrapper)
      rest = saver.argv
    } else if (head === 'command' && rest.length > 1 && !rest[1]!.startsWith('-')) {
      wrappers.push('command')
      rest = rest.slice(1)
    } else break
  }
  const head = rest[0] ?? ''
  return { argv: rest, wrappers, absolute: head.startsWith('/') || head.startsWith('~') }
}

/**
 * A command line as the supervisor shows and binds it: each segment's real command, wrappers off, one line.
 * 1.82.0: a stream redirection reads as the shell writes it (`2>&1`); 1.80.0 to 1.81.0 wrote `2>&'&1'` (`legacy`,
 * which standing approvals made then still match: core looks a call up by both).
 */
export function normalizedCommand(line: string, pinned: readonly PinnedTokenSaver[] = [], legacy = false): string {
  const read = readCommand(line)
  if (!read.ok) return line.replace(/\s+/g, ' ').trim().slice(0, 4000)
  const parts: string[] = []
  read.segments.forEach((seg, i) => {
    const { argv } = unwrapCommand(seg.argv, pinned)
    const words = [...seg.assigns, ...argv.map(quoteWord), ...seg.redirects.map((r) => (legacy ? `${r.op}${quoteWord(r.target)}` : redirectText(r)))]
    parts.push(words.join(' '))
    if (read.operators[i]) parts.push(read.operators[i]!)
  })
  return parts.join(' ').trim().slice(0, 4000)
}

/** 1.82.0: commands and operators written back as a command line the reader reads the same (`readCommand`). */
export function renderCommandLine(segments: readonly ShellSegment[], operators: readonly string[]): string {
  const parts: string[] = []
  segments.forEach((seg, i) => {
    parts.push([...seg.assigns, ...seg.argv.map(quoteWord), ...seg.redirects.map(redirectText)].join(' '))
    if (operators[i]) parts.push(operators[i]!)
  })
  return parts.join(' ')
}

/** A redirection as the shell reads it back: `2>&1` (an fd target), `>/dev/null`, `>'a file'`. */
const redirectText = (r: { op: string; target: string }) => (r.op.endsWith('&') && /^&(\d+|-)$/.test(r.target) ? `${r.op}${r.target.slice(1)}` : `${r.op}${quoteWord(r.target)}`)

/**
 * 1.81.0: a command line the runner's policy allowed, its plain commands put through the pinned token saver (`git
 * status` → `'/…/rtk' git status`, token-savers.ts `rewrite`). Words, redirections and operators are written back as
 * the reader read them, and the result is read again: unless it reads as exactly the same commands with only the
 * saver in front, nothing is rewritten (`null`). Also `null` when no command is one the saver takes.
 */
export function rewriteForTokenSaver(line: string, saver: PinnedTokenSaver, denials: readonly string[] = []): string | null {
  const read = readCommand(line)
  if (!read.ok || read.operators.length !== read.segments.length - 1) return null
  // Security review of 1.81.0 (M1): the hook runs before Claude Code's deny rules, which would then see the rewritten
  // text. A call the operator's Bash rules deny (as a whole or any of its commands) is left as written, so they hold.
  const texts = [line, ...read.segments.map((seg) => [...seg.assigns, ...seg.argv].join(' '))]
  if (texts.some((t) => denials.some((rule) => bashRuleMatches(rule, t)))) return null
  const spec = TOKEN_SAVERS[saver.name]
  let changed = false
  const segments = read.segments.map((seg) => {
    const head = seg.argv[0] ?? ''
    if (seg.assigns.length || !spec.rewrite.has(head)) return seg
    changed = true
    return { ...seg, argv: [saver.path, ...seg.argv] }
  })
  if (!changed) return null
  const parts: string[] = []
  segments.forEach((seg, i) => {
    parts.push([...seg.assigns, ...seg.argv.map(quoteWord), ...seg.redirects.map(redirectText)].join(' '))
    if (read.operators[i]) parts.push(read.operators[i]!)
  })
  const out = parts.join(' ')
  if (denials.some((rule) => bashRuleMatches(rule, out))) return null
  const again = readCommand(out)
  if (!again.ok || JSON.stringify(again.segments) !== JSON.stringify(segments) || JSON.stringify(again.operators) !== JSON.stringify(read.operators)) return null
  return out
}

/**
 * Whether a Claude Code permission rule for Bash matches a command text, read wide (a rule that may match counts):
 * `Bash` alone matches everything, `Bash(prefix:*)` a command starting with the prefix, `Bash(a * b)` with `*` as any
 * text, `Bash(exact)` that command. Other tools' rules never match.
 */
export function bashRuleMatches(rule: string, command: string): boolean {
  const text = command.replace(/\s+/g, ' ').trim()
  if (rule === 'Bash' || rule === 'Bash(*)' || rule === 'Bash()') return true
  const m = /^Bash\(([\s\S]*)\)$/.exec(rule)
  if (!m) return false
  const inner = m[1]!.replace(/\s+/g, ' ').trim()
  if (inner.endsWith(':*')) return text.startsWith(inner.slice(0, -2).trimEnd())
  if (!inner.includes('*')) return text === inner
  const re = new RegExp(`^${inner.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
  return re.test(text)
}

const quoteWord = (w: string) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(w) ? w : `'${w.replaceAll("'", `'\\''`)}'`)

// --- The runner's tools (core 1.80+) --------------------------------------------------------------------------------

export const ToolApprovalStatus = z.enum(['pending', 'approved', 'denied', 'expired'])
export type ToolApprovalStatus = z.infer<typeof ToolApprovalStatus>
/** Who decided: a project's standing approval (`rule`), Yoda's AI (`ai`), a person, or the runner's own policy. */
export const ToolApprovalDecider = z.enum(['rule', 'ai', 'person', 'policy', 'timeout'])
export type ToolApprovalDecider = z.infer<typeof ToolApprovalDecider>
/**
 * A person's answer: allow this call, allow this exact command in this repository from now on, or refuse it. 1.82.0:
 * `end`, for a round the agent stopped for it (`await_approval`): refuse it and end the round (the task goes to people).
 */
export const ToolApprovalAnswer = z.enum(['once', 'always', 'deny', 'end'])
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
  /**
   * Security re-review 3, S2: the command's words that, with the worktree's links followed, name a place outside the
   * run's folders (`mv x out/evil`, `out` a link out of the worktree). Core cannot see links: with any, a person decides.
   * It can only make a call stricter.
   */
  outside: z.array(z.string().max(500)).max(20).optional(),
  /**
   * Security review of PR #163, M2: the worktree has (or may have) links out of the run's folders, made perhaps in the
   * sandbox. A command that reads names nobody sees (`… | xargs cat`) could follow one: a person decides.
   */
  linksOut: z.boolean().optional(),
  /** How long the agent waits for an answer, in seconds (shown on the task page). */
  waitSeconds: z.number().int().min(0).max(86400).optional(),
  /**
   * 1.81.0: the token saver the runner pinned for the run (token-savers.ts). Core takes `<pinned> <cmd>` off only for
   * it; any other rtk is a person's call. Without it (a runner before 1.81), no rtk is taken off.
   */
  tokenSavers: z.array(PinnedTokenSaver).max(4).optional(),
  /**
   * 1.87.0: the worktree and the run's read roots (absolute, links resolved): a command the reader cannot follow goes
   * to Yoda's AI unless a visible hard risk is in its text (`visibleRisk`), a path outside these among them. Without
   * them (a runner before 1.85), such a command goes to a person, as before.
   */
  worktree: z.string().min(1).max(1000).optional(),
  readRoots: z.array(z.string().min(1).max(1000)).max(60).optional(),
  /**
   * Re-review of PR #170, R5: the runner found no .env file in the worktree or the read roots (node_modules included).
   * Without it, there may be one: a command the reader cannot follow that could reach one by a computed name
   * (`envReachRisk`) goes to a person.
   */
  envFree: z.literal(true).optional(),
})
export type RequestToolApprovalInput = z.input<typeof RequestToolApprovalInput>

/**
 * 1.82.0: `await_approval`: the agent cannot finish without a call nobody approved in time. The run ends `parked` on
 * that approval (its latest expired or pending one, or `approvalId`), the runner keeps the session, and the task page
 * asks a person: approve and go on, refuse and go on, or end the round. The answer resumes the round in this session.
 */
export const AwaitApprovalInput = z.object({
  runId: uuid,
  approvalId: uuid.optional(),
  /** What the agent cannot do without it (shown on the task page). */
  why: z.string().max(500).optional(),
})
export type AwaitApprovalInput = z.infer<typeof AwaitApprovalInput>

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
        decision: z.enum(['allow', 'deny', 'auto']),
        why: z.string().max(300),
        count: z.number().int().min(1).max(100000),
      }),
    )
    .max(200),
  /** 1.81.0: what the run's token saver saved (its own count of the commands it filtered), when the runner could read it. */
  tokenSaver: z
    .object({
      name: TokenSaverName,
      version: z.string().max(40),
      commands: z.number().int().min(0).max(10_000_000),
      inputTokens: z.number().int().min(0).max(1e12),
      savedTokens: z.number().int().min(0).max(1e12),
    })
    .optional(),
  /**
   * 1.82.0: Claude Code auto mode for this run: asked for (the runner's and the project's setting), whether the
   * session ran in it, and why not (the CLI, the model or an admin's setting turned it off; Yoda's AI and people
   * decided then). Decisions with `decision: 'auto'` are the calls the runner left to it.
   */
  autoMode: z.object({ active: z.boolean(), why: z.string().max(300).optional() }).optional(),
})
export type ReportToolDecisionsInput = z.infer<typeof ReportToolDecisionsInput>
/**
 * 1.84.1: `report_tool_decisions`' answer, one schema for both sides. Core 1.80.0 to 1.84.0 answered `{ ok: true }`
 * while the runner expected `{ recorded }`, so every run ended with "could not report the supervisor's decisions:
 * bad_response" (the timeline entry was recorded all the same). Core now answers both (`recorded`: how many distinct
 * calls), so a runner of 1.80.0 to 1.84.0 reads it, and the runner accepts an older core's `{ ok: true }`.
 */
export const ReportToolDecisionsResult = z.object({ ok: z.literal(true), recorded: z.number().int().optional() })
export type ReportToolDecisionsResult = z.infer<typeof ReportToolDecisionsResult>

/** The binding of an approval: the call, where it runs and the run (sha256 hex, computed by core and the runner alike). */
export const approvalBindingText = (i: { runId: string; tool: string; command: string; cwd: string }) => `${i.runId}\0${i.tool}\0${i.cwd}\0${i.command}`

// --- The task page ---------------------------------------------------------------------------------------------------

/** Security review of PR #163, L2: how long a late approval counts (it is used once, then the agent asks again). */
export const LATE_APPROVAL_HOURS = 24

/** 1.84.0: the texts of an approval people read, by field. */
export const ApprovalTexts = z.object({ purpose: z.string(), aiReason: z.string(), note: z.string(), awaitWhy: z.string() }).partial()
export type ApprovalTexts = z.infer<typeof ApprovalTexts>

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
  /**
   * 1.82.0: may it still be answered? A pending one, or one nobody answered in time while its task is still open (a
   * late answer: an approval counts when the agent asks for the call again, and resumes a round that stopped for it).
   */
  answerable: z.boolean().default(false),
  /** 1.82.0: the agent stopped the round for it (`await_approval`): answering it resumes or ends the round. */
  parked: z.boolean().default(false),
  /** 1.82.0: what the agent said it cannot do without it. */
  awaitWhy: z.string().nullable().default(null),
  /** 1.82.0: answered after the agent stopped waiting. */
  lateAt: z.string().nullable().default(null),
  /** Security review of PR #163, L2: a late approval the agent's call already used (once). */
  lateUsed: z.boolean().default(false),
  /**
   * 1.84.0: `purpose`, `aiReason`, `note` and `awaitWhy` above are in the team language when core translated them;
   * these are the texts as the agent and Yoda's AI wrote them (only the translated ones), for the "original" toggle.
   */
  original: ApprovalTexts.nullable().default(null),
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
