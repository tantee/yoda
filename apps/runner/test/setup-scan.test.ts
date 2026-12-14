import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readPicks, scanHost, setupScanTick } from '../src/setup-scan.js'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

/** A made-up host: no real file of this machine is read. */
function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), 'yoda-scan-'))
  homes.push(home)
  const c = join(home, '.claude')
  const put = (p: string, text: string) => {
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, text)
  }
  put(join(c, 'CLAUDE.md'), '# Rules\nBe brief.\n@RTK.md\n')
  put(join(c, 'RTK.md'), 'rtk notes')
  put(join(c, '.credentials.json'), '{"never":"read"}')
  put(join(c, 'skills', 'rama-nuxt', 'SKILL.md'), '---\nname: rama-nuxt\ndescription: The org Nuxt module\n---\nUse it.\n')
  put(join(c, 'skills', 'vue', 'SKILL.md'), '---\nname: vue\ndescription: Vue\n---\nx\n')
  put(join(c, 'skills', 'leaky', 'SKILL.md'), `---\nname: leaky\ndescription: d\n---\nkey: ${'AKIA' + 'Q'.repeat(16)}\n`)
  put(join(home, '.agents', '.skill-lock.json'), JSON.stringify({ skills: { vue: { source: 'onmax/nuxt-skills', sourceType: 'github', skillPath: 'skills/vue/SKILL.md' } } }))
  put(join(c, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'superpowers@official': [{ version: '5.0.0' }], 'gitlab@official': [{}] } }))
  put(join(c, 'plugins', 'known_marketplaces.json'), JSON.stringify({ official: { source: { source: 'github', repo: 'anthropics/claude-plugins-official' } } }))
  put(join(c, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: 'rtk hook --secret-flag=abc' }] }], PostToolUse: [{ hooks: [{ command: 'rtk other' }] }] }, permissions: { allow: ['Bash(*)'] } }))
  const slug = home.replace(/\//g, '-')
  put(join(c, 'projects', `${slug}-work-his-service`, 'memory', 'a.md'), 'The HIS build uses Java 21.')
  put(join(c, 'projects', `${slug}-work-his-service`, 'memory', 'MEMORY.md'), '- index')
  put(join(c, 'projects', `${slug}-odoo`, 'memory', 'b.md'), 'odoo note')
  return { HOME: home, PATH: process.env.PATH }
}

const mcp = () => 'Checking MCP server health...\n\ngitlab: https://gitlab.example.org/api/v4/mcp (HTTP) - ! Needs authentication\nlocal: /usr/local/bin/thing --flag - ✓ Connected\n'

describe('scanHost', () => {
  it('lists names, sources and advice, never a command, URL path or credential file', () => {
    const env = fakeHome()
    const items = scanHost(env, mcp)
    const by = (k: string) => items.find((i) => i.key === k)
    expect(by('instructions:CLAUDE.md')?.advice).toBe('include')
    expect(by('instructions:RTK.md')?.advice).toBe('exclude')
    expect(by('skill:rama-nuxt')).toMatchObject({ advice: 'include', source: 'local', uploadable: true, description: 'The org Nuxt module' })
    expect(by('skill:vue')).toMatchObject({ advice: 'include', source: 'github:onmax/nuxt-skills', git: { repo: 'onmax/nuxt-skills', path: 'skills/vue' }, uploadable: false })
    expect(by('plugin:superpowers@official')).toMatchObject({ advice: 'include', git: { repo: 'anthropics/claude-plugins-official', path: 'superpowers', marketplace: true } })
    expect(by('plugin:gitlab@official')?.advice).toBe('credential')
    expect(by('hook:rtk')).toMatchObject({ description: 'PreToolUse, PostToolUse', advice: 'exclude' })
    expect(by('setting:permissions')?.advice).toBe('exclude')
    expect(items.find((i) => i.kind === 'memory' && i.name.endsWith('his-service'))).toMatchObject({ advice: 'include', files: 1 })
    expect(items.find((i) => i.kind === 'memory' && i.name.endsWith('odoo'))?.advice).toBe('exclude')
    expect(by('mcp:gitlab')).toMatchObject({ advice: 'credential', description: 'remote: gitlab.example.org' })
    expect(by('mcp:local')).toMatchObject({ description: 'stdio: thing' })
    const all = JSON.stringify(items)
    expect(all).not.toContain('secret-flag')
    expect(all).not.toContain('/api/v4')
    expect(all).not.toContain('never')
  })
})

describe('readPicks', () => {
  it('uploads the picked text without @ lines, and never a file the filter blocks', () => {
    const env = fakeHome()
    const slug = env.HOME.replace(/\//g, '-')
    const up = readPicks(['instructions:CLAUDE.md', 'skill:rama-nuxt', 'skill:leaky', `memory:${slug}-work-his-service`, 'memory:../../etc'], env)
    expect(up.map((u) => u.key)).toEqual(['instructions:CLAUDE.md', 'skill:rama-nuxt', `memory:${slug}-work-his-service`])
    expect(up[0]!.files[0]!.text).toBe('# Rules\nBe brief.')
    expect(up[2]!.files.map((f) => f.path)).toEqual(['a.md'])
  })
})

describe('setupScanTick', () => {
  it('refuses when the config does not allow scans, lists when it does, and stops on an older core', async () => {
    const env = fakeHome()
    const sent: unknown[] = []
    const core = (scan: unknown) => ({
      setupScanPoll: async () => ({ scan }) as never,
      reportSetupScan: async (b: unknown) => {
        sent.push(b)
        return {} as never
      },
    })
    const scan = { id: '00000000-0000-4000-8000-000000000001', phase: 'list', picks: [] }
    expect(await setupScanTick({ allowSetupScan: false }, core(scan), () => undefined, env)).toBe(true)
    expect(sent.pop()).toEqual({ scanId: scan.id, refused: true })
    await setupScanTick({ allowSetupScan: true }, core(scan), () => undefined, env)
    expect((sent.pop() as { items: unknown[] }).items.length).toBeGreaterThan(5)
    const { McpToolError } = await import('../src/core.js')
    const old = { setupScanPoll: async () => Promise.reject(new McpToolError('unknown_tool', 'no such tool')), reportSetupScan: async () => ({}) as never }
    expect(await setupScanTick({ allowSetupScan: true }, old as never, () => undefined, env)).toBe(false)
  })
})

describe('security review of PR #164', () => {
  it('M4: a pick is a key this machine lists; core never names a path to read', () => {
    const env = fakeHome()
    const slug = env.HOME.replace(/\//g, '-')
    writeFileSync(join(env.HOME, '.zsh_history'), 'export TOKEN=never')
    writeFileSync(join(env.HOME, '.claude', 'notes.md'), 'not included by CLAUDE.md')
    mkdirSync(join(env.HOME, '.claude', 'projects', `${slug}-x`, 'memory', '.hidden'), { recursive: true })
    const up = readPicks(
      [
        'skill:../..',
        'skill:../../.ssh',
        'instructions:.zsh_history',
        'instructions:../.zsh_history',
        'instructions:notes.md',
        'instructions:settings.json',
        'instructions:.credentials.json',
        'memory:..',
        'memory:../..',
        `memory:${slug}-x/memory/.hidden`,
        'hook:rtk',
        'setting:permissions',
        'skill:vue', // listed, but core fetches it from GitHub itself
      ],
      env,
    )
    expect(up).toEqual([])
    // A listed item still uploads; its files are the ones whose hashes the list gave core.
    const listed = scanHost(env, () => '').find((i) => i.key === 'skill:rama-nuxt')!
    const [skill] = readPicks(['skill:rama-nuxt'], env)
    expect(skill!.files.map((f) => f.path)).toEqual(listed.fileHashes.map((h) => h.path))
  })

  it('M4: a skill with one blocked file is not uploaded in part', () => {
    const env = fakeHome()
    writeFileSync(join(env.HOME, '.claude', 'skills', 'rama-nuxt', 'ref.md'), `key: ${'AKIA' + 'Q'.repeat(16)}`)
    expect(readPicks(['skill:rama-nuxt'], env)).toEqual([])
  })

  it('L6: a scan an admin asks for does not run `claude mcp list` (it would start every stdio MCP server)', async () => {
    const env = fakeHome()
    const bin = join(env.HOME, 'bin')
    const marker = join(env.HOME, 'claude-was-run')
    mkdirSync(bin)
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho 'local: /bin/thing - ✓ Connected'\n`, { mode: 0o755 })
    const sent: { items?: { kind: string }[] }[] = []
    const core = {
      setupScanPoll: async () => ({ scan: { id: '00000000-0000-4000-8000-000000000001', phase: 'list', picks: [] } }) as never,
      reportSetupScan: async (b: unknown) => {
        sent.push(b as never)
        return {} as never
      },
    }
    await setupScanTick({ allowSetupScan: true }, core, () => undefined, { ...env, PATH: `${bin}:${env.PATH}` })
    expect(existsSync(marker)).toBe(false)
    expect(sent[0]!.items!.some((i) => i.kind === 'mcp')).toBe(false)
  })
})
