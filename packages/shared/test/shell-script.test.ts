import { describe, expect, it } from 'vitest'
import { controlsShell, DYN_QUOTED, DYN_UNQUOTED, isDynamic, readScript } from '../src/shell-script.js'

const argvs = (line: string) => {
  const r = readScript(line)
  if (!r.ok) throw new Error(r.why)
  return r.commands.map((c) => c.argv)
}

describe('readScript (1.82.0)', () => {
  it('flattens lists, pipes and a for loop over known words', () => {
    expect(argvs('node --version ; pnpm --version && npx --version')).toEqual([['node', '--version'], ['pnpm', '--version'], ['npx', '--version']])
    const r = readScript('for f in A B; do echo "== $f"; git diff -- "$f" | grep x; done')
    expect(r.ok && r.structured).toBe(true)
    if (!r.ok) return
    expect(r.commands.map((c) => c.argv)).toEqual([
      ['echo', '== A'], ['git', 'diff', '--', 'A'], ['grep', 'x'],
      ['echo', '== B'], ['git', 'diff', '--', 'B'], ['grep', 'x'],
    ])
    expect(r.commands.every((c) => c.where === 'loop')).toBe(true)
  })

  it('knows a plain assignment, and marks what it cannot know', () => {
    expect(argvs('F=/tmp/x.output; until grep -q BUILD $F; do sleep 10; done; cat $F')).toEqual([
      ['grep', '-q', 'BUILD', '/tmp/x.output'], ['sleep', '10'], ['cat', '/tmp/x.output'],
    ])
    const r = readScript('p=$(git ls-files x); git diff -- "$p"; cat $p')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.commands[0]).toMatchObject({ argv: ['git', 'ls-files', 'x'], where: 'substitution' })
    expect(r.commands[1]!.argv[3]).toBe(DYN_QUOTED)
    expect(r.commands[2]!.argv[1]).toBe(DYN_UNQUOTED)
    expect(isDynamic(r.commands[1]!.argv[3]!)).toBe(true)
  })

  it('a value set inside a loop is not known after it, nor one set beside another command', () => {
    const r = readScript('X=/a; while true; do X=/etc/passwd; done; cat "$X"')
    expect(r.ok && isDynamic(r.commands.at(-1)!.argv[1]!)).toBe(true)
    const s = readScript('true && X=/etc/passwd; cat "$X"')
    expect(s.ok && isDynamic(s.commands.at(-1)!.argv[1]!)).toBe(true)
  })

  it('keeps redirects as written', () => {
    const r = readScript('./mvnw -B test 2>&1 | tail -60')
    // (`2>&1` is op `2>&` with target `&1`, as readCommand has it; renderCommandLine writes it back as `2>&1`.)
    expect(r.ok && r.commands[0]!.redirects.map((x) => [x.op, x.target])).toEqual([['2>&', '&1']])
  })

  it('marks the background, and refuses what it does not read', () => {
    const bg = readScript('sleep 100 &')
    expect(bg.ok && bg.background).toBe(true)
    for (const line of ['echo `id`', 'echo $((1+2))', 'echo ${a:-x}', '(cd x; ls)', 'cat <<EOF\nx\nEOF', 'cat <(ls)', 'ls *.java', 'f() { ls; }', 'echo $1', 'case x in a) ls;; esac', '[[ -f x ]]', 'cat ~/.ssh/id_rsa']) {
      expect(readScript(line).ok, line).toBe(false)
    }
  })

  it('knows the variables that change how the shell runs things', () => {
    for (const v of ['PATH', 'IFS', 'BASH_ENV', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'GIT_DIR']) expect(controlsShell(v), v).toBe(true)
    expect(controlsShell('F')).toBe(false)
  })
})
