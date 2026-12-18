import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCommand } from '../src/commands.js'
import type { RawFile } from '../src/config.js'
import type { ProcessResult } from '../src/executors/process.js'
import { runSetup } from '../src/setup.js'
import { defaultsPrompter } from '../src/prompt-io.js'
import { applyDetection, detectTools, toolTable, type DetectDeps, type DetectRun, type ToolStatus } from '../src/tool-detect.js'
import { tempDir, TOKEN } from './helpers.js'

// Tool detection (1.99.0): every engine, image and PATH here is a fake; nothing is pulled, run or sent anywhere.

const res = (o: Partial<ProcessResult> = {}): ProcessResult => ({ code: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false, spawnError: null, ...o })
const missing = res({ code: null, spawnError: 'ENOENT' })

let tmp: ReturnType<typeof tempDir>
let bin: string
beforeEach(() => {
  tmp = tempDir('yoda-tool-detect-')
  bin = join(tmp.dir, 'bin')
  mkdirSync(bin)
})
afterEach(() => tmp.remove())

/** Executables on the fake PATH (their content never runs: `run` is a fake). */
function onPath(...cmds: string[]) {
  for (const c of cmds) {
    writeFileSync(join(bin, c), '#!/bin/sh\n')
    chmodSync(join(bin, c), 0o755)
  }
}

type Engine = {
  docker?: 'none' | 'down' | 'rootful' | 'rootless'
  podman?: 'none' | 'rootful' | 'rootless'
  /** What the probe container does. */
  probe?: 'ok' | 'cgroup' | 'nochromium' | 'nothing'
}

/** A fake world: `--version` of what is on PATH, the engines' `info`, and the probe container. */
function fakeRun(e: Engine, calls: { cmd: string; args: string[] }[] = []): DetectRun {
  return async (cmd, args, opts) => {
    calls.push({ cmd, args })
    if (args[0] === '--version') return res({ stdout: `${cmd} 1.0\n` })
    if (cmd === 'docker' || cmd === 'podman') {
      const state = cmd === 'docker' ? (e.docker ?? 'none') : (e.podman ?? 'none')
      if (state === 'none') return missing
      if (args[0] === 'info') {
        if (state === 'down') return res({ code: 1, stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' })
        if (cmd === 'docker') return res({ stdout: state === 'rootless' ? '["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]\n' : '["name=seccomp,profile=builtin"]\n' })
        return res({ stdout: state === 'rootless' ? 'true\n' : 'false\n' })
      }
      if (args[0] === 'run') {
        const probe = e.probe ?? 'ok'
        if (probe === 'cgroup') return res({ code: 126, stderr: 'Error: OCI runtime error: crun: the requested cgroup controller `cpu` is not available' })
        if (probe === 'nochromium') return res({ code: 3, stdout: 'YODA_PROBE the image has no Playwright Chromium (/ms-playwright)\n' })
        if (probe === 'ok') writeFileSync(join(opts.cwd, 'probe.html'), '<html><body><p>yoda-probe-ok</p></body></html>')
        return res({ stdout: 'YODA_PROBE_ARCH aarch64\n' })
      }
    }
    return missing
  }
}

const deps = (e: Engine, calls?: { cmd: string; args: string[] }[]): DetectDeps => ({
  env: { PATH: bin },
  platform: 'linux',
  run: fakeRun(e, calls),
  ensureImage: async () => ({ ok: true, env: {}, pulled: false, cleanup: async () => undefined }),
  uid: process.getuid?.(),
  gid: process.getgid?.(),
})
const file = (extra: Record<string, unknown> = {}): RawFile => ({ version: 2, instances: [], ...extra })
const byTag = (r: ToolStatus[]) => Object.fromEntries(r.map((x) => [x.tag, x]))

describe('detectTools', () => {
  it('finds python3, node and office commands on the PATH with the rules to allow', async () => {
    onPath('python3', 'node', 'pandoc')
    const r = byTag(await detectTools(file(), deps({})))
    expect(r.python).toMatchObject({ detected: true, rules: ['Bash(python3:*)'] })
    expect(r.node).toMatchObject({ detected: true, rules: ['Bash(node:*)'] })
    expect(r.office).toMatchObject({ detected: true, rules: ['Bash(pandoc:*)'] })
    expect(r.browser).toMatchObject({ detected: false })
    expect(r.browser!.detail).toContain('docker is not installed')
    expect(r.browser!.detail).toContain('podman is not installed')
  })

  it('says what is missing', async () => {
    const r = byTag(await detectTools(file(), deps({ docker: 'down' })))
    expect(r.python).toMatchObject({ detected: false, detail: 'python3 is not on the PATH' })
    expect(r.office!.detail).toContain('neither LibreOffice (soffice) nor pandoc')
    expect(r.browser!.detail).toContain('docker is installed but its engine does not answer')
  })

  it('browser: runs the mockup image headless for real (the engine, the image, a rendered file the user owns), rootful Docker with --user', async () => {
    const calls: { cmd: string; args: string[] }[] = []
    const r = byTag(await detectTools(file(), deps({ docker: 'rootful' }, calls)))
    expect(r.browser).toMatchObject({ detected: true, engine: 'docker', rules: [] })
    expect(r.browser!.detail).toContain('on aarch64')
    const run = calls.find((c) => c.args[0] === 'run')!
    expect(run.cmd).toBe('docker')
    // The renderer's own sandbox: no network, no capabilities, the limits, only the probe folder mounted.
    expect(run.args).toEqual(expect.arrayContaining(['--network', 'none', '--cap-drop', 'ALL', '--memory', '4g', 'mcr.microsoft.com/playwright:v1.49.1-noble']))
    if (process.getuid) expect(run.args).toContain('--user')
    expect(run.args.join(' ')).not.toContain('--userns')
  })

  it('browser: rootless Docker runs without --user; rootless Podman with --userns=keep-id; Podman when Docker is missing', async () => {
    const dCalls: { cmd: string; args: string[] }[] = []
    expect(byTag(await detectTools(file(), deps({ docker: 'rootless' }, dCalls))).browser).toMatchObject({ detected: true, engine: 'docker' })
    expect(dCalls.find((c) => c.args[0] === 'run')!.args).not.toContain('--user')
    const pCalls: { cmd: string; args: string[] }[] = []
    const b = byTag(await detectTools(file(), deps({ podman: 'rootless' }, pCalls))).browser!
    expect(b).toMatchObject({ detected: true, engine: 'podman' })
    expect(b.detail).toContain('podman (rootless)')
    const run = pCalls.find((c) => c.args[0] === 'run')!
    expect(run.cmd).toBe('podman')
    expect(run.args).toContain('--userns=keep-id')
    // Local Linux Podman has no server part: the engine is asked with `info`, never `version --format {{.Server…}}`.
    expect(pCalls.filter((c) => c.cmd === 'podman').map((c) => c.args[0])).toEqual(['info', 'run'])
  })

  it('browser: a binary is not enough (cgroup limits a rootless engine cannot set, an image without Chromium, no file)', async () => {
    const cg = byTag(await detectTools(file(), deps({ podman: 'rootless', probe: 'cgroup' }))).browser!
    expect(cg.detected).toBe(false)
    expect(cg.detail).toContain('cgroup controllers delegated')
    expect(byTag(await detectTools(file(), deps({ docker: 'rootful', probe: 'nochromium' }))).browser!.detail).toContain('no Playwright Chromium')
    expect(byTag(await detectTools(file(), deps({ docker: 'rootful', probe: 'nothing' }))).browser!.detail).toContain('rendered nothing')
    const pull = await detectTools(file(), { ...deps({ docker: 'rootful' }), ensureImage: async () => ({ ok: false, why: 'docker could not pull x: the registry could not be reached (network)' }) })
    expect(byTag(pull).browser).toMatchObject({ detected: false, detail: 'docker could not pull x: the registry could not be reached (network)' })
  })

  it('browser: only the engine the file names, and none with verifySandbox "none"', async () => {
    expect(byTag(await detectTools(file({ verifySandbox: 'docker' }), deps({ podman: 'rootful' }))).browser!.detected).toBe(false)
    expect(byTag(await detectTools(file({ verifySandbox: 'none' }), deps({ docker: 'rootful' }))).browser!.detail).toContain('verifySandbox is "none"')
  })

  it('skips opted-out tags (nothing probed) and probes only what is asked', async () => {
    const calls: { cmd: string; args: string[] }[] = []
    const r = byTag(await detectTools(file(), deps({ docker: 'rootful' }, calls), { skip: ['browser'] }))
    expect(r.browser).toMatchObject({ detected: null, detail: 'opted out' })
    expect(calls.some((c) => c.cmd === 'docker')).toBe(false)
    expect((await detectTools(file(), deps({}), { only: ['python'] })).map((x) => x.tag)).toEqual(['python'])
  })
})

const found = (o: Partial<Record<'browser' | 'office' | 'python' | 'node', boolean>>, extra: Partial<ToolStatus> = {}): ToolStatus[] =>
  (['browser', 'office', 'python', 'node'] as const)
    .filter((t) => t in o)
    .map((tag) => ({
      tag,
      detected: o[tag]!,
      detail: o[tag] ? 'ok' : 'missing',
      rules: o[tag] ? ({ browser: [], office: ['Bash(soffice:*)'], python: ['Bash(python3:*)'], node: ['Bash(node:*)'] } as const)[tag].slice() : [],
      ...extra,
    }))

describe('applyDetection', () => {
  it('opts in to what works and remembers what it added', () => {
    const f = file()
    const c = applyDetection(f, found({ browser: true, python: true, office: false }))
    expect(f.agentTools).toEqual({ browser: [], python: ['Bash(python3:*)'] })
    expect(f.agentToolsAuto).toEqual(['browser', 'python'])
    expect(c.map((x) => `${x.tag}:${x.action}`)).toEqual(['browser:added', 'office:none', 'python:added'])
  })

  it('never removes or rewrites a tag set by hand, even when detection finds it missing or opted out', () => {
    const f = file({ agentTools: { browser: [], python: ['Bash(python3.12:*)'], 'db-readonly': ['Bash(psql:*)'] } })
    const c = applyDetection(f, found({ browser: false, python: true }), { off: ['browser'] })
    expect(f.agentTools).toEqual({ browser: [], python: ['Bash(python3.12:*)'], 'db-readonly': ['Bash(psql:*)'] })
    expect(f.agentToolsAuto).toBeUndefined()
    expect(c.map((x) => x.action)).toEqual(['manual', 'manual'])
  })

  it('takes away a tag it added itself when the machine no longer can, or the owner opted out', () => {
    const f = file({ agentTools: { browser: [], node: ['Bash(node:*)'] }, agentToolsAuto: ['browser', 'node'] })
    const c = applyDetection(f, found({ browser: false, node: true }), { off: ['node'] })
    expect(f.agentTools).toEqual({})
    expect(f.agentToolsAuto).toBeUndefined()
    expect(f.agentToolsOff).toEqual(['node'])
    expect(c.map((x) => `${x.tag}:${x.action}`)).toEqual(['browser:removed', 'node:removed'])
  })

  it('an added tag whose commands someone edited counts as set by hand', () => {
    const f = file({ agentTools: { office: ['Bash(soffice:*)', 'Bash(unoconv:*)'] }, agentToolsAuto: ['office'] })
    applyDetection(f, found({ office: false }))
    expect(f.agentTools).toEqual({ office: ['Bash(soffice:*)', 'Bash(unoconv:*)'] })
    expect(f.agentToolsAuto).toBeUndefined()
  })

  it('updates the commands of a tag it added; an opted-out tag stays out', () => {
    const f = file({ agentTools: { office: ['Bash(pandoc:*)'] }, agentToolsAuto: ['office'], agentToolsOff: ['python'] })
    const c = applyDetection(f, found({ office: true, python: true }))
    expect(f.agentTools).toEqual({ office: ['Bash(soffice:*)'] })
    expect(c.map((x) => `${x.tag}:${x.action}`)).toEqual(['office:updated', 'python:off'])
  })

  it('picks podman for the renderer when the file names no engine and only podman worked', () => {
    const f = file()
    applyDetection(f, found({ browser: true }, { engine: 'podman' }))
    expect(f.verifySandbox).toBe('podman')
    const g = file({ verifySandbox: 'docker' })
    applyDetection(g, found({ browser: true }, { engine: 'podman' }))
    expect(g.verifySandbox).toBe('docker')
  })

  it('the table shows enabled (auto, by hand, off) against detected', () => {
    const f = file({ agentTools: { browser: [], python: ['Bash(python3:*)'] }, agentToolsAuto: ['python'], agentToolsOff: ['node'] })
    const t = toolTable(f, [...found({ browser: false, python: true, office: false }), { tag: 'node', detected: null, detail: 'opted out', rules: [] }]).join('\n')
    expect(t).toMatch(/browser\s+yes \(by hand\)\s+no/)
    expect(t).toMatch(/python\s+yes \(auto\)\s+yes/)
    expect(t).toMatch(/node\s+no \(off\)\s+-/)
    expect(t).toMatch(/db-readonly\s+no\s+n\/a\s+set by hand/)
  })
})

describe('yoda-runner tools', () => {
  let cfgPath: string
  let out: string
  let err: string
  beforeEach(() => {
    cfgPath = join(tmp.dir, 'config.json')
    writeFileSync(cfgPath, JSON.stringify({ version: 2, agentTools: { 'db-readonly': ['Bash(psql:*)'] }, instances: [{ name: 'default', coreUrl: 'https://core.example.invalid', token: TOKEN }] }))
    out = ''
    err = ''
  })
  const io = (e: Engine) => ({
    env: { YODA_RUNNER_CONFIG: cfgPath, PATH: bin },
    stdout: (s: string) => void (out += s),
    stderr: (s: string) => void (err += s),
    platform: 'linux' as const,
    detect: { run: fakeRun(e), ensureImage: async () => ({ ok: true as const, env: {}, pulled: false, cleanup: async () => undefined }), platform: 'linux' as const },
  })
  const cfg = () => JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>

  it('detect enables what works, prints it, and keeps the hand-set tags; --no-tool opts out for good', async () => {
    onPath('python3', 'node')
    expect(await runCommand(['tools', 'detect', '--no-tool', 'node'], io({ docker: 'rootful' }))).toBe(0)
    expect(cfg().agentTools).toEqual({ 'db-readonly': ['Bash(psql:*)'], browser: [], python: ['Bash(python3:*)'] })
    expect(cfg().agentToolsOff).toEqual(['node'])
    expect(err).toContain('tool browser: enabled (docker ran mcr.microsoft.com/playwright:v1.49.1-noble headless on aarch64)')
    expect(err).toContain('tool node: off (opted out)')
    expect(err).toContain('yoda-runner service restart')
    // Again, with node opted out in the file already: still off.
    expect(await runCommand(['tools', 'detect'], io({ docker: 'rootful' }))).toBe(0)
    expect(cfg().agentTools).not.toHaveProperty('node')
  })

  it('disable removes a tag (even one set by hand) and keeps detection off it; enable detects it first', async () => {
    writeFileSync(cfgPath, JSON.stringify({ ...cfg(), agentTools: { browser: [] } }))
    expect(await runCommand(['tools', 'disable', 'browser'], io({ docker: 'rootful' }))).toBe(0)
    expect(cfg().agentTools).toEqual({})
    expect(cfg().agentToolsOff).toEqual(['browser'])
    expect(await runCommand(['tools', 'detect'], io({ docker: 'rootful' }))).toBe(0)
    expect(cfg().agentTools).toEqual({})
    // Enable with no engine: refused, says what it needs, opted in again for later detection.
    err = ''
    expect(await runCommand(['tools', 'enable', 'browser'], io({}))).toBe(1)
    expect(err).toContain('browser needs Docker or Podman')
    expect(cfg().agentToolsOff).toBeUndefined()
    expect(await runCommand(['tools', 'enable', 'browser'], io({ podman: 'rootless' }))).toBe(0)
    expect(cfg()).toMatchObject({ agentTools: { browser: [] }, agentToolsAuto: ['browser'], verifySandbox: 'podman' })
  })

  it('list shows detected against enabled; enable of a tag it cannot detect says how to set it', async () => {
    onPath('python3')
    expect(await runCommand(['tools'], io({}))).toBe(0)
    expect(out).toMatch(/python\s+no\s+yes/)
    expect(out).toMatch(/db-readonly\s+yes \(by hand\)\s+n\/a/)
    expect(await runCommand(['tools', 'enable', 'db-readonly'], io({}))).toBe(1)
    expect(err).toContain('set by hand')
    expect(await runCommand(['tools', 'bogus'], io({}))).toBe(1)
    expect(await runCommand(['tools', 'disable', 'Bad;tag'], io({}))).toBe(1)
  })

  it('setup detects the tags and opts in (with --no-tool)', async () => {
    onPath('python3', 'node')
    const info = {
      runner: { id: '00000000-0000-4000-8000-0000000000d1', name: 'mac', kind: 'dev-machine', accountType: 'org-plan', capabilities: ['agent'], mode: 'unattended', maxConcurrent: 2 },
      repos: [],
      serverTime: new Date().toISOString(),
    }
    const f = (async () => new Response(JSON.stringify(info), { status: 200, headers: { 'content-type': 'application/json' } })) as never
    const said: string[] = []
    const code = await runSetup(
      { env: { YODA_RUNNER_CONFIG: cfgPath, PATH: bin }, prompter: defaultsPrompter(), say: (l) => said.push(l), fetch: f, has: () => true, detect: { ...deps({ docker: 'rootful' }), env: { PATH: bin } } },
      { name: 'default', url: 'https://core.example.invalid', token: TOKEN, noTools: ['python'] },
    )
    expect(code, said.join('\n')).toBe(0)
    expect(cfg()).toMatchObject({ agentTools: { browser: [], node: ['Bash(node:*)'] }, agentToolsOff: ['python'] })
    expect(said.join('\n')).toContain('tool browser: enabled')
  })
})
