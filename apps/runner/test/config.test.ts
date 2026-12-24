import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { configWarnings, loadConfig, otherRunnerConfigs, maskedConfig, maskedFile, migrateConfigFile, readConfigFile, resolveConfig, RunnerConfig, warnConfigOnce } from '../src/config.js'
import { tempDir, TOKEN } from './helpers.js'

const tmp = tempDir()
afterAll(() => tmp.remove())

function file(content: unknown): string {
  const p = join(tmp.dir, `config-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content))
  return p
}

describe('loadConfig', () => {
  it('reads YODA_RUNNER_CONFIG, applies defaults and env overrides', () => {
    const path = file({ coreUrl: 'http://a.invalid', token: TOKEN, workRoot: '/w', repos: { 'g/r': { clonePath: '/c' } } })
    const cfg = loadConfig({ YODA_RUNNER_CONFIG: path, YODA_CORE_URL: 'http://b.invalid' })
    expect(cfg).toMatchObject({
      coreUrl: 'http://b.invalid',
      token: TOKEN,
      executor: 'claude',
      workRoot: '/w',
      pollSeconds: 30,
      maxTurnsMinutes: 480,
      idleMinutes: 60,
      permissionMode: 'acceptEdits',
      extraArgs: [],
    })
    const other = 'yoda_rt_OTHERtestonly' // DEV ONLY: test placeholder
    expect(loadConfig({ YODA_RUNNER_CONFIG: path, YODA_RUNNER_TOKEN: other }).token).toBe(other)
  })

  it('works from env alone when the file does not exist', () => {
    const cfg = loadConfig({ YODA_RUNNER_CONFIG: join(tmp.dir, 'missing.json'), YODA_CORE_URL: 'http://a.invalid', YODA_RUNNER_TOKEN: TOKEN })
    expect(cfg.coreUrl).toBe('http://a.invalid')
  })

  it('rejects a repo with both or neither clonePath and cloneUrl', () => {
    const base = { coreUrl: 'http://a.invalid', token: TOKEN }
    expect(() => loadConfig({ YODA_RUNNER_CONFIG: file({ ...base, repos: { 'g/r': {} } }) })).toThrow(/repos/)
    expect(() => loadConfig({ YODA_RUNNER_CONFIG: file({ ...base, repos: { 'g/r': { clonePath: '/a', cloneUrl: '/b' } } }) })).toThrow(/repos/)
  })

  it('never echoes the token in errors', () => {
    const bad = `{"coreUrl": "nope", "token": "${TOKEN}", "executor": "x"`
    expect(() => loadConfig({ YODA_RUNNER_CONFIG: file(bad) })).toThrow()
    try {
      loadConfig({ YODA_RUNNER_CONFIG: file(bad) })
    } catch (e) {
      expect(String(e)).not.toContain(TOKEN)
    }
    try {
      loadConfig({ YODA_RUNNER_CONFIG: file({ coreUrl: 'nope', token: TOKEN, executor: 'x' }) })
    } catch (e) {
      expect(String(e)).not.toContain(TOKEN)
      expect(String(e)).toMatch(/coreUrl/)
    }
  })

  it('masks the token to its prefix', () => {
    const cfg = loadConfig({ YODA_RUNNER_CONFIG: join(tmp.dir, 'missing.json'), YODA_CORE_URL: 'http://a.invalid', YODA_RUNNER_TOKEN: TOKEN })
    const shown = JSON.stringify(maskedConfig(cfg))
    expect(shown).not.toContain(TOKEN)
    expect(maskedConfig(cfg).token).toBe('yoda_rt_…')
  })
})

describe('maskedConfig', () => {
  it('scrubs credentials from clone URLs', () => {
    const cfg = RunnerConfig.parse({
      coreUrl: 'http://a.invalid',
      token: TOKEN,
      repos: {
        'g/a': { cloneUrl: 'https://oauth2:glpat-TESTONLYxxxx@gitlab.example.invalid/g/a.git' }, // DEV ONLY: test placeholder
        'g/b': { cloneUrl: 'https://gitlab.example.invalid/g/b.git' },
        'g/c': { clonePath: '/c' },
      },
    })
    const shown = maskedConfig(cfg)
    expect(JSON.stringify(shown)).not.toContain('glpat-')
    expect(JSON.stringify(shown)).not.toContain(TOKEN)
    expect(shown.repos).toEqual({
      'g/a': { cloneUrl: 'https://***@gitlab.example.invalid/g/a.git' },
      'g/b': { cloneUrl: 'https://gitlab.example.invalid/g/b.git' },
      'g/c': { clonePath: '/c' },
    })
  })
})

describe('configWarnings', () => {
  const base = { coreUrl: 'https://core.example.invalid', token: TOKEN }
  it('is quiet for https and for plain http to this machine', () => {
    expect(configWarnings(RunnerConfig.parse(base))).toEqual([])
    for (const coreUrl of ['http://localhost:4000', 'http://127.0.0.1:4000', 'http://[::1]:4000', 'http://core.localhost']) {
      expect(configWarnings(RunnerConfig.parse({ ...base, coreUrl }))).toEqual([])
    }
  })

  it('warns about bypassPermissions and plain http to another host', () => {
    const w = configWarnings(RunnerConfig.parse({ ...base, coreUrl: 'http://core.example.invalid', permissionMode: 'bypassPermissions' }))
    expect(w).toHaveLength(2)
    expect(w.join('\n')).toMatch(/bypassPermissions/)
    expect(w.join('\n')).toMatch(/http/)
    expect(w.join('\n')).not.toContain(TOKEN)
  })

  it('writes each warning once', () => {
    const write = vi.fn()
    const cfg = RunnerConfig.parse({ ...base, permissionMode: 'bypassPermissions' })
    warnConfigOnce(cfg, write)
    warnConfigOnce(cfg, write)
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0][0]).toMatch(/^yoda-runner: warning: .*bypassPermissions.*\n$/)
  })
})

describe('multi-instance config', () => {
  const legacy = { coreUrl: 'https://core.example.invalid', token: TOKEN, executor: 'claude', workRoot: '/w', maxConcurrent: 2, pollSeconds: 15, repos: { 'g/r': { clonePath: '/c' } }, extraArgs: ['--model', 'sonnet'] }

  it('reads a version 1 file as instance "default", keeping its workRoot, limits and shared settings', () => {
    const loaded = readConfigFile({ YODA_RUNNER_CONFIG: file(legacy) })
    expect(loaded.legacy).toBe(true)
    expect(loaded.file).toEqual({
      version: 2,
      executor: 'claude',
      extraArgs: ['--model', 'sonnet'],
      workRoot: '/w',
      instances: [{ name: 'default', coreUrl: 'https://core.example.invalid', token: TOKEN, repos: { 'g/r': { clonePath: '/c' } }, maxConcurrent: 2, pollSeconds: 15, workRoot: '/w' }],
    })
    const [cfg] = resolveConfig({}, loaded).instances
    expect(cfg).toMatchObject({ name: 'default', workRoot: '/w', maxConcurrent: 2, pollSeconds: 15, extraArgs: ['--model', 'sonnet'] })
  })

  it('migrates the file on disk once, keeping the old one (0600) beside it', () => {
    const path = file(legacy)
    expect(migrateConfigFile({ YODA_RUNNER_CONFIG: path })).toMatch(/moved .* to the multi-instance format/)
    const now = JSON.parse(readFileSync(path, 'utf8'))
    expect(now.version).toBe(2)
    expect(now.instances[0].token).toBe(TOKEN)
    expect(JSON.parse(readFileSync(`${path}.v1.bak`, 'utf8'))).toEqual(legacy)
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(`${path}.v1.bak`).mode & 0o777).toBe(0o600)
    }
    expect(migrateConfigFile({ YODA_RUNNER_CONFIG: path })).toBeNull()
    expect(loadConfig({ YODA_RUNNER_CONFIG: path })).toMatchObject({ name: 'default', coreUrl: 'https://core.example.invalid', maxConcurrent: 2 })
  })

  it('leaves a file it cannot write as it is (a read-only mount) and reads it as version 2', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return
    const dir = join(tmp.dir, `ro-${Math.random().toString(36).slice(2)}`)
    mkdirSync(dir)
    const path = join(dir, 'config.json')
    writeFileSync(path, JSON.stringify({ executor: 'claude', repos: {} }))
    chmodSync(dir, 0o500)
    try {
      expect(migrateConfigFile({ YODA_RUNNER_CONFIG: path })).toMatch(/cannot be rewritten/)
      // The container's case: no token in the file, URL and token from the environment.
      const cfg = loadConfig({ YODA_RUNNER_CONFIG: path, YODA_CORE_URL: 'http://core:4000', YODA_RUNNER_TOKEN: TOKEN })
      expect(cfg).toMatchObject({ name: 'default', coreUrl: 'http://core:4000', token: TOKEN })
    } finally {
      chmodSync(dir, 0o700)
    }
  })

  it('resolves each instance with the shared settings, its own limits and its own work directory', () => {
    const path = file({
      version: 2,
      executor: 'claude',
      workRoot: '/w',
      pollSeconds: 20,
      maxConcurrent: 3,
      permissionMode: 'acceptEdits',
      instances: [
        { name: 'main', coreUrl: 'https://a.invalid', token: TOKEN, maxConcurrent: 2, repos: { 'g/a': { cloneUrl: 'https://git.invalid/g/a.git' } } },
        { name: 'lab', coreUrl: 'https://b.invalid/api', token: TOKEN, pollSeconds: 60 },
      ],
    })
    const r = resolveConfig({ YODA_RUNNER_CONFIG: path })
    expect(r.maxConcurrent).toBe(3)
    expect(r.instances.map((c) => [c.name, c.coreUrl, c.maxConcurrent, c.pollSeconds, c.workRoot])).toEqual([
      ['main', 'https://a.invalid', 2, 20, '/w/instances/main'],
      ['lab', 'https://b.invalid/api', 1, 60, '/w/instances/lab'],
    ])
    expect(() => loadConfig({ YODA_RUNNER_CONFIG: path })).toThrow(/several instances/)
    expect(loadConfig({ YODA_RUNNER_CONFIG: path }, 'lab').coreUrl).toBe('https://b.invalid/api')
    expect(loadConfig({ YODA_RUNNER_CONFIG: path, YODA_RUNNER_INSTANCE: 'main' }).name).toBe('main')
    // The global cap never exceeds what the instances can take together.
    const small = file({ version: 2, maxConcurrent: 9, instances: [{ name: 'x', coreUrl: 'https://a.invalid', token: TOKEN }] })
    expect(resolveConfig({ YODA_RUNNER_CONFIG: small }).maxConcurrent).toBe(1)
  })

  it('M4: infra.ssh needs a config with this instance only, and sshPeers must be fingerprints', () => {
    const inst = (name: string) => ({ name, coreUrl: 'https://a.invalid', token: TOKEN })
    const two = file({ version: 2, infra: { ssh: true }, instances: [inst('infra'), inst('lab')] })
    expect(() => resolveConfig({ YODA_RUNNER_CONFIG: two })).toThrow(/infra\.ssh needs a config file with this instance only/)
    const fp = `SHA256:${'A'.repeat(43)}`
    const one = file({ version: 2, infra: { ssh: true, sshPeers: [fp] }, instances: [inst('infra')] })
    expect(resolveConfig({ YODA_RUNNER_CONFIG: one }).instances[0]!.infra).toMatchObject({ ssh: true, sshPeers: [fp] })
    const bad = file({ version: 2, infra: { ssh: true, sshPeers: ['not-a-fingerprint'] }, instances: [inst('infra')] })
    expect(() => resolveConfig({ YODA_RUNNER_CONFIG: bad })).toThrow(/sshPeers/)
  })

  it('N6: finds other runner config files of this OS user next to the active one and in the default folder', () => {
    const a = join(tmp.dir, 'n6-a')
    const b = join(tmp.dir, 'n6-b')
    mkdirSync(a)
    mkdirSync(b)
    const active = join(a, 'config.json')
    writeFileSync(active, JSON.stringify({ version: 2, instances: [] }))
    writeFileSync(join(a, 'infra-ssh-infra.key.json'), JSON.stringify({ publicKey: 'x', privateKey: 'y' }))
    writeFileSync(join(a, 'notes.json'), '[1, 2]')
    writeFileSync(join(a, 'broken.json'), '{')
    expect(otherRunnerConfigs(active, [a, b])).toEqual([])
    writeFileSync(join(a, 'dev.json'), JSON.stringify({ version: 2, instances: [{ name: 'dev' }] }))
    writeFileSync(join(b, 'config.json'), JSON.stringify({ coreUrl: 'https://a.invalid' }))
    expect(otherRunnerConfigs(active, [a, b, a])).toEqual([join(a, 'dev.json'), join(b, 'config.json')])
  })

  it('refuses bad instance names, duplicates, unknown keys and ambiguous env overrides, never echoing a token', () => {
    const inst = { coreUrl: 'https://a.invalid', token: TOKEN }
    const bad = (instances: unknown[]) => () => resolveConfig({ YODA_RUNNER_CONFIG: file({ version: 2, instances }) })
    expect(bad([{ ...inst, name: 'Bad Name' }])).toThrow(/name/)
    expect(bad([{ ...inst, name: 'a' }, { ...inst, name: 'a' }])).toThrow(/used twice/)
    expect(bad([{ ...inst, name: 'a', executor: 'codex' }])).toThrow(/unknown setting executor/)
    expect(bad([{ name: 'a', coreUrl: 'https://a.invalid', token: 'nope' }])).toThrow(/token/)
    try {
      bad([{ name: 'a', coreUrl: 'nope', token: TOKEN }])()
    } catch (e) {
      expect(String(e)).not.toContain(TOKEN)
    }
    const two = file({ version: 2, instances: [{ ...inst, name: 'a' }, { ...inst, name: 'b' }] })
    expect(() => resolveConfig({ YODA_RUNNER_CONFIG: two, YODA_RUNNER_TOKEN: TOKEN })).toThrow(/YODA_RUNNER_INSTANCE/)
    expect(resolveConfig({ YODA_RUNNER_CONFIG: two, YODA_RUNNER_TOKEN: TOKEN, YODA_CORE_URL: 'https://c.invalid', YODA_RUNNER_INSTANCE: 'b' }).instances[1]!.coreUrl).toBe('https://c.invalid')
    expect(() => readConfigFile({ YODA_RUNNER_CONFIG: file({ version: 3, instances: [] }) })).toThrow(/unknown version/)
  })

  it('maskedFile masks every token and clone URL credential', () => {
    const shown = JSON.stringify(
      maskedFile({
        version: 2,
        instances: [{ name: 'a', token: TOKEN, repos: { 'g/a': { cloneUrl: 'https://oauth2:glpat-TESTONLYxxxx@gitlab.example.invalid/g/a.git' } } }], // DEV ONLY: test placeholder
      }),
    )
    expect(shown).not.toContain(TOKEN)
    expect(shown).not.toContain('glpat-')
  })
})
