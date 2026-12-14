import { describe, expect, it } from 'vitest'
import { controlsShell, DYN_QUOTED, DYN_UNQUOTED, isDynamic, readScript } from '../src/shell-script.js'
import { readCommand } from '../src/tool-approvals.js'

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
    for (const line of ['echo `id`', 'echo $((1+2))', 'echo ${a:-x}', '(cd x; ls)', 'cat <<EOF\nx\nEOF', 'cat <(ls)', 'ls *.java', 'f() { ls; }', 'echo $1', 'case x in a) ls;; esac', '[[ -f x ]]', 'cat ~other/x', 'echo a=~/x']) {
      expect(readScript(line).ok, line).toBe(false)
    }
  })

  it('reads ~ at a word\'s start as $HOME: the home given, else unknown', () => {
    const r = readScript('cat ~/.ssh/id_rsa; ls ~')
    expect(r.ok && isDynamic(r.commands[0]!.argv[1]!)).toBe(true)
    const known = readScript('ls ~/.m2/repository ~', { HOME: '/Users/a' })
    expect(known.ok && known.commands[0]!.argv).toEqual(['ls', '/Users/a/.m2/repository', '/Users/a'])
    expect(readScript("ls '~/x'", { HOME: '/Users/a' }).ok && readScript("ls '~/x'", { HOME: '/Users/a' })).toMatchObject({ commands: [{ argv: ['ls', '~/x'] }] })
  })

  it('knows the variables that change how the shell runs things', () => {
    for (const v of ['PATH', 'IFS', 'BASH_ENV', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'GIT_DIR']) expect(controlsShell(v), v).toBe(true)
    expect(controlsShell('F')).toBe(false)
  })
})

describe('security review of PR #163', () => {
  it('B1: >& or <& to a word that is not a whole fd is a file, refused by both readers', () => {
    for (const line of ['echo x >&2/../y', 'echo x >&2y', 'true >&-/x', 'echo x >& 2/y', 'echo x <&2y', 'echo hello >&2/../../../../../../../tmp/zz-pwn', 'true >&-/../../x', 'echo x 2>&1/y']) {
      expect(readCommand(line).ok, line).toBe(false)
      expect(readScript(line).ok, line).toBe(false)
    }
    for (const line of ['echo x 2>&1', 'echo x >&2', 'echo x 2>&-', 'echo x >& 2', 'echo x 2>&1 | tail -5', 'echo x >&2;echo y']) {
      expect(readCommand(line).ok, line).toBe(true)
      expect(readScript(line).ok, line).toBe(true)
    }
  })

  it('B2: $[…] and any $ form the readers do not know are refused in double quotes', () => {
    for (const line of ['echo "$[x]"', 'echo "$[1]"', 'echo "$["', 'echo "a$[b]"', `x='a[$(touch /tmp/p)]'; echo "$[x]"`, 'echo "$[a[\\$(touch /tmp/p)]]"', 'echo "$\'x\'"', 'echo "$~"']) {
      expect(readCommand(line).ok, line).toBe(false)
      expect(readScript(line).ok, line).toBe(false)
    }
    for (const line of ['echo "cost: $"', 'echo "a$ b"', 'echo "$/x"']) {
      expect(readCommand(line).ok, line).toBe(true)
      expect(readScript(line).ok, line).toBe(true)
    }
  })

  it('B3: after printf -v (or any builtin that sets variables) no variable is known', () => {
    for (const line of ['F=README; printf -v F %s /etc/passwd; cat "$F"', 'F=README; printf -vF %s /etc/passwd; cat "$F"', 'F=README; read F; cat "$F"', 'F=README; if true; then printf -v F x; fi; cat "$F"']) {
      const r = readScript(line)
      expect(r.ok, line).toBe(true)
      if (r.ok) expect(isDynamic(r.commands.at(-1)!.argv[1]!), line).toBe(true)
    }
    const kept = readScript('F=README; printf %s x; cat "$F"')
    expect(kept.ok && kept.commands.at(-1)!.argv[1]).toBe('README')
  })

  it('M1: an if\'s branches never see each other\'s values', () => {
    for (const line of ['F=/etc/passwd; if false; then F=README; else cat "$F"; fi', 'F=/etc/passwd; if false; then F=README; elif cat "$F"; then :; fi']) {
      const r = readScript(line)
      expect(r.ok, line).toBe(true)
      if (r.ok) expect(isDynamic(r.commands.find((c) => c.argv[0] === 'cat')!.argv[1]!), line).toBe(true)
    }
    // A condition's own value is seen by its body.
    const r = readScript('if F=README; then cat "$F"; fi')
    expect(r.ok && r.commands.find((c) => c.argv[0] === 'cat')!.argv[1]).toBe('README')
  })
})
