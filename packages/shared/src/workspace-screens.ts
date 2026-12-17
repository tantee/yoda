import { z } from 'zod'
import { WorkspaceModel, type WorkspaceView, type WsListKey } from './workspace.js'

/**
 * The requirements workspace, phase 2 (1.91.0, docs/design/requirements-workspace.md §8, §6.3, §3.3): screen sketches
 * and runner rounds, pins, alternatives and the requester's plain view. The pages themselves never travel inside the
 * model: each round of a screen is kept apart, sanitized when it is saved, and shown only in a sandboxed frame.
 */

/** Sketches a workspace may make a day (D14). */
export const WORKSPACE_DAILY_SKETCHES = 20
/** Open alternatives a workspace may have at once (D6). */
export const WORKSPACE_ALTERNATIVES_MAX = 3
/** Rounds kept per screen (older ones go; the newest runner round and the rounds of agreed versions stay). */
export const WORKSPACE_SCREEN_ROUNDS_KEPT = 10
/** The largest page a round may keep, after sanitizing (bytes). */
export const MOCK_HTML_MAX_BYTES = 400 * 1024
/** Open pins a workspace may hold, and pins a person may add an hour. */
export const WORKSPACE_PINS_MAX = 300

export const WsScreenSource = z.enum(['sketch', 'runner'])
export type WsScreenSource = z.infer<typeof WsScreenSource>

/** One round of one screen: a sketch by the built-in AI, or a runner's polished page (pending while it works). */
export const WorkspaceScreenRound = z.object({
  id: z.string().uuid(),
  screenKey: z.string(),
  round: z.number().int(),
  source: WsScreenSource,
  status: z.enum(['ready', 'pending', 'failed']),
  /** The model version the round was made from. */
  versionN: z.number().int().nullable(),
  alternativeId: z.string().uuid().nullable(),
  /** The states the page shows (`data-state`), in order. */
  states: z.array(z.object({ id: z.string(), label: z.string() })),
  /** A runner round's screenshots (attachments), desktop and phone. */
  images: z.array(z.object({ attachmentId: z.string().uuid(), title: z.string() })).default([]),
  agentTaskId: z.string().uuid().nullable(),
  /** The runner task's state (pending rounds), for the screen to say what it waits for. */
  agentTaskState: z.string().nullable().default(null),
  authorName: z.string().nullable(),
  /** What went wrong (a failed round), in the team language. */
  note: z.string().nullable().default(null),
  createdAt: z.string(),
})
export type WorkspaceScreenRound = z.infer<typeof WorkspaceScreenRound>

/** A pin: a comment on a point of a screen's state, or on an element of the model (§8.3, §3.3). */
export const WorkspacePin = z.object({
  id: z.string().uuid(),
  screenKey: z.string().nullable(),
  roundId: z.string().uuid().nullable(),
  state: z.string().nullable(),
  /** The point, as fractions of the page's width and height (0–1). */
  x: z.number().nullable(),
  y: z.number().nullable(),
  elementId: z.string().nullable(),
  body: z.string(),
  authorName: z.string().nullable(),
  authorKind: z.enum(['staff', 'requester']),
  /** open: waiting; sent: given to the AI with a turn; question: made an open question; resolved: closed. */
  status: z.enum(['open', 'sent', 'question', 'resolved']),
  mine: z.boolean(),
  createdAt: z.string(),
})
export type WorkspacePin = z.infer<typeof WorkspacePin>

export const WorkspacePinInput = z
  .object({
    roundId: z.string().uuid().optional(),
    state: z.string().max(24).optional(),
    x: z.number().min(0).max(1).optional(),
    y: z.number().min(0).max(1).optional(),
    elementId: z.string().max(24).optional(),
    body: z.string().trim().min(1).max(1000),
  })
  .refine((p) => (p.roundId ? p.x !== undefined && p.y !== undefined && !p.elementId : !!p.elementId), { message: 'a pin is on a screen (round, x, y) or on an element' })
export type WorkspacePinInput = z.infer<typeof WorkspacePinInput>

export const WorkspacePinAction = z.object({ action: z.enum(['resolve', 'question', 'reopen']) })

/** A named alternative (ทางเลือก, D6): its own line of versions, forked from a version. */
export const WorkspaceAlternative = z.object({
  id: z.string().uuid(),
  name: z.string(),
  headN: z.number().int(),
  fromN: z.number().int(),
  state: z.enum(['open', 'parked', 'adopted']),
  createdAt: z.string(),
})
export type WorkspaceAlternative = z.infer<typeof WorkspaceAlternative>

export const WorkspaceAlternativeInput = z.object({ name: z.string().trim().min(1).max(60), fromN: z.number().int().min(1) })
export const WorkspaceAlternativeAction = z.object({ action: z.enum(['adopt', 'park', 'reopen']) })

/** What the workspace page reads besides phase 1's view (`GET /workspaces/:id` adds these). */
export const WorkspaceScreensPart = z.object({
  /** The newest round of each screen (and runner rounds still pending), newest first per screen. */
  screens: z.array(WorkspaceScreenRound).default([]),
  pins: z.array(WorkspacePin).default([]),
  alternatives: z.array(WorkspaceAlternative).default([]),
  /** The alternative looked at (null: the main line). */
  line: z.string().uuid().nullable().default(null),
  sketchesLeft: z.number().int().default(0),
  /** A runner polish round may be asked for (runners may work on the project). */
  polish: z.boolean().default(false),
})
export type WorkspaceScreensPart = z.infer<typeof WorkspaceScreensPart>
/** `GET /workspaces/:id` as the page reads it (1.91.0). */
export type WorkspaceFullView = WorkspaceView & WorkspaceScreensPart

/** `GET /workspaces/:id/screens/:roundId`: the page, wrapped by Yoda (CSP, no network, its own small script). */
export const WorkspaceMockDoc = z.object({ id: z.string().uuid(), screenKey: z.string(), doc: z.string(), states: z.array(z.object({ id: z.string(), label: z.string() })) })
export type WorkspaceMockDoc = z.infer<typeof WorkspaceMockDoc>

export const WorkspaceSketchInput = z.object({ screen: z.string().max(24), request: z.string().trim().max(2000).default(''), alternativeId: z.string().uuid().nullable().optional() })
export const WorkspacePolishInput = z.object({ screens: z.array(z.string().max(24)).min(1).max(12), note: z.string().trim().max(2000).default('') })

/**
 * Messages the mock frame may send (Yoda's own script in it): the page's height (so the frame grows instead of
 * scrolling) and a click-through to another screen. Anything else, or from another window, is ignored.
 */
export const MockFrameMessage = z.discriminatedUnion('yoda', [
  z.object({ yoda: z.literal('height'), h: z.number().min(0).max(20000) }),
  z.object({ yoda: z.literal('goto'), key: z.string().regex(/^S-\d{1,3}$/) }),
])
export type MockFrameMessage = z.infer<typeof MockFrameMessage>

/** The lists the requester's plain view keeps of the model (§3.3: stories, flows and screens in plain words). */
export const PLAIN_LISTS: WsListKey[] = ['goals', 'actors', 'stories', 'activities', 'slices', 'flows', 'screens', 'outOfScope']

/** The requester's plain view (in `answer-questions` and `signoff-scope`, D10): read-only, with pins. */
export const WorkspacePlainView = z.object({
  workspaceId: z.string().uuid(),
  versionN: z.number().int(),
  agreed: z.boolean(),
  projectName: z.string(),
  model: WorkspaceModel,
  /** The open questions for the requester, with the elements each is about. */
  questions: z.array(z.object({ id: z.string(), title: z.string(), blocks: z.array(z.string()) })),
  screens: z.array(WorkspaceScreenRound),
  pins: z.array(WorkspacePin),
  canPin: z.boolean(),
})
export type WorkspacePlainView = z.infer<typeof WorkspacePlainView>

/** The model the requester reads: only the plain lists, the rest empty (rules, data and the rest are the team's). */
export function plainModel(m: WorkspaceModel): WorkspaceModel {
  const keep = new Set<string>(PLAIN_LISTS)
  const out = { ...m } as Record<string, unknown>
  for (const k of Object.keys(m)) if (Array.isArray(out[k]) && !keep.has(k)) out[k] = []
  return WorkspaceModel.parse(out)
}

// ---------------------------------------------------------------------------------------------------------------
// The mock frame's document (core wraps every stored page with it; the dev mockup wraps its samples the same way)

/**
 * Yoda's script in the frame (the only script that runs there): shows the parts of the state looked at
 * (`data-state`), tells the portal the page's height, turns a click on `data-goto` into a click-through message and
 * stops every link and form. Messages go to the parent only; the parent checks they come from this frame.
 */
export const MOCK_RUNTIME = `(function(){var P=window.parent;function post(m){try{P.postMessage(m,'*')}catch(e){}}
function size(){post({yoda:'height',h:Math.ceil(Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0))})}
function show(st){var all=document.querySelectorAll('[data-state]');for(var i=0;i<all.length;i++){var el=all[i];var l=(el.getAttribute('data-state')||'').split(/\\s+/);el.style.display=l.indexOf(st)>=0?'':'none'}document.documentElement.setAttribute('data-yoda-state',st);size()}
document.addEventListener('click',function(e){var t=e.target&&e.target.closest?e.target:null;if(!t)return;var g=t.closest('[data-goto]');if(g||t.closest('a,form,button[type=submit],input[type=submit]'))e.preventDefault();if(g)post({yoda:'goto',key:g.getAttribute('data-goto')})},true);
document.addEventListener('submit',function(e){e.preventDefault()},true);
window.addEventListener('message',function(e){if(e.source!==P)return;var d=e.data;if(d&&d.yoda==='state'&&typeof d.state==='string')show(d.state)});
show(document.documentElement.getAttribute('data-yoda-state')||'');window.addEventListener('load',size);if(window.ResizeObserver)new ResizeObserver(size).observe(document.documentElement)})();`

/** The frame's policy for a runtime hash (`sha256-…`): nothing loads, connects, submits or frames; scripts only Yoda's. */
export function mockCsp(runtimeHash: string): string {
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src '${runtimeHash}'`,
    'img-src data:',
    'font-src data:',
    "connect-src 'none'",
    "media-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "manifest-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ')
}

/** Base styles of every mock page (Yoda's clean default look; a page's own styles come after and win). */
export const MOCK_BASE_CSS = `html,body{margin:0;padding:0}body{font-family:'IBM Plex Sans Thai','IBM Plex Sans',system-ui,sans-serif;color:#1A2433;background:#fff;line-height:1.5;font-size:15px}*{box-sizing:border-box}[data-goto]{cursor:pointer}`


const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

/**
 * A page (already sanitized: `head` and `body` as the sanitizer wrote them) as the frame's document: the CSP first in
 * the head, the fonts, the base styles, the page, and Yoda's script last. `state` is the state shown first.
 */
export function mockFrameDocument(page: { head: string; body: string }, opts: { csp: string; fontCss?: string; lang?: string; state?: string | null }): string {
  const state = (opts.state ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24)
  return [
    `<!doctype html><html lang="${opts.lang === 'en' ? 'en' : 'th'}" data-yoda-state="${state}"><head>`,
    `<meta http-equiv="Content-Security-Policy" content="${attr(opts.csp)}">`,
    '<meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style>${opts.fontCss ?? ''}\n${MOCK_BASE_CSS}</style>`,
    page.head,
    `</head><body>${page.body}<script>${MOCK_RUNTIME}</script></body></html>`,
  ].join('')
}
