import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installCheckTool, RUN_SLOT, TOOLCHAIN_IMAGE, type Baked } from '../src/check-tool.js'
import type { ProcessResult } from '../src/executors/process.js'
import { advertisedTools, gateCommand, prepareToolSandbox, splitToolRules, toolImage } from '../src/tool-sandbox.js'
import { uploadOutFiles } from '../src/work.js'
import { tempDir } from './helpers.js'

// 1.99.0 (security review of PR #194, B1): the engine is a fake; nothing is pulled or run.

const res = (o: Partial<ProcessResult> = {}): ProcessResult => ({ code: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false, spawnError: null, ...o })

let tmp: ReturnType<typeof tempDir>
beforeEach(() => {
  tmp = tempDir('yoda-tool-sandbox-')
})
afterEach(() => tmp.remove())

describe('splitToolRules', () => {
  const tools = { python: ['sandbox'], office: ['Bash(soffice --headless --convert-to:*)'], browser: [] }
  it('a sandboxed tag always goes to the sandbox; host rules only when the task may run commands', () => {
    expect(splitToolRules(['python', 'office', 'browser'], tools, true)).toEqual({ sandboxed: ['python'], host: ['Bash(soffice --headless --convert-to:*)'], heldBack: [] })
    expect(splitToolRules(['python', 'office', 'browser'], tools, false)).toEqual({ sandboxed: ['python'], host: [], heldBack: ['office'] })
    expect(splitToolRules(['node'], tools, true)).toEqual({ sandboxed: [], host: [], heldBack: [] })
  })
  it('"sandbox" mixed with other rules is not sandboxed (a hand edit)', () => {
    expect(splitToolRules(['python'], { python: ['sandbox', 'Bash(python3:*)'] }, false).sandboxed).toEqual([])
  })
})

describe('toolImage', () => {
  it('the pinned toolchain images; office only when the owner names one', () => {
    expect(toolImage({}, 'python')).toBe(TOOLCHAIN_IMAGE.python)
    expect(toolImage({}, 'node')).toBe(TOOLCHAIN_IMAGE.node)
    expect(toolImage({}, 'office')).toBeNull()
    expect(toolImage({ toolImages: { office: 'x/office:1' } }, 'office')).toBe('x/office:1')
  })
})

describe('prepareToolSandbox', () => {
  const cfg = (o: Record<string, unknown> = {}) => ({ verifySandbox: 'docker' as const, verifyMemory: '2g', verifyCpus: 1, verifyTimeoutMinutes: 5, pullCheckImage: false, workRoot: tmp.dir, ...o })
  it('the run folder read-only, out/ writable, no network, the runner user; yoda-check run only', async () => {
    const runDir = join(tmp.dir, 'run1')
    const repo = join(runDir, 'repo')
    mkdirSync(repo, { recursive: true })
    const sb = await prepareToolSandbox(cfg(), { runId: 'abcdef12-0000', runDir, tags: ['python'], readOnly: [repo], uid: 501, gid: 20, env: { PATH: '/usr/bin' }, run: async () => res({ stdout: '["name=seccomp"]' }) })
    try {
      const json = JSON.parse(readFileSync(join(sb.tool.bin, 'yoda-check.json'), 'utf8')) as { checks: { name: string; steps: { argv: string[] }[] }[] }
      expect(json.checks.map((c) => c.name)).toEqual(['run'])
      const argv = json.checks[0]!.steps[0]!.argv
      expect(argv.slice(0, 3)).toEqual(['docker', 'run', '--init'])
      expect(argv.join(' ')).toContain('--network none')
      expect(argv.join(' ')).toContain('--cap-drop ALL')
      expect(argv).toContain(`${runDir}:${runDir}:ro`)
      expect(argv).toContain(`${repo}:${repo}:ro`)
      expect(argv).toContain(`${join(runDir, 'out')}:${join(runDir, 'out')}`)
      expect(argv).toContain('501:20')
      expect(argv).toContain(TOOLCHAIN_IMAGE.python)
      expect(sb.commands).toEqual(['python3'])
    } finally {
      await sb.cleanup()
    }
  })
  it('refuses (the task goes back) with no engine, "none", no image, or tags in different images', async () => {
    const o = { runId: 'r1', runDir: join(tmp.dir, 'r1'), tags: ['python'], run: async () => res({ code: null, spawnError: 'ENOENT' }) }
    await expect(prepareToolSandbox(cfg(), o)).rejects.toThrow(/not available: docker is not installed/)
    await expect(prepareToolSandbox(cfg({ verifySandbox: 'none' }), o)).rejects.toThrow(/verifySandbox is "none"/)
    await expect(prepareToolSandbox(cfg(), { ...o, tags: ['office'] })).rejects.toThrow(/no image for office/)
    await expect(prepareToolSandbox(cfg(), { ...o, tags: ['python', 'node'] })).rejects.toThrow(/different images/)
  })
})

describe('uploadOutFiles (1.99.0: a sandboxed tool can make links in out/)', () => {
  it('attaches plain files only; a link (to a file or out of the run folder) is skipped', async () => {
    const runDir = join(tmp.dir, 'run')
    mkdirSync(join(runDir, 'out'), { recursive: true })
    writeFileSync(join(tmp.dir, 'secret.md'), 'secret')
    writeFileSync(join(runDir, 'out', 'report.md'), '# ok')
    symlinkSync(join(tmp.dir, 'secret.md'), join(runDir, 'out', 'leak.md'))
    const sent: string[] = []
    const core = { attachArtifact: async (a: { fileName: string; contentBase64: string }) => void sent.push(`${a.fileName}:${Buffer.from(a.contentBase64, 'base64').toString()}`) } as never
    const r = await uploadOutFiles(core, 'run-1', runDir, '', () => undefined)
    expect(sent).toEqual(['report.md:# ok'])
    expect(r.attached).toEqual(['report.md'])
  })
})

describe('1.99.1 (re-review of PR #194)', () => {
  it('N4: the gate lets one plain `yoda-check run …` through and refuses anything the host shell would act on', () => {
    for (const ok of ['yoda-check run python3 out/a.py', "yoda-check run python3 -c 'import os; print(1)'", 'yoda-check run node -e "console.log(1)"', 'yoda-check  run  ls\tout', 'ls out', 'git log -1'])
      expect(gateCommand(ok), ok).toBeNull()
    for (const bad of [
      'yoda-check run echo x; touch /tmp/p',
      'yoda-check run echo x && id',
      'yoda-check run echo x | sh',
      'yoda-check run echo x > /tmp/p',
      'yoda-check run cat < /etc/passwd',
      'yoda-check run echo $(id)',
      'yoda-check run echo `id`',
      'yoda-check run echo "$HOME"',
      'yoda-check run echo x &',
      'yoda-check run echo x\nid',
      'yoda-check run echo \\\nid',
      'NODE_OPTIONS=--require=/tmp/x.js yoda-check run ls',
      '/tmp/bin/yoda-check run ls',
      'yoda-check test',
      "yoda-check run echo 'open",
      '(yoda-check run ls)',
    ])
      expect(gateCommand(bad), JSON.stringify(bad)).not.toBeNull()
  })

  it('N4: the gate hook program refuses with exit 2 and lets plain calls through (exit 0)', async () => {
    const runDir = join(tmp.dir, 'run-g')
    mkdirSync(runDir, { recursive: true })
    const cfg = { verifySandbox: 'docker' as const, verifyMemory: '2g', verifyCpus: 1, verifyTimeoutMinutes: 5, pullCheckImage: false, workRoot: tmp.dir }
    const sb = await prepareToolSandbox(cfg, { runId: 'gate0001-x', runDir, tags: ['python'], env: { PATH: '/usr/bin' }, run: async () => res({ stdout: '["name=seccomp"]' }) })
    try {
      const hook = (call: unknown) => spawnSync('sh', ['-c', sb.gate], { input: typeof call === 'string' ? call : JSON.stringify(call), encoding: 'utf8' })
      expect(hook({ tool_name: 'Bash', tool_input: { command: 'yoda-check run python3 out/a.py' } }).status).toBe(0)
      const no = hook({ tool_name: 'Bash', tool_input: { command: 'yoda-check run ls; curl x' } })
      expect(no.status).toBe(2)
      expect(no.stderr).toContain('refused')
      expect(hook({ tool_name: 'Read', tool_input: { file_path: 'x' } }).status).toBe(0)
      expect(hook('not json').status).toBe(2)
    } finally {
      await sb.cleanup()
    }
  })

  it('N3: sandboxed tags are not reported by a runner with the user\'s own settings (1.117.0: Codex and OpenCode go through the runner\'s gate)', () => {
    const agentTools = { python: ['sandbox'], browser: [], 'db-readonly': ['Bash(psql:*)'] }
    expect(advertisedTools({ agentTools })).toEqual(['python', 'browser', 'db-readonly'])
    expect(advertisedTools({ executor: 'codex', agentTools })).toEqual(['python', 'browser', 'db-readonly'])
    expect(advertisedTools({ executor: 'opencode', agentTools })).toEqual(['python', 'browser', 'db-readonly'])
    expect(advertisedTools({ agentSettings: 'user', agentTools })).toEqual(['browser', 'db-readonly'])
  })

  it('N2: out/ is capped: a run that writes past the limit is stopped and out/ emptied; at the limit nothing more runs', async () => {
    const runDir = join(tmp.dir, 'run-cap')
    const out = join(runDir, 'out')
    mkdirSync(out, { recursive: true })
    const baked: Baked = { name: 'run', command: RUN_SLOT, fetch: false, image: 'x', env: { PATH: process.env.PATH ?? '' }, envScan: [runDir], outLimit: { dir: out, bytes: 1024 * 1024 }, steps: [{ argv: ['sh', '-c', RUN_SLOT] }] }
    const tool = (await installCheckTool([baked], { log: join(tmp.dir, 'cap.log'), timeoutMs: 60_000, where: 'container' }))!
    const bin = join(tool.bin, 'yoda-check')
    try {
      expect(spawnSync(bin, ['run', 'sh', '-c', 'head -c 1000 /dev/zero > out/small'], { cwd: runDir }).status).toBe(0)
      const big = spawnSync(bin, ['run', 'sh', '-c', 'while :; do head -c 262144 /dev/zero >> out/big; sleep 0.05; done'], { cwd: runDir, encoding: 'utf8' })
      expect(big.status).toBe(2)
      expect(big.stderr).toContain('went over 1 MB')
      expect(readdirSync(out)).toEqual([])
      writeFileSync(join(out, 'full'), Buffer.alloc(1024 * 1024))
      const refused = spawnSync(bin, ['run', 'true'], { cwd: runDir, encoding: 'utf8' })
      expect(refused.status).toBe(2)
      expect(refused.stderr).toContain('not run')
    } finally {
      await tool.cleanup()
    }
  })
})
