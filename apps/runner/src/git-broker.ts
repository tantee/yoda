import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentPushRefused, agentFetch, agentPush, type Workspace } from './git.js'

/**
 * 1.82.0: the agent works on its own task branch with git's network commands, and never holds a token. The git guard
 * (git-guard.ts) takes `git fetch`, `git pull` and `git push` apart, refuses every shape but the task branch's, and
 * asks this broker over a private socket. The broker does the network part with the runner's own credentials, from
 * a scratch git dir (the clone's config is never read): a fetch of the origin's branches, or a push of HEAD to the
 * task branch, a fast-forward or `--force-with-lease`. Nothing in a request names a branch, a remote or a refspec:
 * the broker only ever pushes the run's HEAD to the run's branch, whoever connects.
 */
export type BrokerRequest = { op: 'fetch' } | { op: 'push'; lease: boolean; expect?: string | null }
export type BrokerAnswer = {
  ok: boolean
  message: string
  /**
   * After a fetch: per branch (the task branch, the default branch), the links out of the run's folders that merging
   * or rebasing its origin commit would bring in (security re-review of PR #163, A3). The guard's `git pull` stops on one.
   */
  linksOut?: Record<string, string[]>
}

export type GitBroker = {
  /** The socket's path, baked into the run's git guard. */
  socket: string
  /** One request, as over the socket (the tests ask it directly). */
  handle(req: unknown): Promise<BrokerAnswer>
  close(): Promise<void>
}

export type BrokerScope = {
  ws: Workspace
  branch: string
  defaultBranch: string
  imported?: boolean
  /** Runs `fn` while no other git work of the runner uses the clone. */
  lock: <T>(fn: () => Promise<T>) => Promise<T>
  /** Before a push: core confirms the run may still push the branch (an imported branch). Throws to refuse. */
  beforePush?: () => Promise<void>
  /** After a push: recorded on the timeline. */
  pushed: (p: { sha: string; before: string | null; forced: boolean }) => Promise<void>
  /** The links out of the run's folders that bringing in `rev` would put in the worktree (supervisor's incomingLinksOut). */
  incomingLinks?: (rev: string) => string[]
  log: (line: string) => void
}

const SHA = /^[0-9a-f]{40,64}$/

export async function startGitBroker(scope: BrokerScope): Promise<GitBroker> {
  const dir = await mkdtemp(join(tmpdir(), 'yoda-runner-git-broker-'))
  await chmod(dir, 0o700)
  const socket = join(dir, 'g.sock')
  // One request at a time: a push reads the remote, then pushes with a lease on what it read.
  let queue: Promise<unknown> = Promise.resolve()
  const handle = (raw: unknown): Promise<BrokerAnswer> => {
    const next = queue.then(() => serve(raw))
    queue = next.catch(() => undefined)
    return next
  }
  const serve = async (raw: unknown): Promise<BrokerAnswer> => {
    const req = parse(raw)
    if (!req) return { ok: false, message: 'the runner did not read the request' }
    try {
      if (req.op === 'fetch') {
        await scope.lock(() => agentFetch(scope.ws))
        scope.log(`git broker: fetched the origin for the agent`)
        const linksOut: Record<string, string[]> = {}
        if (scope.incomingLinks) {
          for (const b of new Set([scope.branch, scope.defaultBranch])) {
            const found = scope.incomingLinks(`refs/remotes/origin/${b}`)
            linksOut[b] = found
            if (found.length) scope.log(`git broker: origin/${b} holds links out of the run's folders (${found.slice(0, 3).join(', ')}): the agent's git pull of it is refused`)
          }
        }
        return { ok: true, message: '', ...(scope.incomingLinks ? { linksOut } : {}) }
      }
      await scope.beforePush?.()
      const p = await scope.lock(() => agentPush(scope.ws, scope.branch, scope.defaultBranch, { imported: scope.imported, lease: req.lease, ...(req.expect !== undefined ? { expect: req.expect } : {}) }))
      if (p.before === p.sha) return { ok: true, message: `Everything up-to-date (${scope.branch})` }
      scope.log(`git broker: pushed ${scope.branch} ${p.before?.slice(0, 12) ?? '(new)'} -> ${p.sha.slice(0, 12)}${p.forced ? ' (forced, with lease)' : ''} for the agent`)
      await scope.pushed(p).catch((err: unknown) => scope.log(`git broker: could not record the push: ${err instanceof Error ? err.message : String(err)}`))
      return { ok: true, message: `${p.before ? `${p.before.slice(0, 7)}..${p.sha.slice(0, 7)}` : '[new branch]'}${p.forced ? ' (forced update)' : ''}  HEAD -> ${scope.branch}` }
    } catch (err) {
      const why = err instanceof AgentPushRefused ? err.message : (err instanceof Error ? err.message : String(err)).slice(0, 300)
      scope.log(`git broker: ${req.op} refused or failed: ${why}`)
      return { ok: false, message: why }
    }
  }
  const sockets = new Set<Socket>()
  const server: Server = createServer((sock) => {
    sockets.add(sock)
    sock.setEncoding('utf8')
    let buf = ''
    sock.on('data', (d: string) => {
      buf += d
      const nl = buf.indexOf('\n')
      if (nl < 0) {
        if (buf.length > 10_000) sock.destroy()
        return
      }
      let raw: unknown = null
      try {
        raw = JSON.parse(buf.slice(0, nl))
      } catch {
        // answered as unreadable
      }
      buf = ''
      void handle(raw).then((a) => {
        if (!sock.destroyed) sock.end(`${JSON.stringify(a)}\n`)
      })
    })
    sock.on('close', () => sockets.delete(sock))
    sock.on('error', () => sockets.delete(sock))
  })
  await new Promise<void>((res, rej) => {
    server.once('error', rej)
    server.listen(socket, () => res())
  })
  await chmod(socket, 0o600).catch(() => undefined)
  return {
    socket,
    handle,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((res) => server.close(() => res()))
      await rm(dir, { recursive: true, force: true })
    },
  }
}

function parse(raw: unknown): BrokerRequest | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.op === 'fetch') return { op: 'fetch' }
  if (r.op !== 'push' || typeof r.lease !== 'boolean') return null
  if (r.expect === undefined) return { op: 'push', lease: r.lease }
  if (r.expect === null || (typeof r.expect === 'string' && SHA.test(r.expect))) return { op: 'push', lease: r.lease, expect: r.expect }
  return null
}
