import { DOLLAR_AS_TEXT, REDIRECT_FD, type ShellSegment } from './tool-approvals.js'

/**
 * 1.82.0 (docs/design/runner-supervised-approvals.md, part H): a reader for the small shell programs a coding agent
 * writes to look at its own work, so the supervisor judges the commands inside them instead of sending the whole line
 * to a person:
 *
 *   F=out.txt; until grep -q BUILD $F; do sleep 10; done; cat $F
 *   for f in A B; do p=$(git ls-files "*\/$f.java"); git diff main...HEAD -- "$p" | grep -E '^[+-]'; done
 *
 * It reads variables (`NAME=value`, `$NAME`, `${NAME}`), command substitution (`$(…)`), `for … in …; do …; done`,
 * `while`/`until … do … done` and `if … then … elif … else … fi`, on top of what `readCommand` reads (words, quotes,
 * pipes, `;`, `&&`, `||`, `&`, redirections). Everything else `readCommand` refuses stays refused: backticks,
 * arithmetic, `${…}` operators, globs, brace expansion, subshells and groups,
 * heredocs, process substitution, `~`, `!`, `case`, functions.
 *
 * `readScript` turns the program into the plain commands it can run (`FlatCommand`): each variable whose value is known
 * is put in its place, a `for` over known words is unrolled (each word judged), and the commands of a `$(…)` are
 * listed too (each judged). A value the reader cannot know (a substitution's output, a variable from the environment,
 * one set in a loop or a branch) is marked in the word: `DYN_QUOTED` inside double quotes (one word, unknown text),
 * `DYN_UNQUOTED` outside (the shell splits and globs it, so even the number of words is unknown). The judge decides
 * where such a word may stand (an `echo` argument, a git pathspec after `--`) and sends the rest to supervision.
 */

/** A part of a word whose text the reader cannot know, inside double quotes (one word). */
export const DYN_QUOTED = '\u0001'
/** A part of a word whose text the reader cannot know, unquoted (split into words and globbed by the shell). */
export const DYN_UNQUOTED = '\u0002'
/** Does a word (or text) hold a part the reader cannot know? */
export const isDynamic = (w: string): boolean => w.includes(DYN_QUOTED) || w.includes(DYN_UNQUOTED)

/** One plain command of a script: as `ShellSegment`, with unknown parts marked (`DYN_QUOTED`, `DYN_UNQUOTED`). */
export type FlatCommand = ShellSegment & {
  /** Where it runs: the script's own level, inside a loop or an if, or inside a `$(…)`. */
  where: 'top' | 'loop' | 'substitution'
  /**
   * Security re-review of PR #169, N2: the positions in `argv` filled by a glob's matches. The shell's order of the
   * matches may differ from the reader's, so the judge lets them fill only file operands.
   */
  globbed?: number[]
}

export type ReadScript =
  | {
      ok: true
      commands: FlatCommand[]
      /** A command is left running in the background (`&`). */
      background: boolean
      /** The variables the script sets (`NAME=value` on its own), at any level. */
      assigned: string[]
      /** It has a loop, an if or a substitution (more than a plain command line). */
      structured: boolean
    }
  | { ok: false; why: string }

type Part = { k: 'lit'; text: string; quoted: boolean } | { k: 'var'; name: string; quoted: boolean } | { k: 'sub'; list: List; quoted: boolean } | { k: 'glob'; text: string }
type Word = Part[]
type Redirect = { op: string; fd: string | null; target: Word | null }
type Simple = { t: 'simple'; assigns: { name: string; value: Word }[]; words: Word[]; redirects: Redirect[] }
type Command =
  | Simple
  | { t: 'for'; name: string; items: Word[]; body: List }
  | { t: 'while' | 'until'; cond: List; body: List }
  | { t: 'if'; branches: { cond: List; body: List }[]; otherwise: List | null }
type AndOr = { pipes: Command[][] }
type List = { items: { ao: AndOr; background: boolean }[] }

class Refused extends Error {}

/** Adds literal text to a word, joined to the literal before it when both are quoted or both are not. */
function pushLit(parts: Word, text: string, quoted: boolean) {
  const last = parts[parts.length - 1]
  if (last?.k === 'lit' && last.quoted === quoted) last.text += text
  else parts.push({ k: 'lit', text, quoted })
}

/** Words that start or end a construct, or one the reader does not take (`case`, functions, `[[`, groups, `!`). */
const RESERVED = new Set(['do', 'done', 'then', 'elif', 'else', 'fi', 'in', 'esac', 'case', 'select', 'function', 'time', 'coproc', '{', '}', '!', '[['])
const NAME = /^[A-Za-z_][A-Za-z0-9_]*/
const MAX_DEPTH = 8
const MAX_COMMANDS = 400
const MAX_ITEMS = 100

class Parser {
  i = 0
  depth = 0
  structured = false
  /** 1.84.1: the caller expands globs (`readScript`'s `glob`): an unquoted `*`, `?` or `[…]` is kept as a pattern. */
  constructor(readonly s: string, readonly globs = false) {}

  fail(why: string): never {
    throw new Refused(why)
  }
  get eof() {
    return this.i >= this.s.length
  }
  peek(n = 0) {
    return this.s[this.i + n] ?? ''
  }
  /** Spaces, tabs, line continuations and a comment; newlines too when `lines`. */
  blanks(lines = false) {
    for (;;) {
      const c = this.peek()
      if (c === ' ' || c === '\t' || (lines && c === '\n')) this.i++
      else if (c === '\\' && this.peek(1) === '\n') this.i += 2
      else if (c === '#') {
        const nl = this.s.indexOf('\n', this.i)
        this.i = nl < 0 ? this.s.length : nl
      } else return
    }
  }
  /** The reserved word at the current position (after blanks), if there is one. */
  keyword(): string | null {
    const m = /^([A-Za-z]+|\{|\}|!|\[\[)(?=[\s;&|<>()]|$)/.exec(this.s.slice(this.i))
    return m && RESERVED.has(m[1]!) ? m[1]! : m && ['for', 'while', 'until', 'if'].includes(m[1]!) ? m[1]! : null
  }
  expect(word: string) {
    this.blanks(true)
    if (this.keyword() !== word) this.fail(`a ${word} is missing`)
    this.i += word.length
  }
  enter() {
    if (++this.depth > MAX_DEPTH) this.fail('a program nested too deep')
  }

  list(ends: string[], inSub: boolean): List {
    const items: List['items'] = []
    for (;;) {
      this.blanks(true)
      if (this.eof) break
      if (this.peek() === ')') {
        if (inSub) break
        this.fail('a ) without its (')
      }
      const kw = this.keyword()
      if (kw && ends.includes(kw)) break
      const ao = this.andOr()
      this.blanks()
      const c = this.peek()
      if (c === ';') {
        if (this.peek(1) === ';') this.fail('a ;;')
        this.i++
        items.push({ ao, background: false })
      } else if (c === '&') {
        this.i++
        items.push({ ao, background: true })
      } else if (c === '\n') {
        this.i++
        items.push({ ao, background: false })
      } else {
        items.push({ ao, background: false })
        if (this.eof || (inSub && c === ')')) break
        const k = this.keyword()
        if (k && ends.includes(k)) break
        this.fail(`an unexpected ${c}`)
      }
    }
    return { items }
  }

  andOr(): AndOr {
    const pipes = [this.pipeline()]
    for (;;) {
      this.blanks()
      if (this.s.startsWith('&&', this.i) || this.s.startsWith('||', this.i)) {
        this.i += 2
        this.blanks(true)
        pipes.push(this.pipeline())
      } else return { pipes }
    }
  }

  pipeline(): Command[] {
    // 1.84.1: `! cmd` only turns the pipeline's exit status around: the same commands run.
    this.blanks()
    if (this.keyword() === '!') {
      this.i++
      this.blanks()
    }
    const cmds = [this.command()]
    for (;;) {
      this.blanks()
      if (this.peek() === '|' && this.peek(1) !== '|') {
        if (this.peek(1) === '&') this.fail('a |&')
        this.i++
        this.blanks(true)
        cmds.push(this.command())
      } else return cmds
    }
  }

  command(): Command {
    this.blanks()
    const kw = this.keyword()
    let cmd: Command
    if (kw === 'for') cmd = this.forLoop()
    else if (kw === 'while' || kw === 'until') cmd = this.loop(kw)
    else if (kw === 'if') cmd = this.ifThen()
    else if (kw === '[[') return this.testCommand()
    else if (kw) this.fail(`a shell construct the runner's policy does not read (${kw})`)
    else return this.simple()
    this.blanks()
    const c = this.peek()
    if (c === '<' || c === '>' || /^\d+[<>]/.test(this.s.slice(this.i))) this.fail('a redirection of a loop or an if')
    return cmd
  }

  forLoop(): Command {
    this.structured = true
    this.enter()
    this.i += 3
    this.blanks()
    const m = NAME.exec(this.s.slice(this.i))
    if (!m) this.fail('a for loop the runner\'s policy does not read')
    this.i += m[0].length
    this.blanks(true)
    if (this.keyword() !== 'in') this.fail('a for loop over the script\'s arguments')
    this.i += 2
    const items: Word[] = []
    for (;;) {
      this.blanks()
      const c = this.peek()
      if (c === ';' || c === '\n') {
        this.i++
        break
      }
      if (this.eof || '&|<>)'.includes(c)) this.fail('a for loop without its do')
      items.push(this.word())
    }
    this.expect('do')
    const body = this.list(['done'], false)
    if (!body.items.length) this.fail('an empty loop')
    this.expect('done')
    this.depth--
    return { t: 'for', name: m[0], items, body }
  }

  loop(kind: 'while' | 'until'): Command {
    this.structured = true
    this.enter()
    this.i += kind.length
    const cond = this.list(['do'], false)
    this.expect('do')
    const body = this.list(['done'], false)
    if (!cond.items.length || !body.items.length) this.fail('an empty loop')
    this.expect('done')
    this.depth--
    return { t: kind, cond, body }
  }

  ifThen(): Command {
    this.structured = true
    this.enter()
    this.i += 2
    const branches: { cond: List; body: List }[] = []
    let otherwise: List | null = null
    for (;;) {
      const cond = this.list(['then'], false)
      this.expect('then')
      const body = this.list(['elif', 'else', 'fi'], false)
      if (!cond.items.length || !body.items.length) this.fail('an empty if')
      branches.push({ cond, body })
      this.blanks(true)
      const k = this.keyword()
      if (k === 'elif') {
        this.i += 4
        continue
      }
      if (k === 'else') {
        this.i += 4
        otherwise = this.list(['fi'], false)
        if (!otherwise.items.length) this.fail('an empty else')
      }
      break
    }
    this.expect('fi')
    this.depth--
    return { t: 'if', branches, otherwise }
  }

  /**
   * 1.84.1: `[[ … ]]`, the shell's test: its words are neither split nor globbed. Read as the command `[[` with its
   * words up to `]]`; `&&`, `||`, `(`, `<` and `>` inside it are not read.
   */
  testCommand(): Simple {
    this.i += 2
    const words: Word[] = [[{ k: 'lit', text: '[[', quoted: false }]]
    for (;;) {
      this.blanks()
      if (this.s.startsWith(']]', this.i) && /^(?:[\s;&|)]|$)/.test(this.s.slice(this.i + 2, this.i + 3))) {
        this.i += 2
        words.push([{ k: 'lit', text: ']]', quoted: false }])
        break
      }
      const c = this.peek()
      if (this.eof || ';&|<>()\n'.includes(c)) this.fail('a [[ … ]] the runner\'s policy does not read')
      if (c === '!' && /^(?:[ \t]|$)/.test(this.peek(1))) {
        this.i++
        words.push([{ k: 'lit', text: '!', quoted: false }])
        continue
      }
      words.push(this.word(true))
    }
    if (words.length > 40) this.fail('a [[ … ]] too long')
    return { t: 'simple', assigns: [], words, redirects: [] }
  }

  simple(): Simple {
    const cmd: Simple = { t: 'simple', assigns: [], words: [], redirects: [] }
    for (;;) {
      this.blanks()
      const c = this.peek()
      if (this.s.startsWith('&>', this.i)) {
        const op = this.s.startsWith('&>>', this.i) ? '&>>' : '&>'
        this.i += op.length
        cmd.redirects.push({ op, fd: null, target: this.target() })
        continue
      }
      if (this.eof || ';&|\n)'.includes(c)) break
      if (c === '(') this.fail('a subshell or group')
      const r = /^(\d?)(>>|>&|<&|>\||<>|<<|<\(|>\(|>|<)/.exec(this.s.slice(this.i))
      if (r && (r[1] || c === '<' || c === '>')) {
        if (r[2] === '<<') this.fail('a heredoc')
        if (r[2] === '<(' || r[2] === '>(') this.fail('a process substitution')
        this.i += r[0].length
        if (r[2]!.endsWith('&')) {
          // Security review of PR #163, B1: a stream only when the whole word is digits or `-`; any other is a file.
          const fd = REDIRECT_FD.exec(this.s.slice(this.i))
          if (!fd) this.fail('a >& or <& redirection to a file')
          this.i += fd[0].length
          cmd.redirects.push({ op: `${r[1]}${r[2]}`, fd: fd[1]!, target: null })
        } else cmd.redirects.push({ op: `${r[1]}${r[2]}`, fd: null, target: this.target() })
        continue
      }
      // 1.82.0: an assignment's value is never globbed (`GLOB=src/**/*.graphqls pnpm run codegen`).
      const w = this.word(!cmd.words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(this.s.slice(this.i)))
      const first = w[0]
      const assign = !cmd.words.length && first?.k === 'lit' && !first.quoted ? /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(first.text) : null
      if (assign && first?.k === 'lit') {
        const rest: Word = [{ ...first, text: first.text.slice(assign[0].length) }, ...w.slice(1)].filter((p) => p.k !== 'lit' || p.text !== '' || p.quoted)
        cmd.assigns.push({ name: assign[1]!, value: rest })
      } else cmd.words.push(w)
    }
    if (!cmd.words.length && !cmd.assigns.length && !cmd.redirects.length) this.fail('an empty command')
    return cmd
  }

  target(): Word {
    this.blanks()
    const w = this.word()
    if (!w.length) this.fail('a redirection without a target')
    return w
  }

  word(assignment = false): Word {
    const parts: Word = []
    const start = this.i
    const lit = (text: string, quoted: boolean) => pushLit(parts, text, quoted)
    const lastText = () => {
      const p = parts[parts.length - 1]
      return p?.k === 'lit' ? p.text : ''
    }
    for (;;) {
      if (this.eof) break
      const c = this.peek()
      if (' \t\n;&|<>)'.includes(c)) break
      if (c === '(') this.fail(parts.length ? 'a ( in a word (a glob qualifier or pattern)' : 'a subshell or group')
      if (c === '\\') {
        if (this.i + 1 >= this.s.length) this.fail('a trailing backslash')
        if (this.peek(1) === '\n') {
          this.i += 2
          continue
        }
        lit(this.peek(1), true)
        this.i += 2
        continue
      }
      if (c === "'") {
        const end = this.s.indexOf("'", this.i + 1)
        if (end < 0) this.fail('an unclosed quote')
        lit(this.s.slice(this.i + 1, end), true)
        this.i = end + 1
        continue
      }
      if (c === '"') {
        this.double(parts)
        continue
      }
      if (c === '$') {
        parts.push(this.dollar(false))
        continue
      }
      if (c === '`') this.fail('a command substitution (`…`)')
      if (c === '{' || c === '}') this.fail('a brace expansion or command group')
      if ((c === '*' || c === '?' || c === '[' || c === ']') && !assignment) {
        // 1.84.1: `[` and `]` alone are words (the test command `[ -s f ]`): the shell globs nothing there.
        const alone = !parts.length && (c === '[' || c === ']') && /^(?:[\s;&|<>)]|$)/.test(this.peek(1))
        if (alone) {
          lit(c, false)
          this.i++
          continue
        }
        if (!this.globs) this.fail('a glob (*, ?, […])')
        parts.push({ k: 'glob', text: c })
        this.i++
        continue
      }
      // 1.82.0: `~` and `~/…` at a word's start are $HOME (judged as the home the caller knows, else unknown); `~user`,
      // and `~` after `=` or `:`, are not read.
      if (c === '~' && !parts.length && (this.i + 1 >= this.s.length || '/ \t\n;&|<>)'.includes(this.peek(1)))) {
        parts.push({ k: 'var', name: 'HOME', quoted: true })
        this.i++
        continue
      }
      if (c === '~' && (!parts.length || lastText().endsWith('=') || lastText().endsWith(':'))) this.fail('a ~ expansion')
      // 1.84.1: a test's comparison alone (`[ "$a" = b ]`, `[[ $a == b ]]`, `!=`, `=~`): a word, not an expansion.
      const op = !parts.length ? /^(==|=~|!=|=)(?=[ \t\n;&|<>)]|$)/.exec(this.s.slice(this.i)) : null
      if (op) {
        lit(op[1]!, false)
        this.i += op[1]!.length
        continue
      }
      if (c === '=' && !parts.length) this.fail('a word starting with = (zsh runs =command expansion)')
      // 1.84.1: a `!` word alone (`[ ! -s f ]`): no pattern or history expansion there.
      if (c === '!' && !parts.length && /^(?:[ \t]|$)/.test(this.peek(1))) {
        lit(c, false)
        this.i++
        continue
      }
      if (c === '!' || (c === '^' && !parts.length)) this.fail(`a ${c} (a pattern or history expansion in some shells)`)
      if (c === '\r' || (c < ' ' && c !== '\t')) this.fail('a control character')
      lit(c, false)
      this.i++
    }
    if (!parts.length && this.i > start) lit('', true)
    return parts
  }

  double(parts: Word) {
    this.i++
    let any = false
    for (;;) {
      if (this.eof) this.fail('an unclosed quote')
      const d = this.peek()
      if (d === '"') {
        this.i++
        break
      }
      if (d === '\\' && '$`"\\\n'.includes(this.peek(1)) && this.peek(1) !== '') {
        if (this.peek(1) !== '\n') pushLit(parts, this.peek(1), true)
        this.i += 2
        any = true
        continue
      }
      if (d === '$') {
        const n = this.peek(1)
        if (/[A-Za-z_{(?#$!@*0-9]/.test(n)) {
          parts.push(this.dollar(true))
          any = true
          continue
        }
        // Security review of PR #163, B2: `$[…]` and any other $ form this reader does not read are refused.
        if (!DOLLAR_AS_TEXT.test(n)) this.fail('a shell expansion ($…)')
      }
      if (d === '`') this.fail('a command substitution (`…`)')
      pushLit(parts, d, true)
      any = true
      this.i++
    }
    if (!any) pushLit(parts, '', true)
  }

  dollar(quoted: boolean): Part {
    const rest = this.s.slice(this.i)
    if (rest.startsWith('$((')) this.fail('an arithmetic expansion')
    if (rest.startsWith('$(')) {
      this.structured = true
      this.enter()
      this.i += 2
      const list = this.list([], true)
      this.blanks(true)
      if (this.peek() !== ')') this.fail('an unclosed $(')
      this.i++
      if (!list.items.length) this.fail('an empty $( )')
      this.depth--
      return { k: 'sub', list, quoted }
    }
    const brace = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(rest)
    if (brace) {
      this.i += brace[0].length
      return { k: 'var', name: brace[1]!, quoted }
    }
    if (rest.startsWith('${')) this.fail('a ${…} expansion the runner\'s policy does not read')
    const plain = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(rest)
    if (plain) {
      this.i += plain[0].length
      return { k: 'var', name: plain[1]!, quoted }
    }
    // 1.82.0: the special and positional parameters ($?, $#, $$, $!, $0–$9, $@, $*) are values nobody knows, never
    // code: read like a variable from the environment. "$@" and $* may be any number of words, quoted or not.
    const special = /^\$([?#$!@*0-9])/.exec(rest)
    if (special) {
      this.i += 2
      // ($?, $# and $$ are always a number: one word, never split or globbed.)
      const c = special[1]!
      return { k: 'var', name: c, quoted: '?#$'.includes(c) || (quoted && !'@*'.includes(c)) }
    }
    return this.fail('a shell expansion ($…)')
  }
}

/**
 * R3: the marker words of the special parameters that are always a number (`$?`, `$#`, `$$`; as the runner's
 * `maskSpecials`). Re-review 3 of PR #169, L1: with a random part, new for each judgment (`newSpecialToken`), so no
 * text in a command, nor known values joined, can be one. `$!` is not one: with no background job it is empty.
 */
const SPECIAL_LETTER: Record<string, string> = { '?': 'q', '#': 'n', $: 'p' }
const freshToken = () => {
  const a = new Uint8Array(8)
  globalThis.crypto.getRandomValues(a)
  return `yodaspecial${[...a].map((b) => b.toString(16).padStart(2, '0')).join('')}`
}
let specialToken = freshToken()
/** A new random part for the marker words (the runner's supervisor, at each judgment). */
export function newSpecialToken(): void {
  specialToken = freshToken()
}
/** The marker word of `$?` (`q`), `$#` (`n`) or `$$` (`p`) for this judgment. */
export const specialWord = (letter: string): string => `0${specialToken}${letter}0`
/** Matches a marker word of this judgment at the start of a text; group 1 is its letter. */
export const specialWordAt = (): RegExp => new RegExp(`^0${specialToken}([qnp])0`)

/** A variable's value: its text, or null when the reader cannot know it. */
type Env = Map<string, string | null>
/** An unquoted value the shell leaves as one word, unglobbed. */
const PLAIN = /^[A-Za-z0-9_./:=@%+,-]+$/

class Flattener {
  out: FlatCommand[] = []
  background = false
  assigned = new Set<string>()
  /** Whether the last glob `words` expanded had matches (no match leaves the word as written). */
  matched = false
  /**
   * N2: variables that held a glob's match (a `for f in *` loop's name, and what is set from it), and whether the word
   * being made used one. Kept for the rest of the line: a word made from one fills a glob's place.
   */
  globVars = new Set<string>()
  usedGlobVar = false
  constructor(readonly glob: ((pattern: string) => string[] | null) | null = null) {}

  /**
   * 1.84.1: a command word as the shell makes it, globs expanded by the caller (`readScript`'s `glob`): the matches,
   * or the word itself when nothing matches (bash's default). A glob with a variable or a `$(…)` in it is not read.
   */
  words(w: Word, env: Env, where: FlatCommand['where']): string[] {
    if (!w.some((p) => p.k === 'glob')) return [this.word(w, env, where, true)]
    if (!this.glob || w.some((p) => p.k !== 'lit' && p.k !== 'glob')) throw new Refused('a glob (*, ?, […]) with a value the runner\'s policy cannot know')
    let pattern = ''
    let text = ''
    for (const p of w) {
      if (p.k === 'glob') pattern += p.text
      else if (p.k === 'lit') pattern += p.quoted ? p.text.replace(/[*?[\]\\]/g, '\\$&') : p.text
      if (p.k === 'glob' || p.k === 'lit') text += p.text
    }
    const found = this.glob(pattern)
    if (found === null) throw new Refused(`a glob the runner's policy does not expand (${text.slice(0, 80)})`)
    this.matched = found.length > 0
    return found.length ? found : [text]
  }

  word(w: Word, env: Env, where: FlatCommand['where'], split: boolean): string {
    let text = ''
    for (const p of w) {
      if (p.k === 'lit' || p.k === 'glob') text += p.text
      else if (p.k === 'var') {
        // Security re-review 2 of PR #169, R3: `$?`, `$#`, `$$` and `$!` are always a plain number: the same marker word
        // the one-line reader uses (`specialWord`), which the policy reads as a number in a test.
        const special = SPECIAL_LETTER[p.name]
        if (special && !env.has(p.name)) {
          text += specialWord(special)
          continue
        }
        const v = env.has(p.name) ? env.get(p.name)! : null
        if (v !== null && this.globVars.has(p.name)) this.usedGlobVar = true
        if (v === null) text += p.quoted || !split ? DYN_QUOTED : DYN_UNQUOTED
        // An unquoted known value the shell would split or glob (spaces, *, an empty one): its words are not known.
        else if (!p.quoted && split && !PLAIN.test(v)) text += DYN_UNQUOTED
        else text += v
      } else {
        // A substitution runs in a subshell: what it sets stays there.
        this.list(p.list, new Map(env), 'substitution')
        text += p.quoted || !split ? DYN_QUOTED : DYN_UNQUOTED
      }
    }
    return text
  }

  push(cmd: FlatCommand) {
    if (this.out.length >= MAX_COMMANDS) throw new Refused('a program with too many commands')
    this.out.push(cmd)
  }

  list(l: List, env: Env, where: FlatCommand['where']) {
    for (const item of l.items) {
      if (item.background) this.background = true
      item.ao.pipes.forEach((pipe, n) => {
        // An assignment is sure only as the first command of its list, alone (not after && or ||, not in a pipe).
        const sure = n === 0 && pipe.length === 1 && !item.background
        for (const cmd of pipe) this.command(cmd, env, where, sure)
      })
    }
  }

  command(cmd: Command, env: Env, where: FlatCommand['where'], sure: boolean) {
    const inner: FlatCommand['where'] = where === 'substitution' ? 'substitution' : 'loop'
    if (cmd.t === 'simple') {
      if (cmd.redirects.some((r) => r.target?.some((p) => p.k === 'glob'))) throw new Refused('a glob in a redirection')
      const redirects = cmd.redirects.map((r) => ({ op: r.op, target: r.target ? this.word(r.target, env, where, true) : `&${r.fd}` }))
      if (!cmd.words.length) {
        for (const a of cmd.assigns) {
          // A value is never split or globbed.
          this.usedGlobVar = false
          const v = this.word(a.value, env, where, false)
          if (this.usedGlobVar) this.globVars.add(a.name)
          this.assigned.add(a.name)
          env.set(a.name, sure && !isDynamic(v) ? v : null)
        }
        if (redirects.length) this.push({ argv: [], assigns: cmd.assigns.map((a) => `${a.name}=`), redirects, where })
        return
      }
      const assigns = cmd.assigns.map((a) => `${a.name}=${this.word(a.value, env, where, false)}`)
      // (`[[ … ]]` splits and globs nothing.)
      const test = cmd.words[0]?.length === 1 && cmd.words[0][0]!.k === 'lit' && cmd.words[0][0]!.text === '[[' && !cmd.words[0][0]!.quoted
      const argv: string[] = []
      const globbed: number[] = []
      for (const w of cmd.words) {
        if (test) {
          this.usedGlobVar = false
          // Re-review 2, R1: `[[` splits nothing, but an unquoted value is marked as such (DYN_UNQUOTED) all the same,
          // so the policy reads `[[`, `[` and `test` alike.
          argv.push(this.word(w, env, where, true))
          if (this.usedGlobVar) globbed.push(argv.length - 1)
          continue
        }
        this.usedGlobVar = false
        const ws = this.words(w, env, where)
        if ((w.some((p) => p.k === 'glob') && this.matched) || this.usedGlobVar) for (let n = 0; n < ws.length; n++) globbed.push(argv.length + n)
        argv.push(...ws)
      }
      this.push({ argv, assigns, redirects, where, ...(globbed.length ? { globbed } : {}) })
      // Security review of PR #163, B3: a builtin that can set a variable (`printf -v`, `read`, `export`, …) or a
      // command nobody can name: from here on no variable is known.
      if (setsVariables(argv)) for (const k of env.keys()) env.set(k, null)
      return
    }
    const sets = new Set<string>()
    collectAssigned(cmd, sets)
    if (cmd.t === 'for') {
      let fromGlob = false
      const items = cmd.items.flatMap((w) => {
        this.usedGlobVar = false
        const ws = this.words(w, env, where)
        if ((w.some((p) => p.k === 'glob') && this.matched) || this.usedGlobVar) fromGlob = true
        return ws
      })
      if (fromGlob) this.globVars.add(cmd.name)
      for (const n of sets) env.set(n, null)
      if (items.length > MAX_ITEMS || items.some(isDynamic)) {
        env.set(cmd.name, null)
        this.list(cmd.body, env, inner)
      } else {
        // Each known word in turn, as the shell would: what one round sets, the next sees.
        for (const item of items) {
          env.set(cmd.name, item)
          this.list(cmd.body, env, inner)
        }
      }
      this.assigned.add(cmd.name)
    } else if (cmd.t === 'if') {
      // Security review of PR #163, M1: each branch starts from what its condition saw, never from another branch's
      // body; an elif's condition runs after the conditions before it (they failed), not after their bodies.
      for (const n of sets) env.set(n, null)
      const conds = new Map(env)
      const paths: Env[] = [conds]
      for (const b of cmd.branches) {
        this.list(b.cond, conds, inner)
        const body = new Map(conds)
        this.list(b.body, body, inner)
        paths.push(body)
      }
      if (cmd.otherwise) {
        const other = new Map(conds)
        this.list(cmd.otherwise, other, inner)
        paths.push(other)
      }
      // What any path made unknown (a builtin that sets variables) stays unknown after the if, as `sets` below.
      for (const path of paths) for (const [k, v] of path) if (v === null) env.set(k, null)
    } else {
      // Any number of rounds: what the loop sets is not known in it, nor after it.
      for (const n of sets) env.set(n, null)
      this.list(cmd.cond, env, inner)
      this.list(cmd.body, env, inner)
    }
    for (const n of sets) {
      env.set(n, null)
      this.assigned.add(n)
    }
  }
}

/** Builtins that set variables besides `NAME=value` (bash 3.2 and later). */
const SETTERS = new Set(['read', 'export', 'declare', 'typeset', 'local', 'readonly', 'getopts', 'mapfile', 'readarray', 'let', 'eval', 'source', '.', 'unset', 'set', 'shopt', 'enable', 'builtin', 'command', 'exec'])

/** Whether a command can set variables the reader does not see: a setter, `printf` with an option, an unknown name. */
function setsVariables(argv: readonly string[]): boolean {
  const name = argv[0] ?? ''
  if (isDynamic(name) || SETTERS.has(name)) return true
  return name === 'printf' && argv.length > 1 && (isDynamic(argv[1]!) || (argv[1]!.startsWith('-') && argv[1] !== '--'))
}

/** The variables a construct sets on their own (`NAME=value`) or loops over, at any depth outside substitutions. */
function collectAssigned(cmd: Command, into: Set<string>) {
  const walk = (l: List) => l.items.forEach((it) => it.ao.pipes.forEach((p) => p.forEach((c) => collectAssigned(c, into))))
  if (cmd.t === 'simple') {
    if (!cmd.words.length) for (const a of cmd.assigns) into.add(a.name)
  } else if (cmd.t === 'for') {
    into.add(cmd.name)
    walk(cmd.body)
  } else if (cmd.t === 'if') {
    for (const b of cmd.branches) {
      walk(b.cond)
      walk(b.body)
    }
    if (cmd.otherwise) walk(cmd.otherwise)
  } else {
    walk(cmd.cond)
    walk(cmd.body)
  }
}

/**
 * Reads a shell program (see the top of this file) into the plain commands it can run, or refuses it (`ok: false`)
 * with the reason, as `readCommand` does. `env` holds variables whose values the caller knows (none by default: a
 * variable the program does not set itself is unknown).
 */
export function readScript(
  line: string,
  env: Record<string, string> = {},
  /** 1.84.1: expands an unquoted glob (a pattern, `\` before a literal character): its matches, or null to refuse it. */
  opts: { glob?: (pattern: string) => string[] | null } = {},
): ReadScript {
  const p = new Parser(line, !!opts.glob)
  let list: List
  try {
    list = p.list([], false)
    p.blanks(true)
    if (!p.eof) p.fail(`an unexpected ${p.peek()}`)
    if (!list.items.length) p.fail('an empty command')
  } catch (err) {
    if (err instanceof Refused) return { ok: false, why: err.message }
    throw err
  }
  const f = new Flattener(opts.glob ?? null)
  try {
    f.list(list, new Map(Object.entries(env)), 'top')
  } catch (err) {
    if (err instanceof Refused) return { ok: false, why: err.message }
    throw err
  }
  const assigning = f.assigned.size > 0
  return { ok: true, commands: f.out, background: f.background, assigned: [...f.assigned], structured: p.structured || assigning }
}

/**
 * Shell variables that change what the shell or every program it starts does (where programs are found, how words
 * are split, files read at start-up, the loader). A script that sets one is never judged as plain.
 */
export const SHELL_CONTROL_VARS = new Set([
  'PATH', 'IFS', 'BASH_ENV', 'ENV', 'CDPATH', 'HOME', 'SHELL', 'SHELLOPTS', 'BASHOPTS', 'GLOBIGNORE', 'PS4', 'PROMPT_COMMAND', 'POSIXLY_CORRECT',
  'BASH_XTRACEFD', 'TMPDIR', 'PWD', 'OLDPWD', 'OPTIND', 'FUNCNEST', 'EXECIGNORE', 'HISTFILE', 'INPUTRC', 'MAIL', 'MAILPATH', 'TERM', 'LANG',
  'NODE_OPTIONS', 'NODE_PATH', 'JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS', 'MAVEN_OPTS', 'GRADLE_OPTS', 'PYTHONPATH', 'PYTHONSTARTUP',
  'PERL5LIB', 'PERL5OPT', 'RUBYOPT', 'RUBYLIB', 'LESSOPEN', 'PAGER', 'EDITOR', 'VISUAL',
  // Security review of PR #191 (M2): variables that pick a program another one runs, or its config.
  'LESSCLOSE', 'LESSKEY', 'LESSKEYIN', 'LESSKEY_CONTENT', 'LESS', 'MANPAGER', 'MANOPT', 'RIPGREP_CONFIG_PATH', 'FCEDIT', 'SUDO_EDITOR', 'BROWSER',
  // Security re-review 2 of PR #191 (M2): where programs find their config, start-up files and loadable data.
  'ZDOTDIR', 'GCONV_PATH', 'LOCPATH', 'NLSPATH', 'TERMINFO', 'TERMINFO_DIRS', 'MAGIC', 'PYTHONUSERBASE', 'GEM_HOME', 'GEM_PATH', 'BUNDLE_GEMFILE',
  'PYTHONHOME', 'PYTHONINSPECT', 'NODE_REPL_EXTERNAL_MODULE', 'SQLITE_HISTORY', 'MYSQL_HISTFILE', 'PSQLRC', 'INPUTRC', 'VIMINIT', 'EXINIT', 'MYVIMRC',
])
/** A variable name that controls the shell or the programs it starts (`SHELL_CONTROL_VARS`, or a loader / tool prefix). */
export const controlsShell = (name: string): boolean =>
  SHELL_CONTROL_VARS.has(name) || /(PAGER|EDITOR)$/.test(name) || /^(XDG_|LD_|DYLD_|GIT_|BASH_|RTK_|CLAUDE|ANTHROPIC|NPM_CONFIG_|npm_config_|COREPACK_|DOCKER_|SSH_|AWS_|HTTPS?_PROXY|NO_PROXY|ALL_PROXY|LC_)/i.test(name)
