import { z } from 'zod'
import { MockLookView } from './mock-look.js'
import { WorkspaceModel, WorkspaceView, type WsListKey } from './workspace.js'
import { WorkspaceTeamPart } from './workspace-team.js'

/**
 * The requirements workspace, phase 2 (1.93.0, docs/design/requirements-workspace.md §8, §6.3, §3.3): screen sketches
 * and runner rounds, pins, alternatives and the requester's plain view. The pages themselves never travel inside the
 * model: each round of a screen is kept apart, sanitized when it is saved, and shown only in a sandboxed frame.
 */

/** Sketches a workspace may make a day (D14). */
export const WORKSPACE_DAILY_SKETCHES = 20
/**
 * Screens Yoda sketches in one go (1.117.21): after the AI's first draft, or when an editor asks for the screens that
 * have no picture yet. Each is a call of its own and counts against the day's sketches.
 */
export const WORKSPACE_AUTO_SKETCHES = 6
/** Open alternatives a workspace may have at once (D6). */
export const WORKSPACE_ALTERNATIVES_MAX = 3
/** Sketches kept per screen and line (older ones go; every runner round, the round a line shows and pinned rounds stay). */
export const WORKSPACE_SCREEN_ROUNDS_KEPT = 10
/**
 * Hand-edited rounds kept per screen and line, on top of `WORKSPACE_SCREEN_ROUNDS_KEPT` (1.96.0; security review of
 * #190, L1): hand saves are counted apart, so they never push the AI's sketches out of the history.
 */
export const WORKSPACE_HAND_ROUNDS_KEPT = 20
/** The largest page a round may keep, after sanitizing (bytes). */
export const MOCK_HTML_MAX_BYTES = 400 * 1024
/** Open pins a workspace may hold, and pins a person may add an hour. */
export const WORKSPACE_PINS_MAX = 300
/** Open pins one requester may hold, and the room always kept for the team (security review of PR #181, L4). */
export const WORKSPACE_REQUESTER_PINS_MAX = 30
export const WORKSPACE_STAFF_PINS_KEPT = 100

/** sketch: the built-in AI; runner: a runner's polished page; hand: a person's edit in the hand editor (1.96.0). */
export const WsScreenSource = z.enum(['sketch', 'runner', 'hand'])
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
  /** Where the page's look comes from (null: the page brings its own, as every round before 1.119.0 and a runner's). */
  look: MockLookView.nullable().default(null),
  createdAt: z.string(),
})
export type WorkspaceScreenRound = z.infer<typeof WorkspaceScreenRound>

/** A pin: a comment on a point of a screen's state, or on an element of the model (§8.3, §3.3). */
export const ScreenPin = z.object({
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
export type ScreenPin = z.infer<typeof ScreenPin>

export const ScreenPinInput = z
  .object({
    roundId: z.string().uuid().optional(),
    state: z.string().max(24).optional(),
    x: z.number().min(0).max(1).optional(),
    y: z.number().min(0).max(1).optional(),
    elementId: z.string().max(24).optional(),
    body: z.string().trim().min(1).max(1000),
  })
  .refine((p) => (p.roundId ? p.x !== undefined && p.y !== undefined && !p.elementId : !!p.elementId), { message: 'a pin is on a screen (round, x, y) or on an element' })
export type ScreenPinInput = z.infer<typeof ScreenPinInput>

export const ScreenPinAction = z.object({ action: z.enum(['resolve', 'question', 'reopen']) })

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

/** Why a run of sketches ended before every screen had its picture. */
export const AutoSketchReason = z.enum(['stopped', 'sketch_limit', 'budget_exceeded', 'no_ai', 'ai_unavailable', 'closed', 'failed'])
export type AutoSketchReason = z.infer<typeof AutoSketchReason>
/** Yoda sketching several screens in a row (1.117.21): running, or ended with screens left and why. */
export const WorkspaceAutoSketch = z.object({
  running: z.boolean(),
  /** The screens (`S-n`) still to come while it runs; once it ended, those left without a picture. */
  screens: z.array(z.string()),
  reason: AutoSketchReason.nullable().default(null),
})
export type WorkspaceAutoSketch = z.infer<typeof WorkspaceAutoSketch>

/** What the workspace page reads besides phase 1's view (`GET /workspaces/:id` adds these). */
export const WorkspaceScreensPart = z.object({
  /** The newest round of each screen (and runner rounds still pending), newest first per screen. */
  screens: z.array(WorkspaceScreenRound).default([]),
  screenPins: z.array(ScreenPin).default([]),
  alternatives: z.array(WorkspaceAlternative).default([]),
  /** The alternative looked at (null: the main line). */
  line: z.string().uuid().nullable().default(null),
  sketchesLeft: z.number().int().default(0),
  /** 1.117.21: on the main line only; null when no run is on and the last one left nothing out. */
  autoSketch: WorkspaceAutoSketch.nullable().default(null),
  /** A runner polish round may be asked for (runners may work on the project). */
  polish: z.boolean().default(false),
})
export type WorkspaceScreensPart = z.infer<typeof WorkspaceScreensPart>
/** `GET /workspaces/:id` as the page reads it (1.93.0; 1.98.0 adds the team). */
export type WorkspaceFullView = WorkspaceView & WorkspaceScreensPart & WorkspaceTeamPart
const WorkspaceFullViewSchema = WorkspaceView.and(WorkspaceScreensPart).and(WorkspaceTeamPart)

/** `POST /workspaces/:id/turn/undo`: the full view after taking the prompt back, and the prompt for the composer. */
export const WorkspaceUndoResult = z.object({
  workspace: WorkspaceFullViewSchema,
  text: z.string(),
  messageId: z.string().uuid(),
  versionN: z.number().int().nullable(),
  restoredN: z.number().int().nullable(),
  stopped: z.boolean(),
})
export type WorkspaceUndoResult = z.infer<typeof WorkspaceUndoResult>

/** `GET /workspaces/:id/screens/:roundId`: the page, wrapped by Yoda (CSP, no network, its own small script). */
export const WorkspaceMockDoc = z.object({ id: z.string().uuid(), screenKey: z.string(), doc: z.string(), states: z.array(z.object({ id: z.string(), label: z.string() })) })
export type WorkspaceMockDoc = z.infer<typeof WorkspaceMockDoc>

/**
 * A mock screen of a document (1.116.4), for the portal to draw as a picture: the page wrapped as for the frame, or
 * (`image`, a `data:` PNG) the runner's own screenshot when its page could not be brought in.
 */
export const WorkspaceDocScreen = z.object({ roundId: z.string().uuid(), screenKey: z.string(), doc: z.string().nullable(), image: z.string().nullable(), state: z.string().nullable() })
export type WorkspaceDocScreen = z.infer<typeof WorkspaceDocScreen>

export const WorkspaceSketchInput = z.object({ screen: z.string().max(24), request: z.string().trim().max(2000).default(''), alternativeId: z.string().uuid().nullable().optional() })
/**
 * `POST /workspaces/:id/screens/hand` (1.96.0): a page edited by hand, kept as the screen's next round. Made from the
 * round `baseRoundId` at version `base`: refused (409) when the screen got a newer page meanwhile (an AI sketch, a
 * runner round, someone else's hand edit), or while the AI is sketching or a runner is polishing it. The page is
 * sanitized and size-checked as every page is; it never carries more than an AI's page could.
 */
export const WorkspaceHandScreenInput = z.object({
  screen: z.string().regex(/^S-\d{1,4}$/),
  baseRoundId: z.string().uuid(),
  base: z.number().int().min(1),
  /** 1.98.0: the base's revision as the page read it (`headRev`), required as on `/ops` (#187 review, R1). */
  rev: z.string().min(1).max(64),
  /** The whole page (`<!doctype html><html><head>…</head><body>…</body></html>`). */
  html: z.string().min(1).max(MOCK_HTML_MAX_BYTES),
  alternativeId: z.string().uuid().nullable().optional(),
})
export type WorkspaceHandScreenInput = z.infer<typeof WorkspaceHandScreenInput>

export const WorkspacePolishInput = z.object({ screens: z.array(z.string().max(24)).min(1).max(12), note: z.string().trim().max(2000).default('') })

/** Elements the frame reports in edit mode (the rest of a very large page is not selectable on the frame). */
export const MOCK_LAYOUT_MAX = 5000

/**
 * Messages the mock frame may send (Yoda's own script in it): the page's height (so the frame grows instead of
 * scrolling) and a click-through to another screen. Anything else, or from another window, is ignored.
 */
export const MockFrameMessage = z.discriminatedUnion('yoda', [
  z.object({ yoda: z.literal('height'), h: z.number().min(0).max(20000) }),
  z.object({ yoda: z.literal('goto'), key: z.string().regex(/^S-\d{1,3}$/) }),
  // 1.96.0, the hand editor: where each shown element of the page is (page pixels), by its path of child indexes.
  z.object({
    yoda: z.literal('layout'),
    els: z
      .array(
        z.object({
          p: z.string().regex(/^\d{1,5}(?:\.\d{1,5}){0,80}$/),
          t: z.string().max(20),
          x: z.number().finite(),
          y: z.number().finite(),
          w: z.number().finite().min(0),
          h: z.number().finite().min(0),
        }),
      )
      .max(MOCK_LAYOUT_MAX),
  }),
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
  pins: z.array(ScreenPin),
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
 * What a mock page may hold (core's sanitizer and the frame's own builder use the same lists). Elements not here are
 * dropped; attributes not here (or in `MOCK_GLOBAL_ATTRS`, `aria-*`) are dropped. No link, base, meta, frame, form
 * action or script is ever on these lists.
 */
export const MOCK_TAGS: readonly string[] = [
  'style', 'title',
  'div', 'span', 'p', 'a', 'button', 'input', 'label', 'select', 'option', 'optgroup', 'textarea', 'form', 'fieldset', 'legend',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
  'colgroup', 'col', 'img', 'header', 'footer', 'nav', 'main', 'section', 'article', 'aside', 'figure', 'figcaption', 'strong', 'em', 'b',
  'i', 'u', 's', 'small', 'mark', 'code', 'pre', 'kbd', 'br', 'hr', 'sup', 'sub', 'blockquote', 'details', 'summary', 'progress', 'meter',
  'time', 'abbr', 'cite', 'q', 'wbr',
  // SVG drawing (icons): no use, image, foreignObject, a, script, style or animation.
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath',
]
export const MOCK_GLOBAL_ATTRS: readonly string[] = ['class', 'id', 'style', 'title', 'role', 'lang', 'dir', 'hidden', 'tabindex', 'data-state', 'data-goto']
export const MOCK_TAG_ATTRS: Readonly<Record<string, readonly string[]>> = {
  img: ['src', 'alt', 'width', 'height'],
  input: ['type', 'value', 'placeholder', 'checked', 'disabled', 'readonly', 'name', 'min', 'max', 'step', 'size', 'maxlength', 'required'],
  button: ['type', 'disabled', 'name', 'value'],
  select: ['multiple', 'disabled', 'name', 'size', 'required'],
  option: ['value', 'selected', 'disabled', 'label'],
  optgroup: ['label', 'disabled'],
  textarea: ['rows', 'cols', 'placeholder', 'disabled', 'readonly', 'name', 'required'],
  label: ['for'],
  th: ['colspan', 'rowspan', 'scope'],
  td: ['colspan', 'rowspan'],
  col: ['span'],
  colgroup: ['span'],
  ol: ['start', 'reversed', 'type'],
  li: ['value'],
  progress: ['value', 'max'],
  meter: ['value', 'max', 'min', 'low', 'high', 'optimum'],
  time: ['datetime'],
  details: ['open'],
}
export const MOCK_SVG_ATTRS: readonly string[] = [
  'viewbox', 'width', 'height', 'fill', 'stroke', 'stroke-width', 'd', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'points',
  'transform', 'opacity', 'fill-opacity', 'stroke-opacity', 'fill-rule', 'clip-rule', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray',
  'font-size', 'font-weight', 'text-anchor', 'dominant-baseline', 'offset', 'stop-color', 'stop-opacity', 'gradientunits', 'xmlns',
  'preserveaspectratio', 'aria-hidden', 'focusable', 'clip-path',
]

const set = (l: readonly string[]) => JSON.stringify(Object.fromEntries(l.map((x) => [x, 1])))

/**
 * For the SRS, paint the already built page in its current state, inside the same opaque, network-free sandbox.
 * SVG as an image is static. Nothing from the page is inserted into the portal, only the resulting PNG leaves the
 * frame. Use the desktop viewport (or the narrower one asked for, 1.121.0) and the same height limit as MockFrame, including long screens below the fold.
 */
const MOCK_SNAPSHOT = `async function snapshot(width){
  try {
    await D.fonts.ready;
    var w=width>=320&&width<1280?Math.round(width):1280,h=Math.min(6000,Math.max(D.documentElement.scrollHeight,D.body.scrollHeight,300));
    var root=D.documentElement.cloneNode(true);
    root.querySelectorAll('meta,script').forEach(function(el){el.remove()});
    var xml=new XMLSerializer().serializeToString(root);
    var svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'"><foreignObject width="100%" height="100%">'+xml+'</foreignObject></svg>';
    var img=new Image();
    img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
    await img.decode();
    var canvas=D.createElement('canvas');
    canvas.width=w;canvas.height=h;
    var ctx=canvas.getContext('2d');
    ctx.fillStyle='#fff';ctx.fillRect(0,0,w,h);ctx.drawImage(img,0,0);
    post({yoda:'snapshot',image:canvas.toDataURL('image/png')});
  } catch(e) {post({yoda:'snapshot',image:null})}
}`

/**
 * Yoda's script in the frame (the only script that runs there). The page never reaches the frame as markup: it comes
 * as JSON data (`<script type="application/json">`, never run), is parsed by `DOMParser` into an inert document (no
 * refresh, no load, no script there), and is **built again element by element** from the lists above with
 * `createElement`, so a `meta` refresh, a `base`, a link or a frame cannot exist in the frame, whatever got past the
 * sanitizer (security review of PR #181, B1). It then shows the parts of the state looked at (`data-state`), tells the
 * portal the page's height, turns a click on `data-goto` into a click-through message and stops every link and form.
 * Messages go to the parent only; the parent checks they come from this frame.
 */
export const MOCK_RUNTIME = `(function(){var P=window.parent,D=document;function post(m){try{P.postMessage(m,'*')}catch(e){}}
var T=${set(MOCK_TAGS.filter((t) => t !== 'title'))},G=${set(MOCK_GLOBAL_ATTRS)},S=${set(MOCK_SVG_ATTRS.filter((a) => a !== 'xmlns'))},A=${JSON.stringify(Object.fromEntries(Object.entries(MOCK_TAG_ATTRS).map(([k, v]) => [k, Object.fromEntries(v.map((x) => [x, 1]))])))};
var NS='http://www.w3.org/2000/svg',OWN=Object.prototype.hasOwnProperty;function has(o,k){return OWN.call(o,k)}
function okAttr(tag,n,v,svg){if(!(has(G,n)||/^aria-[a-z]{1,30}$/.test(n)||(svg?has(S,n):(has(A,tag)&&has(A[tag],n)))))return false;if(/^on/.test(n))return false;
if(tag==='img'&&n==='src'&&!/^data:image\\/(png|jpeg|jpg|gif|webp|svg\\+xml)[;,]/i.test(v))return false;
if(svg&&n==='clip-path')return /^url\\(#[A-Za-z0-9_-]+\\)$/.test(v);if(svg&&/url\\s*\\(|javascript:/i.test(v))return false;return true}
function build(n,svg,depth){if(depth>80)return null;if(n.nodeType===3)return D.createTextNode(n.nodeValue);if(n.nodeType!==1)return null;
var tag=String(n.localName||'').toLowerCase(),inSvg=svg||tag==='svg';if(!has(T,tag)||(inSvg&&tag==='style'))return null;
var el=inSvg?D.createElementNS(NS,n.localName):D.createElement(tag);if(tag==='style'){el.textContent=n.textContent;return el}
for(var i=0;i<n.attributes.length;i++){var a=n.attributes[i],nm=a.name.toLowerCase(),v=a.value;if(!okAttr(tag,nm,v,inSvg))continue;if(tag==='button'&&nm==='type')v='button';try{el.setAttribute(nm,v)}catch(e){}}
for(var c=n.firstChild;c;c=c.nextSibling){var k=build(c,inSvg,depth+1);if(k)el.appendChild(k)}return el}
var src=D.getElementById('yoda-page'),page={head:'',body:''};try{page=JSON.parse(src?src.textContent:'{}')}catch(e){}if(src&&src.parentNode)src.parentNode.removeChild(src);
var ME=D.currentScript,built=[],editing=false,cur='',lq=0;
function render(pg){for(var r=0;r<built.length;r++){if(built[r].parentNode)built[r].parentNode.removeChild(built[r])}built=[];
var inert=new DOMParser().parseFromString('<!doctype html><html><head>'+String(pg.head||'')+'</head><body>'+String(pg.body||'')+'</body></html>','text/html');
for(var h=inert.head?inert.head.firstChild:null;h;h=h.nextSibling){if(h.nodeType===1&&h.localName==='style'){var st=build(h,false,0);if(st){D.head.appendChild(st);built.push(st)}}}
var frag=D.createDocumentFragment();for(var b=inert.body?inert.body.firstChild:null;b;b=b.nextSibling){var x=build(b,false,0);if(x){frag.appendChild(x);built.push(x)}}
if(ME&&ME.parentNode===D.body)D.body.insertBefore(frag,ME);else D.body.insertBefore(frag,D.body.firstChild)}
render(page);
function layout(){lq=0;if(!editing)return;var out=[],sx=window.scrollX||0,sy=window.scrollY||0;
function walk(el,p){if(out.length>=${MOCK_LAYOUT_MAX})return;var t=String(el.localName||'').toLowerCase();if(t==='style'||t==='script'||!el.getClientRects().length)return;var r=el.getBoundingClientRect();
out.push({p:p,t:t.slice(0,20),x:r.left+sx,y:r.top+sy,w:r.width,h:r.height});if(t==='svg')return;var i=0;for(var c=el.firstElementChild;c;c=c.nextElementSibling){walk(c,p+'.'+i);i++}}
var n=0;for(var k=D.body.firstElementChild;k&&k!==ME;k=k.nextElementSibling){walk(k,String(n));n++}post({yoda:'layout',els:out})}
function queueLayout(){if(editing&&!lq)lq=setTimeout(layout,40)}
function size(){post({yoda:'height',h:Math.ceil(Math.max(D.documentElement.scrollHeight,D.body?D.body.scrollHeight:0))});queueLayout()}
function show(st){cur=st;var all=D.querySelectorAll('[data-state]');for(var i=0;i<all.length;i++){var el=all[i];var l=(el.getAttribute('data-state')||'').split(/\\s+/);el.style.display=l.indexOf(st)>=0?'':'none'}D.documentElement.setAttribute('data-yoda-state',st);size()}
D.addEventListener('click',function(e){var t=e.target&&e.target.closest?e.target:null;if(!t)return;var g=t.closest('[data-goto]');if(editing||g||t.closest('a,form,button[type=submit],input[type=submit]'))e.preventDefault();if(g&&!editing)post({yoda:'goto',key:g.getAttribute('data-goto')})},true);
D.addEventListener('submit',function(e){e.preventDefault()},true);
${MOCK_SNAPSHOT}
window.addEventListener('message',function(e){if(e.source!==P)return;var d=e.data;if(!d)return;if(d.yoda==='state'&&typeof d.state==='string')show(d.state);
else if(d.yoda==='snapshot')snapshot(d.width);
else if(d.yoda==='edit'){editing=!!d.on;queueLayout()}
else if(d.yoda==='page'&&typeof d.head==='string'&&typeof d.body==='string'&&d.head.length+d.body.length<4000000){render({head:d.head,body:d.body});show(cur)}});
show(D.documentElement.getAttribute('data-yoda-state')||'');window.addEventListener('load',size);if(window.ResizeObserver)new ResizeObserver(size).observe(D.documentElement)})();`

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
/** JSON safe inside a `<script>` element: no `<`, `>` or `&` (so no `</script>` or `<!--`), no line separators. */
export const scriptJson = (v: unknown) =>
  JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

/**
 * A page (already sanitized: `head` and `body` as the sanitizer wrote them) as the frame's document: the CSP first in
 * the head, the fonts, the base styles, the page's kept look (`lookCss`), then the page **as JSON data only** and Yoda's script, which builds the page
 * from it (see `MOCK_RUNTIME`). No byte of the page is parsed as markup by the frame. `state` is the state shown first.
 */
export function mockFrameDocument(page: { head: string; body: string }, opts: { csp: string; fontCss?: string; lookCss?: string; lang?: string; state?: string | null }): string {
  const state = (opts.state ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24)
  return [
    `<!doctype html><html lang="${opts.lang === 'en' ? 'en' : 'th'}" data-yoda-state="${state}"><head>`,
    `<meta http-equiv="Content-Security-Policy" content="${attr(opts.csp)}">`,
    '<meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style>${(opts.fontCss ?? '').replace(/</g, '')}\n${MOCK_BASE_CSS}${opts.lookCss ? `\n${opts.lookCss.replace(/</g, '')}` : ''}</style>`,
    `</head><body><script type="application/json" id="yoda-page">${scriptJson({ head: page.head, body: page.body })}</script><script>${MOCK_RUNTIME}</script></body></html>`,
  ].join('')
}
