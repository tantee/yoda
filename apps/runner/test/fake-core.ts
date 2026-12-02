import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { AvailableTask } from '@yoda/shared'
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
      }
    | undefined = undefined
  /** Input files read_attachment serves (by id). */
  files = new Map<string, { fileName: string; bytes: Buffer }>()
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
  /** Lease length the fake grants on claim and heartbeat. */
  leaseMs = 10 * 60_000
  private seq = 0
  private lease = () => new Date(Date.now() + this.leaseMs).toISOString()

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

  private handle(name: string, args: Args): Body {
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
        return { body: { runId, leaseExpiresAt: this.lease() } }
      }
      case 'heartbeat':
        return this.live(args) ? { body: { leaseExpiresAt: this.lease() } } : inactive
      case 'get_context_pack': {
        const run = this.live(args)
        if (!run) return inactive
        // Core's branch is per work item; here per task (in claim order), so parallel runs don't collide and a
        // later run of the same task gets the same branch.
        const taskIds = [...new Set([...this.runs.values()].map((r) => r.taskId))]
        const n = taskIds.indexOf(run.taskId) + 1
        const code = { ...this.code, branch: n === 1 ? this.code.branch : `${this.code.branch}-${n}` }
        return { body: { text: '# Task\n\n**Test task**\n\n# Work item\n\n**Demo item** (priority: normal)', code, capability: this.capability, ...(this.agent ? { agent: this.agent } : {}) } }
      }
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
      default:
        return { error: { code: 'unknown_tool' } }
    }
  }

  private server(): Server {
    const server = new Server({ name: 'fake-core', version: '0.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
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

  /** A CoreClient connected to this fake over in-memory transports. */
  async connect(): Promise<CoreClient> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await this.server().connect(serverSide)
    return CoreClient.over(clientSide)
  }
}
