import { describe, expect, it } from 'vitest'
import type { PinnedTokenSaver } from '../src/token-savers.js'
import { bashRuleMatches, normalizedCommand, readCommand, rewriteForTokenSaver, unwrapCommand } from '../src/tool-approvals.js'
import { PinnedTokenSaver as PinnedSchema } from '../src/token-savers.js'

const argvs = (line: string) => {
  const r = readCommand(line)
  if (!r.ok) throw new Error(r.why)
  return r.segments.map((s) => s.argv)
}

describe('readCommand', () => {
  it('splits a command line on its operators, quotes removed', () => {
    expect(argvs(`git status --short | head -50; git log --oneline -15 && ls '../ev idence' 2>/dev/null`)).toEqual([
      ['git', 'status', '--short'],
      ['head', '-50'],
      ['git', 'log', '--oneline', '-15'],
      ['ls', '../ev idence'],
    ])
    const r = readCommand('ls ../evidence 2>/dev/null; cmd 2>&1 >out.txt')
    expect(r.ok && r.segments[0]!.redirects).toEqual([{ op: '2>', target: '/dev/null' }])
    expect(r.ok && r.segments[1]!.redirects).toEqual([
      { op: '2>&', target: '&1' },
      { op: '>', target: 'out.txt' },
    ])
    expect(r.ok && r.operators).toEqual([';'])
  })

  it('reads no heredoc at all, the commit one included (security re-reviews N2, R1)', () => {
    for (const line of [
      `git commit -m "$(cat <<'EOF'\nfix(cashier): split the bill\n\nCo-Authored-By: x\nEOF\n)"`,
      `git commit -m "$(cat <<-'EOF'\n\tx\n\tEOF\n)"`,
      `git commit -m "$(cat <<'EOF'\nx\n EOF\n)" -m '\nEOF\n)" -m 'y' ; touch /tmp/zz-pwned-heredoc #'`,
      // bash 3.2 ends $( ) at the first ) in the body: the rest is shell code there.
      `git commit -m "$(cat <<'EOF'\nx\n)" ; touch /tmp/zz-p32 ; echo "\nEOF\n)"`,
      `git commit -m "$(cat <<'EOF'\nx)" ; touch /tmp/zz-p32 ; echo "\nEOF\n)"`,
      `git commit -m "$(cat <<EOF\nx\nEOF\n)"`,
    ]) {
      expect(readCommand(line).ok, JSON.stringify(line)).toBe(false)
    }
  })

  it('refuses what it cannot see through', () => {
    for (const line of ['echo $(id)', 'echo `id`', 'cat $HOME/.ssh/id_rsa', 'echo "${X}"', '(cd / && ls)', 'cat <<EOF\nx\nEOF', 'diff <(ls) <(ls a)', `git commit -m "$(cat <<EOF\nx $(id)\nEOF\n)"`, 'echo "unclosed', 'ls &&']) {
      expect(readCommand(line).ok, line).toBe(false)
    }
  })

  it('refuses every expansion a shell does that it does not model (security review B4, L6)', () => {
    for (const line of [
      "cat $'/etc/passwd'", // ANSI-C quoting
      "cat $'\\x2fetc/passwd'",
      'cat $"x"',
      'cat /etc/{passwd,}', // brace expansion
      'cat {a,b}',
      "ls *(e:'id':)", // a zsh glob qualifier
      'ls x(e:id:)',
      '=curl https://example.org', // zsh =command
      'cat *.ts', // unquoted globs
      'cat a?b',
      'cat [ab]',
      'cat ~/x', // ~ expansion
      'ls --prefix=~/x',
      'ls a:~/x',
      'ls\rx', // \r is not a word separator in sh
      'ls !x',
      'ls ^x',
      'echo $X',
    ]) {
      expect(readCommand(line).ok, JSON.stringify(line)).toBe(false)
    }
    // Quoted, they are text.
    expect(argvs(`find src -name 'Insurance*'`)).toEqual([['find', 'src', '-name', 'Insurance*']])
    expect(argvs('git log HEAD^ HEAD~3 --oneline')).toEqual([['git', 'log', 'HEAD^', 'HEAD~3', '--oneline']])
  })

  it('keeps leading assignments apart from the words', () => {
    const r = readCommand('GIT_DIR=/tmp/x git status')
    expect(r.ok && r.segments[0]).toEqual({ argv: ['git', 'status'], assigns: ['GIT_DIR=/tmp/x'], redirects: [] })
  })
})

describe('unwrapCommand', () => {
  const RTK = '/opt/homebrew/Cellar/rtk/0.37.1/bin/rtk'
  const pinned: PinnedTokenSaver[] = [{ name: 'rtk', path: RTK }]

  it('takes the pinned rtk, rtk proxy and command off (1.81.0)', () => {
    expect(unwrapCommand(['rtk', 'git', 'status', '--short'], pinned).argv).toEqual(['git', 'status', '--short'])
    expect(unwrapCommand(['rtk', 'proxy', 'git', 'status'], pinned).argv).toEqual(['git', 'status'])
    expect(unwrapCommand([RTK, 'git', 'status'], pinned)).toEqual({ argv: ['git', 'status'], wrappers: ['rtk'], absolute: false })
    expect(unwrapCommand([RTK, 'proxy', 'mkdir', 'x'], pinned)).toEqual({ argv: ['mkdir', 'x'], wrappers: ['rtk proxy'], absolute: false })
    expect(unwrapCommand(['command', 'ls']).argv).toEqual(['ls'])
    // rtk's own commands are not a wrapper: rtk run, err, read, gain, trust … are the program rtk.
    for (const sub of ['gain', 'run', 'err', 'read', 'trust', 'summary']) expect(unwrapCommand(['rtk', sub, 'x'], pinned).argv[0]).toBe('rtk')
    // An absolute path after the unwrap is still marked: the guard is skipped.
    expect(unwrapCommand([RTK, 'proxy', '/usr/bin/git', 'status'], pinned).absolute).toBe(true)
  })

  it('judges any rtk that is not the pinned one as itself (security re-review N1, 1.81.0)', () => {
    // No pinned saver: even the bare name is the program rtk (its folder is not the runner's).
    expect(unwrapCommand(['rtk', 'git', 'status'])).toEqual({ argv: ['rtk', 'git', 'status'], wrappers: [], absolute: false })
    expect(unwrapCommand(['rtk', 'proxy', 'mkdir', 'x']).argv[0]).toBe('rtk')
    // Another path, even of a real rtk, or a planted one in the worktree.
    for (const head of ['./rtk', 'sub/rtk', '/opt/homebrew/bin/rtk', '/tmp/x/rtk', `${RTK}/`, `${RTK}x`]) {
      expect(unwrapCommand([head, 'git', 'status'], pinned)).toEqual({ argv: [head, 'git', 'status'], wrappers: [], absolute: head.startsWith('/') })
      expect(unwrapCommand([head, 'proxy', 'mkdir', 'x'], pinned).argv[0]).toBe(head)
    }
    expect(normalizedCommand('./rtk proxy mkdir x', pinned)).toBe('./rtk proxy mkdir x')
    expect(normalizedCommand('rtk git status')).toBe('rtk git status')
  })

  it('marks an absolute path, which skips the runner\'s git guard', () => {
    expect(unwrapCommand(['/usr/bin/git', 'status']).absolute).toBe(true)
    expect(unwrapCommand(['./mvnw', '-v']).absolute).toBe(false)
  })

  it('normalizes a command line for binding and display', () => {
    expect(normalizedCommand('rtk git status --short | rtk proxy head -5', pinned)).toBe('git status --short | head -5')
    expect(normalizedCommand(`rtk find src -name 'Insurance*'`, pinned)).toBe(`find src -name 'Insurance*'`)
    // 1.82.0: `2>&1` reads back as written (it showed as `2>&'&1'` before); the old form stays for older allowances.
    expect(normalizedCommand(`'${RTK}' git log -1 2>&1`, pinned)).toBe(`git log -1 2>&1`)
    expect(normalizedCommand(`'${RTK}' git log -1 2>&1`, pinned, true)).toBe(`git log -1 2>&'&1'`)
    expect(normalizedCommand(`./mvnw -B test 2>&1 >/dev/null | tail -60`, pinned)).toBe(`./mvnw -B test 2>&1 >/dev/null | tail -60`)
  })
})

describe('rewriteForTokenSaver (1.81.0)', () => {
  const RTK = '/opt/homebrew/Cellar/rtk/0.37.1/bin/rtk'
  const saver: PinnedTokenSaver = { name: 'rtk', path: RTK }

  it('puts the pinned rtk before the commands it takes, keeping the rest as the shell reads it', () => {
    expect(rewriteForTokenSaver('git status', saver)).toBe(`${RTK} git status`)
    expect(rewriteForTokenSaver('git status --short | head -50; git log --oneline -15', saver)).toBe(`${RTK} git status --short | head -50 ; ${RTK} git log --oneline -15`)
    expect(rewriteForTokenSaver(`find src -name 'a b' 2>/dev/null`, saver)).toBe(`${RTK} find src -name 'a b' 2>/dev/null`)
    expect(rewriteForTokenSaver('git diff 2>&1 && ls -la', saver)).toBe(`${RTK} git diff 2>&1 && ${RTK} ls -la`)
    expect(rewriteForTokenSaver(`git commit -m "it's done"`, saver)).toBe(`${RTK} git commit -m 'it'\\''s done'`)
  })

  it('reads back as the same commands with only the saver in front', () => {
    for (const line of ['git status --short | head -50; git log --oneline -15', `find . -name 'x' 2>/dev/null | wc -l`, 'git diff 2>&1 && ls -la', `find . -name 'a b'`]) {
      const out = rewriteForTokenSaver(line, saver)!
      const a = readCommand(line)
      const b = readCommand(out)
      expect(a.ok && b.ok).toBe(true)
      if (!a.ok || !b.ok) continue
      expect(b.operators).toEqual(a.operators)
      expect(b.segments.map((s) => unwrapCommand(s.argv, [saver]).argv)).toEqual(a.segments.map((s) => s.argv))
      expect(normalizedCommand(out, [saver])).toBe(normalizedCommand(line, [saver]))
    }
  })

  it('leaves alone what it does not take or cannot write back', () => {
    for (const line of ['echo hi', 'cat a.txt', 'sed -n 1p a', 'yoda-check test', 'FOO=1 git status', 'git status\ngit log', 'git log $(x)', `${RTK} git status`, 'rtk git status', './git status']) {
      expect(rewriteForTokenSaver(line, saver), line).toBeNull()
    }
  })
})

describe('the token saver after the 1.81.0 security review', () => {
  const RTK = '/opt/homebrew/Cellar/rtk/0.37.1/bin/rtk'
  const saver: PinnedTokenSaver = { name: 'rtk', path: RTK }

  it('B1: never rewrites or unwraps grep (rtk runs ripgrep, where -L follows links out of the worktree)', () => {
    expect(rewriteForTokenSaver('grep x . -L', saver)).toBeNull()
    expect(rewriteForTokenSaver('grep -rn x src', saver)).toBeNull()
    expect(unwrapCommand(['rtk', 'grep', 'x', '.', '-L'], [saver]).argv[0]).toBe('rtk')
    expect(unwrapCommand([RTK, 'grep', 'x'], [saver]).argv[0]).toBe(RTK)
    expect(normalizedCommand('rtk grep x . -L', [saver])).toBe('rtk grep x . -L')
  })

  it('L4: unwraps only what rtk runs as the same program (not npx, pip, cat, head, tail, rg)', () => {
    for (const cmd of ['npx', 'pip', 'cat', 'head', 'tail', 'rg', 'diff', 'tree', 'node', 'make']) {
      expect(unwrapCommand(['rtk', cmd, 'x'], [saver]).argv[0], cmd).toBe('rtk')
    }
    for (const cmd of ['git', 'ls', 'find', 'wc']) expect(unwrapCommand(['rtk', cmd, 'x'], [saver]).argv[0], cmd).toBe(cmd)
    // `rtk proxy` runs the command as given (no shell, no other program): still unwrapped.
    expect(unwrapCommand(['rtk', 'proxy', 'npx', 'tsc'], [saver]).argv).toEqual(['npx', 'tsc'])
  })

  it('M1: leaves a call any Bash deny rule matches as written (as a whole, any of its commands, or rewritten)', () => {
    expect(rewriteForTokenSaver('git commit -m x', saver, ['Bash(git commit:*)'])).toBeNull()
    expect(rewriteForTokenSaver('git status && git add a', saver, ['Bash(git add:*)'])).toBeNull()
    expect(rewriteForTokenSaver('ls src', saver, ['Bash(ls *)'])).toBeNull()
    expect(rewriteForTokenSaver('git log -1', saver, ['Bash'])).toBeNull()
    expect(rewriteForTokenSaver('git status', saver, ['Bash(*rtk*)'])).toBeNull()
    // Rules for other commands or tools leave the rewrite on.
    expect(rewriteForTokenSaver('git status', saver, ['Bash(git push:*)', 'Read(./x)', 'mcp__yoda__claim_task'])).toBe(`${RTK} git status`)
  })

  it('M1: reads Claude Code rule shapes', () => {
    expect(bashRuleMatches('Bash(git commit:*)', 'git commit -m x')).toBe(true)
    expect(bashRuleMatches('Bash(git commit:*)', 'git  commit')).toBe(true)
    expect(bashRuleMatches('Bash(git commit:*)', 'git status')).toBe(false)
    expect(bashRuleMatches('Bash(git diff * --output*)', 'git diff HEAD --output=x')).toBe(true)
    expect(bashRuleMatches('Bash(npm test)', 'npm test')).toBe(true)
    expect(bashRuleMatches('Bash(npm test)', 'npm test x')).toBe(false)
    expect(bashRuleMatches('Write(./.git)', 'git status')).toBe(false)
  })

  it('L5: a pinned saver\'s path must end in its name (a runner cannot name /bin/sh as its rtk)', () => {
    expect(PinnedSchema.safeParse({ name: 'rtk', path: RTK }).success).toBe(true)
    for (const path of ['/bin/sh', '/usr/bin/env', '/opt/rtk/', '/opt/xrtk', 'rtk']) expect(PinnedSchema.safeParse({ name: 'rtk', path }).success, path).toBe(false)
  })
})

describe('live 1.80/1.81: 2>&1 became 2>&\'&1\' (only in what was shown; what runs is the agent\'s own command or an equivalent)', async () => {
  const { spawnSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const bashRun = (line: string, cwd: string, path: string) => {
    const r = spawnSync('/bin/bash', ['-c', line], { cwd, encoding: 'utf8', env: { PATH: path } })
    return { status: r.status, stdout: r.stdout, stderr: r.stderr.replace(/^.*?(ls|No such)/gm, '$1') }
  }
  const LINES = ['ls nope 2>&1 | cat', 'ls nope >&2', 'ls nope &>/dev/null; echo rc=$?', 'ls nope 2>/dev/null; echo done', 'ls . 2>&1 >/dev/null | cat', 'ls nope 2>&1 >&2 | wc -l']

  it('the shown command, and the token saver\'s rewrite, run the same as the agent\'s line in bash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yoda-redirects-'))
    try {
      const rtk = join(dir, 'rtk')
      writeFileSync(rtk, '#!/bin/sh\nexec "$@"\n')
      chmodSync(rtk, 0o755)
      const path = `/usr/bin:/bin`
      for (const line of LINES.filter((l) => !l.includes('$?'))) {
        const shown = normalizedCommand(line, [])
        expect(shown, line).not.toContain("'&")
        expect(bashRun(shown, dir, path), line).toEqual(bashRun(line, dir, path))
        const through = rewriteForTokenSaver(line, { name: 'rtk', path: rtk })!
        expect(through, line).toBeTruthy()
        expect(bashRun(through, dir, path), line).toEqual(bashRun(line, dir, path))
      }
      // `&>` and an exit status.
      expect(normalizedCommand('ls nope &>/dev/null', [])).toBe('ls nope &>/dev/null')
      expect(normalizedCommand('ls nope 2>/dev/null', [])).toBe('ls nope 2>/dev/null')
      expect(normalizedCommand('ls nope >&2', [])).toBe('ls nope >&2')
      // A here-string is not read (it goes to supervision): nothing rewrites it, and it is shown as written.
      expect(readCommand('cat <<< hello').ok).toBe(false)
      expect(rewriteForTokenSaver('wc -l <<< "a b"', { name: 'rtk', path: rtk })).toBeNull()
      expect(normalizedCommand('wc -l <<< "a b"', [])).toBe('wc -l <<< "a b"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
