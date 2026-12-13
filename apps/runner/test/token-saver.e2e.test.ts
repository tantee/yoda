import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { isolatedSettingsArgs } from '../src/agent-settings.js'
import { agentEnv } from '../src/executors/types.js'
import { startSupervisor, SUPERVISOR_SERVER } from '../src/supervisor.js'
import { readSavings, resolveTokenSaver, saverEnv } from '../src/token-saver.js'
import { tempDir } from './helpers.js'

const run = (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('close', (status) => resolve({ status, stdout, stderr }))
  })

const RTK = resolveTokenSaver({ tokenSaver: 'auto', workRoot: '/nonexistent-yoda-work' }).saver

/**
 * 1.81.0: the supervisor's PreToolUse hook puts an allowed call through the pinned rtk before Claude Code's own
 * permission check (which allows read-only commands such as `git status` without asking the prompt tool), and that is
 * what runs: rtk records the call in the run's own file. Runs the real Claude Code
 * (a short model call) and the real rtk, so only when YODA_E2E_CLAUDE=1 and rtk is installed.
 */
describe.skipIf(process.env.YODA_E2E_CLAUDE !== '1' || !RTK)('the supervisor puts an allowed call through the pinned rtk (e2e)', () => {
  const tmp = tempDir()
  afterAll(() => tmp.remove())

  it('git status runs as <pinned rtk> git status', { timeout: 240_000 }, async () => {
    const wt = join(tmp.dir, 'wt')
    mkdirSync(wt, { recursive: true })
    spawnSync('git', ['init', '-q', wt])
    writeFileSync(join(wt, 'a.txt'), 'hello\n')
    const saver = { name: RTK!.name, path: RTK!.path }
    const escalated: string[] = []
    const sup = await startSupervisor({ worktree: wt, roots: [wt], writable: [wt], tokenSavers: [saver] }, async (req) => {
      escalated.push(String(req.input.command))
      return { behavior: 'deny', message: 'not in this test' }
    }, () => {}, saver)
    const mcp = join(tmp.dir, 'mcp.json')
    writeFileSync(mcp, JSON.stringify({ mcpServers: { [SUPERVISOR_SERVER]: sup.server } }))
    const db = join(tmp.dir, 'token-saver.db')
    // The isolated settings with the supervisor's token-saver hook, the one hook the agent runs.
    const settings = await isolatedSettingsArgs(process.env, sup.hook)
    try {
      // Not spawnSync: the supervisor answers from this process.
      const r = await run(
        'claude',
        [
          '-p',
          'Use the Bash tool once to run exactly this command: git status --short\nThen answer DONE.',
          ...settings.args,
          '--mcp-config', mcp, '--strict-mcp-config',
          '--permission-mode', 'default',
          '--permission-prompt-tool', sup.tool,
          '--disallowedTools', `mcp__${SUPERVISOR_SERVER}`,
          '--output-format', 'stream-json', '--verbose', '--max-turns', '4', '--model', 'haiku',
        ],
        { cwd: wt, env: saverEnv(agentEnv(process.env), saver, db) },
      )
      expect(r.status, r.stderr).toBe(0)
      // The hook asked; the rewritten call then came to the supervisor (Claude Code does not allow `/…/rtk git status`
      // by itself, as it does `git status`), which allowed it as `git status --short`.
      expect(sup.rewritten()).toBeGreaterThanOrEqual(1)
      expect(escalated).toEqual([])
      expect([...sup.local.values()]).toEqual(expect.arrayContaining([expect.objectContaining({ command: 'git status --short', decision: 'allow' })]))
      // rtk ran: its record of the run has the call.
      expect(readSavings(RTK!, db)?.commands).toBeGreaterThanOrEqual(1)
    } finally {
      await settings.cleanup()
      await sup.close()
    }
  })
})
