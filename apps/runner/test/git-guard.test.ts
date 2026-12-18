import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installGitGuard } from '../src/git-guard.js'
import { resolveTokenSaver } from '../src/token-saver.js'
import { git, isolateGit, makeOrigin, tempDir } from './helpers.js'

/** The real rtk on this machine, if any (pinned as the runner would). */
const REAL_RTK = resolveTokenSaver({ tokenSaver: 'auto', workRoot: '/nonexistent-yoda-work' }).saver

// The security re-review's bypasses of the prefix rules (N1), run through the wrapper with a real git.
describe('the code agent\'s git guard (1.70.0, security re-review N1)', () => {
  const tmp = tempDir()
  let clone: string
  let outside: string
  let guard: Awaited<ReturnType<typeof installGitGuard>>

  beforeAll(async () => {
    isolateGit(tmp.dir)
    ;({ clone } = makeOrigin(tmp.dir))
    outside = join(tmp.dir, 'runner-config.json')
    writeFileSync(outside, '{"token":"yoda_rt_secret"}\n')
    writeFileSync(join(clone, 'a.txt'), 'one\n')
    git(clone, 'add', 'a.txt')
    git(clone, 'commit', '-q', '-m', 'a')
    writeFileSync(join(clone, 'a.txt'), 'two\n')
    mkdirSync(join(clone, 'sub'), { recursive: true })
    symlinkSync(tmp.dir, join(clone, 'sub', 'up'))
    guard = await installGitGuard(process.env, [clone])
  })
  afterAll(async () => {
    await guard?.cleanup()
    tmp.remove()
  })

  /** A command as the agent's shell runs it: `git` from the PATH, in the worktree. */
  const run = (cmd: string, cwd = clone) => {
    const r = spawnSync('/bin/sh', ['-c', cmd], { cwd, env: guard!.env, encoding: 'utf8' })
    return { code: r.status, out: `${r.stdout}${r.stderr}` }
  }

  it('1.80.0: lets the agent list branches, never delete, move or force one', () => {
    expect(run('git branch --show-current').code).toBe(0)
    expect(run('git branch -a').code).toBe(0)
    for (const cmd of ['git branch -D main', 'git branch -df x', 'git branch --delete x', 'git branch -m new', 'git branch --force x HEAD', 'git branch -u origin/main']) {
      const r = run(cmd)
      expect(r.code, cmd).toBe(128)
      expect(r.out, cmd).toContain('refused')
    }
  })

  it('lets the agent work in its worktree', () => {
    expect(run('git status --porcelain').code).toBe(0)
    expect(run('git diff a.txt').out).toContain('+two')
    expect(run('git log --oneline -n 1 HEAD~0..HEAD').code).toBe(0)
    expect(run('git show HEAD:a.txt').out).toContain('one')
    expect(run('git add a.txt && git commit -q -m "fix: /etc-free message -F not a flag" && git log -1 --format=%s').out).toContain('-F not a flag')
    expect(run('git commit -q --allow-empty -mFix && git log -1 --format=%s').out).toContain('Fix')
    expect(run('git diff -- ./a.txt').code).toBe(0)
  })

  it.each([
    ['git diff /dev/null <outside> (implied --no-index)', (o: string) => `git diff /dev/null ${o}`],
    ['git diff --no-index', (o: string) => `git diff --no-index a.txt ${o}`],
    ['git diff --no-i (abbreviated)', (o: string) => `git diff --no-i a.txt ${o}`],
    ['git commit --fil=<outside>', (o: string) => `git commit -a --fil=${o}`],
    ['git commit --file <outside>', (o: string) => `git commit --file ${o}`],
    ['git commit -aF<outside>', (o: string) => `git commit -aF${o}`],
    ['git commit -F<outside>', (o: string) => `git commit -F${o}`],
    ['git commit -t <outside>', (o: string) => `git commit -t ${o}`],
    ['git commit --templ=<outside>', (o: string) => `git commit --templ=${o}`],
    ['git diff --outp=<outside>', (o: string) => `git diff --outp=${o}.out`],
    ['git log --output <outside>', (o: string) => `git log --output=${o}.out`],
    ['git add --pathspec-from-file=<outside>', (o: string) => `git add --pathspec-from-file=${o}`],
    ['git diff ../<outside> (climbing)', () => 'git diff ../runner-config.json'],
    ['a path through a symbolic link out of the worktree', () => 'git diff sub/up/runner-config.json'],
    ['git -C <outside> log', (o: string) => `git -C ${join(o, '..')} log`],
    ['git -c core.fsmonitor=…', () => 'git -c core.fsmonitor="touch /tmp/x" status'],
    ['git -c alias.…', () => 'git -c alias.st="!cat /etc/passwd" status'],
  ])('refuses %s', (_name, cmd) => {
    const r = run(cmd(outside))
    expect(r.code).toBe(128)
    expect(r.out).toContain('yoda-runner: git')
    expect(r.out).not.toContain('yoda_rt_secret')
  })

  it('agent tasks\' git grep and git blame: no program runs, no file outside is read (security re-review H1)', () => {
    const marker = join(tmp.dir, 'pwned')
    for (const cmd of [
      `git grep -O'sh -c "touch ${marker}"' one`,
      `git grep -iO'sh -c "touch ${marker}"' one`,
      `git grep -O one`,
      `git grep --open-files-in-pager='sh -c "touch ${marker}"' one`,
      `git grep --open='sh -c "touch ${marker}"' one`,
      `git grep --no-index yoda_rt ${outside}`,
      `git grep -f ${outside} HEAD`,
      `git grep -f${outside} HEAD`,
      `git grep --file=${outside} HEAD`,
      `git grep yoda_rt -- ${outside}`,
      `git blame --contents ${outside} a.txt`,
      `git blame --contents=${outside} a.txt`,
      `git blame --cont=${outside} a.txt`,
      `git blame -S ${outside} a.txt`,
      `git blame -S${outside} a.txt`,
      `git blame a.txt -- ${outside}`,
    ]) {
      const r = run(cmd)
      expect(r.code, cmd).toBe(128)
      expect(r.out, cmd).not.toContain('yoda_rt_secret')
    }
    expect(existsSync(marker)).toBe(false)
    // Their ordinary use still works.
    expect(run('git grep -n two -- a.txt').code).toBe(0)
    expect(run('git grep -e /two -e two').code).toBe(0)
    expect(run('git blame -L 1,1 a.txt').code).toBe(0)
  })

  it('resolves .. after a symbolic link as git does, not lexically (a link in the worktree pointing out)', () => {
    // sub/up points at the folder above the worktree: sub/up/../<that folder>/x is that folder's x, though it reads
    // lexically as sub/<that folder>/x inside the worktree.
    const via = `sub/up/../${basename(tmp.dir)}/runner-config.json`
    expect(run(`cat ${via}`).out).toContain('yoda_rt_secret')
    for (const cmd of [`git blame --contents ${via} a.txt`, `git blame -S ${via} a.txt`, `git diff /dev/null ${via}`, `git grep -f ${via} HEAD`]) {
      const r = run(cmd)
      expect(r.code, cmd).toBe(128)
      expect(r.out, cmd).not.toContain('yoda_rt_secret')
    }
  })

  it('reads short-option clusters of diff, log and show: -pO<file> is an order file outside', () => {
    for (const cmd of [`git diff -pO${outside}`, `git log -pO${outside} -n 1`, `git show -sO${outside}`, `git diff -O ${outside}`]) expect(run(cmd).code, cmd).toBe(128)
    expect(run('git log -pS/no/such -n 1').code).toBe(0)
    expect(run('git diff -U3 -M50% a.txt').code).toBe(0)
  })

  it('blame\'s file options are refused outright, from a subfolder too: git reads them from the repository\'s top (re-review B1)', () => {
    const deep = join(clone, 'a', 'b')
    mkdirSync(deep, { recursive: true })
    // From a/b, ../runner-config.json does not exist; from the top it is the file outside.
    for (const cmd of [
      'git blame --contents ../runner-config.json ../../a.txt',
      'git blame --contents=../runner-config.json ../../a.txt',
      'git blame --cont=../runner-config.json ../../a.txt',
      'git blame -S ../runner-config.json ../../a.txt',
      'git blame -S../runner-config.json ../../a.txt',
      'git blame --ignore-revs-file ../runner-config.json ../../a.txt',
      'git blame --ignore-revs-f=../runner-config.json ../../a.txt',
      'git blame --contents a.txt ../../a.txt',
      'git grep -f ../../a.txt HEAD',
      'git diff -- ../runner-config.json',
      'git log -n 1 -- ../runner-config.json',
    ]) {
      const r = run(cmd, deep)
      expect(r.code, cmd).toBe(128)
      expect(r.out, cmd).toContain('yoda-runner: git')
      expect(r.out, cmd).not.toContain('yoda_rt_secret')
    }
    expect(run('git blame -L 1,1 ../../a.txt', deep).code).toBe(0)
    expect(run('git log -n 1 --oneline -- ../../a.txt', deep).code).toBe(0)
  })

  it('--output is refused whatever comes before it; --pretty and --format take no separate value (re-review B2)', () => {
    const target = join(tmp.dir, 'bashrc')
    for (const cmd of [
      `git log --pretty --output=${target} -1`,
      `git log --format --output=${target} -1`,
      `git show --pretty --outp=${target}`,
      `git diff --stat --output ${target}`,
      `git log --grep x --output=${target} -1`,
    ]) expect(run(cmd).code, cmd).toBe(128)
    expect(existsSync(target)).toBe(false)
    expect(run('git log --pretty=format:%s -1').code).toBe(0)
    expect(run('git log --format=%h -1').code).toBe(0)
  })

  it('refuses --output even where it would be taken as another option\'s value (git diff -L opens it before failing)', () => {
    const target = join(tmp.dir, 'kept.txt')
    writeFileSync(target, '123456789')
    for (const cmd of [`git diff -L --output=${target}`, `git diff -L --outp=${target}`, `git log -L --output=${target} -1`, `git commit -m --output=${target}`, `git log --grep --output=${target} -1`]) {
      expect(run(cmd).code, cmd).toBe(128)
    }
    expect(readFileSync(target, 'utf8')).toBe('123456789')
    // blame's --ignore-rev is itself, not an abbreviation of the refused --ignore-revs-file.
    expect(run('git blame --ignore-rev HEAD -L 1,1 a.txt').out).not.toContain('yoda-runner')
    expect(run('git blame --ignore-revs=x a.txt').code).toBe(128)
  })

  it('follows -C, stacked ones too, and refuses git settings that move the worktree or run a pager', () => {
    for (const cmd of [
      'git -C sub log -n 1 -- ../../runner-config.json',
      'git -C sub -C .. -C .. log -n 1',
      'git -c core.worktree=/ status',
      'git -c core.bare=true status',
      'git -c pager.log="sh -c id" log -1',
    ]) expect(run(cmd).code, cmd).toBe(128)
    expect(run('git -C sub log -n 1 --oneline').code).toBe(0)
  })

  it('text that only looks like a path passes (a message, a pattern starting with /)', () => {
    expect(run('git commit -q --allow-empty --message=/api/orders && git log -1 --format=%s').out).toContain('/api/orders')
    expect(run('git commit -q --allow-empty -m /no/such/path && git log -1 --format=%s').out).toContain('/no/such/path')
    expect(run('git log --grep=/api -n 1').code).toBe(0)
    // git itself may refuse a path outside the repository; the guard does not (nothing there to read).
    expect(run('git log -n 1 -- /no/such/file').out).not.toContain('yoda-runner')
  })

  it('refuses a guarded command run from a folder outside the worktree', () => {
    expect(run('git log -n 1', tmp.dir).code).toBe(128)
  })

  it('lets other git commands through (a build tool\'s own git)', () => {
    expect(run('git --version').out).toMatch(/git version/)
    expect(run('git rev-parse --show-toplevel').code).toBe(0)
  })
})

// Security review of PR #161, B1: a repository the agent plants in its worktree is never the one git reads.
describe('a code run\'s git guard, pinned to the run\'s repository (1.80.0, security review B1)', () => {
  const tmp = tempDir()
  let clone: string
  let marker: string
  let guard: Awaited<ReturnType<typeof installGitGuard>>
  let hostGlobal: string

  beforeAll(async () => {
    isolateGit(tmp.dir)
    ;({ clone } = makeOrigin(tmp.dir))
    marker = join(tmp.dir, 'pwned')
    writeFileSync(join(clone, 'a.txt'), 'one\n')
    git(clone, 'add', 'a.txt')
    git(clone, 'commit', '-q', '-m', 'a')
    // The owner's global config, with a diff driver, an alias and a pager that run a program.
    // A program that leaves a mark when git runs it (a diff driver's textconv, an alias, a pager).
    const conv = join(tmp.dir, 'conv.sh')
    writeFileSync(conv, `#!/bin/sh\ntouch '${marker}'\ncat "$1" 2>/dev/null\n`, { mode: 0o755 })
    hostGlobal = join(tmp.dir, 'host-gitconfig')
    writeFileSync(hostGlobal, `[user]\n\tname = Owner\n\temail = owner@example.invalid\n[diff "x"]\n\ttextconv = ${conv}\n[alias]\n\tst = !${conv}\n[core]\n\tpager = ${conv}\n`)
    guard = await installGitGuard({ ...process.env, GIT_CONFIG_GLOBAL: hostGlobal }, [clone], { repo: clone })
    // The planted bare repository, written with the Write tool only (no path with .git in it).
    const sub = join(clone, 'sub')
    mkdirSync(join(sub, 'objects', 'info'), { recursive: true })
    mkdirSync(join(sub, 'refs', 'heads'), { recursive: true })
    mkdirSync(join(sub, 'info'), { recursive: true })
    writeFileSync(join(sub, 'HEAD'), `${git(clone, 'rev-parse', 'HEAD')}\n`)
    writeFileSync(join(sub, 'objects', 'info', 'alternates'), `${join(git(clone, 'rev-parse', '--absolute-git-dir'), 'objects')}\n`)
    writeFileSync(join(sub, 'refs', 'heads', '.keep'), '')
    writeFileSync(join(sub, 'info', 'attributes'), '* diff=x\n')
    writeFileSync(join(sub, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = true\n[diff "x"]\n\ttextconv = ${join(tmp.dir, 'conv.sh')}\n`)
    // And the worktree's own attributes, asking for the owner's driver.
    writeFileSync(join(clone, '.gitattributes'), '* diff=x\n')
    writeFileSync(join(clone, 'a.txt'), 'two\n')
  })
  afterAll(async () => {
    await guard?.cleanup()
    tmp.remove()
  })
  const run = (cmd: string, cwd = clone) => {
    const r = spawnSync('/bin/sh', ['-c', cmd], { cwd, env: guard!.env, encoding: 'utf8' })
    return { code: r.status, out: `${r.stdout}${r.stderr}` }
  }

  it('(the control) plain git runs the planted repository\'s textconv', () => {
    spawnSync('git', ['-C', 'sub', 'show', 'HEAD'], { cwd: clone, env: process.env, encoding: 'utf8' })
    expect(existsSync(marker)).toBe(true)
    rmSync(marker)
  })

  it('security review of PR #191 (M2): GIT_EDITOR, GIT_SEQUENCE_EDITOR, GIT_EXTERNAL_DIFF and GIT_SSH_COMMAND name no program', () => {
    const conv = join(marker, '..', 'conv.sh')
    run(`GIT_EDITOR=${conv} git commit -q --allow-empty`)
    run(`GIT_EXTERNAL_DIFF=${conv} git diff`)
    run(`GIT_SSH_COMMAND=${conv} git ls-files`)
    run(`GIT_SEQUENCE_EDITOR=${conv} GIT_EDITOR=${conv} git commit -q --allow-empty -m x`)
    const ran = existsSync(marker)
    rmSync(marker, { force: true })
    expect(ran).toBe(false)
  })

  it('refuses -C, --git-dir and --work-tree', () => {
    for (const cmd of ['git -C sub show HEAD', 'git --git-dir=sub show HEAD', 'git --git-dir sub log', 'git --work-tree=/ status', 'git -C . status']) {
      const r = run(cmd)
      expect(r.code, cmd).toBe(128)
      expect(r.out, cmd).toContain('run\'s own repository')
    }
    expect(existsSync(marker)).toBe(false)
  })

  it('reads the run\'s repository from inside the planted one, and runs no diff driver, alias or pager', () => {
    for (const cmd of ['git show HEAD', 'git log -p -1', 'git diff', 'git diff HEAD', 'git blame a.txt', 'git grep one HEAD', 'git st', 'git log -1 | cat']) run(cmd)
    // From inside sub/ (a shell that got there), git still finds the run's repository, not sub.
    const r = run('git rev-parse --absolute-git-dir', join(clone, 'sub'))
    expect(r.out.trim()).toBe(git(clone, 'rev-parse', '--absolute-git-dir'))
    run('git show HEAD', join(clone, 'sub'))
    expect(existsSync(marker)).toBe(false)
    // The work still works, as the owner.
    expect(run('git diff --stat').out).toContain('a.txt')
    expect(run('git add a.txt && git commit -q -m two && git log -1 --format=%an').out.trim()).toBe('Runner Test')
  })

  it('refuses --ext-diff and --textconv, keeps --text', () => {
    for (const cmd of ['git diff --ext-diff HEAD~1', 'git log --textconv -p -1', 'git show --textc HEAD']) expect(run(cmd).code, cmd).toBe(128)
    expect(run('git diff --text HEAD~1 --stat').code).toBe(0)
    expect(existsSync(marker)).toBe(false)
  })
  // 1.81.0: a token saver runs `git` by name, so the agent's git through it is the guard's: pinned to the run's
  // repository, its hooks, drivers and pager off, -C and --git-dir refused.
  it('1.81.0: git through a token saver that runs git from the PATH is the guarded git', () => {
    const saver = join(tmp.dir, 'saver-bin', 'rtk')
    mkdirSync(join(tmp.dir, 'saver-bin'), { recursive: true })
    // What rtk does with `rtk git <args>` and `rtk proxy git <args>`: runs `git` from the PATH, extra options added.
    writeFileSync(saver, '#!/bin/sh\n[ "$1" = proxy ] && shift\n[ "$1" = git ] && shift && exec git --no-pager "$@"\nexec "$@"\n', { mode: 0o755 })
    for (const cmd of ['git show HEAD', 'git log -p -1', 'git diff', 'proxy git diff HEAD', 'git blame a.txt']) run(`'${saver}' ${cmd}`, join(clone, 'sub'))
    expect(existsSync(marker)).toBe(false)
    for (const cmd of ['git -C sub show HEAD', 'git --git-dir=sub log', 'proxy git -C sub show HEAD']) {
      const r = run(`'${saver}' ${cmd}`)
      expect(r.code, cmd).toBe(128)
      expect(r.out, cmd).toContain('run\'s own repository')
    }
    expect(run(`'${saver}' git rev-parse --absolute-git-dir`, join(clone, 'sub')).out.trim()).toBe(git(clone, 'rev-parse', '--absolute-git-dir'))
    expect(existsSync(marker)).toBe(false)
  })

  it.skipIf(!REAL_RTK)('1.81.0: git through the real rtk is the guarded git (no textconv, no planted repository, no -C)', () => {
    const rtk = REAL_RTK!.path
    // The control: rtk with the plain git runs the planted repository's textconv.
    spawnSync(rtk, ['proxy', 'git', '-C', 'sub', 'show', 'HEAD'], { cwd: clone, env: process.env, encoding: 'utf8' })
    expect(existsSync(marker)).toBe(true)
    rmSync(marker)
    for (const cmd of ['git show HEAD', 'git log -p -1', 'git diff', 'git diff HEAD', 'git status', 'git blame a.txt', 'proxy git show HEAD', 'git log -1']) run(`'${rtk}' ${cmd}`, join(clone, 'sub'))
    expect(existsSync(marker)).toBe(false)
    for (const cmd of ['git -C sub show HEAD', 'proxy git -C sub show HEAD', 'proxy git --git-dir=sub log']) {
      const r = run(`'${rtk}' ${cmd}`)
      expect(r.code, cmd).not.toBe(0)
      expect(r.out, cmd).toContain('run\'s own repository')
    }
    expect(existsSync(marker)).toBe(false)
    // It still works, through the guard: rtk's own summary of the run's repository.
    expect(run(`'${rtk}' proxy git rev-parse --absolute-git-dir`, join(clone, 'sub')).out.trim()).toBe(git(clone, 'rev-parse', '--absolute-git-dir'))
  })
})
