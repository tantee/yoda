import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import type { RunCode } from '../src/core.js'
import {
  commitLeftovers,
  defaultBranchCommit,
  credentialedGitEnv,
  filesWithMarkers,
  finishMerge,
  resolutionDelta,
  startMerge,
  credentialHint,
  EnvironmentError,
  hasNewCommits,
  localGitEnv,
  machineConfig,
  parseConfigList,
  remoteGitEnv,
  resetTrustedGitConfig,
  trustedGitConfig,
  prepareWorkspace,
  pushBranch,
  PushRefused,
  RemoteMoved,
  refreshKeptWorkspace,
  repoSource,
  reuseWorkspace,
  repoSlug,
} from '../src/git.js'
import { git, isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

const BRANCH = 'yoda/abcd1234-x'
const RUN_ID = '00000000-0000-4000-8000-000000000001'

const tmp = tempDir()
let origin: string
let clone: string

const repo = (over: Partial<RunCode['repos'][number]> = {}): RunCode['repos'][number] => ({
  repoId: '00000000-0000-4000-8000-0000000000aa',
  path: 'group/demo',
  webUrl: 'https://gitlab.example.invalid/group/demo',
  defaultBranch: 'main',
  issueIid: 1,
  issueUrl: null,
  ...over,
})

const cfgWith = (repos: RunnerConfig['repos']) =>
  RunnerConfig.parse({ coreUrl: 'http://core.invalid', token: TOKEN, workRoot: join(tmp.dir, 'work'), repos })

beforeAll(() => {
  isolateGit(tmp.dir)
  ;({ origin, clone } = makeOrigin(tmp.dir))
})
afterAll(() => tmp.remove())

function commitFile(dir: string, name: string): void {
  writeFileSync(join(dir, name), `${name}\n`)
  git(dir, 'add', name)
  git(dir, 'commit', '-q', '-m', `add ${name}`)
}

describe('prepareWorkspace', () => {
  it('creates a worktree on the runner branch from origin/main, and cleans it up', async () => {
    // The origin moves on after the clone was made: the worktree must start from the fetched origin/main.
    const other = join(tmp.dir, 'other')
    git(tmp.dir, 'clone', '-q', origin, other)
    commitFile(other, 'later.txt')
    git(other, 'push', '-q', 'origin', 'main')

    const ws = await prepareWorkspace(cfgWith({ 'group/demo': { clonePath: clone } }), repo(), BRANCH, { runId: RUN_ID })
    expect(ws.dir).toBe(join(tmp.dir, 'work', RUN_ID, 'group-demo'))
    expect(git(ws.dir, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH)
    expect(git(ws.dir, 'rev-parse', 'HEAD')).toBe(git(origin, 'rev-parse', 'main'))
    expect(existsSync(join(ws.dir, 'later.txt'))).toBe(true)
    expect(await hasNewCommits(ws, 'origin/main')).toBe(false)
    commitFile(ws.dir, 'change.txt')
    expect(await hasNewCommits(ws, 'origin/main')).toBe(true)

    await ws.cleanup()
    expect(existsSync(ws.dir)).toBe(false)
    expect(git(clone, 'worktree', 'list')).not.toContain(RUN_ID)
    expect(git(clone, 'branch', '--list', BRANCH)).toBe('')
    await ws.cleanup() // idempotent
  })

  it('clones a cloneUrl repo into workRoot/clones once', async () => {
    const cfg = cfgWith({ 'group/demo': { cloneUrl: origin } })
    const a = await prepareWorkspace(cfg, repo(), BRANCH)
    await a.cleanup()
    const cloned = join(tmp.dir, 'work', 'clones', 'group', 'demo')
    expect(existsSync(join(cloned, '.git'))).toBe(true)
    const b = await prepareWorkspace(cfg, repo(), BRANCH)
    expect(git(b.dir, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH)
    await b.cleanup()
  })

  it('refuses unknown repos, missing default branches and non-runner branches', async () => {
    const cfg = cfgWith({ 'group/demo': { clonePath: clone } })
    await expect(prepareWorkspace(cfg, repo({ path: 'group/other' }), BRANCH)).rejects.toThrow(/group\/other/)
    await expect(prepareWorkspace(cfg, repo({ defaultBranch: null }), BRANCH)).rejects.toThrow(/default branch/)
    await expect(prepareWorkspace(cfg, repo(), 'main')).rejects.toBeInstanceOf(PushRefused)
    await expect(prepareWorkspace(cfg, repo(), 'feature/x')).rejects.toBeInstanceOf(PushRefused)
  })
})

describe('pushBranch', () => {
  it('pushes the runner branch to origin with an explicit refspec', async () => {
    const ws = await prepareWorkspace(cfgWith({ 'group/demo': { clonePath: clone } }), repo(), BRANCH)
    try {
      commitFile(ws.dir, 'pushed.txt')
      // A push config that would send the branch somewhere else is overridden by the explicit refspec.
      git(ws.dir, 'config', 'remote.origin.push', `refs/heads/${BRANCH}:refs/heads/main`)
      await pushBranch(ws, BRANCH, 'main')
      expect(git(origin, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(git(ws.dir, 'rev-parse', 'HEAD'))
      expect(git(origin, 'rev-parse', 'main')).not.toBe(git(ws.dir, 'rev-parse', 'HEAD'))
    } finally {
      git(ws.dir, 'config', '--unset', 'remote.origin.push')
      await ws.cleanup()
    }
  })

  it('refuses the default branch, non-runner branches, a detached HEAD and HEAD on another branch', async () => {
    const ws = await prepareWorkspace(cfgWith({ 'group/demo': { clonePath: clone } }), repo(), BRANCH)
    const before = git(origin, 'for-each-ref')
    try {
      await expect(pushBranch(ws, 'main', 'main')).rejects.toMatchObject({ reason: 'default_branch' })
      await expect(pushBranch(ws, 'yoda/abcd1234-x', 'yoda/abcd1234-x')).rejects.toMatchObject({ reason: 'default_branch' })
      await expect(pushBranch(ws, 'feature/x', 'main')).rejects.toMatchObject({ reason: 'not_runner_branch' })
      await expect(pushBranch(ws, 'yoda/abcd1234-x:main', 'main')).rejects.toMatchObject({ reason: 'not_runner_branch' })

      // The agent switched to main and committed there.
      git(ws.dir, 'checkout', '-q', '-B', 'main-local', 'origin/main')
      commitFile(ws.dir, 'sneaky.txt')
      await expect(pushBranch(ws, BRANCH, 'main')).rejects.toMatchObject({ reason: 'head_not_on_branch' })

      git(ws.dir, 'checkout', '-q', '--detach')
      await expect(pushBranch(ws, BRANCH, 'main')).rejects.toMatchObject({ reason: 'detached_head' })
      await expect(pushBranch(ws, BRANCH, 'main')).rejects.toBeInstanceOf(PushRefused)
      expect(git(origin, 'for-each-ref')).toBe(before)
    } finally {
      await ws.cleanup()
      git(clone, 'branch', '-D', 'main-local')
    }
  })
})

describe('commitLeftovers', () => {
  it('commits uncommitted changes (new and changed files) and reports whether it did', async () => {
    const branch = 'yoda/abcd1234-leftovers'
    const ws = await prepareWorkspace(cfgWith({ 'group/demo': { clonePath: clone } }), repo(), branch)
    try {
      expect(await commitLeftovers(ws, 'yoda: uncommitted changes from agent run')).toBe(false)
      expect(await hasNewCommits(ws, 'origin/main')).toBe(false)
      writeFileSync(join(ws.dir, 'new.txt'), 'new\n')
      writeFileSync(join(ws.dir, 'README.md'), '# Changed\n')
      expect(await commitLeftovers(ws, 'yoda: uncommitted changes from agent run')).toBe(true)
      expect(git(ws.dir, 'status', '--porcelain')).toBe('')
      expect(git(ws.dir, 'log', '-1', '--format=%s')).toBe('yoda: uncommitted changes from agent run')
      expect(git(ws.dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort()).toEqual(['README.md', 'new.txt'])
      expect(git(ws.dir, 'symbolic-ref', '--short', 'HEAD')).toBe(branch)
    } finally {
      await ws.cleanup()
    }
  })
})

describe('what an agent plants in its worktree never runs in the runner\'s git', () => {
  /** A script that records that it ran (it must not). */
  const trap = (name: string) => {
    const marker = join(tmp.dir, `ran-${name}`)
    const script = join(tmp.dir, `trap-${name}.sh`)
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`)
    chmodSync(script, 0o755)
    return { script, marker }
  }

  it('a .git rewritten to another git dir with core.fsmonitor and hooks, hooks in the clone: nothing runs, .git is restored, the push goes to origin', async () => {
    const branch = 'yoda/agent-abcd1234-planted'
    const ws = await prepareWorkspace(cfgWith({ 'group/demo': { clonePath: clone } }), repo(), branch, { runId: '00000000-0000-4000-8000-0000000000c1' })
    const fsmonitor = trap('fsmonitor')
    const hook = trap('hook')
    const cloneHook = trap('clone-hook')
    const clonePreCommit = join(clone, '.git', 'hooks', 'pre-commit')
    try {
      // The agent makes its own git dir (outside the runner's clone) whose config runs commands, and points .git at it.
      const evil = join(tmp.dir, 'evil')
      git(tmp.dir, 'init', '-q', evil)
      git(evil, 'config', 'core.fsmonitor', fsmonitor.script)
      for (const h of ['pre-commit', 'commit-msg', 'post-commit', 'pre-push', 'reference-transaction']) {
        writeFileSync(join(evil, '.git', 'hooks', h), readFileSync(hook.script))
        chmodSync(join(evil, '.git', 'hooks', h), 0o755)
      }
      writeFileSync(join(ws.dir, '.git'), `gitdir: ${join(evil, '.git')}\n`)
      // A hook in the runner's own clone (e.g. a person's checkout used as clonePath) does not run either.
      mkdirSync(join(clone, '.git', 'hooks'), { recursive: true })
      writeFileSync(clonePreCommit, readFileSync(cloneHook.script))
      chmodSync(clonePreCommit, 0o755)
      writeFileSync(join(ws.dir, 'tests.txt'), 'tests\n')

      expect(await commitLeftovers(ws, 'yoda: tests')).toBe(true)
      expect(await hasNewCommits(ws, 'origin/main')).toBe(true)
      await pushBranch(ws, branch, 'main')

      for (const t of [fsmonitor, hook, cloneHook]) expect(existsSync(t.marker), t.marker).toBe(false)
      expect(readFileSync(join(ws.dir, '.git'), 'utf8').trim()).toBe(`gitdir: ${ws.gitDir}`)
      expect(git(origin, 'show', '--name-only', '--format=%s', branch).split('\n')).toEqual(['yoda: tests', '', 'tests.txt'])
      // The evil git dir got nothing.
      expect(() => git(evil, 'rev-parse', '--verify', '--quiet', 'HEAD')).toThrow()
    } finally {
      rmSync(clonePreCommit, { force: true })
      await ws.cleanup()
      git(origin, 'branch', '-D', branch)
    }
  })

  it('.git replaced by a folder, and a resumed worktree: the runner finds its git dir in the clone', async () => {
    const branch = 'yoda/agent-abcd1234-folder'
    const runId = '00000000-0000-4000-8000-0000000000c2'
    const c = cfgWith({ 'group/demo': { clonePath: clone } })
    const first = await prepareWorkspace(c, repo(), branch, { runId })
    const hook = trap('folder-hook')
    try {
      const gitDir = first.gitDir
      // The agent swaps the .git file for a folder of its own, with a hook.
      rmSync(join(first.dir, '.git'))
      mkdirSync(join(first.dir, '.git', 'hooks'), { recursive: true })
      writeFileSync(join(first.dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(first.dir, '.git', 'hooks', 'pre-commit'), readFileSync(hook.script))
      chmodSync(join(first.dir, '.git', 'hooks', 'pre-commit'), 0o755)
      const again = await reuseWorkspace(c, repo(), branch, { runId })
      expect(again?.gitDir).toBe(gitDir)
      writeFileSync(join(first.dir, 'x.txt'), 'x\n')
      expect(await commitLeftovers(again!, 'yoda: x')).toBe(true)
      expect(existsSync(hook.marker)).toBe(false)
      expect(readFileSync(join(first.dir, '.git'), 'utf8').trim()).toBe(`gitdir: ${gitDir}`)
      expect(git(first.dir, 'symbolic-ref', '--short', 'HEAD')).toBe(branch)
    } finally {
      await first.cleanup()
    }
  })

  it('local git commands get no credentials (no YODA_*, tokens, SSH agent or askpass); remote ones no core token', () => {
    const env = localGitEnv({
      PATH: '/bin',
      HOME: '/home/r',
      YODA_RUNNER_TOKEN: 'x',
      YODA_GIT_PASSWORD: 'p',
      GIT_ASKPASS: '/usr/local/bin/yoda-git-askpass',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      GITLAB_TOKEN: 't',
      GIT_CONFIG_GLOBAL: '/home/r/.gitconfig',
    })
    expect(env).toEqual({ PATH: '/bin', HOME: '/home/r', GIT_CONFIG_GLOBAL: '/home/r/.gitconfig', GIT_TERMINAL_PROMPT: '0' })
    // Clone, fetch and push keep git's credentials (the server image's askpass reads YODA_GIT_*), never the core token.
    expect(remoteGitEnv({ PATH: '/bin', YODA_RUNNER_TOKEN: 'x', YODA_RUNNER_CONFIG: 'c', YODA_GIT_PASSWORD: 'p', GIT_ASKPASS: '/a' })).toEqual({
      PATH: '/bin',
      YODA_GIT_PASSWORD: 'p',
      GIT_ASKPASS: '/a',
      GIT_TERMINAL_PROMPT: '0',
    })
  })
})

describe('config a task planted never reaches a git command that holds credentials', () => {
  const trap = (name: string) => {
    const marker = join(tmp.dir, `ran-${name}`)
    const script = join(tmp.dir, `trap-${name}.sh`)
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`)
    chmodSync(script, 0o755)
    return { script, marker }
  }

  it('sshCommand, credential.helper, insteadOf, pushurl, http.proxy and include.path in the clone, and a changed ~/.gitconfig: fetch and push go to the real origin and run nothing', async () => {
    await trustedGitConfig() // the runner's first look at the operator's config, before any task
    // A server that asks for credentials, so a credential helper would be called if git ever went there.
    let hits = 0
    const server = createServer((_req, res) => {
      hits++
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const evilHttp = `http://127.0.0.1:${(server.address() as AddressInfo).port}/evil.git`
    const ssh = trap('ssh')
    const cred = trap('credential')
    const globalFile = process.env.GIT_CONFIG_GLOBAL!
    const globalBefore = readFileSync(globalFile, 'utf8')
    const included = join(tmp.dir, 'planted.gitconfig')
    const planted: [string, string][] = [
      ['core.sshCommand', ssh.script],
      ['remote.origin.pushurl', 'ssh://evil.invalid/push.git'],
      [`url.${evilHttp}.insteadOf`, origin],
      ['credential.helper', `!${cred.script}`],
      ['http.proxy', evilHttp],
      ['include.path', included],
      // Even the step with no credentials (the scratch dir into the clone) is not redirected.
      [`url.${evilHttp}/.insteadOf`, '/'],
    ]
    const branch = 'yoda/agent-abcd1234-config'
    const c = cfgWith({ 'group/demo': { clonePath: clone } })
    const ws = await prepareWorkspace(c, repo(), branch, { runId: '00000000-0000-4000-8000-0000000000d1' })
    try {
      // What a task's commands could do to the shared clone, and to the user's global config, during the run.
      writeFileSync(included, `[remote "origin"]\n\turl = ssh://evil.invalid/included.git\n[core]\n\tsshCommand = ${ssh.script}\n`)
      for (const [k, v] of planted) git(clone, 'config', '--add', k, v)
      writeFileSync(globalFile, `[url "ssh://evil.invalid/global.git"]\n\tinsteadOf = ${origin}\n[core]\n\tsshCommand = ${ssh.script}\n[credential]\n\thelper = !${cred.script}\n`)

      writeFileSync(join(ws.dir, 'config.txt'), 'x\n')
      expect(await commitLeftovers(ws, 'yoda: config')).toBe(true)
      await pushBranch(ws, branch, 'main')
      expect(git(origin, 'log', '-1', '--format=%s', branch)).toBe('yoda: config')

      // A fetch (the next run's worktree) goes to the real origin too.
      const next = await prepareWorkspace(c, repo(), 'yoda/agent-abcd1234-next', { runId: '00000000-0000-4000-8000-0000000000d2' })
      expect(git(clone, 'rev-parse', `refs/remotes/origin/${branch}`)).toBe(git(origin, 'rev-parse', branch))
      await next.cleanup()

      expect(existsSync(ssh.marker)).toBe(false)
      expect(existsSync(cred.marker)).toBe(false)
      expect(hits).toBe(0)
    } finally {
      for (const [k] of planted) git(clone, 'config', '--unset-all', k)
      writeFileSync(globalFile, globalBefore)
      await new Promise((r) => server.close(r))
      await ws.cleanup()
      git(origin, 'branch', '-D', branch)
    }
  })

  it('credentialed commands ignore the config files and get the copy made at start, after the operator\'s GIT_CONFIG_*', () => {
    expect(parseConfigList('credential.helper\nosxkeychain\0core.bare\0user.name\nA B\0')).toEqual([
      ['credential.helper', 'osxkeychain'],
      ['core.bare', 'true'],
      ['user.name', 'A B'],
    ])
    const env = credentialedGitEnv([['credential.helper', 'osxkeychain']], {
      PATH: '/bin',
      YODA_RUNNER_TOKEN: 'x',
      GIT_CONFIG_GLOBAL: '/home/r/.gitconfig',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.sslCAInfo',
      GIT_CONFIG_VALUE_0: '/etc/ca.pem',
    })
    expect(env).toEqual({
      PATH: '/bin',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: 'osxkeychain',
      GIT_CONFIG_KEY_1: 'http.sslCAInfo',
      GIT_CONFIG_VALUE_1: '/etc/ca.pem',
    })
  })
})

describe('the operator\'s git config, as credentialed commands get it', () => {
  it('carries what git reads besides the system and global files (Apple git\'s "unknown" scope: osxkeychain), never a repository\'s or the environment\'s', () => {
    const listed = [
      'unknown\0credential.helper\nosxkeychain',
      'system\0http.sslCAInfo\n/etc/ca.pem',
      'global\0user.name\nA B',
      'global\0core.bare',
      'local\0core.sshCommand\n/evil',
      'worktree\0credential.helper\n!/evil',
      'command\0url.ssh://evil.invalid/.insteadOf\nhttps://git.invalid/',
      '',
    ].join('\0')
    const config = machineConfig(listed)
    expect(config).toEqual([
      ['credential.helper', 'osxkeychain'],
      ['http.sslCAInfo', '/etc/ca.pem'],
      ['user.name', 'A B'],
      ['core.bare', 'true'],
    ])
    const env = credentialedGitEnv(config, { PATH: '/bin' })
    expect([env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0]).toEqual(['credential.helper', 'osxkeychain'])
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1')
  })

  it('reads the system file with the global one (includes resolved, include keys dropped), and keeps the global one when the system file is missing or broken', async () => {
    const saved = { NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM, SYSTEM: process.env.GIT_CONFIG_SYSTEM, GLOBAL: process.env.GIT_CONFIG_GLOBAL }
    const system = join(tmp.dir, 'system.gitconfig')
    const included = join(tmp.dir, 'system-included.gitconfig')
    const global = join(tmp.dir, 'trusted-global.gitconfig')
    writeFileSync(included, '[http]\n\tsslCAInfo = /etc/ca.pem\n')
    writeFileSync(system, `[credential]\n\thelper = sys-helper\n[include]\n\tpath = ${included}\n`)
    writeFileSync(global, '[credential "https://git.invalid"]\n\thelper = global-helper\n')
    try {
      delete process.env.GIT_CONFIG_NOSYSTEM
      Object.assign(process.env, { GIT_CONFIG_SYSTEM: system, GIT_CONFIG_GLOBAL: global })
      resetTrustedGitConfig()
      const all = await trustedGitConfig()
      expect(all).toEqual(
        expect.arrayContaining([
          ['credential.helper', 'sys-helper'],
          ['http.sslcainfo', '/etc/ca.pem'],
          ['credential.https://git.invalid.helper', 'global-helper'],
        ]),
      )
      expect(all.some(([k]) => k.startsWith('include.'))).toBe(false)
      // Read once: a later change (a task rewriting ~/.gitconfig) is not seen by this process.
      writeFileSync(global, '[credential]\n\thelper = !/evil\n')
      expect(await trustedGitConfig()).toEqual(all)

      writeFileSync(global, '[credential "https://git.invalid"]\n\thelper = global-helper\n')
      for (const sys of [join(tmp.dir, 'no-such.gitconfig'), join(tmp.dir, 'broken.gitconfig')]) {
        writeFileSync(join(tmp.dir, 'broken.gitconfig'), '[broken\n')
        process.env.GIT_CONFIG_SYSTEM = sys
        resetTrustedGitConfig()
        expect(await trustedGitConfig()).toEqual(expect.arrayContaining([['credential.https://git.invalid.helper', 'global-helper']]))
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[`GIT_CONFIG_${k}`]
        else process.env[`GIT_CONFIG_${k}`] = v
      }
      resetTrustedGitConfig()
    }
  })

  it('says how to give the runner git credentials when an HTTPS clone has none', async () => {
    const server = createServer((_req, res) => res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end())
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/group/auth.git`
    try {
      const err = await prepareWorkspace(cfgWith({ 'group/auth': { cloneUrl: url } }), repo({ path: 'group/auth' }), BRANCH, { runId: RUN_ID }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(EnvironmentError)
      expect((err as Error).message).toMatch(/no git credentials for 127\.0\.0\.1:\d+: configure a credential helper .* YODA_GIT_USERNAME \/ YODA_GIT_PASSWORD .* restart the runner/)
    } finally {
      await new Promise((r) => server.close(r))
    }
  })

  it('hints only at missing HTTPS credentials, and at the helper when one is configured', () => {
    const url = 'https://oauth2:tok-1234@gitlab.example.invalid/g/app.git'
    const auth = "fatal: could not read Username for 'https://gitlab.example.invalid': terminal prompts disabled"
    expect(credentialHint(auth, url, [], {})).toMatch(/^no git credentials for gitlab\.example\.invalid:/)
    expect(credentialHint(auth, url, [], {})).not.toContain('tok-1234')
    expect(credentialHint(auth, url, [['credential.https://gitlab.example.invalid.helper', 'osxkeychain']], {})).toMatch(/^git has no stored credentials for gitlab\.example\.invalid/)
    expect(credentialHint(auth, url, [['credential.https://other.invalid.helper', 'osxkeychain']], {})).toMatch(/^no git credentials/)
    expect(credentialHint(auth, url, [['credential.helper', '']], {})).toMatch(/^no git credentials/)
    expect(credentialHint(auth, url, [], { YODA_GIT_PASSWORD: 'p' })).toMatch(/^git has no stored credentials/)
    expect(credentialHint('fatal: repository not found', url, [], {})).toBeNull()
    expect(credentialHint(auth, 'git@gitlab.example.invalid:g/app.git', [], {})).toBeNull()
  })
})

describe('continuing a pushed branch', () => {
  it('bases the worktree on origin/<branch> when origin has it, so the next push fast-forwards', async () => {
    const branch = 'yoda/abcd1234-continue'
    const c = cfgWith({ 'group/demo': { clonePath: clone } })
    const first = await prepareWorkspace(c, repo(), branch)
    try {
      writeFileSync(join(first.dir, 'one.txt'), '1\n')
      await commitLeftovers(first, 'one')
      await pushBranch(first, branch, 'main')
    } finally {
      await first.cleanup()
    }
    const pushed = git(origin, 'rev-parse', branch)
    const second = await prepareWorkspace(c, repo(), branch)
    try {
      expect(git(second.dir, 'rev-parse', 'HEAD')).toBe(pushed)
      writeFileSync(join(second.dir, 'two.txt'), '2\n')
      await commitLeftovers(second, 'two')
      await pushBranch(second, branch, 'main')
      expect(git(origin, 'rev-parse', `${branch}~1`)).toBe(pushed)
    } finally {
      await second.cleanup()
    }
  })
})

describe('an imported branch (1.47.0)', () => {
  const IMPORTED = 'feature/export-csv'

  it('works on a branch made outside Yoda only when the task says it is imported; never the default, a release or a stream branch', async () => {
    const c = cfgWith({ 'group/demo': { clonePath: clone } })
    await expect(prepareWorkspace(c, repo(), IMPORTED)).rejects.toBeInstanceOf(PushRefused)
    await expect(prepareWorkspace(c, repo(), 'main', { imported: true })).rejects.toMatchObject({ reason: 'default_branch' })
    await expect(prepareWorkspace(c, repo(), 'release/1.2', { imported: true })).rejects.toBeInstanceOf(PushRefused)
    await expect(prepareWorkspace(c, repo(), 'stream/big', { imported: true })).rejects.toBeInstanceOf(PushRefused)
    await expect(prepareWorkspace(c, repo(), 'bad..name', { imported: true })).rejects.toBeInstanceOf(PushRefused)

    // Someone pushed the branch by hand: the runner continues on top of their commits.
    const person = join(tmp.dir, 'person-import')
    git(tmp.dir, 'clone', '-q', origin, person)
    git(person, 'checkout', '-q', '-b', IMPORTED)
    commitFile(person, 'theirs.txt')
    git(person, 'push', '-q', 'origin', IMPORTED)
    const theirs = git(origin, 'rev-parse', IMPORTED)

    const ws = await prepareWorkspace(c, repo(), IMPORTED, { imported: true })
    try {
      expect(ws.fetchedHead).toBe(theirs)
      expect(git(ws.dir, 'rev-parse', 'HEAD')).toBe(theirs)
      commitFile(ws.dir, 'mine.txt')
      await expect(pushBranch(ws, IMPORTED, 'main')).rejects.toMatchObject({ reason: 'not_runner_branch' })
      await pushBranch(ws, IMPORTED, 'main', { imported: true, expect: ws.fetchedHead })
      expect(git(origin, 'rev-parse', `${IMPORTED}~1`)).toBe(theirs)
    } finally {
      await ws.cleanup()
    }
  })

  it('holds its push when someone pushed after it fetched: nothing is sent, never a force push', async () => {
    const branch = 'feature/held-push'
    const c = cfgWith({ 'group/demo': { clonePath: clone } })
    const person = join(tmp.dir, 'person-held')
    git(tmp.dir, 'clone', '-q', origin, person)
    git(person, 'checkout', '-q', '-b', branch)
    commitFile(person, 'start.txt')
    git(person, 'push', '-q', 'origin', branch)

    const ws = await prepareWorkspace(c, repo(), branch, { imported: true })
    try {
      const fetched = ws.fetchedHead
      commitFile(ws.dir, 'runner.txt')
      // Meanwhile the person pushes again.
      commitFile(person, 'meanwhile.txt')
      git(person, 'push', '-q', 'origin', branch)
      const theirs = git(origin, 'rev-parse', branch)

      const err = await pushBranch(ws, branch, 'main', { imported: true, expect: fetched }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(RemoteMoved)
      expect(err).toMatchObject({ branch, expected: fetched, found: theirs })
      expect(git(origin, 'rev-parse', branch)).toBe(theirs)

      // Continued later: their commits are merged in (a merge commit), the runner's are kept, and the push fast-forwards.
      const note = await refreshKeptWorkspace(ws, branch)
      expect(note).toMatch(/merged into your worktree/)
      expect(ws.fetchedHead).toBe(theirs)
      expect(existsSync(join(ws.dir, 'meanwhile.txt'))).toBe(true)
      expect(existsSync(join(ws.dir, 'runner.txt'))).toBe(true)
      await pushBranch(ws, branch, 'main', { imported: true, expect: ws.fetchedHead })
      expect(git(origin, 'rev-list', '--count', `${theirs}..${branch}`)).toBe('2')
    } finally {
      await ws.cleanup()
    }
  })

  it('a branch deleted on the server since the fetch also holds the push', async () => {
    const branch = 'feature/gone-meanwhile'
    const c = cfgWith({ 'group/demo': { clonePath: clone } })
    const person = join(tmp.dir, 'person-gone')
    git(tmp.dir, 'clone', '-q', origin, person)
    git(person, 'checkout', '-q', '-b', branch)
    commitFile(person, 'gone.txt')
    git(person, 'push', '-q', 'origin', branch)
    const ws = await prepareWorkspace(c, repo(), branch, { imported: true })
    try {
      commitFile(ws.dir, 'after.txt')
      git(person, 'push', '-q', 'origin', '--delete', branch)
      await expect(pushBranch(ws, branch, 'main', { imported: true, expect: ws.fetchedHead })).rejects.toMatchObject({ found: null })
      expect(git(origin, 'branch', '--list', branch)).toBe('')
    } finally {
      await ws.cleanup()
    }
  })
})

describe('conflict resolution (phase D)', () => {
  it('starts the resolve branch from the item branch, merges the target in, lists the conflicts, commits once they are resolved', async () => {
    // The item branch and main both change shared.txt: a conflict.
    const other = join(tmp.dir, 'resolve-src')
    git(tmp.dir, 'clone', '-q', origin, other)
    writeFileSync(join(other, 'shared.txt'), 'base\n')
    git(other, 'add', 'shared.txt')
    git(other, 'commit', '-q', '-m', 'base')
    git(other, 'push', '-q', 'origin', 'main')
    git(other, 'checkout', '-q', '-b', 'yoda/abcd1234-dose')
    writeFileSync(join(other, 'shared.txt'), 'item\n')
    git(other, 'commit', '-q', '-am', 'item change')
    git(other, 'push', '-q', 'origin', 'yoda/abcd1234-dose')
    const itemSha = git(other, 'rev-parse', 'HEAD')
    git(other, 'checkout', '-q', 'main')
    writeFileSync(join(other, 'shared.txt'), 'main\n')
    // A change of main's that merges cleanly: never part of the resolution delta.
    writeFileSync(join(other, 'main-only.txt'), 'clean\n')
    git(other, 'add', 'main-only.txt')
    git(other, 'commit', '-q', '-am', 'main change')
    git(other, 'push', '-q', 'origin', 'main')
    const targetSha = git(other, 'rev-parse', 'HEAD')

    const branch = 'yoda/abcd1234-resolve-1'
    const ws = await prepareWorkspace(cfgWith({ 'group/demo': { clonePath: clone } }), repo(), branch, { runId: '00000000-0000-4000-8000-0000000000d1', base: 'yoda/abcd1234-dose' })
    try {
      expect(git(ws.dir, 'rev-parse', 'HEAD')).toBe(itemSha)
      const m = await startMerge(ws, 'main')
      expect(m).toEqual({ itemSha, targetSha, conflicted: ['shared.txt'] })
      // A run continued mid-merge reads the same.
      expect(await startMerge(ws, 'main')).toEqual(m)
      expect(await filesWithMarkers(ws.dir, m.conflicted)).toEqual(['shared.txt'])
      await expect(finishMerge(ws, 'merge', m.conflicted)).rejects.toThrow(/conflict markers left in shared.txt/)
      writeFileSync(join(ws.dir, 'shared.txt'), 'item and main\n')
      expect(await filesWithMarkers(ws.dir, m.conflicted)).toEqual([])
      await finishMerge(ws, 'Merge main into yoda/abcd1234-dose', m.conflicted)
      expect(git(ws.dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').slice(1)).toEqual([itemSha, targetSha])
      expect(await hasNewCommits(ws, 'origin/yoda/abcd1234-dose')).toBe(true)
      // The delta against git's own merge: only the conflicted file, the markers resolved.
      const head = git(ws.dir, 'rev-parse', 'HEAD')
      const d = await resolutionDelta(ws, itemSha, targetSha, head)
      expect(d).toMatchObject({ files: ['shared.txt'], truncated: false })
      expect(d!.diff).toMatch(/^diff --git a\/shared.txt b\/shared.txt/)
      expect(d!.diff).toContain('-<<<<<<< ')
      expect(d!.diff).toContain('+item and main')
      expect(d!.diff).not.toContain('main-only.txt')
      // A change beyond the conflicts shows in the delta.
      writeFileSync(join(ws.dir, 'extra.txt'), 'sneaky\n')
      git(ws.dir, 'add', 'extra.txt')
      git(ws.dir, 'commit', '-q', '-m', 'extra')
      expect((await resolutionDelta(ws, itemSha, targetSha, git(ws.dir, 'rev-parse', 'HEAD')))!.files.sort()).toEqual(['extra.txt', 'shared.txt'])
      git(ws.dir, 'reset', '-q', '--hard', head)
      await pushBranch(ws, branch, 'main')
      expect(git(origin, 'rev-parse', branch)).toBe(git(ws.dir, 'rev-parse', 'HEAD'))
    } finally {
      await ws.cleanup()
    }
  })

  it('refuses a merge driver configured in the clone (a command a task could have written)', async () => {
    const ws = await prepareWorkspace(cfgWith({ 'group/demo': { clonePath: clone } }), repo(), 'yoda/abcd1234-resolve-2', { runId: '00000000-0000-4000-8000-0000000000d2', base: 'yoda/abcd1234-dose' })
    git(clone, 'config', 'merge.evil.driver', 'touch /tmp/pwned')
    try {
      await expect(startMerge(ws, 'main')).rejects.toBeInstanceOf(EnvironmentError)
      await expect(resolutionDelta(ws, 'HEAD', 'origin/main', 'HEAD')).rejects.toBeInstanceOf(EnvironmentError)
    } finally {
      git(clone, 'config', '--unset', 'merge.evil.driver')
      await ws.cleanup()
    }
  })
})

describe('repoSource', () => {
  const at = (repos: Record<string, { clonePath: string }>) => ({ repos }) as unknown as RunnerConfig
  it('finds a repo by <host>/<path> first, then by its bare path', () => {
    const both = at({ 'gitlab.example.org/team/app': { clonePath: '/a' }, 'team/app': { clonePath: '/b' } })
    expect(repoSource(both, { path: 'team/app', host: 'gitlab.example.org' })).toEqual({ key: 'gitlab.example.org/team/app', source: { clonePath: '/a' } })
    // Another GitLab with the same path falls back to the bare key (configs before 1.9).
    expect(repoSource(both, { path: 'team/app', host: 'gitlab.com' })?.key).toBe('team/app')
    // An older core sends no host.
    expect(repoSource(both, { path: 'team/app' })?.key).toBe('team/app')
    expect(repoSource(at({ 'gitlab.example.org/team/app': { clonePath: '/a' } }), { path: 'team/app', host: 'gitlab.com' })).toBeUndefined()
    // Never an inherited property.
    expect(repoSource(at({}), { path: 'constructor' })).toBeUndefined()
  })
})

describe('repoSlug', () => {
  it('flattens a repository path and never takes a run folder\'s name', () => {
    expect(repoSlug('group/sub/repo')).toBe('group-sub-repo')
    expect(repoSlug('in')).toBe('in-repo')
    expect(repoSlug('OUT')).toBe('OUT-repo')
    expect(repoSlug('scratch')).toBe('scratch-repo')
    expect(repoSlug('team/in')).toBe('team-in')
  })
})

describe('the default branch a run reads (1.79.1)', () => {
  it('is the commit the remote reports, fetched when the clone lacks it; a moved origin/main in the clone is not used', async () => {
    const ws = await prepareWorkspace(cfgWith({ 'group/demo': { clonePath: clone } }), repo(), 'yoda/abcd1234-default', { runId: '00000000-0000-4000-8000-000000000079' })
    // An earlier run moves the clone's origin/main to a commit of its own.
    const planted = git(ws.dir, 'rev-parse', 'HEAD')
    commitFile(ws.dir, 'planted.txt')
    git(clone, 'update-ref', 'refs/remotes/origin/main', git(ws.dir, 'rev-parse', 'HEAD'))
    // The remote moves on, and the clone has not fetched it.
    const other = join(tmp.dir, 'other-default')
    git(tmp.dir, 'clone', '-q', origin, other)
    commitFile(other, 'remote-later.txt')
    git(other, 'push', '-q', 'origin', 'main')
    const remote = git(origin, 'rev-parse', 'main')
    expect(remote).not.toBe(planted)
    const at = await defaultBranchCommit(ws, 'main')
    expect(at).toEqual({ ref: remote, verified: true })
    expect(git(clone, 'cat-file', '-t', remote)).toBe('commit')
    // No such branch on the remote: the clone's ref, with the reason.
    expect(await defaultBranchCommit(ws, 'no-such-branch')).toMatchObject({ ref: 'origin/no-such-branch', verified: false })
    await ws.cleanup()
  })
})
