import { spawnSync } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installGitGuard } from '../src/git-guard.js'
import { git, isolateGit, makeOrigin, tempDir } from './helpers.js'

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

  it('refuses a guarded command run from a folder outside the worktree', () => {
    expect(run('git log -n 1', tmp.dir).code).toBe(128)
  })

  it('lets other git commands through (a build tool\'s own git)', () => {
    expect(run('git --version').out).toMatch(/git version/)
    expect(run('git rev-parse --show-toplevel').code).toBe(0)
  })
})
