import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import type { CoreClient } from '../src/core.js'
import { touchesUi } from '../src/devprofile.js'
import { fakeExecutor, type FakeRun } from '../src/executors/index.js'
import { buildPrompt } from '../src/prompt.js'
import { containerArgs, fillCommand, planChecks } from '../src/verify.js'
import { TESTS_FAILING, uploadEvidence, workTask } from '../src/work.js'
import { FakeCore } from './fake-core.js'
import { git, isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

// Large projects D11–D13: the dev profile, the runner's own checks with retries in the same session, evidence.

const TASK_ID = '00000000-0000-4000-8000-0000000000c1'

let tmp: ReturnType<typeof tempDir>
let origin: string
let clone: string
let fake: FakeCore
let core: CoreClient
let workRoot: string

beforeEach(async () => {
  tmp = tempDir()
  isolateGit(tmp.dir)
  ;({ origin, clone } = makeOrigin(tmp.dir))
  workRoot = join(tmp.dir, 'work')
  fake = new FakeCore()
  // These tests run the checks on this machine: the owner chose `verifySandbox: "none"` and an admin allows it.
  fake.code = { ...fake.code, checks: { allowUnsandboxed: true, previewHosts: [] } }
  core = await fake.connect()
})
afterEach(async () => {
  await core.close()
  tmp.remove()
})

const cfg = (extra: Record<string, unknown> = {}) =>
  RunnerConfig.parse({ coreUrl: 'https://core.example.invalid', token: TOKEN, executor: 'fake', pullCheckImage: false, workRoot, repos: { 'group/demo': { clonePath: clone } }, verify: true, verifySandbox: 'none', ...extra })
const submitted = () => fake.named('submit_result')[0]!.args as { tests: { status: string; profile: string; checks: { name: string; ok: boolean }[]; evidence: string[] }; text: string }

/** Puts a `.yoda/dev.yml` on origin's main (and fetches it into the clone). */
function devYml(text: string): void {
  const seed = join(tmp.dir, 'seed')
  mkdirSync(join(seed, '.yoda'), { recursive: true })
  writeFileSync(join(seed, '.yoda', 'dev.yml'), text)
  git(seed, 'add', '.yoda/dev.yml')
  git(seed, 'commit', '-q', '-m', 'dev profile')
  git(seed, 'push', '-q', 'origin', 'main')
  git(clone, 'fetch', '-q', 'origin')
}

const commit = (dir: string, file: string) => {
  writeFileSync(join(dir, file), 'x\n')
  git(dir, 'add', file)
  git(dir, 'commit', '-q', '-m', `add ${file}`)
}

describe('dev profile and checks (D11, D12)', () => {
  it('passing checks: tests passing, evidence attached, a normal MR with an Evidence section', async () => {
    devYml('test: test -f change.txt\nlint: "true"\n')
    let prompt = ''
    const run: FakeRun = (input) => {
      prompt = input.prompt
      commit(input.dir, 'change.txt')
      const ev = input.extraDirs?.find((d) => d.writable && d.path.endsWith('evidence'))
      expect(ev).toBeDefined()
      writeFileSync(join(ev!.path, 'ac1-form.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      return { ok: true, summary: 'Added change.txt.', needsHuman: false }
    }
    const res = await workTask({ cfg: cfg(), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })
    expect(res.status).toBe('submitted')
    expect(prompt).toContain('Definition of done')
    expect(prompt).toContain('`test -f change.txt`')
    const submit = fake.named('submit_result')[0]!.args as { tests: { status: string; profile: string; checks: { name: string; ok: boolean }[]; evidence: string[] }; text: string }
    expect(submit.tests).toMatchObject({ status: 'passing', profile: 'repo', retries: 0 })
    expect(submit.tests.checks.map((c) => [c.name, c.ok])).toEqual([['lint', true], ['test', true]])
    expect(submit.tests.evidence.sort()).toEqual(['ac1-form.png', 'runner-checks.txt'])
    expect(submit.text).not.toContain(TESTS_FAILING)
    const evidence = fake.named('attach_artifact').map((c) => c.args)
    expect(evidence.every((a) => a.evidence === true)).toBe(true)
    const mr = fake.named('open_merge_request')[0]!.args
    expect(mr.draft).toBeUndefined()
    expect(String(mr.description)).toContain('## Evidence')
  })

  it('failing checks go back to the agent in the same session; still failing: a draft MR and tests failing', async () => {
    devYml('test: test -f fixed.txt\n')
    const seen: { resume: boolean; prompt: string }[] = []
    const run: FakeRun = (input) => {
      seen.push({ resume: !!input.session?.resume, prompt: input.prompt })
      if (!input.session?.resume) commit(input.dir, 'change.txt')
      return { ok: true, summary: 'Tried.', needsHuman: false }
    }
    const res = await workTask({ cfg: cfg(), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })
    expect(res.status).toBe('submitted')
    expect(seen.map((s) => s.resume)).toEqual([false, true, true])
    expect(seen[1]!.prompt).toContain('attempt 1 of 2')
    expect(seen[1]!.prompt).toContain('FAIL  test: test -f fixed.txt')
    const submit = fake.named('submit_result')[0]!.args as { tests: { status: string; retries: number }; text: string }
    expect(submit.tests).toMatchObject({ status: 'failing', retries: 2 })
    expect(submit.text).toContain(TESTS_FAILING)
    expect(fake.named('open_merge_request')[0]!.args.draft).toBe(true)
  })

  it('a protection failure while fixing failed checks releases the run without pushing earlier work', async () => {
    devYml('test: "false"\n')
    const protectionFailure = 'Could not verify .env protection. Check read permissions.'
    const run: FakeRun = (input) => {
      if (input.session?.resume) return { ok: false, summary: 'private scan details', needsHuman: false, protectionFailure }
      commit(input.dir, 'change.txt')
      return { ok: true, summary: 'Tried.', needsHuman: false }
    }
    const res = await workTask({ cfg: cfg(), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })
    expect(res).toMatchObject({ status: 'failed', error: protectionFailure })
    expect(fake.named('release_task').map((c) => c.args)).toEqual([{ runId: res.runId, failed: true, reason: protectionFailure }])
    expect(fake.named('check_push')).toHaveLength(0)
    expect(fake.named('submit_result')).toHaveLength(0)
  })

  it('a fix in the resumed session passes', async () => {
    devYml('test: test -f fixed.txt\n')
    const run: FakeRun = (input) => {
      commit(input.dir, input.session?.resume ? 'fixed.txt' : 'change.txt')
      return { ok: true, summary: 'Done.', needsHuman: false }
    }
    await workTask({ cfg: cfg(), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })
    expect((fake.named('submit_result')[0]!.args as { tests: unknown }).tests).toMatchObject({ status: 'passing', retries: 1 })
    expect(git(origin, 'show', `${fake.code.branch}:fixed.txt`)).toBe('x')
  })

  it('reads the profile from the default branch, not the agent\'s copy in the worktree', async () => {
    devYml('test: "false"\n')
    const run: FakeRun = (input) => {
      writeFileSync(join(input.dir, '.yoda', 'dev.yml'), 'test: "true"\n')
      git(input.dir, 'commit', '-qam', 'loosen the checks')
      return { ok: true, summary: 'x', needsHuman: false }
    }
    await workTask({ cfg: cfg({ verifyRetries: 0 }), core, executor: fakeExecutor(run) }, { taskId: TASK_ID })
    expect((fake.named('submit_result')[0]!.args as { tests: unknown }).tests).toMatchObject({ status: 'failing', profile: 'repo' })
  })

  it('falls back to the project setting; without any profile the checks are not run', async () => {
    fake.code = { ...fake.code, repos: [{ ...fake.code.repos[0]!, devProfile: { test: 'true' } }] }
    await workTask({ cfg: cfg(), core, executor: fakeExecutor((i) => (commit(i.dir, 'a.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_ID })
    expect((fake.named('submit_result')[0]!.args as { tests: unknown }).tests).toMatchObject({ status: 'passing', profile: 'settings' })
  })

  it('verify is off by default: nothing runs, the evidence says why', async () => {
    devYml('test: touch ran.txt\n')
    const res = await workTask(
      { cfg: RunnerConfig.parse({ coreUrl: 'https://core.example.invalid', token: TOKEN, executor: 'fake', pullCheckImage: false, workRoot, repos: { 'group/demo': { clonePath: clone } } }), core, executor: fakeExecutor((i) => (commit(i.dir, 'a.txt'), { ok: true, summary: 'x', needsHuman: false })) },
      { taskId: TASK_ID },
    )
    expect(res.status).toBe('submitted')
    expect(submitted().tests).toMatchObject({ status: 'not_run', checks: [] })
    const log = fake.named('attach_artifact').find((c) => c.args.fileName === 'runner-checks.txt')!
    expect(Buffer.from(String(log.args.contentBase64), 'base64').toString()).toContain('verify is off')
  })

  it('without a sandbox, checks run only when an admin allows it', async () => {
    devYml('test: "true"\n')
    fake.code = { ...fake.code, checks: { allowUnsandboxed: false, previewHosts: [] } }
    let prompt = ''
    await workTask({ cfg: cfg(), core, executor: fakeExecutor((i) => ((prompt = i.prompt), commit(i.dir, 'a.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_ID })
    expect(submitted().tests).toMatchObject({ status: 'not_run', profile: 'repo', checks: [] })
    expect(prompt).not.toContain('The runner runs the same checks itself')
    const log = fake.named('attach_artifact').find((c) => c.args.fileName === 'runner-checks.txt')!
    expect(Buffer.from(String(log.args.contentBase64), 'base64').toString()).toContain('an admin has not allowed checks without a sandbox')
  })

  it('in a container: a fake docker sees no network for tests, only the worktree and git dirs mounted, and no host home', async () => {
    devYml('install: "true"\ntest: test -f change.txt\n')
    const bin = join(tmp.dir, 'bin')
    mkdirSync(bin)
    const logFile = join(tmp.dir, 'docker.log')
    writeFileSync(
      join(bin, 'docker'),
      [
        '#!/bin/sh',
        'printf "%s\\n" "$*" >> "$FAKE_DOCKER_LOG"',
        'case "$1" in',
        '  version) echo 27.0; exit 0 ;;',
        '  rm) exit 0 ;;',
        'esac',
        'dir=""; prev=""; for a in "$@"; do [ "$prev" = "-w" ] && dir="$a"; prev="$a"; last="$a"; done',
        'cd "$dir" && exec sh -c "$last"',
      ].join('\n'),
    )
    chmodSync(join(bin, 'docker'), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    process.env.FAKE_DOCKER_LOG = logFile
    try {
      await workTask({ cfg: cfg({ verifySandbox: 'docker' }), core, executor: fakeExecutor((i) => (commit(i.dir, 'change.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_ID })
    } finally {
      process.env.PATH = path
      delete process.env.FAKE_DOCKER_LOG
    }
    expect(submitted().tests).toMatchObject({ status: 'passing' })
    const runs = readFileSync(logFile, 'utf8').split('\n').filter((l) => l.startsWith('run '))
    expect(runs).toHaveLength(2)
    expect(runs[0]).toContain('--network bridge')
    expect(runs[1]).toContain('--network none')
    for (const r of runs) {
      expect(r).toContain('--cap-drop ALL')
      expect(r).toContain('-e HOME=/tmp/home')
      expect(r).not.toContain(`${process.env.HOME}:`)
      expect(r).toContain(':ro')
    }
  })

  it('an unavailable container engine skips the checks (never falls back to this machine)', async () => {
    devYml('test: touch ran.txt\n')
    const bin = join(tmp.dir, 'bin2')
    mkdirSync(bin)
    writeFileSync(join(bin, 'podman'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(bin, 'podman'), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    let dir = ''
    try {
      await workTask({ cfg: cfg({ verifySandbox: 'podman' }), core, executor: fakeExecutor((i) => ((dir = i.dir), commit(i.dir, 'a.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_ID })
    } finally {
      process.env.PATH = path
    }
    expect(submitted().tests).toMatchObject({ status: 'not_run' })
    expect(existsSync(join(dir, 'ran.txt'))).toBe(false)
  })

  it('a dev profile url that is not local is dropped from the prompt', async () => {
    devYml('test: "true"\nstart: pnpm dev\nurl: https://his.hospital.example/app\nui: ["**"]\n')
    let prompt = ''
    await workTask({ cfg: cfg(), core, executor: fakeExecutor((i) => ((prompt = i.prompt), commit(i.dir, 'a.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_ID })
    expect(prompt).not.toContain('his.hospital.example')
    expect(prompt).toContain('`pnpm dev`')
  })

  it('no profile: not run, and verify off: not run either', async () => {
    let prompt = ''
    await workTask({ cfg: cfg(), core, executor: fakeExecutor((i) => ((prompt = i.prompt), commit(i.dir, 'a.txt'), { ok: true, summary: 'x', needsHuman: false })) }, { taskId: TASK_ID })
    expect((fake.named('submit_result')[0]!.args as { tests: unknown }).tests).toMatchObject({ status: 'not_run', profile: 'none' })
    expect(prompt).toMatch(/find it in the repository/)
    expect(existsSync(join(workRoot))).toBe(true)
  })
})

describe('helpers', () => {
  it('touchesUi matches globs and plain folders', () => {
    expect(touchesUi({ ui: ['apps/portal/**'] }, ['apps/portal/app/pages/x.vue'])).toBe(true)
    expect(touchesUi({ ui: ['src/ui'] }, ['src/ui/button.tsx'])).toBe(true)
    expect(touchesUi({ ui: ['*.vue'] }, ['a/b.vue'])).toBe(false)
    expect(touchesUi({ ui: ['**/*.vue'] }, ['a/b.vue'])).toBe(true)
    expect(touchesUi(null, ['a'])).toBe(false)
  })

  it('containerArgs: no network unless asked, only the listed mounts, env by name, limits, the uid', () => {
    const a = containerArgs({ name: 'c', image: 'node:22', dir: '/w/run', readOnly: ['/w/clone/.git', '/w/run'], network: false, memory: '2g', cpus: 1, pass: ['NPM_CONFIG_REGISTRY'], command: 'pnpm test', uid: 501, gid: 20 })
    expect(a.join(' ')).toBe(
      'run --rm --name c --network none --cap-drop ALL --security-opt no-new-privileges --pids-limit 1024 --memory 2g --cpus 1 --tmpfs /tmp:rw,exec,size=4g --user 501:20 -e CI=true -e HOME=/tmp/home -e NPM_CONFIG_REGISTRY -v /w/run:/w/run -v /w/clone/.git:/w/clone/.git:ro -w /w/run node:22 sh -c pnpm test',
    )
    expect(containerArgs({ name: 'c', image: 'i', dir: '/d', readOnly: [], network: true, memory: '1g', cpus: 2, pass: [], command: 'x', uid: 0 })).not.toContain('--user')
    // 1.99.3: root named (rootless Docker, a root runner), so an image whose USER is not root still writes as the runner.
    expect(containerArgs({ name: 'c', image: 'i', dir: '/d', readOnly: [], network: true, memory: '1g', cpus: 2, pass: [], command: 'x', asRoot: true }).join(' ')).toContain('--user 0:0')
  })

  it('planChecks: off by default, none needs the admin, a container needs its engine', async () => {
    const base = RunnerConfig.parse({ coreUrl: 'https://core.example.invalid', token: TOKEN, executor: 'fake', pullCheckImage: false, workRoot })
    expect(base.verify).toBe(false)
    expect(await planChecks(base, true)).toMatchObject({ mode: 'off' })
    expect(await planChecks({ ...base, verify: true, verifySandbox: 'none' }, false)).toMatchObject({ mode: 'off' })
    expect(await planChecks({ ...base, verify: true, verifySandbox: 'none' }, true)).toEqual({ mode: 'host' })
    expect(await planChecks({ ...base, verify: true, verifySandbox: 'podman' }, true, { PATH: '/nonexistent' })).toMatchObject({ mode: 'off', why: expect.stringContaining('podman is not available') })
  })

  it('uploadEvidence redacts text and logs', async () => {
    const dir = join(tmp.dir, 'ev')
    mkdirSync(dir)
    writeFileSync(join(dir, 'server.log'), 'GET /api?token=abc123 HTTP/1.1\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij\n')
    const sent: { contentBase64?: string }[] = []
    await uploadEvidence({ attachArtifact: async (a: { contentBase64?: string }) => (sent.push(a), { attachmentId: 'x' }) } as never, 'r1', dir, () => {})
    const text = Buffer.from(sent[0]!.contentBase64!, 'base64').toString()
    expect(text).not.toContain('abc123')
    expect(text).not.toContain('eyJzdWIiOiIxIn0')
  })

  it('fillCommand quotes changed files and fills the port', () => {
    expect(fillCommand("vitest related {files} --port {port}", ["a b.ts", "it's.ts"], 5000)).toBe("vitest related 'a b.ts' 'it'\\''s.ts' --port 5000")
  })

  it('buildPrompt without a dev block is unchanged; with one it has the loop and evidence rules', () => {
    const pack = { text: '# Task', code: { branch: 'yoda/abcd1234-x', repos: [] } }
    expect(buildPrompt(pack, 'r1')).not.toContain('Definition of done')
    const p = buildPrompt(pack, 'r1', undefined, { profile: { test: 'pnpm test', ui: ['apps/portal/**'], start: 'pnpm dev', url: 'http://localhost:3000' }, source: 'repo', evidencePrefix: '../evidence/', verified: true })
    expect(p).toContain('../evidence/')
    expect(p).toContain('never a production address')
    expect(p).toContain('`pnpm dev` at http://localhost:3000')
    expect(p).toContain('The runner runs the same checks itself')
  })
})
