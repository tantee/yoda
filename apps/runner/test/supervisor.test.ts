import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { judgeLocally, startSupervisor, type PromptRequest, type SupervisorScope } from '../src/supervisor.js'
import { tempDir } from './helpers.js'

const bash = (command: string): PromptRequest => ({ tool_name: 'Bash', input: { command, description: 'x' } })

describe('the runner\'s written policy (1.80.0)', () => {
  const tmp = tempDir()
  let scope: SupervisorScope
  beforeAll(() => {
    const wt = join(tmp.dir, 'run', 'his-service')
    mkdirSync(join(wt, 'src', 'main'), { recursive: true })
    mkdirSync(join(tmp.dir, 'run', 'evidence'), { recursive: true })
    writeFileSync(join(wt, 'pom.xml'), '<project/>')
    writeFileSync(join(tmp.dir, 'secret.json'), '{}')
    scope = { worktree: wt, roots: [wt, join(tmp.dir, 'run', 'evidence')], writable: [wt, join(tmp.dir, 'run', 'evidence')] }
  })
  afterAll(() => tmp.remove())
  const verdict = (cmd: string) => judgeLocally(bash(cmd), scope).verdict

  it('allows the live round\'s refused reads and git, judged on what they really run', () => {
    // Every one of these was refused in T-HIS round 8 ("requires approval").
    for (const cmd of [
      'rtk git status --short | head -50; rtk git log --oneline -15; rtk ls ../evidence 2>/dev/null',
      'rtk git status --short',
      'rtk proxy git status --short',
      "rtk find src -name 'InsuranceLimitService*'",
      'git log --oneline -15',
      'git diff --stat origin/main..HEAD',
      'git add -A && git commit -m "fix(cashier): split the bill between payers"',
      `git commit -m "$(cat <<'EOF'\nfeat(patient): insurance limit\n\nwhy\nEOF\n)"`,
      'git branch --show-current',
      'git branch -a',
      'grep -rn "InsuranceLimit" src | head -20',
      'cat pom.xml',
      "sed -n '1,40p' pom.xml",
      'yoda-check test',
    ]) {
      expect(verdict(cmd), cmd).toBe('allow')
    }
  })

  it('refuses git by absolute path (it skips the runner\'s git guard), with what to run instead', () => {
    const v = judgeLocally(bash('/usr/bin/git status --short'), scope)
    expect(v.verdict).toBe('deny')
    expect(v.why).toContain('git status --short')
  })

  it('refuses pushes, remotes, git config, forcing and deleting branches', () => {
    for (const cmd of ['git push origin HEAD', 'rtk git push', 'git remote set-url origin x', 'git config user.email x', 'git checkout --force main', 'git branch -D main', 'git -C / status']) {
      expect(verdict(cmd), cmd).toBe('deny')
    }
  })

  it('refuses anything outside the run\'s folders, reads included', () => {
    for (const cmd of [`cat ${join(tmp.dir, 'secret.json')}`, 'cat ~/.ssh/id_ed25519', 'ls ../../', 'find / -name id_rsa', `ls ${tmp.dir}/*`, 'git diff > /tmp/x.patch']) {
      expect(verdict(cmd), cmd).toBe('deny')
    }
    expect(judgeLocally({ tool_name: 'Read', input: { file_path: join(tmp.dir, 'secret.json') } }, scope).verdict).toBe('deny')
    expect(judgeLocally({ tool_name: 'Read', input: { file_path: join(scope.worktree, 'pom.xml') } }, scope).verdict).toBe('allow')
    expect(judgeLocally({ tool_name: 'WebFetch', input: { url: 'https://x' } }, scope).verdict).toBe('deny')
  })

  it('escalates builds, anything it cannot read, and read commands that write or run', () => {
    for (const cmd of ['./mvnw -v', 'sh ./mvnw -q test', 'npm install', 'curl https://example.org', 'echo $(id)', 'find . -name x -exec rm {} \\;', "sed -i 's/a/b/' pom.xml", 'FOO=1 git status', 'git commit --amend -m x', 'git stash', 'sleep 100 &']) {
      expect(verdict(cmd), cmd).toBe('escalate')
    }
  })
})

describe('the supervisor over its socket (1.80.0)', () => {
  const tmp = tempDir()
  afterAll(() => tmp.remove())

  /** Calls the supervisor's MCP program as Claude Code would: initialize, then tools/call approve. */
  async function callTool(server: { command: string; args: string[] }, args: Record<string, unknown>): Promise<{ behavior: string; message?: string; updatedInput?: unknown }> {
    const child = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'inherit'] })
    const lines: string[] = []
    let buf = ''
    const got = new Promise<void>((resolve) => {
      child.stdout.setEncoding('utf8').on('data', (d: string) => {
        buf += d
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          lines.push(buf.slice(0, nl))
          buf = buf.slice(nl + 1)
          if (lines.length === 3) resolve()
        }
      })
    })
    const send = (m: unknown) => child.stdin.write(`${JSON.stringify(m)}\n`)
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'approve', arguments: args } })
    await got
    child.kill()
    const res = JSON.parse(lines[2]!) as { result: { content: { text: string }[] } }
    expect(JSON.parse(lines[1]!).result.tools[0].name).toBe('approve')
    return JSON.parse(res.result.content[0]!.text)
  }

  it('answers from its own policy, sends the rest to escalate, and tallies its decisions', async () => {
    const wt = join(tmp.dir, 'wt')
    mkdirSync(wt, { recursive: true })
    const asked: string[] = []
    const sup = await startSupervisor({ worktree: wt, roots: [wt], writable: [wt] }, async (req, local) => {
      asked.push(`${req.tool_name}:${local.normalized}:${req.tool_use_id}`)
      return { behavior: 'deny', message: 'a person said no: use yoda-check test' }
    })
    try {
      const input = { command: 'rtk git status --short', description: 'status' }
      expect(await callTool(sup.server, { tool_name: 'Bash', input, tool_use_id: 'toolu_1' })).toEqual({ behavior: 'allow', updatedInput: input })
      expect(await callTool(sup.server, { tool_name: 'Bash', input: { command: 'git push' }, tool_use_id: 'toolu_2' })).toMatchObject({ behavior: 'deny' })
      expect(await callTool(sup.server, { tool_name: 'Bash', input: { command: './mvnw -q test' }, tool_use_id: 'toolu_3' })).toEqual({ behavior: 'deny', message: 'a person said no: use yoda-check test' })
      expect(asked).toEqual(['Bash:./mvnw -q test:toolu_3'])
      expect([...sup.local.values()].map((d) => [d.command, d.decision, d.count])).toEqual([
        ['git status --short', 'allow', 1],
        ['git push', 'deny', 1],
      ])
    } finally {
      await sup.close()
    }
  })
})
