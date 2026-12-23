import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 1.117.0: what Codex and OpenCode need from the runner besides the gate (docs/design/coding-agents-parity.md):
 * the agent's own session id behind Yoda's (resume, follow-ups), and the agent baseline laid out the way each agent
 * reads it (instructions, skills, agents).
 */

// ---------------------------------------------------------------------------------------------------------------
// A run's own folder

/**
 * The private folder (0700) of one Codex or OpenCode run: the run's HOME and config, the gate's hook or plugin and
 * its socket. Beside the work root, never in the system's temp folder: Codex's `workspace-write` sandbox lets the
 * agent's commands write to `$TMPDIR` and `/tmp`, where they could replace the hook or the socket.
 */
export const runsRoot = (workRoot: string) => `${workRoot.replace(/\/+$/, '')}.agent-runs`

export async function agentRunDir(workRoot: string, agent: string): Promise<string> {
  const root = runsRoot(workRoot)
  await mkdir(root, { recursive: true, mode: 0o700 })
  await chmod(root, 0o700)
  const dir = await mkdtemp(join(root, `${agent}-`))
  await chmod(dir, 0o700)
  return dir
}

// ---------------------------------------------------------------------------------------------------------------
// Sessions

/**
 * Claude Code takes the session id the runner gives it (`--session-id <run id>`); Codex (a thread id) and OpenCode
 * (`ses_…`) make their own. The runner keeps which one belongs to each Yoda session id, so a resume after a network
 * error, a runner restart or a follow-up finds it: `<workRoot>.agent-sessions/<agent>/<yoda id>` (beside the work
 * root, outside every run's folders; 0700, files 0600). Ids are checked on the way in and out.
 */
const YODA_ID = /^[A-Za-z0-9_-]{1,80}$/
const AGENT_ID = /^[A-Za-z0-9_.:-]{1,200}$/

export const sessionsRoot = (workRoot: string) => `${workRoot.replace(/\/+$/, '')}.agent-sessions`

export async function saveAgentSession(workRoot: string, agent: string, yodaId: string, agentId: string): Promise<void> {
  if (!YODA_ID.test(yodaId) || !AGENT_ID.test(agentId)) return
  const dir = join(sessionsRoot(workRoot), agent)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(sessionsRoot(workRoot), 0o700).catch(() => undefined)
  await writeFile(join(dir, yodaId), agentId, { mode: 0o600 })
  // Old entries go (a kept session lasts days, not months).
  void pruneSessions(dir).catch(() => undefined)
}

export async function loadAgentSession(workRoot: string, agent: string, yodaId: string): Promise<string | null> {
  if (!YODA_ID.test(yodaId)) return null
  const id = (await readFile(join(sessionsRoot(workRoot), agent, yodaId), 'utf8').catch(() => '')).trim()
  return AGENT_ID.test(id) ? id : null
}

async function pruneSessions(dir: string, maxAgeMs = 60 * 24 * 3600_000): Promise<void> {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n)
    const s = await stat(p).catch(() => null)
    if (s && Date.now() - s.mtimeMs > maxAgeMs) await rm(p, { force: true })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The agent baseline, from the folder the runner laid out for Claude Code (baseline.ts)

export type BaselineSkill = { name: string; dir: string }
export type BaselineAgent = { name: string; description: string; body: string }
export type BaselineContent = { instructions: string | null; instructionsFile: string | null; skills: BaselineSkill[]; agents: BaselineAgent[] }

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}
const list = (p: string) => (isDir(p) ? readdirSync(p).filter((n) => SAFE_NAME.test(n)) : [])

/** Splits a definition file's YAML frontmatter (the simple `key: value` lines Yoda keeps) from its body. */
export function frontmatter(text: string): { fields: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!m) return { fields: {}, body: text }
  const fields: Record<string, string> = {}
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (kv) fields[kv[1]!] = kv[2]!.replace(/^["']|["']$/g, '').trim()
  }
  return { fields, body: m[2]! }
}

/**
 * The baseline's instructions (with the shared memory, as Claude Code gets them), skills and agents, read from its
 * cached, checked, read-only folder. Plugins are read for their skills and agents only: their commands, hooks, MCP
 * servers and LSP settings are Claude Code's (and the cleaning already dropped hooks and servers).
 */
export function readBaseline(dir: string): BaselineContent {
  const instructionsFile = existsSync(join(dir, 'instructions.md')) ? join(dir, 'instructions.md') : null
  const instructions = instructionsFile ? readFileSync(instructionsFile, 'utf8') : null
  const roots = [join(dir, 'plugin'), ...list(join(dir, 'plugins')).map((p) => join(dir, 'plugins', p))]
  const skills: BaselineSkill[] = []
  const agents: BaselineAgent[] = []
  const seen = new Set<string>()
  for (const r of roots) {
    for (const s of list(join(r, 'skills'))) {
      const d = join(r, 'skills', s)
      if (!existsSync(join(d, 'SKILL.md')) || seen.has(`s:${s}`)) continue
      seen.add(`s:${s}`)
      skills.push({ name: s, dir: d })
    }
    for (const f of list(join(r, 'agents')).filter((n) => n.endsWith('.md'))) {
      const { fields, body } = frontmatter(readFileSync(join(r, 'agents', f), 'utf8'))
      const name = (fields.name && SAFE_NAME.test(fields.name) ? fields.name : f.slice(0, -3)).replace(/\./g, '-')
      if (!SAFE_NAME.test(name) || seen.has(`a:${name}`)) continue
      seen.add(`a:${name}`)
      agents.push({ name, description: (fields.description ?? name).slice(0, 1000), body })
    }
  }
  return { instructions, instructionsFile, skills, agents }
}

/** Copies the baseline's skills into `to/<name>/` (each a folder with its SKILL.md), read-only. */
export async function copySkills(skills: BaselineSkill[], to: string): Promise<void> {
  await mkdir(to, { recursive: true, mode: 0o700 })
  for (const s of skills) await cp(s.dir, join(to, s.name), { recursive: true, dereference: false, verbatimSymlinks: true })
}
