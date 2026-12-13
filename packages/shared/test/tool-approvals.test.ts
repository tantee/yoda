import { describe, expect, it } from 'vitest'
import { normalizedCommand, readCommand, unwrapCommand } from '../src/tool-approvals.js'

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

  it('reads the commit heredoc Claude Code writes as literal text', () => {
    const line = `git commit -m "$(cat <<'EOF'\nfix(cashier): split the bill\n\nCo-Authored-By: x $HOME\nEOF\n)"`
    expect(argvs(line)).toEqual([['git', 'commit', '-m', 'fix(cashier): split the bill\n\nCo-Authored-By: x $HOME']])
  })

  it('reads a heredoc only when its end is exactly the delimiter line, as bash does (security re-review N2)', () => {
    const payload = `git commit -m "$(cat <<'EOF'\nx\n EOF\n)" -m '\nEOF\n)" -m 'y' ; touch /tmp/zz-pwned-heredoc #'`
    expect(readCommand(payload).ok).toBe(false)
    for (const bad of [
      `git commit -m "$(cat <<'EOF'\nx\nEOF \n)"`,
      `git commit -m "$(cat <<'EOF'\nx\n\tEOF\n)"`,
      `git commit -m "$(cat <<'EOF'\nx\nEOFX\nEOF\n)"`,
      `git commit -m "$(cat <<'EOF'\nx\nEOF)"`,
    ]) {
      expect(readCommand(bad).ok, JSON.stringify(bad)).toBe(false)
    }
    // <<- takes leading tabs off, never spaces.
    expect(argvs(`git commit -m "$(cat <<-'EOF'\n\tx\n\tEOF\n)"`)).toEqual([['git', 'commit', '-m', 'x']])
    expect(readCommand(`git commit -m "$(cat <<-'EOF'\nx\n  EOF\n)"`).ok).toBe(false)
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
  it('takes rtk, rtk proxy and command off', () => {
    expect(unwrapCommand(['rtk', 'git', 'status', '--short']).argv).toEqual(['git', 'status', '--short'])
    expect(unwrapCommand(['rtk', 'proxy', 'git', 'status']).argv).toEqual(['git', 'status'])
    // Security re-review N1: only the bare rtk on the PATH is a wrapper; one named by a path is the program run.
    expect(unwrapCommand(['/opt/homebrew/bin/rtk', 'find', 'src']).argv).toEqual(['/opt/homebrew/bin/rtk', 'find', 'src'])
    for (const head of ['./rtk', 'sub/rtk']) {
      expect(unwrapCommand([head, 'git', 'status'])).toEqual({ argv: [head, 'git', 'status'], wrappers: [], absolute: false })
      expect(unwrapCommand([head, 'proxy', 'mkdir', 'x']).argv[0]).toBe(head)
    }
    expect(normalizedCommand('./rtk proxy mkdir x')).toBe('./rtk proxy mkdir x')
    expect(unwrapCommand(['command', 'ls']).argv).toEqual(['ls'])
    // rtk's own commands are not a wrapper.
    expect(unwrapCommand(['rtk', 'gain']).argv).toEqual(['rtk', 'gain'])
  })

  it('marks an absolute path, which skips the runner\'s git guard', () => {
    expect(unwrapCommand(['/usr/bin/git', 'status']).absolute).toBe(true)
    expect(unwrapCommand(['./mvnw', '-v']).absolute).toBe(false)
  })

  it('normalizes a command line for binding and display', () => {
    expect(normalizedCommand('rtk git status --short | rtk proxy head -5')).toBe('git status --short | head -5')
    expect(normalizedCommand(`rtk find src -name 'Insurance*'`)).toBe(`find src -name 'Insurance*'`)
  })
})
