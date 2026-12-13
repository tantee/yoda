import { describe, expect, it } from 'vitest'
import type { PinnedTokenSaver } from '../src/token-savers.js'
import { normalizedCommand, readCommand, rewriteForTokenSaver, unwrapCommand } from '../src/tool-approvals.js'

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
    expect(normalizedCommand(`'${RTK}' git log -1 2>&1`, pinned)).toBe(`git log -1 2>&'&1'`)
  })
})

describe('rewriteForTokenSaver (1.81.0)', () => {
  const RTK = '/opt/homebrew/Cellar/rtk/0.37.1/bin/rtk'
  const saver: PinnedTokenSaver = { name: 'rtk', path: RTK }

  it('puts the pinned rtk before the commands it takes, keeping the rest as the shell reads it', () => {
    expect(rewriteForTokenSaver('git status', saver)).toBe(`${RTK} git status`)
    expect(rewriteForTokenSaver('git status --short | head -50; git log --oneline -15', saver)).toBe(`${RTK} git status --short | head -50 ; ${RTK} git log --oneline -15`)
    expect(rewriteForTokenSaver(`grep -rn 'a b' src 2>/dev/null`, saver)).toBe(`${RTK} grep -rn 'a b' src 2>/dev/null`)
    expect(rewriteForTokenSaver('git diff 2>&1 && ls -la', saver)).toBe(`${RTK} git diff 2>&1 && ${RTK} ls -la`)
    expect(rewriteForTokenSaver(`git commit -m "it's done"`, saver)).toBe(`${RTK} git commit -m 'it'\\''s done'`)
  })

  it('reads back as the same commands with only the saver in front', () => {
    for (const line of ['git status --short | head -50; git log --oneline -15', `grep -rn 'x' . 2>/dev/null | wc -l`, 'git diff 2>&1 && ls -la', `find . -name 'a b'`]) {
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
