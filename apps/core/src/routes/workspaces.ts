import {
  PinInput,
  ScreenPinAction,
  ScreenPinInput,
  SendBackInput,
  RequesterAskAnswerInput,
  WorkspaceAlternativeAction,
  WorkspaceAskInput,
  WorkspaceAlternativeInput,
  WorkspaceDocumentInput,
  WorkspaceDocumentUpdate,
  WorkspaceMessageInput,
  WorkspaceOpsInput,
  WorkspacePolishInput,
  WorkspaceSketchInput,
  WorkspaceHandScreenInput,
  WorkspaceUndoInput,
  WorkspaceVersionInput,
  WorkspaceMemberAction,
  WorkspaceMemberInput,
  WorkspacePresenceInput,
  WorkspaceScreenLockInput,
  type Me,
  type WorkspaceFullView,
} from '@yoda/shared'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError, requireSignedIn, requireStaff } from '../auth/plugin.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { behindOf, updateDocument } from '../workspace/behind.js'
import { HandOffInput, handOff, workspaceDocument } from '../workspace/document.js'
import { actOnAlternative, createAlternative } from '../workspace/alternatives.js'
import { actOnScreenPin, addPlainPin, addScreenPin, plainScreenDoc, plainView, polishScreens, previewDocScreen, saveHandScreen, screenDoc, screensPart, sketchFromButton, taskDocScreen } from '../workspace/screens.js'
import { agreeVersion, editWorkspace, enableWorkspace, importAnswers, openWorkspace, restoreVersion, visibleWorkspace, workspaceDiff, workspaceVersion, workspaceView } from '../workspace/service.js'
import { postMessage } from '../workspace/turn.js'
import { sketchMissing, stopSketches } from '../workspace/auto-sketch.js'
import { addPin, rebaseWorkspace, resolvePin, sendBackFromDesign } from '../workspace/design.js'
import { undoWorkspaceTurn } from '../workspace/undo.js'
import { answerAsk, myAsk, myAsks, previewAsk, sendAsk } from '../workspace/asks.js'
import { addMember, heartbeat, keepMember, leavePresence, lockScreen, presentIn, removeMember, stopPersonTurns, stopTurn, teamCandidates, teamPart, trackTurn, unlockScreen } from '../workspace/team.js'

const IdParams = z.object({ id: z.string().uuid() })
const VersionParams = IdParams.extend({ n: z.coerce.number().int().min(1) })
const PinParams = IdParams.extend({ pinId: z.string().uuid() })
const DiffQuery = z.object({ from: z.coerce.number().int().min(1), to: z.coerce.number().int().min(1) })
const LineQuery = z.object({ line: z.string().uuid().optional() })
const AltParams = IdParams.extend({ altId: z.string().uuid() })
const RoundParams = IdParams.extend({ roundId: z.string().uuid() })
const PersonParams = IdParams.extend({ personId: z.string().uuid() })
const ScreenKeyParams = IdParams.extend({ key: z.string().regex(/^S-\d{1,4}$/) })
const StateQuery = z.object({ state: z.string().max(24).regex(/^[a-z0-9_-]*$/).optional() })

/** The requirements workspace (1.89.0, docs/design/requirements-workspace.md): staff only (requesters get a 404). */
export function workspaceRoutes(app: FastifyInstance): void {
  const deps = () => app.deps
  // Per person, per core process (security review of #176, M1): every change makes or folds a version, so changes are
  // limited to 60 a minute and 600 an hour; document previews (each may write an introduction) to 20 a minute.
  const writeLimit = new RateLimiter([
    { max: 60, windowMs: 60_000 },
    { max: 600, windowMs: 3_600_000 },
  ])
  const documentLimit = new RateLimiter([{ max: 20, windowMs: 60_000 }])
  // A restore has no use for bursts (security re-review L-2): 10 a minute, 30 an hour, on top of the change limit.
  const restoreLimit = new RateLimiter([
    { max: 10, windowMs: 60_000 },
    { max: 30, windowMs: 3_600_000 },
  ])
  // 1.93.0: sketches by the button (each is a drawing call; the day's 20 a workspace still apply), pins and polish rounds.
  const sketchLimit = new RateLimiter([{ max: 6, windowMs: 60_000 }])
  const pinLimit = new RateLimiter([
    { max: 30, windowMs: 60_000 },
    { max: 200, windowMs: 3_600_000 },
  ])
  const polishLimit = new RateLimiter([{ max: 5, windowMs: 3_600_000 }])
  // 1.96.0: hand saves of a mock page (each is a page for the sanitizer's workers: security review of #190, M1), on
  // top of the change limit; and one at a time per person (`saveHandScreen`).
  const handLimit = new RateLimiter([
    { max: 6, windowMs: 60_000 },
    { max: 60, windowMs: 3_600_000 },
  ])
  // 1.94.0: asking the requester (each one notifies them; ten a day per workspace on top) and their answers.
  const askLimit = new RateLimiter([{ max: 5, windowMs: 60_000 }])
  const answerLimit = new RateLimiter([
    { max: 10, windowMs: 60_000 },
    { max: 60, windowMs: 3_600_000 },
  ])
  // 1.98.0, teammates: adding and removing (20 an hour), the page's heartbeat (it sends 4 a minute; more are dropped
  // quietly), a screen lock and its heartbeat, stopping a turn.
  const teamLimit = new RateLimiter([{ max: 20, windowMs: 3_600_000 }])
  // Per person per workspace (design §9.4; review of #193, L4: three open workspaces must not drop each other's
// heartbeats), with a cap per person across workspaces.
const presenceLimit = new RateLimiter([{ max: 8, windowMs: 60_000 }])
const presenceAllLimit = new RateLimiter([{ max: 60, windowMs: 60_000 }])
// Leaving and listing the candidates (L4): cheap, but limited as their siblings are.
const teamReadLimit = new RateLimiter([{ max: 30, windowMs: 60_000 }])
  const lockLimit = new RateLimiter([{ max: 12, windowMs: 60_000 }])
  const stopLimit = new RateLimiter([{ max: 5, windowMs: 60_000 }])
  /**
 * An edit names the revision of its base as the page read it (`rev`, the view's `headRev`): required since 1.98.0, when
 * several people edit one workspace (#187 review, R1). Without it a fold into the base since then would go unseen.
 */
function requireRev(body: unknown): unknown {
  const rev = body && typeof body === 'object' ? (body as { rev?: unknown }).rev : undefined
  if (typeof rev !== 'string' || !rev) throw new HttpError(400, { error: 'bad_request', reason: 'rev_required' })
  return body
}

/** The view with the screens, pins and alternatives (1.93.0), on the main line or an alternative, and the team (1.98.0). */
  const fullView = async (me: Me, id: string, line?: string | null): Promise<WorkspaceFullView> => {
    const view = await workspaceView(deps(), me, id, { line: line ?? null })
    const ws = await visibleWorkspace(deps().db, me, id)
    // 1.125.1: only the main line has an agreed document.
    const behind = ws.agreedN && !line ? await behindOf(deps().db, me, ws, ws.agreedN) : null
    return { ...view, behind, ...(await screensPart(deps(), me, ws, line ?? null)), ...(await teamPart(deps().db, me, ws)) }
  }
  const limit = (limiter: RateLimiter, request: FastifyRequest, reply: FastifyReply) => {
    const r = limiter.take(request.me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
    }
  }

  app.post('/tasks/:id/workspace', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return openWorkspace(deps(), request.me, id)
  })

  // 1.90.3: turn the workspace on for the BA's task of an item on a workflow version from before 1.89.0.
  app.post('/tasks/:id/workspace/enable', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    limit(writeLimit, request, reply)
    return enableWorkspace(deps(), request.me, id)
  })

  app.get('/workspaces/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return fullView(request.me, id, LineQuery.parse(request.query).line)
  })

  app.get('/workspaces/:id/versions/:n', async (request) => {
    requireStaff(request)
    const { id, n } = VersionParams.parse(request.params)
    return workspaceVersion(deps().db, request.me, id, n)
  })

  app.get('/workspaces/:id/diff', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { from, to } = DiffQuery.parse(request.query)
    return workspaceDiff(deps().db, request.me, id, from, to)
  })

  app.post('/workspaces/:id/ops', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    const body = WorkspaceOpsInput.parse(requireRev(request.body))
    const out = await editWorkspace(deps(), request.me, id, body)
    return { ...out, workspace: await fullView(request.me, id, body.alternativeId) }
  })

  app.post('/workspaces/:id/restore', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    limit(restoreLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    const body = WorkspaceVersionInput.parse(request.body)
    await restoreVersion(deps(), request.me, id, body.n, body.alternativeId)
    return fullView(request.me, id, body.alternativeId)
  })

  app.post('/workspaces/:id/answers', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await importAnswers(deps(), request.me, id)
    return fullView(request.me, id)
  })

  app.post('/workspaces/:id/agree', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await agreeVersion(deps(), request.me, id, WorkspaceVersionInput.parse(request.body).n)
    return fullView(request.me, id)
  })

  /** The BA's message and the AI's turn; the answer comes when the turn ends (its steps stream as `ai_step.progress`). */
  app.post('/workspaces/:id/messages', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { text, alternativeId, mentions } = WorkspaceMessageInput.parse(request.body)
    // 1.117.22 (owner): the turn is not tied to this connection. Leaving the page, closing the tab or a proxy giving up
    // does not stop it: it runs to its end within its own limits (seconds, steps, budget) and is kept as usual; the
    // answer to a client that is gone is dropped. Only a person ends it early: stop, undo, or the asker's removal from
    // the team.
    const turn = trackTurn(id, request.me.id)
    try {
      await postMessage(deps(), request.me, id, text, { signal: turn.signal, alternativeId, mentions })
    } finally {
      turn.done()
    }
    return fullView(request.me, id, alternativeId)
  })

  // The server has answered every open request by now; the turns left are those whose page is gone. They are stopped so
  // each frees its workspace, instead of leaving it busy until the slot counts as lost.
  app.addHook('onClose', async () => stopPersonTurns())

  app.post('/workspaces/:id/document', async (request, reply) => {
    requireStaff(request)
    limit(documentLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    return workspaceDocument(deps(), request.me, id, WorkspaceDocumentInput.parse(request.body))
  })

  /** 1.125.1: agrees what is newer than the document, as the person was shown it, so the next one has it. */
  app.post('/workspaces/:id/document/update', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await updateDocument(deps(), request.me, id, WorkspaceDocumentUpdate.parse(request.body))
    return fullView(request.me, id)
  })

  // ---- 1.93.0: alternatives, screens, pins, the runner polish and the requester's plain view ----

  app.post('/workspaces/:id/alternatives', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    const alt = await createAlternative(deps(), request.me, id, WorkspaceAlternativeInput.parse(request.body))
    return fullView(request.me, id, alt.id)
  })

  app.post('/workspaces/:id/alternatives/:altId', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id, altId } = AltParams.parse(request.params)
    const { action } = WorkspaceAlternativeAction.parse(request.body)
    await actOnAlternative(deps(), request.me, id, altId, action)
    return fullView(request.me, id, action === 'reopen' ? altId : null)
  })

  app.post('/workspaces/:id/screens/sketch', async (request, reply) => {
    requireStaff(request)
    limit(sketchLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    const body = WorkspaceSketchInput.parse(request.body)
    const r = await sketchFromButton(deps(), request.me, id, body)
    return { round: r.round, removed: r.removed, masked: r.masked, workspace: await fullView(request.me, id, body.alternativeId) }
  })

  /** 1.117.21: the main line's screens without a picture, sketched one after another in the background; and stopping it. */
  app.post('/workspaces/:id/screens/sketch-missing', async (request, reply) => {
    requireStaff(request)
    limit(sketchLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await sketchMissing(deps(), request.me, id)
    return fullView(request.me, id)
  })
  app.post('/workspaces/:id/screens/sketch-stop', async (request, reply) => {
    requireStaff(request)
    limit(stopLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await stopSketches(deps(), request.me, id)
    return fullView(request.me, id)
  })

  /** A page edited by hand (1.96.0): sanitized, kept as the screen's next round and a version of the model. */
  app.post('/workspaces/:id/screens/hand', { bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
    requireStaff(request)
    limit(handLimit, request, reply)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    const body = WorkspaceHandScreenInput.parse(requireRev(request.body))
    const r = await saveHandScreen(deps(), request.me, id, body)
    return { round: r.round, n: r.n, removed: r.removed, masked: r.masked, workspace: await fullView(request.me, id, body.alternativeId) }
  })

  /** The page of a round, wrapped for the sandboxed frame (JSON: the portal puts it in the frame's srcdoc). */
  app.get('/workspaces/:id/screens/:roundId', async (request, reply) => {
    requireStaff(request)
    const { id, roundId } = RoundParams.parse(request.params)
    reply.header('cache-control', 'no-store')
    return screenDoc(deps(), request.me, id, roundId, StateQuery.parse(request.query).state ?? null)
  })

  /** 1.116.4: a mock screen of a written document, for the portal to draw as a picture: the preview's, and a task's. */
  app.get('/workspaces/:id/document-screens/:roundId', async (request, reply) => {
    requireStaff(request)
    const { id, roundId } = RoundParams.parse(request.params)
    reply.header('cache-control', 'no-store')
    return previewDocScreen(deps(), request.me, id, roundId)
  })
  app.get('/tasks/:id/document-screens/:roundId', async (request, reply) => {
    requireSignedIn(request)
    const { id, roundId } = RoundParams.parse(request.params)
    reply.header('cache-control', 'no-store')
    return taskDocScreen(deps(), request.me, id, roundId)
  })

  app.post('/workspaces/:id/screen-pins', async (request, reply) => {
    requireStaff(request)
    limit(pinLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    return addScreenPin(deps(), request.me, id, ScreenPinInput.parse(request.body))
  })

  app.post('/workspaces/:id/screen-pins/:pinId', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id, pinId } = PinParams.parse(request.params)
    await actOnScreenPin(deps(), request.me, id, pinId, ScreenPinAction.parse(request.body).action)
    return fullView(request.me, id, LineQuery.parse(request.query).line)
  })

  app.post('/workspaces/:id/polish', async (request, reply) => {
    requireStaff(request)
    limit(polishLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    const out = await polishScreens({ ...deps(), storage: deps().storage }, request.me, id, WorkspacePolishInput.parse(request.body))
    return { ...out, workspace: await fullView(request.me, id, LineQuery.parse(request.query).line) }
  })

  /** The requester's plain view (D10): the assignee of the task, or staff who see the project. Not staff-only. */
  app.get('/tasks/:id/workspace-plain', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    return plainView(deps(), request.me, id)
  })

  app.get('/tasks/:id/workspace-plain/screens/:roundId', async (request, reply) => {
    requireSignedIn(request)
    const { id, roundId } = RoundParams.parse(request.params)
    reply.header('cache-control', 'no-store')
    return plainScreenDoc(deps(), request.me, id, roundId, StateQuery.parse(request.query).state ?? null)
  })

  app.post('/tasks/:id/workspace-plain/pins', async (request, reply) => {
    requireSignedIn(request)
    limit(pinLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    return addPlainPin(deps(), request.me, id, ScreenPinInput.parse(request.body))
  })

  // 1.92.0, the design workspace: DEV review pins, a requirement gap sent back to the BA, and a design moved onto a
  // newer agreed requirement. Each is a write (the change limit); a send-back also has its own (it moves the item).
  const sendBackLimit = new RateLimiter([
    { max: 5, windowMs: 60_000 },
    { max: 20, windowMs: 3_600_000 },
  ])
  app.post('/workspaces/:id/pins', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await addPin(deps(), request.me, id, PinInput.parse(request.body))
    return fullView(request.me, id)
  })

  // 1.94.0, the BA step as one workspace: the BA sends the open questions; the requester (any signed-in person it was
  // sent to, staff or not) lists, reads and answers them. Nothing else of the workspace is reachable from these.
  app.post('/workspaces/:id/asks', async (request, reply) => {
    requireStaff(request)
    limit(askLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await sendAsk(deps(), request.me, id, WorkspaceAskInput.parse(request.body ?? {}))
    return fullView(request.me, id)
  })

  // What the requester would read, for the BA to check and tick before sending (security review of PR #182, M2).
  app.get('/workspaces/:id/asks/preview', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return previewAsk(deps(), request.me, id)
  })

  app.get('/me/asks', async (request) => {
    requireSignedIn(request)
    return myAsks(deps().db, request.me)
  })

  app.get('/me/asks/:id', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    return myAsk(deps(), request.me, id)
  })

  app.post('/me/asks/:id/answers', async (request, reply) => {
    requireSignedIn(request)
    limit(answerLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await answerAsk(deps(), request.me, id, RequesterAskAnswerInput.parse(request.body))
    return myAsk(deps(), request.me, id)
  })

  app.post('/workspaces/:id/pins/:pinId/resolve', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id, pinId } = PinParams.parse(request.params)
    await resolvePin(deps(), request.me, id, pinId)
    return fullView(request.me, id)
  })

  app.post('/workspaces/:id/send-back', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    limit(sendBackLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    return sendBackFromDesign(deps(), request.me, id, SendBackInput.parse(request.body))
  })

  app.post('/workspaces/:id/rebase', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await rebaseWorkspace(deps(), request.me, id)
    return fullView(request.me, id)
  })

  // A hand-off submits a task (and a design's writes files to storage): 5 a minute, 30 an hour, on top of the change
  // limit (security review of #179, M1).
  const handOffLimit = new RateLimiter([
    { max: 5, windowMs: 60_000 },
    { max: 30, windowMs: 3_600_000 },
  ])
  app.post('/workspaces/:id/handoff', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    limit(handOffLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    return handOff(deps(), request.me, id, HandOffInput.parse(request.body))
  })

  // ---- 1.98.0: teammates (docs/design/workspace-teammates.md, phase 1) ----

  app.get('/workspaces/:id/team/candidates', async (request, reply) => {
    requireStaff(request)
    limit(teamReadLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    return teamCandidates(deps().db, request.me, id)
  })

  app.post('/workspaces/:id/members', async (request, reply) => {
    requireStaff(request)
    limit(teamLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await addMember(deps(), request.me, id, WorkspaceMemberInput.parse(request.body))
    return fullView(request.me, id)
  })

  app.post('/workspaces/:id/members/:personId', async (request, reply) => {
    requireStaff(request)
    limit(teamLimit, request, reply)
    const { id, personId } = PersonParams.parse(request.params)
    WorkspaceMemberAction.parse(request.body)
    await keepMember(deps(), request.me, id, personId)
    return fullView(request.me, id)
  })

  /** Removes a teammate (the owner, a PM, an admin), or leaves (the teammate themself): 204, as the leaver may no longer edit. */
  app.delete('/workspaces/:id/members/:personId', async (request, reply) => {
    requireStaff(request)
    limit(teamLimit, request, reply)
    const { id, personId } = PersonParams.parse(request.params)
    await removeMember(deps(), request.me, id, personId)
    return reply.code(204).send()
  })

  app.post('/workspaces/:id/presence', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const input = WorkspacePresenceInput.parse(request.body ?? {})
    // Over the limit the heartbeat is dropped quietly (the page keeps its last presence; nothing to retry).
    if (!presenceLimit.take(`${request.me.id}:${id}`).ok || !presenceAllLimit.take(request.me.id).ok) {
      await visibleWorkspace(deps().db, request.me, id)
      return presentIn(id)
    }
    return heartbeat(deps(), request.me, id, input)
  })

  app.delete('/workspaces/:id/presence', async (request, reply) => {
    requireStaff(request)
    limit(teamReadLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await leavePresence(deps(), request.me, id)
    return reply.code(204).send()
  })

  app.post('/workspaces/:id/screens/:key/lock', async (request, reply) => {
    requireStaff(request)
    limit(lockLimit, request, reply)
    const { id, key } = ScreenKeyParams.parse(request.params)
    return lockScreen(deps(), request.me, id, key, WorkspaceScreenLockInput.parse(request.body ?? {}).takeOver)
  })

  app.delete('/workspaces/:id/screens/:key/lock', async (request, reply) => {
    requireStaff(request)
    limit(lockLimit, request, reply)
    const { id, key } = ScreenKeyParams.parse(request.params)
    await unlockScreen(deps(), request.me, id, key)
    return reply.code(204).send()
  })

  app.post('/workspaces/:id/turn/stop', async (request, reply) => {
    requireStaff(request)
    limit(stopLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    await stopTurn(deps(), request.me, id)
    return fullView(request.me, id, LineQuery.parse(request.query).line)
  })

  /** 1.117.7: take back the caller's latest prompt in the workspace chat (stop it if running, rewind its reply/version). */
  app.post('/workspaces/:id/turn/undo', async (request, reply) => {
    requireStaff(request)
    limit(writeLimit, request, reply)
    const { id } = IdParams.parse(request.params)
    const body = WorkspaceUndoInput.parse(request.body ?? {})
    const out = await undoWorkspaceTurn(deps(), request.me, id, body)
    return { ...out, workspace: await fullView(request.me, id, LineQuery.parse(request.query).line) }
  })
}
