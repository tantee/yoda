import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { AvailableTask, CollectorSource } from '@yoda/shared'
import { CoreClient, type RunCode } from '../src/core.js'

type Args = Record<string, unknown>
type Body = { error?: { code: string; reason?: string }; body?: unknown }
type Run = { runId: string; taskId: string; state: 'running' | 'parked' | 'succeeded' | 'failed' | 'released' }

export const REPO_ID = '00000000-0000-4000-8000-0000000000a1'
export const BRANCH = 'yoda/abcd1234-demo-change'

export const availableTask = (taskId: string, capability: AvailableTask['capability'] = 'code-change'): AvailableTask => ({
  kind: capability === 'agent' ? 'agent' : 'task',
  taskId,
  title: { th: 'งานทดสอบ', en: 'Test task' },
  workItemId: '00000000-0000-4000-8000-0000000000b1',
  workItemTitle: 'Demo item',
  projectName: 'Demo',
  capability,
  stepKey: 'build',
  priority: 'normal',
  createdAt: '2026-11-25T00:00:00.000Z',
})

/**
 * An in-memory stand-in for core's 11 MCP tools (Task 6 shapes), over the SDK's linked in-memory transports.
 * Runs are tracked so heartbeat / submit on an ended or parked run get `run_not_active`, like core.
 */
export class FakeCore {
  calls: { name: string; args: Args }[] = []
  tasks: AvailableTask[] = []
  runs = new Map<string, Run>()
  /** Per-tool override: return an error or a body instead of the default behaviour. */
  override: Record<string, (args: Args) => Body | undefined> = {}
  /** The template task's capability, as get_context_pack returns it. */
  capability: string | null = 'code-change'
  /** An agent task's settings, as get_context_pack returns them (capability `agent`). */
  agent:
    | {
        presetKey: string
        outputs: string[]
        exec: boolean
        timeoutMinutes: number
        maxCostUsd: number
        artifactFormat?: string | null
        needs?: string[]
        inputs?: { id: string; fileName: string }[]
        agendaId?: string | null
        write?: { repoId: string; path: string; branch: string } | null
        resolve?: { itemBranch: string; targetBranch: string; checksOnly: boolean; itemSha?: string | null; targetSha?: string | null }
        mockup?: { taskId: string; round: number; revisionOf: string | null }
      }
    | undefined = undefined
  /** Input files read_attachment serves (by id). */
  files = new Map<string, { fileName: string; bytes: Buffer }>()
  /** A workflow step's files, as get_context_pack returns them (core 1.30+). */
  stepFiles: { id: string; path: string; kind: string; label: string; contentType: string; sizeBytes: number }[] = []
  stepFilesLeftOut: { fileName: string; why: string }[] = []
  code: RunCode = {
    repos: [
      {
        repoId: REPO_ID,
        path: 'group/demo',
        webUrl: 'https://gitlab.example.invalid/group/demo',
        defaultBranch: 'main',
        issueIid: 3,
        issueUrl: 'https://gitlab.example.invalid/group/demo/-/issues/3',
      },
    ],
    branch: BRANCH,
  }
  /** D8: the code run's session in the context pack (core 1.44+), from the run id; undefined: an older core. */
  session: ((runId: string) => { id: string; resume: boolean } | undefined) | undefined = undefined
  /** D9: what `kept_sessions` answers to drop. */
  keptDrop: string[] = []
  /** Set: this fake is core for an infra runner (only the collector tools, these sources). */
  infraSources: CollectorSource[] | null = null
  /** Tools listTools returns (core lists them; the task loop does not look). */
  get toolNames(): string[] {
    return this.infraSources ? ['infra_list_sources', 'report_infra_snapshot'] : []
  }
  /** Lease length the fake grants on claim and heartbeat. */
  leaseMs = 10 * 60_000
  /** With a hold (core 1.22+), claim and heartbeat also return `holdUntil` this far ahead. */
  holdMs: number | null = null
  /**
   * Network loss: while true every call fails on the way, as fetch does offline (`TypeError: fetch failed`). A
   * number: that many calls fail, then the network is back.
   */
  offline: boolean | number = false
  /** Calls that failed on the "network". */
  dropped: string[] = []
  private seq = 0
  private lease = () => new Date(Date.now() + this.leaseMs).toISOString()
  private leaseBody = () => ({ leaseExpiresAt: this.lease(), ...(this.holdMs ? { holdUntil: new Date(Date.now() + this.holdMs).toISOString() } : {}) })

  named = (name: string) => this.calls.filter((c) => c.name === name)

  /** What an agent's `ask_human` does: core parks the run. */
  park(runId: string): void {
    const run = this.runs.get(runId)
    if (run) run.state = 'parked'
  }

  private live(args: Args): Run | undefined {
    const run = this.runs.get(String(args.runId))
    return run?.state === 'running' ? run : undefined
  }

  handle(name: string, args: Args): Body {
    const inactive = { error: { code: 'invalid_state', reason: 'run_not_active' } }
    switch (name) {
      case 'list_available_tasks':
        return { body: { tasks: this.tasks.filter((t) => ![...this.runs.values()].some((r) => r.taskId === t.taskId && r.state !== 'released' && r.state !== 'failed')) } }
      case 'claim_task': {
        const taskId = String(args.taskId)
        if ([...this.runs.values()].some((r) => r.taskId === taskId && r.state === 'running')) {
          return { error: { code: 'invalid_state', reason: 'already_claimed' } }
        }
        const runId = `00000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}`
        this.runs.set(runId, { runId, taskId, state: 'running' })
        return { body: { runId, ...this.leaseBody() } }
      }
      case 'heartbeat':
        return this.live(args) ? { body: this.leaseBody() } : inactive
      case 'my_runs':
        return {
          body: {
            runs: [...this.runs.values()]
              .filter((r) => r.state === 'running')
              .map((r) => ({ runId: r.runId, kind: 'task', taskId: r.taskId, startedAt: new Date().toISOString(), ...this.leaseBody(), holdUntil: this.leaseBody().holdUntil ?? this.lease(), held: true })),
          },
        }
      case 'get_context_pack': {
        const run = this.live(args)
        if (!run) return inactive
        // Core's branch is per work item; here per task (in claim order), so parallel runs don't collide and a
        // later run of the same task gets the same branch.
        const taskIds = [...new Set([...this.runs.values()].map((r) => r.taskId))]
        const n = taskIds.indexOf(run.taskId) + 1
        const code = { ...this.code, branch: n === 1 ? this.code.branch : `${this.code.branch}-${n}` }
        return { body: { text: '# Task\n\n**Test task**\n\n# Work item\n\n**Demo item** (priority: normal)', code, capability: this.capability, files: this.stepFiles, filesLeftOut: this.stepFilesLeftOut, ...(this.agent ? { agent: this.agent } : {}), ...(this.session?.(run.runId) ? { session: this.session(run.runId) } : {}) } }
      }
      case 'check_push':
        return this.live(args) ? { body: { ok: true } } : inactive
      case 'record_agent_push':
        return this.live(args) ? { body: { ok: true } } : inactive
      case 'kept_sessions':
        return { body: { drop: this.keptDrop } }
      case 'search_knowledge':
        return { body: { hits: [] } }
      case 'write_knowledge':
      case 'post_progress':
        return this.live(args) ? { body: { entryId: '00000000-0000-4000-8000-0000000000e1' } } : inactive
      case 'open_merge_request':
        return this.live(args) ? { body: { mrIid: 7, url: 'https://gitlab.example.invalid/group/demo/-/merge_requests/7' } } : inactive
      case 'submit_result': {
        const run = this.live(args)
        if (!run) return inactive
        run.state = 'succeeded'
        return { body: { outcome: 'accepted' } }
      }
      case 'ask_human': {
        const run = this.live(args)
        if (!run) return inactive
        run.state = 'parked'
        return { body: { discussionId: '00000000-0000-4000-8000-0000000000d1' } }
      }
      case 'attach_artifact':
        return this.live(args) ? { body: { attachmentId: `00000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}` } } : inactive
      case 'read_attachment': {
        if (!this.live(args)) return inactive
        const f = this.files.get(String(args.attachmentId))
        if (!f) return { error: { code: 'invalid_state', reason: 'not_an_input' } }
        return { body: { fileName: f.fileName, contentType: 'text/plain', sizeBytes: f.bytes.length, text: f.bytes.toString('utf8'), ...(args.binary ? { contentBase64: f.bytes.toString('base64') } : {}) } }
      }
      case 'release_task': {
        const run = this.live(args)
        if (!run) return inactive
        run.state = args.failed ? 'failed' : 'released'
        return { body: { released: true } }
      }
      case 'infra_list_sources':
        return this.infraSources ? { body: { sources: this.infraSources.filter((x) => args.dueOnly === false || x.due) } } : { error: { code: 'unknown_tool' } }
      case 'report_infra_snapshot': {
        const items = (args.items as unknown[]) ?? []
        return { body: { seen: items.length, created: items.length, updated: 0, missing: 0, drifted: 0, rejected: [], skipped: [] } }
      }
      default:
        return { error: { code: 'unknown_tool' } }
    }
  }

  private server(): Server {
    const server = new Server({ name: 'fake-core', version: '0.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.toolNames.map((name) => ({ name, inputSchema: { type: 'object' as const } })) }))
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const name = req.params.name
      const args = (req.params.arguments ?? {}) as Args
      this.calls.push({ name, args })
      const r = this.override[name]?.(args) ?? this.handle(name, args)
      const text = JSON.stringify(r.error ?? r.body)
      return { content: [{ type: 'text' as const, text }], ...(r.error ? { isError: true } : {}) }
    })
    return server
  }

  /** A CoreClient connected to this fake over in-memory transports (whose sends fail while `offline`). */
  async connect(): Promise<CoreClient> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await this.server().connect(serverSide)
    const send = clientSide.send.bind(clientSide)
    clientSide.send = async (message, options) => {
      const m = message as { method?: string; params?: { name?: string } }
      if (m.method === 'tools/call' && this.offline !== false) {
        if (typeof this.offline === 'number') this.offline = this.offline > 1 ? this.offline - 1 : false
        this.dropped.push(m.params?.name ?? '?')
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND core.example.invalid'), { code: 'ENOTFOUND' }) })
      }
      return send(message, options)
    }
    return CoreClient.over(clientSide)
  }
}
