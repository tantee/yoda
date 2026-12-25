import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { RunUsage } from '@yoda/shared'
import { AGENT_PACKAGES, opencodeMajor } from '../agent-info.js'
import { YODA_TOOLS, mcpUrl, type RunnerConfig } from '../config.js'
import { opencodeStream } from '../session.js'
import { installGitGuard } from '../git-guard.js'
import { gitGuardOptions } from './git-options.js'
import { checkAgentSed } from '../supervisor.js'
import { installSaverLink, saverEnv } from '../token-saver.js'
import { agentRunDir, copySkills, loadAgentSession, readBaseline, saveAgentSession } from './agent-home.js'
import { claudeRules, networkFailure } from './claude.js'
import { OPENCODE2_PLUGIN_SOURCE, OPENCODE_PLUGIN_SOURCE, startGate, supervisorClient } from './gate.js'
import { modelFromArgs } from './codex.js'
import { runProcess } from './process.js'
import { runnerUserFiles, watchRun } from './tamper.js'
import { agentEnv, agentPath, childEnv, idleLimit, notStarted, readMarker, rmTree, tail, timedOutText, type Executor, type ExecutorOptions } from './types.js'

/** The variable OpenCode reads the Yoda token from (`{env:…}` in the run's config); the agent's commands get it empty. */
const TOKEN_ENV = 'YODA_RUNNER_TOKEN'

/** The environment without any OPENCODE_* variable (the run sets its own). */
export function withoutOpencodeSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^OPENCODE_/i.test(k)))
}

/** What of the runner user's OpenCode config a run keeps: how OpenCode reaches its model, nothing else. */
const KEEP = ['model', 'small_model', 'provider', 'enabled_providers', 'disabled_providers', 'providers', 'identities'] as const

/** JSON with comments (`opencode.jsonc`): line and block comments and trailing commas out, strings kept. */
export function parseJsonc(text: string): unknown {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      out += text.slice(i, j + 1)
      i = j
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2)
      if (i < 0) break
      i++
    } else out += c
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'))
}

/** The runner user's OpenCode config (`$XDG_CONFIG_HOME/opencode/opencode.json[c]`), the kept keys only. */
export function userOpencodeConfig(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const dir = join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'opencode')
  for (const f of ['opencode.json', 'opencode.jsonc', 'config.json']) {
    try {
      const v = parseJsonc(readFileSync(join(dir, f), 'utf8'))
      if (v && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(KEEP.filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => [k, (v as Record<string, unknown>)[k]]))
    } catch {
      // not there, or not readable
    }
  }
  return {}
}

/** The run's OpenCode config (exported for tests). */
export function opencodeConfig(user: Record<string, unknown>, o: { mcpUrl: string; plugin: string; instructions: string | null }): Record<string, unknown> {
  return {
    $schema: 'https://opencode.ai/config.json',
    ...user,
    autoupdate: false,
    share: 'disabled',
    // No snapshots of the worktree into OpenCode's own folder, no formatter or language server: each would run a
    // program of the repository (or download one) that the runner never judged.
    snapshot: false,
    formatter: false,
    lsp: false,
    // Nothing runs until the runner's plugin has loaded (it turns this to "allow" and asks the gate about every call).
    permission: { '*': 'deny' },
    plugin: [o.plugin],
    mcp: { yoda: { type: 'remote', url: o.mcpUrl, headers: { Authorization: `Bearer {env:${TOKEN_ENV}}` }, enabled: true, oauth: false } },
    ...(o.instructions ? { instructions: [o.instructions] } : {}),
  }
}

/**
 * The run's config for OpenCode v2 (exported for tests; checked with 2.6.7). The user's part may be in v2's keys or
 * 1.x's (v2 reads both); the runner's own is in v2's.
 */
export function opencode2Config(user: Record<string, unknown>, o: { mcpUrl: string; plugin: string; instructions: string | null }): Record<string, unknown> {
  return {
    ...user,
    update: 'disable',
    share: 'disabled',
    snapshots: false,
    formatter: false,
    lsp: false,
    // Timed prompts and commands of their own: nothing of the run may outlive it.
    automations: false,
    // Nobody answers an "ask" in a headless run (it is refused): nothing runs until the runner's plugin has loaded,
    // which answers for the gate (OPENCODE2_PLUGIN_SOURCE).
    permissions: [{ action: '*', resource: '*', effect: 'ask' }],
    // The user's own saved "allow always" answers are in OpenCode's database: they do not count here.
    policies: [{ action: 'experimental.permission.save', resource: '*', effect: 'deny' }],
    // A folder: v2 skips a plugin that is a file.
    plugins: [o.plugin],
    // `codemode: false`: Yoda's tools are offered as tools, not only inside Code Mode programs (which the gate refuses).
    mcp: { servers: { yoda: { type: 'remote', url: o.mcpUrl, headers: { Authorization: `Bearer {env:${TOKEN_ENV}}` }, oauth: false, codemode: false } } },
    ...(o.instructions ? { instructions: [o.instructions] } : {}),
  }
}

/**
 * An operator's `extraArgs` that would take an OpenCode v2 run out of the runner's hands: approve what nobody judged,
 * use another server (whose config and plugins are not the run's), or another session or folder. Null when none.
 */
export function opencode2BadArg(args: readonly string[]): string | null {
  const bad = /^(--(no-)?(auto|yolo|dangerously-skip-permissions|server|standalone|continue|session|fork|worktree)(=.*)?|-[csw].*)$/
  return args.find((a) => bad.test(a)) ?? null
}

/** The user's model as OpenCode's `provider/model`, whether a string or v2's object. */
function modelName(m: unknown): string | null {
  if (typeof m === 'string') return m || null
  const o = m as { providerID?: unknown; model?: unknown } | null | undefined
  return typeof o?.providerID === 'string' && typeof o.model === 'string' ? `${o.providerID}/${o.model}` : null
}

type OpencodeEvent = {
  type?: string
  sessionID?: string
  part?: { messageID?: string; type?: string; text?: string; tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }; cost?: number }
  error?: { name?: string; data?: { message?: string }; message?: string }
}

/** Reads `opencode run --format json` events: the session id, the final message, usage and cost, an error. */
export function readOpencodeEvents(stdout: string): { session: string | null; text: string; inputTokens: number; outputTokens: number; costUsd: number; steps: number; failed: string | null } {
  let session: string | null = null
  let inputTokens = 0
  let outputTokens = 0
  let costUsd = 0
  let steps = 0
  let failed: string | null = null
  const texts = new Map<string, string[]>()
  let lastMessage: string | null = null
  for (const line of stdout.split('\n')) {
    let e: OpencodeEvent
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (!e || typeof e !== 'object') continue
    if (typeof e.sessionID === 'string' && !session) session = e.sessionID
    if (e.type === 'text' && e.part?.text) {
      const id = e.part.messageID ?? ''
      texts.set(id, [...(texts.get(id) ?? []), e.part.text])
      lastMessage = id
    } else if (e.type === 'step_finish' && e.part) {
      steps++
      const t = e.part.tokens ?? {}
      inputTokens += (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0)
      outputTokens += (t.output ?? 0) + (t.reasoning ?? 0)
      if (typeof e.part.cost === 'number') costUsd += e.part.cost
    } else if (e.type === 'error') {
      failed = e.error?.data?.message ?? e.error?.message ?? e.error?.name ?? 'error'
    }
  }
  return { session, text: lastMessage !== null ? (texts.get(lastMessage) ?? []).join('\n') : '', inputTokens, outputTokens, costUsd, steps, failed }
}

/**
 * OpenCode, headless (checked with opencode 1.2.26; docs/design/coding-agents-parity.md, section 5): `opencode run
 * --format json [--session <id>] ...extraArgs`, prompt on stdin, cwd the worktree. OpenCode gets a config of the run's
 * own (`XDG_CONFIG_HOME` a private folder): the user's model and providers only, Yoda's MCP server, the baseline's
 * instructions, skills and agents, and the runner's plugin, which sends every tool call to the runner's gate (gate.ts)
 * before it runs. A project's own `.opencode/`, opencode.json, AGENTS.md and Claude Code files are not loaded.
 *
 * 1.117.19: OpenCode v2 (the pinned 2.6.7) too; which one is installed is asked before each run, as its config, tools
 * and plugin API are others. v2 runs `--standalone`: without it, `opencode run` hands the prompt to the user's
 * background server when one is up, which has the user's config and not the runner's gate.
 */
export function opencodeExecutor(
  cfg: Pick<RunnerConfig, 'coreUrl' | 'token' | 'extraArgs' | 'disallowedTools' | 'allowedTools' | 'permissionMode' | 'workRoot'> & Partial<Pick<RunnerConfig, 'agentExecTools' | 'infra'>>,
  opts: ExecutorOptions = {},
): Executor {
  return {
    name: 'opencode',
    async run(input) {
      const stopped = { ok: false, summary: 'opencode was stopped', needsHuman: false }
      if (input.signal?.aborted) return stopped
      let resumeId: string | null = null
      if (input.session?.resume) {
        resumeId = await loadAgentSession(cfg.workRoot, 'opencode', input.session.id)
        if (!resumeId) return { ok: false, summary: `opencode has no session ${input.session.id} to resume`, needsHuman: false, sessionLost: true }
      }
      const tmp = await agentRunDir(cfg.workRoot, 'opencode')
      const source = opts.env ?? process.env
      const realHome = source.HOME || homedir()
      let gate: Awaited<ReturnType<typeof startGate>> | null = null
      let saverLink: Awaited<ReturnType<typeof installSaverLink>> | null = null
      let guard: Awaited<ReturnType<typeof installGitGuard>> = null
      try {
        const cfgDir = join(tmp, 'config', 'opencode')
        await mkdir(cfgDir, { recursive: true, mode: 0o700 })
        const emptyHome = join(tmp, 'home')
        await mkdir(emptyHome, { mode: 0o700 })
        const baseline = input.baseline ? readBaseline(input.baseline.dir) : null
        if (baseline?.skills.length) await copySkills(baseline.skills, join(cfgDir, 'skills'))
        if (baseline?.agents.length) {
          await mkdir(join(cfgDir, 'agents'), { mode: 0o700 })
          for (const a of baseline.agents) await writeFile(join(cfgDir, 'agents', `${a.name}.md`), `---\ndescription: ${JSON.stringify(a.description)}\nmode: subagent\n---\n${a.body}`, { mode: 0o600 })
        }
        const rules = claudeRules(cfg as Parameters<typeof claudeRules>[0], input, true)
        const sup = input.code?.supervisor?.socket ? supervisorClient(input.code.supervisor.socket) : null
        gate = await startGate({
          agent: 'opencode',
          rules,
          ctx: { cwd: input.dir, dirs: (input.extraDirs ?? []).map((d) => d.path), home: realHome, repos: (input.agent?.repoDirs ?? []).map((d) => join(input.dir, d)) },
          supervisor: sup,
          toolGate: input.agent?.gate ?? null,
          mcpTools: YODA_TOOLS,
        })
        const base = input.agent || input.code ? agentEnv(source, 'opencode') : childEnv(source)
        const env = base
        env.PATH = agentPath(env.PATH ?? '', [input.dir, ...(input.extraDirs ?? []).map((d) => d.path)])
        if (input.code?.pathDirs?.length) env.PATH = [...input.code.pathDirs, env.PATH ?? ''].join(delimiter)
        if (input.agent?.pathDirs?.length) env.PATH = [...input.agent.pathDirs, env.PATH ?? ''].join(delimiter)
        // Which OpenCode the run's own PATH finds.
        const ask = await runProcess('opencode', ['--version'], { cwd: tmp, env: withoutOpencodeSettings(env), stdin: '', timeoutMs: 30_000, signal: input.signal })
        if (ask.spawnError) return notStarted('opencode', ask.spawnError)
        if (input.signal?.aborted) return stopped
        const major = opencodeMajor(ask.stdout)
        if (!major) return { ok: false, summary: `opencode was not started: this runner supervises OpenCode 1.x and 2.x, and \`opencode --version\` says "${tail(ask.stdout || ask.stderr).trim().slice(0, 100)}" (install ${AGENT_PACKAGES.opencode})`, needsHuman: false }
        const v2 = major === 2
        const badArg = v2 ? opencode2BadArg(cfg.extraArgs) : null
        if (badArg) return { ok: false, summary: `opencode was not started: extraArgs has ${badArg}, which would take the run out of the runner's supervision (remove it from the runner's config)`, needsHuman: false }

        const providerVars = Object.keys(base).filter((k) => /^(ANTHROPIC|OPENAI|OPENROUTER|GEMINI|GOOGLE_GENERATIVE_AI|GROQ|MISTRAL|DEEPSEEK|XAI|TOGETHER|FIREWORKS|CEREBRAS|AZURE|GITHUB_COPILOT|AWS)_/.test(k))
        const blank = [TOKEN_ENV, ...providerVars]
        const pluginDir = join(tmp, 'yoda-gate')
        await mkdir(pluginDir, { mode: 0o700 })
        const plugin = join(pluginDir, 'index.mjs')
        await writeFile(plugin, v2 ? OPENCODE2_PLUGIN_SOURCE(gate.socket, blank, resumeId ? { id: resumeId, since: Date.now() } : null) : OPENCODE_PLUGIN_SOURCE(gate.socket, blank), { mode: 0o400 })
        const user = userOpencodeConfig(source)
        const userModel = modelName(user.model)
        const own = { mcpUrl: mcpUrl(cfg), instructions: baseline?.instructionsFile ?? null }
        const config = v2 ? opencode2Config(user, { ...own, plugin: pluginDir }) : opencodeConfig(user, { ...own, plugin: pathToFileURL(plugin).href })
        await writeFile(join(cfgDir, 'opencode.json'), JSON.stringify(config, null, 2), { mode: 0o600 })

        const saver = input.code?.supervisor ? (input.code.tokenSaver ?? null) : null
        saverLink = saver ? await installSaverLink(saver) : null
        if (saver && saverLink) Object.assign(env, saverEnv(env, saver, saver.db), { PATH: [saverLink.dir, env.PATH ?? ''].join(delimiter) })
        guard = await installGitGuard(env, [input.dir, ...(input.extraDirs ?? []).map((d) => d.path)], gitGuardOptions(input))
        // Setup yielded to the caller. Check again before launching the CLI.
        if (input.signal?.aborted) return stopped
        if (input.code) checkAgentSed((guard?.env ?? env).PATH ?? '')

        const args = ['run', ...(v2 ? ['--standalone'] : []), '--format', 'json', ...(resumeId ? ['--session', resumeId] : []), ...cfg.extraArgs]
        const stream = opencodeStream(input.onSession)
        let saved = false
        let unguarded = false
        // Re-review 2 of PR #236, L4: the same watch as for Codex, after every step and at the end.
        const stop = new AbortController()
        const watch = watchRun('opencode', stop, {
          worktree: input.dir,
          envRoots: [input.dir, ...(input.extraDirs ?? []).filter((d) => d.writable).map((d) => d.path)],
          outside: [plugin, join(cfgDir, 'opencode.json'), ...runnerUserFiles(realHome)],
        })
        if (watch.preflight) return watch.preflight
        const p = await runProcess('opencode', args, {
          cwd: input.dir,
          env: {
            // Security review of PR #236, M4: none of the host's OPENCODE_* settings (OPENCODE_CONFIG,
            // OPENCODE_CONFIG_CONTENT, OPENCODE_CONFIG_DIR, OPENCODE_PERMISSION, …) could add a plugin, an MCP server
            // or a permission to the run's config: only the runner's own are set.
            ...withoutOpencodeSettings(guard?.env ?? env),
            XDG_CONFIG_HOME: join(tmp, 'config'),
            // With a model named, nothing needs models.dev's list during a run (no network for it).
            ...(userModel ? { OPENCODE_DISABLE_MODELS_FETCH: '1' } : {}),
            OPENCODE_TEST_HOME: emptyHome,
            OPENCODE_DISABLE_PROJECT_CONFIG: '1',
            OPENCODE_DISABLE_CLAUDE_CODE: '1',
            OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
            OPENCODE_DISABLE_AUTOUPDATE: '1',
            OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
            [TOKEN_ENV]: cfg.token,
          },
          stdin: input.prompt,
          timeoutMs: input.timeoutMs,
          ...idleLimit(input, () => gate!.stats.calls),
          signal: input.signal ? AbortSignal.any([input.signal, stop.signal]) : stop.signal,
          killGraceMs: opts.killGraceMs,
          onStdoutLine: (line) => {
            stream.line(line)
            // v2's plugin says it loaded before the first step starts. Without it nothing may run: stop at once.
            if (v2 && !gate!.stats.ready && !gate!.stats.lost && /"type":"step_start"/.test(line)) {
              unguarded = true
              stop.abort()
            }
            if (/"type":"step_finish"/.test(line)) watch.onTurn()
            if (saved || resumeId || !input.session) return
            const m = /"sessionID":"(ses_[A-Za-z0-9]+)"/.exec(line)
            if (m) {
              saved = true
              void saveAgentSession(cfg.workRoot, 'opencode', input.session.id, m[1]!)
            }
          },
          keepStdoutTail: true,
        })
        if (p.spawnError) return notStarted('opencode', p.spawnError)
        const failure = watch.finish(gate.stats.denied)
        if (failure) return failure
        const noSession = { ok: false, summary: `opencode has no session ${resumeId} to resume`, needsHuman: false, sessionLost: true }
        if (resumeId && gate.stats.lost) return noSession
        if (unguarded) return { ok: false, summary: "opencode was stopped before its first step: it did not load the runner's plugin, so nothing would have supervised its tools (yoda-runner doctor shows the installed version)", needsHuman: false }
        if (p.timedOut) return { ok: false, summary: timedOutText('opencode', p, input), needsHuman: false }
        if (p.aborted) return stopped
        const ev = readOpencodeEvents(p.stdout)
        // v2: a session whose folder is gone (a removed worktree).
        if (resumeId && v2 && !ev.steps && /location not found/i.test(ev.failed ?? '')) return noSession
        if (resumeId && /session not found|NotFoundError/i.test(`${ev.failed ?? ''}\n${p.stderr}`)) return noSession
        const { needsHuman, summary } = readMarker(ev.text)
        const model = modelFromArgs(cfg.extraArgs, userModel ?? 'opencode')
        const usage = RunUsage.safeParse({ model, inputTokens: ev.inputTokens, outputTokens: ev.outputTokens, ...(ev.costUsd > 0 ? { costUsd: Math.min(ev.costUsd, 1000) } : {}) })
        const ok = p.code === 0 && !ev.failed && summary.length > 0
        input.onSession?.(ok ? { kind: 'result', text: summary, ok } : { kind: 'error', text: ev.failed ?? `opencode exited with ${p.code ?? p.signal}`, ok })
        return {
          ok,
          summary: ok ? summary : `opencode failed (${ev.failed ?? `exit ${p.code ?? p.signal}`}): ${summary || tail(p.stderr)}`,
          needsHuman: ok && needsHuman,
          ...(ev.steps && usage.success ? { usage: usage.data } : {}),
          ...(gate.stats.denied.length ? { denied: [...gate.stats.denied] } : {}),
          ...(!ok && networkFailure(null, `${p.stderr}\n${ev.failed ?? ''}`, '') ? { retryable: true } : {}),
        }
      } finally {
        await Promise.all([guard?.cleanup(), saverLink?.cleanup(), gate?.close(), rmTree(tmp)])
      }
    },
  }
}
