import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCommand } from '../src/commands.js'
import type { RawFile } from '../src/config.js'
import type { ProcessResult } from '../src/executors/process.js'
import { runSetup } from '../src/setup.js'
import { defaultsPrompter } from '../src/prompt-io.js'
import { applyDetection, detectTools, disableTool, toolTable, type DetectDeps, type DetectRun, type ToolStatus } from '../src/tool-detect.js'
import { DEFAULT_MOCKUP_IMAGE } from '../src/config.js'
import { TOOLCHAIN_IMAGE } from '../src/check-tool.js'
import { installedServicePath, launchdPlist, systemdUnit } from '../src/service.js'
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
        const script = args[args.length - 1] ?? ''
        if (probe === 'ok') writeFileSync(join(opts.cwd, 'probe.html'), script.includes('yoda-probe-ok') ? '<html><body><p>yoda-probe-ok</p></body></html>' : script.includes('python3 --version') ? 'Python 3.12.8\n' : 'v22.11.0\n')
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
  it('security review of PR #194, B1: python, node and office are sandboxed (the engine runs them in their image); a command on this machine is only reported', async () => {
    onPath('python3', 'node', 'pandoc')
    const calls: { cmd: string; args: string[] }[] = []
    const r = byTag(await detectTools(file(), deps({ docker: 'rootful' }, calls)))
    expect(r.python).toMatchObject({ detected: true, rules: ['sandbox'], engine: 'docker' })
    expect(r.python!.detail).toContain('Python 3.12.8')
    expect(r.node).toMatchObject({ detected: true, rules: ['sandbox'] })
    // No office image unless the owner names one: pandoc on this machine is reported, never enabled.
    expect(r.office).toMatchObject({ detected: false, rules: [] })
    expect(r.office!.detail).toContain('toolImages')
    expect(r.office!.host).toContain('pandoc')
    const py = calls.find((c) => c.args[0] === 'run' && c.args.includes(TOOLCHAIN_IMAGE.python!))!
    expect(py.args).toEqual(expect.arrayContaining(['--network', 'none', '--cap-drop', 'ALL']))
    // The engine asked once for every tag.
    expect(calls.filter((c) => c.args[0] === 'info')).toHaveLength(1)
  })

  it('without an engine nothing is enabled; the commands on this machine are reported with how to enable them by hand', async () => {
    onPath('python3', 'node', 'pandoc')
    const r = byTag(await detectTools(file(), deps({})))
    for (const t of ['python', 'node', 'office', 'browser']) expect(r[t]).toMatchObject({ detected: false, rules: [] })
    expect(r.python!.host).toContain('python3 1.0')
    expect(r.node!.host).toContain('node')
    expect(r.browser!.detail).toContain('docker is not installed')
    expect(r.browser!.detail).toContain('podman is not installed')
    const f = file()
    const c = applyDetection(f, Object.values(r))
    expect(f.agentTools).toEqual({})
    expect(c.find((x) => x.tag === 'python')).toMatchObject({ action: 'host' })
    expect(c.find((x) => x.tag === 'python')!.detail).toContain('yoda-runner tools enable python --host')
  })

  it('says what is missing', async () => {
    const r = byTag(await detectTools(file(), deps({ docker: 'down' })))
    expect(r.python).toMatchObject({ detected: false })
    expect(r.python!.host).toBeUndefined()
    expect(r.browser!.detail).toContain('docker is installed but its engine does not answer')
  })

  it('office runs sandboxed in the image the owner names', async () => {
    const r = byTag(await detectTools(file({ toolImages: { office: 'example.invalid/office:1' } }), deps({ docker: 'rootful' }), { only: ['office'] }))
    expect(r.office).toMatchObject({ detected: true, rules: ['sandbox'] })
  })

  it('security review of PR #194, M2: --quick (tools list, the upgrade) downloads and runs nothing; what it cannot tell is unknown, not gone', async () => {
    const calls: { cmd: string; args: string[] }[] = []
    const asked: { noPull?: boolean }[] = []
    const present = new Set([DEFAULT_MOCKUP_IMAGE])
    const d: DetectDeps = {
      ...deps({ docker: 'rootful' }, calls),
      ensureImage: async (_e, image, _env, o) => {
        asked.push(o)
        return present.has(image) ? { ok: true, env: {}, pulled: false, cleanup: async () => undefined } : { ok: false, why: `${image} is not on this machine yet` }
      },
    }
    const r = byTag(await detectTools(file(), d, { quick: true }))
    expect(calls.some((c) => c.args[0] === 'run' || c.args[0] === 'pull')).toBe(false)
    expect(asked.every((o) => o.noPull === true)).toBe(true)
    expect(r.browser).toMatchObject({ detected: true, rules: [] })
    expect(r.python).toMatchObject({ detected: null })
    // An engine that does not answer now changes nothing either.
    expect(byTag(await detectTools(file(), deps({ docker: 'down' }), { quick: true })).browser!.detected).toBeNull()
    const f = file({ agentTools: { python: ['sandbox'] }, agentToolsAuto: ['python'] })
    applyDetection(f, await detectTools(f, deps({ docker: 'down' }), { quick: true }))
    expect(f.agentTools).toEqual({ python: ['sandbox'] })
  })

  it('browser: runs the mockup image headless for real (the engine, the image, a rendered file the user owns), rootful Docker with --user', async () => {
    const calls: { cmd: string; args: string[] }[] = []
    const r = byTag(await detectTools(file(), deps({ docker: 'rootful' }, calls)))
    expect(r.browser).toMatchObject({ detected: true, engine: 'docker', rules: [] })
    expect(r.browser!.detail).toContain('on aarch64')
    const run = calls.find((c) => c.args[0] === 'run' && c.args.includes(DEFAULT_MOCKUP_IMAGE))!
    expect(run.cmd).toBe('docker')
    // The renderer's own sandbox: no network, no capabilities, the limits, only the probe folder mounted.
    expect(run.args).toEqual(expect.arrayContaining(['--network', 'none', '--cap-drop', 'ALL', '--memory', '4g', DEFAULT_MOCKUP_IMAGE]))
    if (process.getuid) expect(run.args).toContain('--user')
    expect(run.args.join(' ')).not.toContain('--userns')
  })

  it('browser: rootless Docker runs as its root, named (--user 0:0); rootless Podman with --userns=keep-id; Podman when Docker is missing', async () => {
    const dCalls: { cmd: string; args: string[] }[] = []
    expect(byTag(await detectTools(file(), deps({ docker: 'rootless' }, dCalls))).browser).toMatchObject({ detected: true, engine: 'docker' })
    // 1.99.3: named, so an image whose USER is not root (the office image) still writes as the runner's user.
    expect(dCalls.find((c) => c.args[0] === 'run')!.args.join(' ')).toContain('--user 0:0')
    const pCalls: { cmd: string; args: string[] }[] = []
    const b = byTag(await detectTools(file(), deps({ podman: 'rootless' }, pCalls))).browser!
    expect(b).toMatchObject({ detected: true, engine: 'podman' })
    expect(b.detail).toContain('podman (rootless)')
    const run = pCalls.find((c) => c.args[0] === 'run')!
    expect(run.cmd).toBe('podman')
    expect(run.args).toContain('--userns=keep-id')
    // Local Linux Podman has no server part: the engine is asked with `info`, never `version --format {{.Server…}}`.
    expect(pCalls.filter((c) => c.cmd === 'podman').map((c) => c.args[0])).toEqual(['info', 'run', 'run', 'run'])
  })

  it('browser: a binary is not enough (cgroup limits a rootless engine cannot set, an image without Chromium, no file)', async () => {
    const cg = byTag(await detectTools(file(), deps({ podman: 'rootless', probe: 'cgroup' }))).browser!
    expect(cg.detected).toBe(false)
    expect(cg.detail).toContain('cgroup controllers delegated')
    expect(byTag(await detectTools(file(), deps({ docker: 'rootful', probe: 'nochromium' }))).browser!.detail).toContain('no Playwright Chromium')
    expect(byTag(await detectTools(file(), deps({ docker: 'rootful', probe: 'nothing' }))).browser!.detail).toContain('wrote nothing')
    const pull = await detectTools(file(), { ...deps({ docker: 'rootful' }), ensureImage: async () => ({ ok: false, why: 'docker could not pull x: the registry could not be reached (network)' }) }, { only: ['browser'] })
    expect(byTag(pull).browser).toMatchObject({ detected: false, detail: 'docker could not pull x: the registry could not be reached (network)' })
  })

  it('browser: only the engine the file names, and none with verifySandbox "none"', async () => {
    expect(byTag(await detectTools(file({ verifySandbox: 'docker' }), deps({ podman: 'rootful' }))).browser!.detected).toBe(false)
    expect(byTag(await detectTools(file({ verifySandbox: 'none' }), deps({ docker: 'rootful' }))).browser!.detail).toContain('verifySandbox is "none"')
  })

  it('skips opted-out tags (nothing probed) and probes only what is asked', async () => {
    const calls: { cmd: string; args: string[] }[] = []
    const r = byTag(await detectTools(file(), deps({ docker: 'rootful' }, calls), { skip: ['browser', 'python', 'node', 'office'] }))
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
      rules: o[tag] ? (tag === 'browser' ? [] : ['sandbox']) : [],
      ...extra,
    }))

describe('applyDetection', () => {
  it('opts in to what works (sandboxed) and remembers what it added', () => {
    const f = file()
    const c = applyDetection(f, found({ browser: true, python: true, office: false }))
    expect(f.agentTools).toEqual({ browser: [], python: ['sandbox'] })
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
    const f = file({ agentTools: { browser: [], node: ['sandbox'] }, agentToolsAuto: ['browser', 'node'] })
    const c = applyDetection(f, found({ browser: false, node: true }), { off: ['node'] })
    expect(f.agentTools).toEqual({})
    expect(f.agentToolsAuto).toBeUndefined()
    expect(f.agentToolsOff).toEqual(['node'])
    expect(c.map((x) => `${x.tag}:${x.action}`)).toEqual(['browser:removed', 'node:removed'])
  })

  it('security review of PR #194, M1: an auto tag whose rules someone changed (narrowed too) counts as set by hand', () => {
    const f = file({ agentTools: { office: ['Bash(soffice:*)', 'Bash(unoconv:*)'], python: [] }, agentToolsAuto: ['office', 'python'] })
    applyDetection(f, found({ office: true, python: true }))
    expect(f.agentTools).toEqual({ office: ['Bash(soffice:*)', 'Bash(unoconv:*)'], python: [] })
    expect(f.agentToolsAuto).toBeUndefined()
  })

  it('security review of PR #194, M1: an auto tag the owner deleted from agentTools stays off; nothing brings it back', () => {
    const f = file({ agentTools: { browser: [] }, agentToolsAuto: ['browser', 'python'] })
    const c = applyDetection(f, found({ browser: true, python: true }))
    expect(f.agentTools).toEqual({ browser: [] })
    expect(f.agentToolsOff).toEqual(['python'])
    expect(c.find((x) => x.tag === 'python')).toMatchObject({ action: 'off' })
    applyDetection(f, found({ python: true }))
    expect(f.agentTools).not.toHaveProperty('python')
    // Another change of the file (disabling a different tag) keeps it off too.
    const g = file({ agentTools: { browser: [] }, agentToolsAuto: ['browser', 'node'] })
    disableTool(g, 'browser')
    expect(g.agentToolsOff).toEqual(['browser', 'node'])
  })

  it('an opted-out tag stays out', () => {
    const f = file({ agentToolsOff: ['python'] })
    const c = applyDetection(f, found({ office: true, python: true }))
    expect(f.agentTools).toEqual({ office: ['sandbox'] })
    expect(c.map((x) => `${x.tag}:${x.action}`)).toEqual(['office:added', 'python:off'])
  })

  it('picks podman for the sandbox when the file names no engine and only podman worked', () => {
    const f = file()
    applyDetection(f, found({ browser: true }, { engine: 'podman' }))
    expect(f.verifySandbox).toBe('podman')
    const g = file({ verifySandbox: 'docker' })
    applyDetection(g, found({ browser: true }, { engine: 'podman' }))
    expect(g.verifySandbox).toBe('docker')
  })

  it('the table shows enabled (sandbox, host, auto, by hand, off) against detected', () => {
    const f = file({ agentTools: { browser: [], python: ['sandbox'], office: ['Bash(soffice --headless --convert-to:*)'] }, agentToolsAuto: ['python'], agentToolsOff: ['node'] })
    const t = toolTable(f, [...found({ browser: false, python: true, office: false }), { tag: 'node', detected: null, detail: 'opted out', rules: [] }]).join('\n')
    expect(t).toMatch(/browser\s+yes \(by hand\)\s+no/)
    expect(t).toMatch(/python\s+sandbox \(auto\)\s+yes/)
    expect(t).toMatch(/office\s+host \(by hand\)\s+no/)
    expect(t).toMatch(/node\s+no \(off\)\s+-/)
    expect(t).toMatch(/db-readonly\s+no\s+n\/a\s+set by hand/)
  })
})

describe('installedServicePath (security review of PR #194, L3)', () => {
  it('reads the PATH the installed service runs with (systemd unit, launchd plist)', () => {
    const spec = { node: '/usr/bin/node', script: '/opt/y/runner.mjs', path: '/home/u/.local/bin:/usr/bin', home: '/home/u' }
    expect(installedServicePath('linux', '/home/u', () => systemdUnit(spec))).toBe('/home/u/.local/bin:/usr/bin')
    expect(installedServicePath('darwin', '/Users/u', () => launchdPlist({ ...spec, path: '/opt/homebrew/bin:/usr/bin' }))).toBe('/opt/homebrew/bin:/usr/bin')
    expect(installedServicePath('linux', '/home/u', () => {
      throw new Error('ENOENT')
    })).toBeNull()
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
  const io = (e: Engine, calls?: { cmd: string; args: string[] }[]) => ({
    env: { YODA_RUNNER_CONFIG: cfgPath, PATH: bin },
    stdout: (s: string) => void (out += s),
    stderr: (s: string) => void (err += s),
    platform: 'linux' as const,
    detect: { run: fakeRun(e, calls), ensureImage: async () => ({ ok: true as const, env: {}, pulled: false, cleanup: async () => undefined }), platform: 'linux' as const },
  })
  const cfg = () => JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>

  it('detect enables what runs sandboxed, prints it, and keeps the hand-set tags; --no-tool opts out for good', async () => {
    onPath('python3', 'node')
    expect(await runCommand(['tools', 'detect', '--no-tool', 'node'], io({ docker: 'rootful' }))).toBe(0)
    expect(cfg().agentTools).toEqual({ 'db-readonly': ['Bash(psql:*)'], browser: [], python: ['sandbox'] })
    expect(cfg().agentToolsOff).toEqual(['node'])
    expect(err).toContain('about 1 GB')
    expect(err).toContain(`tool browser: enabled (docker ran ${DEFAULT_MOCKUP_IMAGE} headless on aarch64)`)
    expect(err).toContain('tool node: off (opted out)')
    expect(err).toContain('yoda-runner service restart')
    expect(existsSync(`${cfgPath}.lock`)).toBe(false)
    // Again, with node opted out in the file already: still off.
    expect(await runCommand(['tools', 'detect'], io({ docker: 'rootful' }))).toBe(0)
    expect(cfg().agentTools).not.toHaveProperty('node')
  })

  it('without an engine, detect enables nothing that runs code and says how to enable it by hand', async () => {
    onPath('python3')
    expect(await runCommand(['tools', 'detect'], io({}))).toBe(0)
    expect(cfg().agentTools).toEqual({ 'db-readonly': ['Bash(psql:*)'] })
    expect(err).toContain('tool python: not enabled')
    expect(err).toContain('yoda-runner tools enable python --host')
  })

  it('enable --host writes the host rules by hand, after a warning; detection never touches them', async () => {
    expect(await runCommand(['tools', 'enable', 'python', '--host'], io({}))).toBe(0)
    expect(err).toContain('unsandboxed')
    expect(err).toContain('agentExec')
    expect(cfg().agentTools).toMatchObject({ python: ['Bash(python3:*)'] })
    expect(cfg().agentToolsAuto).toBeUndefined()
    // 1.99.1 (re-review N1): no --host for office (soffice --outdir anywhere writes any file as the owner).
    err = ''
    expect(await runCommand(['tools', 'enable', 'office', '--host'], io({}))).toBe(1)
    expect(err).toContain('runs only in the sandbox container')
    expect(err).toContain('--outdir')
    expect(cfg().agentTools).not.toHaveProperty('office')
    expect(await runCommand(['tools', 'enable', 'browser', '--host'], io({}))).toBe(1)
    expect(await runCommand(['tools', 'detect'], io({ docker: 'rootful' }))).toBe(0)
    expect(cfg().agentTools).toMatchObject({ python: ['Bash(python3:*)'] })
  })

  it('disable removes a tag (even one set by hand) and keeps detection off it; enable detects it first', async () => {
    writeFileSync(cfgPath, JSON.stringify({ ...cfg(), agentTools: { browser: [] } }))
    expect(await runCommand(['tools', 'disable', 'browser'], io({ docker: 'rootful' }))).toBe(0)
    expect(cfg().agentTools).toEqual({})
    expect(cfg().agentToolsOff).toEqual(['browser'])
    expect(await runCommand(['tools', 'detect'], io({ docker: 'rootful' }))).toBe(0)
    expect(cfg().agentTools).not.toHaveProperty('browser')
    // Enable with no engine: refused, says what it needs, opted in again for later detection.
    err = ''
    expect(await runCommand(['tools', 'enable', 'browser'], io({}))).toBe(1)
    expect(err).toContain('browser needs Docker or Podman')
    expect(cfg().agentToolsOff).toBeUndefined()
    expect(await runCommand(['tools', 'enable', 'browser'], io({ podman: 'rootless' }))).toBe(0)
    expect(cfg()).toMatchObject({ agentTools: { browser: [] }, verifySandbox: 'podman' })
    expect(cfg().agentToolsAuto).toContain('browser')
  })

  it('security review of PR #194, M2: list only looks (no pull, no container run, no rewrite of the file)', async () => {
    onPath('python3')
    const calls: { cmd: string; args: string[] }[] = []
    const before = readFileSync(cfgPath, 'utf8')
    expect(await runCommand(['tools'], io({ docker: 'rootful' }, calls))).toBe(0)
    expect(calls.some((c) => c.args[0] === 'run' || c.args[0] === 'pull')).toBe(false)
    expect(readFileSync(cfgPath, 'utf8')).toBe(before)
    expect(out).toMatch(/db-readonly\s+yes \(by hand\)\s+n\/a/)
    expect(await runCommand(['tools', 'enable', 'db-readonly'], io({}))).toBe(1)
    expect(err).toContain('set by hand')
    expect(await runCommand(['tools', 'bogus'], io({}))).toBe(1)
    expect(await runCommand(['tools', 'disable', 'Bad;tag'], io({}))).toBe(1)
    expect(await runCommand(['tools', 'list', '--quick'], io({}))).toBe(1)
  })

  it('detect --quick (the upgrade) adds only what it can tell without a download or a run', async () => {
    const calls: { cmd: string; args: string[] }[] = []
    expect(await runCommand(['tools', 'detect', '--quick'], io({ docker: 'rootful' }, calls))).toBe(0)
    expect(calls.some((c) => c.args[0] === 'run')).toBe(false)
    expect(err).not.toContain('about 1 GB')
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
    expect(cfg()).toMatchObject({ agentTools: { browser: [], node: ['sandbox'] }, agentToolsOff: ['python'] })
    expect(said.join('\n')).toContain('tool browser: enabled')
    expect(said.join('\n')).toContain('about 1 GB')
  })
})
