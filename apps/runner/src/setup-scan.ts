import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { screenText, type ReportSetupScanInput, type ScanItem } from '@yoda/shared'
import type { CoreClient } from './core.js'
import { McpToolError } from './core.js'
import type { RunnerConfig } from './config.js'

/**
 * 1.83.0: the list of this host's Claude Code setup, for an admin's import into the org baseline
 * (docs/design/runner-agent-baseline.md, 2.2 and D6).
 *
 * It reads names, sources, sizes and the hooks' first words: from `CLAUDE.md` and its `@` includes, the skills
 * folder and the `skills` CLI's lock file, the plugins' install records, the memory folders, and `claude mcp list`
 * (names and transport, a URL cut to its host). It never opens `.credentials.json`, `~/.claude.json`, a keychain, or
 * any `env` or header value. Text is uploaded only for the items an admin picked, only when this runner's config
 * allows scans (`allowSetupScan`), and each file only when the filter finds no secret or personal data in it.
 */

type Env = NodeJS.ProcessEnv
const configDir = (env: Env) => env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude')
const agentsDir = (env: Env) => join(env.HOME || homedir(), '.agents')

const readJson = (p: string): unknown => {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as unknown
  } catch {
    return null
  }
}
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** Design section 8: the advice for what this Mac had (others: exclude, for the admin to decide). */
const INCLUDE_SKILLS = new Set(['nuxt', 'nuxt-ui', 'nuxt-modules', 'vue', 'vueuse', 'vite', 'vitest', 'pnpm', 'vuetify-skilld'])
const HOST_SKILLS = /^(orca-|orchestration$)/
const SELF_EDIT = new Set(['find-skills', 'skill-creator', 'plugin-dev', 'claude-md-management', 'claude-code-setup'])
const CRED_PLUGINS = new Set(['gitlab', 'postman', 'figma', 'slack', 'linear', 'notion', 'atlassian', 'stitch'])
const INCLUDE_PLUGINS = new Set(['superpowers', 'frontend-design', 'typescript-lsp', 'jdtls-lsp', 'pyright-lsp'])

function skillAdvice(name: string): Pick<ScanItem, 'advice' | 'why'> {
  if (INCLUDE_SKILLS.has(name) || name.startsWith('rama-')) return { advice: 'include', why: 'the org stack' }
  if (HOST_SKILLS.test(name)) return { advice: 'exclude', why: 'for this host’s tools (Orca)' }
  if (SELF_EDIT.has(name)) return { advice: 'exclude', why: 'it would change the agent’s own setup' }
  if (name === 'stitch-design') return { advice: 'credential', why: 'needs the Stitch MCP and an account' }
  return { advice: 'exclude', why: 'not in the recommended list: pick it if the org needs it' }
}

function pluginAdvice(name: string): Pick<ScanItem, 'advice' | 'why'> {
  if (INCLUDE_PLUGINS.has(name)) return { advice: 'include', why: 'recommended (design section 8)' }
  if (CRED_PLUGINS.has(name)) return { advice: 'credential', why: 'its MCP server needs an account' }
  if (SELF_EDIT.has(name)) return { advice: 'exclude', why: 'it would change the agent’s own setup' }
  if (/^(commit-commands|code-review)$/.test(name)) return { advice: 'exclude', why: 'Yoda commits, pushes and reviews itself' }
  if (/^(playwright|chrome-devtools-mcp)$/.test(name)) return { advice: 'exclude', why: 'a browser MCP server: per project, not in the org baseline' }
  return { advice: 'exclude', why: 'not in the recommended list' }
}

/** Design 4.4: T-HIS and the org's shared libraries are proposed; other folders are the admin's call. */
function memoryAdvice(name: string): Pick<ScanItem, 'advice' | 'why'> {
  if (/(^|-)(his-service|his-ui|kai-pla|rama-[a-z-]+|ramaservice|infra-control-panel)$/.test(name)) return { advice: 'include', why: 'T-HIS or the shared libraries (design 4.4): each note becomes a draft to review' }
  if (/(^|-)odoo/.test(name)) return { advice: 'exclude', why: 'another business, production data' }
  return { advice: 'exclude', why: 'pick the folders of projects Yoda works; each note becomes a draft to review' }
}

const mdFiles = (dir: string, max = 400): string[] => {
  const out: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (out.length >= max) return
      if (e.name.startsWith('.')) continue
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) out.push(p)
    }
  }
  try {
    walk(dir)
  } catch {
    // unreadable: fewer files
  }
  return out
}
const sizeOf = (files: string[]) => files.reduce((n, f) => n + (statSync(f, { throwIfNoEntry: false })?.size ?? 0), 0)

/** `@path` lines of a CLAUDE.md: the files it includes (relative to its folder, or `~/`). */
function includes(text: string, base: string, env: Env): string[] {
  return [...text.matchAll(/^@(\S+)\s*$/gm)].map((m) => (m[1]!.startsWith('~/') ? join(env.HOME || homedir(), m[1]!.slice(2)) : join(base, m[1]!)))
}

type UploadFile = { path: string; text: string }
type Listed = Omit<ScanItem, 'fileHashes'> & Partial<Pick<ScanItem, 'fileHashes'>>
type Scanned = { items: Listed[]; readers: Map<string, () => UploadFile[]> }

/**
 * Files never read for an upload, whatever is asked (security review of PR #164, M4): Claude Code's history and
 * settings, its credentials and account file, and any dot-file.
 */
const NEVER_READ = /^(\..*|history\.jsonl|settings(\.[\w-]+)?\.json|\.credentials\.json|\.claude\.json)$/i
const readable = (p: string) => !NEVER_READ.test(basename(p))
const sha256 = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex')

/** An instructions file as it is uploaded: without its `@` lines (each include is an item of its own). */
const instructionsText = (p: string) => readFileSync(p, 'utf8').replace(/^@\S+\s*$/gm, '').trim()

/**
 * Lists the host's setup (names, sources, sizes), each uploadable item with the hashes of the files it would upload.
 * `mcpList` gives `claude mcp list`'s output: the local `yoda-runner baseline scan` runs it; a scan an admin asks for
 * does not (security review of PR #164, L6: its health check starts every stdio MCP server on this machine).
 */
export function scanHost(env: Env = process.env, mcpList: () => string = () => claudeMcpList(env)): ScanItem[] {
  const { items, readers } = scanLocal(env, mcpList)
  return items.map((i) => {
    const read = readers.get(i.key)
    return { ...i, fileHashes: read && i.uploadable ? read().map((f) => ({ path: f.path, sha256: sha256(f.text) })).slice(0, 400) : [] }
  })
}

function scanLocal(env: Env, mcpList: () => string): Scanned {
  const dir = configDir(env)
  const items: Listed[] = []
  const readers = new Map<string, () => UploadFile[]>()
  const claudeMd = join(dir, 'CLAUDE.md')
  if (existsSync(claudeMd)) {
    const text = readFileSync(claudeMd, 'utf8')
    readers.set('instructions:CLAUDE.md', () => [{ path: 'CLAUDE.md', text: instructionsText(claudeMd) }])
    items.push({ key: 'instructions:CLAUDE.md', kind: 'instructions', name: 'CLAUDE.md', description: 'global instructions (its @ includes are listed apart)', source: 'local', git: null, advice: 'include', why: 'review it: drop personal and Yoda-handled parts (design 8.1)', uploadable: true, files: 1, bytes: Buffer.byteLength(text), fileHashes: [] })
    for (const inc of includes(text, dir, env)) {
      if (!existsSync(inc) || !readable(inc)) continue
      const name = basename(inc)
      if (items.some((i) => i.key === `instructions:${name}`)) continue
      readers.set(`instructions:${name}`, () => [{ path: name, text: instructionsText(inc) }])
      const rtk = /rtk/i.test(name)
      items.push({ key: `instructions:${name}`, kind: 'instructions', name, description: 'included by CLAUDE.md', source: 'local', git: null, advice: rtk ? 'exclude' : 'include', why: rtk ? 'Yoda’s token-saver hook does this (1.81)' : '', uploadable: true, files: 1, bytes: statSync(inc).size, fileHashes: [] })
    }
  }

  // Skills: the skills CLI records where each came from.
  const lock = obj(obj(readJson(join(agentsDir(env), '.skill-lock.json'))).skills ?? readJson(join(agentsDir(env), '.skill-lock.json')))
  const skillsDir = join(dir, 'skills')
  for (const name of existsSync(skillsDir) ? readdirSync(skillsDir).filter((n) => !n.startsWith('.') && n !== 'synced') : []) {
    let real: string
    try {
      real = realpathSync(join(skillsDir, name))
      if (!statSync(real).isDirectory() || !existsSync(join(real, 'SKILL.md'))) continue
    } catch {
      continue
    }
    const files = mdFiles(real)
    const l = obj(lock[name])
    const repo = typeof l.source === 'string' && l.sourceType === 'github' && /^[\w.-]+\/[\w.-]+$/.test(l.source) ? l.source : null
    const path = typeof l.skillPath === 'string' ? dirname(l.skillPath) : ''
    const desc = /^description:\s*(.+)$/m.exec(readFileSync(join(real, 'SKILL.md'), 'utf8'))?.[1]?.replace(/^["'>|-]+\s*/, '').slice(0, 300) ?? ''
    items.push({
      key: `skill:${name}`,
      kind: 'skill',
      name,
      description: desc,
      source: repo ? `github:${repo}` : 'local',
      git: repo ? { repo, ref: 'HEAD', path, marketplace: false } : null,
      ...skillAdvice(name),
      uploadable: !repo,
      files: files.length,
      bytes: sizeOf(files),
      fileHashes: [],
    })
    if (!repo) {
      readers.set(`skill:${name}`, () =>
        mdFiles(real, 200)
          .filter((f) => /\.(md|txt|json|ya?ml)$/i.test(f) && readable(f) && statSync(f).size <= 200_000)
          .map((f) => ({ path: relative(real, f), text: readFileSync(f, 'utf8') })),
      )
    }
  }

  // Plugins: installed ones, by name@marketplace, with the marketplace's repository.
  const markets = obj(readJson(join(dir, 'plugins', 'known_marketplaces.json')))
  const installed = obj(obj(readJson(join(dir, 'plugins', 'installed_plugins.json'))).plugins)
  for (const [id, rec] of Object.entries(installed)) {
    const [name, market] = id.split('@') as [string, string | undefined]
    const first = obj(Array.isArray(rec) ? rec[0] : rec)
    const msrc = obj(obj(markets[market ?? '']).source)
    const repo = msrc.source === 'github' && typeof msrc.repo === 'string' ? msrc.repo : null
    items.push({
      key: `plugin:${id}`,
      kind: 'plugin',
      name,
      description: '',
      source: `${market ?? '?'}${typeof first.version === 'string' ? ` ${first.version}` : ''}`,
      git: repo ? { repo, ref: 'HEAD', path: name, marketplace: true } : null,
      ...pluginAdvice(name),
      uploadable: false,
      files: 0,
      bytes: 0,
    })
  }
  // Plugins synced from a claude.ai organisation: tied to that account.
  const synced = join(dir, 'plugins', 'synced')
  for (const bucket of existsSync(synced) ? readdirSync(synced).filter((n) => !n.startsWith('.')) : []) {
    for (const name of [...new Set(readdirSync(join(synced, bucket)).filter((n) => !n.startsWith('.') && !n.endsWith('.json')).map((n) => n.replace(/~.*$/, '')))]) {
      if (items.some((i) => i.key === `plugin:synced:${name}`)) continue
      items.push({ key: `plugin:synced:${name}`, kind: 'plugin', name, description: 'synced from claude.ai', source: 'claude.ai', git: null, advice: 'credential', why: 'tied to a claude.ai account and its connectors', uploadable: false, files: 0, bytes: 0 })
    }
  }

  // Hooks: the first word of each command (a shell snippet: "shell script") and its events, never the whole command.
  const settings = obj(readJson(join(dir, 'settings.json')))
  const hookEvents = new Map<string, string[]>()
  for (const [event, groups] of Object.entries(obj(settings.hooks))) {
    for (const g of Array.isArray(groups) ? groups : []) for (const h of Array.isArray(obj(g).hooks) ? (obj(g).hooks as unknown[]) : []) {
      const cmd = obj(h).command
      if (typeof cmd !== 'string') continue
      const first = cmd.trim().split(/\s+/)[0] ?? ''
      const head = /^(if|for|case|\[|\{|\()$/.test(first) || /[;&|]/.test(first) ? 'shell script' : basename(first).slice(0, 60)
      const evs = hookEvents.get(head) ?? []
      if (!evs.includes(event)) evs.push(event)
      hookEvents.set(head, evs)
    }
  }
  for (const [head, evs] of hookEvents) items.push({ key: `hook:${head}`, kind: 'hook', name: head, description: evs.join(', ').slice(0, 500), source: 'settings.json', git: null, advice: 'exclude', why: head === 'rtk' ? 'Yoda has its own token-saver hook' : 'only Yoda’s own hooks run in the baseline', uploadable: false, files: 0, bytes: 0 })
  for (const k of ['permissions', 'autoMode', 'env']) if (settings[k] !== undefined) items.push({ key: `setting:${k}`, kind: 'setting', name: k, description: 'settings.json (shape only)', source: 'settings.json', git: null, advice: 'exclude', why: 'the runner’s supervisor is the policy', uploadable: false, files: 0, bytes: 0 })

  // Memory: one item per folder with notes.
  const projects = join(dir, 'projects')
  const home = (env.HOME || homedir()).replace(/\//g, '-')
  for (const folder of existsSync(projects) ? readdirSync(projects).filter((f) => !f.startsWith('.')) : []) {
    const mem = join(projects, folder, 'memory')
    let files: string[]
    try {
      if (!lstatSync(mem).isDirectory()) continue
      files = readdirSync(mem).filter((f) => f.endsWith('.md') && f !== 'MEMORY.md').map((f) => join(mem, f))
    } catch {
      continue
    }
    if (!files.length) continue
    const name = folder.startsWith(home) ? folder.slice(home.length).replace(/^-+/, '') || folder : folder
    items.push({ key: `memory:${folder}`, kind: 'memory', name, description: `${files.length} note(s)`, source: 'auto-memory', git: null, ...memoryAdvice(name), uploadable: true, files: files.length, bytes: sizeOf(files), fileHashes: [] })
    readers.set(`memory:${folder}`, () => files.filter(readable).slice(0, 200).map((f) => ({ path: basename(f), text: readFileSync(f, 'utf8').slice(0, 20_000) })))
  }

  // MCP servers: names and transport only (`claude mcp list`), never their headers or env.
  for (const line of mcpList().split('\n')) {
    const m = /^(.+?):\s+(\S+).*?(\((HTTP|SSE|stdio)\))?\s+-\s+(.*)$/.exec(line.trim())
    if (!m || line.startsWith('Checking')) continue
    const target = m[2]!
    let where = target
    try {
      where = /^https?:\/\//.test(target) ? new URL(target).host : basename(target)
    } catch {
      where = '?'
    }
    const http = /^https?:\/\//.test(target) || m[4] === 'HTTP' || m[4] === 'SSE'
    items.push({ key: `mcp:${m[1]}`, kind: 'mcp', name: m[1]!.slice(0, 200), description: `${http ? 'remote' : 'stdio'}: ${where}`, source: where, git: null, advice: http || /auth/i.test(m[5] ?? '') ? 'credential' : 'exclude', why: http ? 'remote servers need an account: not on runners in v1 (D4)' : 'MCP servers are not part of the baseline yet', uploadable: false, files: 0, bytes: 0, fileHashes: [] })
  }
  return { items, readers }
}

function claudeMcpList(env: Env): string {
  const r = spawnSync('claude', ['mcp', 'list'], { encoding: 'utf8', timeout: 60_000, env: { PATH: env.PATH, HOME: env.HOME, ...(env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR } : {}) } })
  return r.status === 0 ? r.stdout : ''
}

/**
 * The picked text items' files, each without the files the filter blocks (they are never uploaded). Security review of
 * PR #164 (M4): a pick is only a key of what this machine lists now (scanned again here, without `claude mcp list`),
 * and the files are the ones that listing names: core's picks never choose a path.
 */
export function readPicks(picks: string[], env: Env = process.env): NonNullable<ReportSetupScanInput['uploads']> {
  const { items, readers } = scanLocal(env, () => '')
  const uploadable = new Set(items.filter((i) => i.uploadable).map((i) => i.key))
  const out: NonNullable<ReportSetupScanInput['uploads']> = []
  const clean = (text: string) => !screenText(text).blocked.length
  for (const key of new Set(picks)) {
    const read = readers.get(key)
    if (!read || !uploadable.has(key)) continue
    const files = read().filter((f) => f.text.trim())
    // A skill goes whole or not at all (a part of one would not work); memory notes and instructions one by one.
    const kept = key.startsWith('skill:') ? (files.every((f) => clean(f.text)) ? files : []) : files.filter((f) => clean(f.text))
    if (kept.length) out.push({ key, files: kept })
  }
  return out
}

/**
 * One check for a scan request (the service loop, each poll): list, upload the picks, or refuse when this runner does
 * not allow scans. Returns false when core does not know scans (an older core): the loop stops asking.
 */
export async function setupScanTick(cfg: Pick<RunnerConfig, 'allowSetupScan'>, core: Pick<CoreClient, 'setupScanPoll' | 'reportSetupScan'>, log: (l: string) => void, env: Env = process.env): Promise<boolean> {
  let scan
  try {
    ;({ scan } = await core.setupScanPoll())
  } catch (err) {
    if (err instanceof McpToolError && err.code !== 'unauthorized') return false
    throw err
  }
  if (!scan) return true
  if (!cfg.allowSetupScan) {
    log('yoda-runner: an admin asked for this host’s Claude Code setup; refused (allowSetupScan is off)')
    await core.reportSetupScan({ scanId: scan.id, refused: true })
    return true
  }
  try {
    if (scan.phase === 'list') {
      const items = scanHost(env, () => '')
      log(`yoda-runner: listed this host’s Claude Code setup for an admin (${items.length} item(s), names only)`)
      await core.reportSetupScan({ scanId: scan.id, refused: false, items })
    } else {
      const uploads = readPicks(scan.picks, env)
      log(`yoda-runner: uploaded ${uploads.length} picked item(s) of this host’s Claude Code setup (filtered)`)
      await core.reportSetupScan({ scanId: scan.id, refused: false, uploads })
    }
  } catch (err) {
    await core.reportSetupScan({ scanId: scan.id, refused: false, error: err instanceof Error ? err.message.slice(0, 300) : 'scan failed' })
  }
  return true
}
