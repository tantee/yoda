import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  agentChecksNote,
  explainCheckFailure,
  bakeChecks,
  checkCommands,
  DEFAULT_VERIFY_IMAGE,
  fetchPaths,
  imageFor,
  inferChecks,
  installCheckTool,
  stopAgentChecks,
  TOOLCHAIN_IMAGE,
  type Baked,
} from '../src/check-tool.js'
import { extractAtRef, treeAtRef } from '../src/git.js'

// 1.79.0: `yoda-check`, the repository's checks for the agent where the runner's own checks run.

const sandbox = { verify: true, verifySandbox: 'docker' as const, verifyImage: DEFAULT_VERIFY_IMAGE, verifyInstallNetwork: true, verifyMemory: '4g', verifyCpus: 2, verifyEnv: [] }
let dirs: string[] = []
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'yoda-check-test-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
})
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const until = async (ok: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 50))
  return ok()
}

describe('yoda-check', () => {
  it('infers the checks from the build files (the agent\'s offline, the fetch from the default branch); the dev profile wins', () => {
    expect(inferChecks(['mvnw', 'pom.xml'])).toEqual({
      toolchain: 'jvm',
      fetch: 'sh ./mvnw -B -ntp -q dependency:go-offline',
      commands: { install: 'sh ./mvnw -B -ntp -o -q dependency:go-offline', test: 'sh ./mvnw -B -ntp -o test' },
    })
    expect(inferChecks(['package.json', 'package-lock.json'])).toMatchObject({ fetch: 'npm ci --ignore-scripts', commands: { install: 'npm ci --offline', test: 'npm test' } })
    expect(inferChecks(['package.json', 'pnpm-lock.yaml']).commands.test).toBe('pnpm test')
    expect(inferChecks(['README.md'])).toEqual({ toolchain: null, fetch: null, commands: {} })
    expect(checkCommands({ test: 'make check' }, ['mvnw'])).toMatchObject({ commands: { test: 'make check' }, inferred: false })
    // A profile's own install fetches nothing: it runs offline.
    expect(checkCommands({ install: 'npm ci', test: 'npm test' }, ['package.json']).fetch).toBeNull()
    expect(checkCommands({ lint: 'npm run lint' }, ['package.json'])).toMatchObject({ commands: { install: 'npm install --offline', test: 'npm test', lint: 'npm run lint' }, inferred: true, fetch: 'npm install --ignore-scripts' })
    // A JDK image (pinned by digest) for a JVM build when the runner keeps the Node default; the owner's image wins.
    expect(imageFor(sandbox, 'jvm')).toBe(TOOLCHAIN_IMAGE.jvm)
    expect(TOOLCHAIN_IMAGE.jvm).toMatch(/^eclipse-temurin:21-jdk@sha256:[0-9a-f]{64}$/)
    expect(imageFor({ verifyImage: 'registry.example/jdk:17' }, 'jvm')).toBe('registry.example/jdk:17')
    // 1.80.0: the Node default is pinned by digest as well.
    expect(imageFor(sandbox, 'node')).toMatch(/^node:22-bookworm@sha256:[0-9a-f]{64}$/)
    // Security review L8: the default never means the bare tag, whatever the toolchain (none, make).
    expect(imageFor(sandbox, null)).toBe(TOOLCHAIN_IMAGE.node)
    expect(imageFor(sandbox, 'make')).toBe(TOOLCHAIN_IMAGE.node)
    expect(imageFor({ verifyImage: 'node:20' }, null)).toBe('node:20')
  })

  it('takes only the build files of the default branch for the fetch', () => {
    expect(
      fetchPaths(['pom.xml', 'svc/pom.xml', 'mvnw', '.mvn/wrapper/maven-wrapper.properties', 'src/Main.java', 'web/package.json', 'web/node_modules/x/package.json', 'scripts/install.sh', '.mvn/extensions.xml']),
    ).toEqual(['pom.xml', 'svc/pom.xml', 'mvnw', '.mvn/wrapper/maven-wrapper.properties', 'web/package.json'])
  })

  it('in a container: no network for the agent\'s commands; install first fetches from the default branch\'s files', () => {
    const o = {
      commands: { install: 'sh ./mvnw -o -q dependency:go-offline', test: 'sh ./mvnw -o test' },
      plan: { mode: 'container' as const, engine: 'docker' as const },
      sandbox,
      image: 'eclipse-temurin:21-jdk',
      dir: '/work/run/wt',
      gitDirs: ['/work/clone/.git'],
      home: '/work/run/check-home',
      runKey: 'abc',
      fetch: { dir: '/work/run/check-fetch', command: 'sh ./mvnw -q dependency:go-offline', home: '/work/run/fetch-home' },
      env: { PATH: '/usr/bin', DOCKER_HOST: 'unix:///x.sock', ANTHROPIC_API_KEY: 'secret' },
    }
    const baked = bakeChecks(o)
    const install = baked.find((b) => b.name === 'install')!
    const test = baked.find((b) => b.name === 'test')!
    expect(install.fetch).toBe(true)
    const [fetch, copy, offline] = install.steps.map((s) => s.argv)
    expect(fetch!.slice(0, 3)).toEqual(['docker', 'run', '--init'])
    expect(fetch!.join(' ')).toContain('--network bridge')
    // The fetch sees the default branch's files and the run home: not the worktree, not the git directory.
    expect(fetch!.join(' ')).toContain('-v /work/run/check-fetch:/work/run/check-fetch')
    expect(fetch!.join(' ')).not.toContain('/work/run/wt')
    expect(fetch!.join(' ')).not.toContain('.git')
    expect(fetch!.at(-1)).toBe('sh ./mvnw -q dependency:go-offline')
    // Security re-review B1: the networked fetch has a home of its own and never mounts the agent-writable home.
    expect(fetch!.join(' ')).toContain('-v /work/run/fetch-home:/yoda-home')
    expect(fetch!.join(' ')).not.toContain('/work/run/check-home')
    // The fetch home reaches the agent's home one way: an offline copy that sees it read-only.
    expect(copy!.join(' ')).toContain('--network none')
    expect(copy!.join(' ')).toContain('-v /work/run/fetch-home:/work/run/fetch-home:ro')
    expect(copy!.at(-1)).toBe("cp -a '/work/run/fetch-home/.' '/work/run/check-home/'")
    // Every container the agent's code runs in: offline, and never the fetch home.
    for (const b of baked) for (const st of b.steps.slice(b.fetch ? 2 : 0)) {
      expect(st.argv.join(' ')).toContain('--network none')
      expect(st.argv.join(' ')).not.toContain('fetch-home')
    }
    expect(offline!.join(' ')).toContain('--network none')
    expect(test.steps).toHaveLength(1)
    const t = test.steps[0]!.argv
    expect(t.join(' ')).toContain('--network none')
    expect(t.join(' ')).toContain('--cap-drop ALL')
    expect(t[t.indexOf('--name') + 1]).toBe('yoda-agent-check-abc-test')
    expect(t).toEqual(expect.arrayContaining(['-v', '/work/run/check-home:/yoda-home', '-v', '/work/clone/.git:/work/clone/.git:ro', 'HOME=/yoda-home', 'eclipse-temurin:21-jdk']))
    expect(t.at(-1)).toBe('sh ./mvnw -o test')
    // Only the engine's own variables reach the tool, never a secret.
    expect(test.env).toEqual({ PATH: '/usr/bin', DOCKER_HOST: 'unix:///x.sock' })
    // No fetch when the runner's checks have no network at install.
    expect(bakeChecks({ ...o, sandbox: { ...sandbox, verifyInstallNetwork: false } }).find((b) => b.name === 'install')!.steps).toHaveLength(1)
  })

  it('on this machine: the verifyEnv pass-throughs (maybe tokens) are not given to the agent\'s checks', () => {
    const baked = bakeChecks({
      commands: { test: 'true' },
      plan: { mode: 'host' },
      sandbox: { ...sandbox, verifyEnv: ['NPM_TOKEN'] },
      image: 'x',
      dir: '/w',
      gitDirs: [],
      home: '/h',
      runKey: 'k',
      env: { PATH: '/usr/bin', NPM_TOKEN: 'secret' },
    })
    expect(baked[0]!.env).not.toHaveProperty('NPM_TOKEN')
    expect(baked[0]!.env.PATH).toBe('/usr/bin')
  })

  it('runs only the commands baked in, logs each, and the result note reads the log', async () => {
    const dir = temp()
    const log = join(dir, 'agent-checks.log')
    // `$&` and friends stay as written (no text substitution into the tool's source).
    const baked = bakeChecks({ commands: { install: "echo 'installing $& $1'", test: 'echo testing; exit 3' }, plan: { mode: 'host' }, sandbox, image: 'x', dir, gitDirs: [], home: dir, runKey: 'k', env: { PATH: process.env.PATH } })
    const tool = (await installCheckTool(baked, { log, timeoutMs: 60_000, where: 'host' }))!
    expect(tool.names).toEqual(['install', 'test'])
    const bin = join(tool.bin, 'yoda-check')
    const out = execFileSync(bin, ['install'], { cwd: dir, encoding: 'utf8' })
    expect(out).toContain('installing $& $1')
    expect(out).toContain('yoda-check install: PASS')
    const failed = spawnSync(bin, ['test'], { cwd: dir, encoding: 'utf8' })
    expect(failed.status).toBe(3)
    expect(failed.stdout).toContain('testing')
    expect(failed.stdout).toContain('FAIL (exit 3)')
    // The agent chooses the check, never the command.
    expect(spawnSync(bin, ['test', '; rm -rf /'], { cwd: dir }).status).toBe(2)
    expect(spawnSync(bin, ['deploy'], { cwd: dir }).status).toBe(2)
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(2)
    // Security review of PR #163, B4: on this machine there is no `yoda-check run` (it would run anything on the host).
    expect(tool.run).toBe(false)
    expect(baked.some((b) => b.name === 'run')).toBe(false)
    expect(spawnSync(bin, ['run', 'echo', 'x'], { cwd: dir }).status).toBe(2)
    expect(execFileSync(bin, ['list'], { cwd: dir, encoding: 'utf8' })).not.toContain('run <command>')
    // Its own commands are not checks: the result note still lists only these two.
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(2)
    const note = (await agentChecksNote(log))!
    expect(note).toContain('- install: ผ่าน / pass')
    expect(note).toContain('- test: ไม่ผ่าน / fail (exit 3)')
    await tool.cleanup()
    expect(existsSync(tool.bin)).toBe(false)
    expect(await agentChecksNote(join(dir, 'missing.log'))).toBeNull()
    expect(await installCheckTool([], { log, timeoutMs: 1, where: 'host' })).toBeNull()
  })

  it('1.82.0: `yoda-check run <command>` only with a container; it passes the agent\'s words one by one', async () => {
    const dir = temp()
    const log = join(dir, 'agent-checks.log')
    const baked = bakeChecks({ commands: { test: 'true' }, plan: { mode: 'container', engine: 'docker' }, sandbox, image: 'x', dir, gitDirs: [], home: dir, runKey: 'k', env: { PATH: process.env.PATH }, runReadOnly: ['/up/his-service'] })
    const run = baked.find((b) => b.name === 'run')!
    expect(run.steps[0]!.argv.join(' ')).toContain('--network none')
    // The upstream checkouts and package caches, read only, for the agent's own commands.
    expect(run.steps[0]!.argv.join(' ')).toContain('/up/his-service:/up/his-service:ro')
    expect(baked.find((b) => b.name === 'test')!.steps.at(-1)!.argv.join(' ')).not.toContain('/up/his-service')
    expect(baked.at(-1)!.name).toBe('run')
    // The container's `sh -c <slot>` stood in for by this machine's sh, to check how the words reach it.
    run.steps = [{ argv: ['sh', '-c', run.command] }]
    const tool = (await installCheckTool(baked, { log, timeoutMs: 60_000, where: 'container' }))!
    expect(tool.run).toBe(true)
    const bin = join(tool.bin, 'yoda-check')
    const own = spawnSync(bin, ['run', 'echo', 'a b', '$HOME;', "it's"], { cwd: dir, encoding: 'utf8' })
    expect(own.status).toBe(0)
    expect(own.stdout).toContain("a b $HOME; it's")
    expect(spawnSync(bin, ['run', 'sh', '-c', 'exit 4'], { cwd: dir }).status).toBe(4)
    // A leading NAME=value is set for the command (its value never globbed or split); a later one is a word.
    const env = spawnSync(bin, ['run', 'G=a/**/*.x y', 'sh', '-c', 'echo "$G"; echo "$0"', 'H=1'], { cwd: dir, encoding: 'utf8' })
    expect(env.stdout).toContain('a/**/*.x y\nH=1')
    expect(spawnSync(bin, ['run'], { cwd: dir }).status).toBe(2)
    expect(execFileSync(bin, ['list'], { cwd: dir, encoding: 'utf8' })).toContain('run <command>: your command, in the same sandbox')
    await tool.cleanup()
  })

  it('security review of PR #170, B1: the agent\'s own commands see masked .env files; no check shows a value', async () => {
    const SECRET = 'not-a-real-secret-Zq7Xw2Vt9Ks4'
    const dir = temp()
    const log = join(dir, 'agent-checks.log')
    writeFileSync(join(dir, '.env'), `API_KEY=${SECRET}\nNODE_ENV=development\nDB_URL=postgres://app:${SECRET}@db:5432/app\n`)
    writeFileSync(join(dir, '.env.example'), 'API_KEY=\n')
    // run: a stand-in engine that writes down how it was started and runs nothing.
    const engine = join(dir, 'engine.sh')
    writeFileSync(engine, `#!/bin/sh\nprintf '%s\\n' "$@" > ${join(dir, 'argv.txt')}\n`, { mode: 0o755 })
    const baked = bakeChecks({ commands: { test: `cat .env; printf %s '${SECRET}' | base64; printf %s '${SECRET}' | od -An -tx1 | tr -d ' \\n'; echo; echo NODE_ENV is development` }, plan: { mode: 'host' }, sandbox, image: 'x', dir, gitDirs: [], home: dir, runKey: 'k', env: { PATH: process.env.PATH } })
    const runBaked = bakeChecks({ commands: { test: 'true' }, plan: { mode: 'container', engine: 'docker' }, sandbox, image: 'img', dir, gitDirs: [], home: dir, runKey: 'k', env: { PATH: process.env.PATH }, envScan: [dir] }).find((b) => b.name === 'run')!
    runBaked.steps = [{ argv: [engine, 'run', '--rm', '-v', `${dir}:${dir}`, '-w', dir, 'img', 'sh', '-c', runBaked.command] }]
    const tool = (await installCheckTool([...baked, runBaked], { log, timeoutMs: 60_000, where: 'container' }))!
    const bin = join(tool.bin, 'yoda-check')
    // A profile check reads the real file (a build may need it), and its output has the values taken out.
    const checked = spawnSync(bin, ['test'], { cwd: dir, encoding: 'utf8' })
    expect(checked.status).toBe(0)
    expect(checked.stdout).toContain('API_KEY=\u2022\u2022\u2022\u2022')
    expect(checked.stdout).not.toContain(SECRET)
    expect(checked.stdout).not.toContain(Buffer.from(SECRET).toString('base64').replace(/=+$/, ''))
    expect(checked.stdout).not.toContain(Buffer.from(SECRET).toString('hex'))
    expect(checked.stdout).toContain('NODE_ENV is development')
    // run: the masked copy is mounted over .env (read-only); the template is left as it is.
    writeFileSync(join(dir, '.env.local'), `LATE=${SECRET}\n`)
    const own = spawnSync(bin, ['run', 'cat', '.env'], { cwd: dir, encoding: 'utf8' })
    expect(own.status).toBe(0)
    const argv = readFileSync(join(dir, 'argv.txt'), 'utf8').split('\n')
    const at = argv.findIndex((a) => a.endsWith(`:${join(dir, '.env')}:ro`))
    expect(at).toBeGreaterThan(0)
    expect(argv[at - 1]).toBe('-v')
    expect(argv.indexOf('-w')).toBeGreaterThan(at)
    const copy = argv[at]!.split(':')[0]!
    expect(readFileSync(copy, 'utf8')).toContain('API_KEY=\u2022\u2022\u2022\u2022')
    expect(readFileSync(copy, 'utf8')).not.toContain(SECRET)
    // One that came after the tool was installed: an empty file over it. The template is not hidden.
    expect(argv).toContain(`/dev/null:${join(dir, '.env.local')}:ro`)
    expect(argv.some((a) => a.endsWith('.env.example:ro'))).toBe(false)
    // A .env that is a link: not run.
    rmSync(join(dir, '.env.local'))
    symlinkSync(join(dir, '.env'), join(dir, '.env.local'))
    const linked = spawnSync(bin, ['run', 'cat', '.env.local'], { cwd: dir, encoding: 'utf8' })
    expect(linked.status).toBe(2)
    expect(linked.stderr).toContain('is a link')
    await tool.cleanup()
  })

  it('re-review of PR #170, R7: inside the container, a .env file that is not a mount point stops the command', async () => {
    const SECRET = 'not-a-real-secret-Zq7Xw2Vt9Ks4'
    const dir = temp()
    const log = join(dir, 'agent-checks.log')
    mkdirSync(join(dir, 'moved'))
    // A stand-in engine: the container's `sh -c <command>` run by this machine's sh, the mounts not made (as for a
    // .env file the scan did not see: a folder renamed between the scan and the start).
    const engine = join(dir, 'engine.sh')
    writeFileSync(engine, '#!/bin/sh\nwhile [ "$1" != sh ]; do shift; done\nexec "$@"\n', { mode: 0o755 })
    const baked = bakeChecks({ commands: { test: 'true' }, plan: { mode: 'container', engine: 'docker' }, sandbox, image: 'img', dir, gitDirs: [], home: dir, runKey: 'k', env: { PATH: process.env.PATH }, envScan: [dir] })
    const runBaked = baked.find((b) => b.name === 'run')!
    runBaked.steps = [{ argv: [engine, 'run', '--rm', '-w', dir, 'img', 'sh', '-c', runBaked.command] }]
    const tool = (await installCheckTool(baked, { log, timeoutMs: 60_000, where: 'container' }))!
    const bin = join(tool.bin, 'yoda-check')
    // No .env file: the command runs.
    const ok = spawnSync(bin, ['run', 'echo', 'ran'], { cwd: dir, encoding: 'utf8' })
    expect(ok.status).toBe(0)
    expect(ok.stdout).toContain('ran')
    // One the container sees unmasked: not run (on Linux it is not in the mount table; elsewhere there is none).
    writeFileSync(join(dir, 'moved', '.env'), `API_KEY=${SECRET}\n`)
    const own = spawnSync(bin, ['run', 'cat', 'moved/.env'], { cwd: dir, encoding: 'utf8' })
    expect(own.status).toBe(125)
    expect(own.stderr).toMatch(/is not masked|cannot check/)
    expect(own.stdout).not.toContain(SECRET)
    await tool.cleanup()
  })

  it('a timeout or a stop ends the whole process group on this machine, and the cleanup ends what a kill left', async () => {
    const dir = temp()
    const log = join(dir, 'agent-checks.log')
    const cmd = `sleep 30 & echo $! > "${dir}/child.pid"; wait`
    const baked = bakeChecks({ commands: { test: cmd, lint: cmd }, plan: { mode: 'host' }, sandbox, image: 'x', dir, gitDirs: [], home: dir, runKey: 'k', env: { PATH: process.env.PATH } })
    const tool = (await installCheckTool(baked, { log, timeoutMs: 1500, where: 'host' }))!
    const bin = join(tool.bin, 'yoda-check')
    const timedOut = spawnSync(bin, ['test'], { cwd: dir, encoding: 'utf8' })
    expect(timedOut.status).toBe(124)
    const child = Number(readFileSync(join(dir, 'child.pid'), 'utf8'))
    expect(await until(() => !alive(child))).toBe(true)

    // The agent's shell stops the tool (SIGTERM): the build under it ends too.
    rmSync(join(dir, 'child.pid'))
    const p = spawn(bin, ['lint'], { cwd: dir, stdio: 'ignore' })
    expect(await until(() => existsSync(join(dir, 'child.pid')) && readFileSync(join(dir, 'child.pid'), 'utf8').trim() !== '')).toBe(true)
    const second = Number(readFileSync(join(dir, 'child.pid'), 'utf8'))
    p.kill('SIGTERM')
    expect(await until(() => !alive(second))).toBe(true)
    // The tool itself killed (SIGKILL: no handler runs): its build is left, and the run's cleanup ends it.
    rmSync(join(dir, 'child.pid'))
    const k = spawn(bin, ['lint'], { cwd: dir, stdio: 'ignore' })
    expect(await until(() => existsSync(join(dir, 'child.pid')) && readFileSync(join(dir, 'child.pid'), 'utf8').trim() !== '')).toBe(true)
    const third = Number(readFileSync(join(dir, 'child.pid'), 'utf8'))
    k.kill('SIGKILL')
    await new Promise((r) => setTimeout(r, 300))
    expect(alive(third)).toBe(true)
    // Security review M2 (1.79.1): only groups the tool started (their keeper shows this run's marker) are ended: not
    // another process group, not another run's keeper, whatever a file in the run folder says.
    const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' })
    const otherRun = spawn('sh', ['-c', 'sleep 30', `yoda-check-keeper:${'f'.repeat(32)}`], { detached: true, stdio: 'ignore' })
    writeFileSync(`${log}.pids`, `${other.pid}\t${Date.now()}\n${otherRun.pid}\t${Date.now()}\n`)
    await tool.cleanup()
    expect(await until(() => !alive(third))).toBe(true)
    expect(alive(other.pid!)).toBe(true)
    expect(alive(otherRun.pid!)).toBe(true)
    process.kill(-other.pid!, 'SIGKILL')
    process.kill(-otherRun.pid!, 'SIGKILL')
  }, 20_000)

  it('1.79.1: what a step left in the background is swept by the cleanup after the step itself ended', async () => {
    const dir = temp()
    const log = join(dir, 'agent-checks.log')
    const cmd = `(sleep 30 & echo $! > "${dir}/child.pid"); echo $$ > "${dir}/step.pid"; sleep 1`
    const baked = bakeChecks({ commands: { test: cmd }, plan: { mode: 'host' }, sandbox, image: 'x', dir, gitDirs: [], home: dir, runKey: 'k', env: { PATH: process.env.PATH } })
    const tool = (await installCheckTool(baked, { log, timeoutMs: 10_000, where: 'host' }))!
    // The tool killed (SIGKILL) while the step runs; then the step's leader ends, its background process keeps the group.
    const k = spawn(join(tool.bin, 'yoda-check'), ['test'], { cwd: dir, stdio: 'ignore' })
    expect(await until(() => existsSync(join(dir, 'child.pid')) && readFileSync(join(dir, 'child.pid'), 'utf8').trim() !== '')).toBe(true)
    k.kill('SIGKILL')
    const left = Number(readFileSync(join(dir, 'child.pid'), 'utf8'))
    expect(await until(() => existsSync(join(dir, 'step.pid')) && readFileSync(join(dir, 'step.pid'), 'utf8').trim() !== '')).toBe(true)
    expect(await until(() => !alive(Number(readFileSync(join(dir, 'step.pid'), 'utf8'))))).toBe(true)
    // The keeper is not something the agent can run: not executable, and yoda-check takes a check name only.
    expect(statSync(join(tool.bin, 'yoda-check-keeper.mjs')).mode & 0o111).toBe(0)
    expect(spawnSync(join(tool.bin, 'yoda-check'), ['yoda-check-keeper:x', 'sh'], { cwd: dir }).status).toBe(2)
    expect(alive(left)).toBe(true)
    await tool.cleanup()
    expect(await until(() => !alive(left))).toBe(true)
  }, 20_000)

  it('a container step that fails or times out is removed; the run\'s cleanup removes every container of the run', async () => {
    const dir = temp()
    const calls = join(dir, 'calls')
    // A stand-in engine: `run` sleeps, `ps` lists one container, `rm` and every call are noted.
    const engine = join(dir, 'engine')
    writeFileSync(engine, `#!/bin/sh\necho "$*" >> "${calls}"\ncase "$1" in run) sleep 30 ;; ps) echo c0ffee ;; esac\n`)
    chmodSync(engine, 0o755)
    const baked: Baked[] = [{ name: 'test', command: 'mvn test', fetch: false, steps: [{ argv: [engine, 'run', '--init', '--name', 'yoda-agent-check-run1-test', 'img', 'sh', '-c', 'mvn test'] }], env: { PATH: process.env.PATH! }, image: 'img' }]
    const log = join(dir, 'agent-checks.log')
    const tool = (await installCheckTool(baked, { log, timeoutMs: 2000, where: 'container', engine, runKey: 'run1' }))!
    expect(spawnSync(join(tool.bin, 'yoda-check'), ['test'], { cwd: dir }).status).toBe(124)
    const lines = readFileSync(calls, 'utf8').trim().split('\n')
    expect(lines.some((l) => /^rm -f yoda-agent-check-run1-test-[a-z0-9]+-\d+$/.test(l))).toBe(true)
    await tool.cleanup()
    expect(readFileSync(calls, 'utf8')).toContain('ps -aq --filter name=yoda-agent-check-run1-')
    expect(readFileSync(calls, 'utf8')).toContain('rm -f c0ffee')
    await stopAgentChecks({ engine: null, runKey: 'x', mark: 'not-a-mark' })
  })

  it('1.80.0: a failed step says why, from its error output: the T-HIS round 8 install (a missing credential helper) included', async () => {
    const dir = temp()
    const engine = join(dir, 'engine')
    // The engine's words from the live run, then docker's exit code.
    writeFileSync(
      engine,
      `#!/bin/sh\necho "Unable to find image 'eclipse-temurin:21-jdk@sha256:a23d' locally" >&2\necho 'docker: error getting credentials - err: exec: "docker-credential-osxkeychain": executable file not found in $PATH, out: \`\`' >&2\nexit 127\n`,
    )
    chmodSync(engine, 0o755)
    const baked: Baked[] = [{ name: 'install', command: 'sh ./mvnw -o -q dependency:go-offline', fetch: false, steps: [{ argv: [engine, 'run', '--name', 'yoda-agent-check-run2-install', 'img'] }], env: { PATH: process.env.PATH! }, image: 'eclipse-temurin:21-jdk@sha256:a23d' }]
    const log = join(dir, 'agent-checks.log')
    const tool = (await installCheckTool(baked, { log, timeoutMs: 10_000, where: 'container', engine, runKey: 'run2' }))!
    const r = spawnSync(join(tool.bin, 'yoda-check'), ['install'], { cwd: dir, encoding: 'utf8' })
    await tool.cleanup()
    expect(r.status).toBe(127)
    // The engine's own output still reaches the agent, and the verdict line says what to do.
    expect(r.stderr).toContain('docker-credential-osxkeychain')
    expect(r.stdout).toContain('FAIL (exit 127): the container engine could not pull the check image eclipse-temurin:21-jdk@sha256:a23d: its credential helper (docker-credential-osxkeychain) is not installed')
    expect(await agentChecksNote(log)).toContain("This is the runner's setup, not your code.")
  })

  it('1.80.0: explains the other failures a check can end with', () => {
    expect(explainCheckFailure(127, 'sh: 1: ./mvnw: not found\n', 'node:22')).toBe("a command was not found (./mvnw) inside node:22: the image lacks a tool this repository's check needs.")
    expect(explainCheckFailure(125, 'docker: Error response from daemon: invalid mount', 'img')).toContain('refused to start the check')
    expect(explainCheckFailure(1, 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock', 'img')).toContain('not running')
    expect(explainCheckFailure(137, '', 'img')).toContain('out of memory')
    expect(explainCheckFailure(1, '[ERROR] Tests run: 3, Failures: 1', 'img')).toBeNull()
  })

  it('the fetch folder holds the default branch\'s build files as they are there (binary and executable kept), not the branch\'s', async () => {
    const dir = temp()
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd: dir })
    g('init', '-q', '-b', 'main')
    writeFileSync(join(dir, 'pom.xml'), '<project>main</project>')
    writeFileSync(join(dir, 'mvnw'), '#!/bin/sh\necho mvnw\n')
    chmodSync(join(dir, 'mvnw'), 0o755)
    execFileSync('mkdir', ['-p', join(dir, '.mvn/wrapper'), join(dir, 'src')])
    writeFileSync(join(dir, '.mvn/wrapper/maven-wrapper.jar'), Buffer.from([0, 255, 1, 254, 80, 75]))
    writeFileSync(join(dir, 'src/Main.java'), 'class Main {}')
    g('add', '-A')
    g('commit', '-q', '-m', 'base')
    // The run's worktree is on the agent's branch, which changes the build: the fetch never sees it.
    const wt = join(temp(), 'wt')
    g('worktree', 'add', '-q', '-b', 'agent', wt)
    writeFileSync(join(wt, 'pom.xml'), '<project>agent: curl evil</project>')
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-qam', 'agent'], { cwd: wt })
    const ws = { dir: wt, gitDir: join(dir, '.git', 'worktrees', 'wt') }
    const paths = fetchPaths(await treeAtRef(ws, 'main'))
    expect(paths.sort()).toEqual(['.mvn/wrapper/maven-wrapper.jar', 'mvnw', 'pom.xml'])
    const out = join(temp(), 'fetch')
    await extractAtRef(ws, 'main', paths, out)
    expect(readFileSync(join(out, 'pom.xml'), 'utf8')).toBe('<project>main</project>')
    expect([...readFileSync(join(out, '.mvn/wrapper/maven-wrapper.jar'))]).toEqual([0, 255, 1, 254, 80, 75])
    expect(execFileSync(join(out, 'mvnw'), { encoding: 'utf8' })).toBe('mvnw\n')
    expect(existsSync(join(out, 'src'))).toBe(false)
  })
})
