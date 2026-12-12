import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agentChecksNote, bakeChecks, checkCommands, DEFAULT_VERIFY_IMAGE, imageFor, inferChecks, installCheckTool } from '../src/check-tool.js'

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

describe('yoda-check', () => {
  it('infers the checks from the build files; the dev profile wins', () => {
    expect(inferChecks(['mvnw', 'pom.xml'])).toEqual({ toolchain: 'jvm', commands: { install: 'sh ./mvnw -B -ntp -q dependency:go-offline', test: 'sh ./mvnw -B -ntp -o test' } })
    expect(inferChecks(['package.json', 'pnpm-lock.yaml']).commands.test).toBe('pnpm test')
    expect(inferChecks(['README.md'])).toEqual({ toolchain: null, commands: {} })
    expect(checkCommands({ test: 'make check' }, ['mvnw'])).toMatchObject({ commands: { test: 'make check' }, inferred: false })
    expect(checkCommands({ lint: 'npm run lint' }, ['package.json'])).toMatchObject({ commands: { install: 'npm install', test: 'npm test', lint: 'npm run lint' }, inferred: true })
    // A JDK image for a JVM build when the runner keeps the Node default; the owner's own image always wins.
    expect(imageFor(sandbox, 'jvm')).toBe('eclipse-temurin:21-jdk')
    expect(imageFor({ verifyImage: 'registry.example/jdk:17' }, 'jvm')).toBe('registry.example/jdk:17')
    expect(imageFor(sandbox, 'node')).toBe(DEFAULT_VERIFY_IMAGE)
  })

  it('in a container: the worktree and a run home mounted, network only for install, no capabilities', () => {
    const baked = bakeChecks({
      commands: { install: 'sh ./mvnw -q dependency:go-offline', test: 'sh ./mvnw -o test' },
      plan: { mode: 'container', engine: 'docker' },
      sandbox,
      image: 'eclipse-temurin:21-jdk',
      dir: '/work/run/wt',
      gitDirs: ['/work/clone/.git'],
      home: '/work/run/check-home',
      runKey: 'abc',
      env: { PATH: '/usr/bin', DOCKER_HOST: 'unix:///x.sock', ANTHROPIC_API_KEY: 'secret' },
    })
    const install = baked.find((b) => b.name === 'install')!
    const test = baked.find((b) => b.name === 'test')!
    expect(install.argv.slice(0, 2)).toEqual(['docker', 'run'])
    expect(install.argv.join(' ')).toContain('--network bridge')
    expect(test.argv.join(' ')).toContain('--network none')
    expect(test.argv.join(' ')).toContain('--cap-drop ALL')
    expect(test.argv).toEqual(expect.arrayContaining(['-v', '/work/run/check-home:/yoda-home', '-v', '/work/clone/.git:/work/clone/.git:ro', 'HOME=/yoda-home', 'eclipse-temurin:21-jdk']))
    expect(test.argv.at(-1)).toBe('sh ./mvnw -o test')
    // Only the engine's own variables reach the tool, never a secret.
    expect(test.env).toEqual({ PATH: '/usr/bin', DOCKER_HOST: 'unix:///x.sock' })
  })

  it('runs only the commands baked in, logs each, and the result note reads the log', async () => {
    const dir = temp()
    const log = join(dir, 'agent-checks.log')
    const baked = bakeChecks({ commands: { install: 'echo installing', test: 'echo testing; exit 3' }, plan: { mode: 'host' }, sandbox, image: 'x', dir, gitDirs: [], home: dir, runKey: 'k', env: { PATH: process.env.PATH } })
    const tool = (await installCheckTool(baked, { log, timeoutMs: 60_000, where: 'host' }))!
    expect(tool.names).toEqual(['install', 'test'])
    const bin = join(tool.bin, 'yoda-check')
    expect(execFileSync(bin, ['install'], { cwd: dir, encoding: 'utf8' })).toContain('yoda-check install: PASS')
    const failed = spawnSync(bin, ['test'], { cwd: dir, encoding: 'utf8' })
    expect(failed.status).toBe(3)
    expect(failed.stdout).toContain('testing')
    expect(failed.stdout).toContain('FAIL (exit 3)')
    // The agent chooses the check, never the command.
    expect(spawnSync(bin, ['test', '; rm -rf /'], { cwd: dir }).status).toBe(2)
    expect(spawnSync(bin, ['deploy'], { cwd: dir }).status).toBe(2)
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(2)
    const note = (await agentChecksNote(log))!
    expect(note).toContain('- install: ผ่าน / pass')
    expect(note).toContain('- test: ไม่ผ่าน / fail (exit 3)')
    await tool.cleanup()
    expect(existsSync(tool.bin)).toBe(false)
    expect(await agentChecksNote(join(dir, 'missing.log'))).toBeNull()
    expect(await installCheckTool([], { log, timeoutMs: 1, where: 'host' })).toBeNull()
  })
})
