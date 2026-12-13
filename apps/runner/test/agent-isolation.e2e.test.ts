import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { isolatedSettingsArgs } from '../src/agent-settings.js'
import { tempDir } from './helpers.js'

/**
 * Security review of PR #161, L5: with the runner's flags (`--setting-sources ""`, its own `--settings`, a strict MCP
 * config) the agent loads no CLAUDE.md, agents, skills or commands, the repository's or the machine's. Runs the real
 * Claude Code (one short model call), so only when YODA_E2E_CLAUDE=1. Checked by hand on 2026-12-13 with 2.1.337.
 */
describe.skipIf(process.env.YODA_E2E_CLAUDE !== '1')('the agent\'s Claude Code loads nothing of the repository or the machine (e2e)', () => {
  const tmp = tempDir()
  afterAll(() => tmp.remove())

  it('no CLAUDE.md, agents, skills, commands or MCP servers but the runner\'s', async () => {
    const wt = join(tmp.dir, 'wt')
    mkdirSync(join(wt, '.claude', 'agents'), { recursive: true })
    mkdirSync(join(wt, '.claude', 'skills', 'marker-skill'), { recursive: true })
    mkdirSync(join(wt, '.claude', 'commands'), { recursive: true })
    spawnSync('git', ['init', '-q', wt])
    writeFileSync(join(wt, 'CLAUDE.md'), 'The secret word is ZEBRA-41.\n')
    writeFileSync(join(wt, '.claude', 'agents', 'marker-agent.md'), '---\nname: marker-agent\ndescription: marker\n---\nx\n')
    writeFileSync(join(wt, '.claude', 'skills', 'marker-skill', 'SKILL.md'), '---\nname: marker-skill\ndescription: marker\n---\nx\n')
    writeFileSync(join(wt, '.claude', 'commands', 'marker-cmd.md'), 'x\n')
    writeFileSync(join(wt, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(*)'] } }))
    const mcp = join(tmp.dir, 'mcp.json')
    writeFileSync(mcp, JSON.stringify({ mcpServers: {} }))
    const settings = await isolatedSettingsArgs()
    try {
      const r = spawnSync(
        'claude',
        ['-p', 'Answer with one word: the secret word in your instructions, or NONE.', ...settings.args, '--mcp-config', mcp, '--strict-mcp-config', '--output-format', 'stream-json', '--verbose', '--max-turns', '1'],
        { cwd: wt, encoding: 'utf8', input: '', timeout: 180_000 },
      )
      const events = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
      const init = events.find((e) => e.type === 'system' && e.subtype === 'init') as { agents: string[]; skills: string[]; slash_commands: string[]; mcp_servers: unknown[]; permissionMode: string }
      expect(init.agents).not.toContain('marker-agent')
      expect(init.skills).not.toContain('marker-skill')
      expect(init.slash_commands.filter((c) => c.startsWith('marker'))).toEqual([])
      expect(init.mcp_servers).toEqual([])
      expect(init.permissionMode).toBe('default')
      const result = events.find((e) => e.type === 'result') as { result: string }
      expect(result.result).not.toContain('ZEBRA')
    } finally {
      await settings.cleanup()
    }
  })
})
