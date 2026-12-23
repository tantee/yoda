import MarkdownIt from 'markdown-it'
import { SCREEN_MARK, stripMachineNotes, withoutTranslatedMark, type WorkspaceRef } from '@yoda/shared'
import { headingSlug, type KnowledgeHeading } from './knowledgeView'

// `html: false` escapes any raw HTML in the source, so the output is safe to bind with v-html.
// GitHub-flavoured: tables and ~~strikethrough~~ are markdown-it defaults; task lists are added below.
function build(links: boolean): InstanceType<typeof MarkdownIt> {
  const md = new MarkdownIt({ html: false, linkify: links, breaks: true })
  // No remote images: an `<img>` would fetch on view, leaking the viewer's IP and acting as a tracking pixel.
  // With the rule disabled, `![alt](url)` stays as plain text.
  md.disable('image')
  // Without links (a document whose text others wrote, e.g. the SRS preview): `[text](url)` and `<url>` stay text.
  if (!links) md.disable(['link', 'autolink'])

  const defaultLinkOpen = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx]!
    token.attrSet('target', '_blank')
    token.attrSet('rel', 'noopener noreferrer')
    return defaultLinkOpen(tokens, idx, options, env, self)
  }

  // Wide tables scroll sideways inside their own box instead of widening the page.
  md.renderer.rules.table_open = () => '<div class="md-table" tabindex="0"><table>\n'
  md.renderer.rules.table_close = () => '</table>\n</div>\n'

  /**
   * Task lists (`- [ ] todo`, `- [x] done`): the marker becomes a read-only checkbox. The checkbox is markup written
   * here, never text from the source, so `html: false` still holds for everything the author wrote.
   */
  md.core.ruler.after('inline', 'task_lists', (state) => {
    const tokens = state.tokens
    for (let i = 2; i < tokens.length; i++) {
      const inline = tokens[i]!
      if (inline.type !== 'inline' || tokens[i - 1]?.type !== 'paragraph_open' || tokens[i - 2]?.type !== 'list_item_open') continue
      const first = inline.children?.[0]
      const m = first?.type === 'text' ? /^\[([ xX])\]\s+/.exec(first.content) : null
      if (!first || !m) continue
      first.content = first.content.slice(m[0].length)
      const box = new state.Token('html_inline', '', 0)
      box.content = `<input class="md-task" type="checkbox" disabled${m[1] === ' ' ? '' : ' checked'} aria-hidden="true"> `
      inline.children!.unshift(box)
      tokens[i - 2]!.attrJoin('class', 'md-task-item')
    }
  })
  return md
}

const md = build(true)
const mdNoLinks = build(false)

/**
 * Machine notes (`<!--meta …-->`, `<!--yoda-result …-->`) are removed on the server; text stored before 1.47.1, or
 * a note a model put where the server did not look, is stripped here too, so a raw note never shows.
 */
export function renderMarkdown(src: string, opts: MarkdownOptions = {}): string {
  // 1.84.0: the mark of a translated text goes with the notes; MarkdownView shows the original core kept behind a toggle.
  return (opts.links === false ? mdNoLinks : md).render(withoutNotes(src ?? '', opts))
}

/**
 * `links: false`: no link is made. `notes: false` (1.100.0 re-review 2, RRM1): the text is a document Yoda wrote from a
 * workspace, which never carries a machine note, so nothing is stripped (only the translated mark): a `<!--meta` that
 * model text brought in must never remove the text up to a later `-->`, an example's code indentation with it.
 */
export type MarkdownOptions = { links?: boolean; notes?: boolean }
const withoutNotes = (src: string, opts: MarkdownOptions) => (opts.notes === false ? withoutTranslatedMark(src) : stripMachineNotes(src))

/**
 * A whole document for the knowledge reader: every heading gets an anchor id (for the table of contents and links
 * to a section), and the headings come back in order.
 */
export function renderMarkdownDoc(src: string): { html: string; headings: KnowledgeHeading[] } {
  const env = {}
  const tokens = md.parse(stripMachineNotes(src ?? ''), env)
  const taken = new Set<string>()
  const headings: KnowledgeHeading[] = []
  tokens.forEach((tok, i) => {
    if (tok.type !== 'heading_open') return
    const text = (tokens[i + 1]?.children ?? []).filter(c => c.type === 'text' || c.type === 'code_inline').map(c => c.content).join('').trim()
    const id = headingSlug(text, taken)
    tok.attrSet('id', id)
    headings.push({ level: Number(tok.tag.slice(1)), text: text || '—', id })
  })
  return { html: md.renderer.render(tokens, md.options, env), headings }
}

/** A document cut at its diagrams (1.95.1): HTML as `renderMarkdown` makes it, and the Mermaid of each diagram. */
export type MarkdownSegment = { kind: 'html'; html: string } | { kind: 'mermaid'; code: string } | { kind: 'screen'; roundId: string; alt: string }

/**
 * At most this many diagrams are drawn in one text, each at most this long and all together at most the total; the
 * rest stay code blocks. Each is drawn only when it comes near the screen, one at a time (WorkspaceMermaid `lazy`).
 */
export const MARKDOWN_DIAGRAMS_MAX = 30
export const MARKDOWN_DIAGRAM_CHARS_MAX = 20_000
export const MARKDOWN_DIAGRAM_TOTAL_CHARS_MAX = 150_000

/**
 * The Markdown of a workspace document (the SRS, the design document) cut at its ```` ```mermaid ```` blocks, so the
 * reader sees diagrams, not their source (1.95.1). Only a fenced block at the top level whose info is exactly
 * `mermaid` is a diagram (one inside a list or a quote stays code), and only up to the limits above. The diagram is
 * drawn by WorkspaceMermaid, under the same guards as in the workspace: mermaidCodeSafe refuses code with shape
 * data, a directive (even inside a label), front matter, a click/href/callback statement or an address outside a
 * label, failing closed; Mermaid runs in strict mode without HTML labels, and the SVG is cleaned before it is shown.
 * The SRS and the design document escape the model's text, so model text never makes a fence of its own.
 */
export function markdownSegments(src: string, opts: MarkdownOptions & { screens?: WorkspaceRef['screens'] } = {}): MarkdownSegment[] {
  const it = opts.links === false ? mdNoLinks : md
  const env = {}
  const tokens = it.parse(withoutNotes(src ?? '', opts), env)
  const out: MarkdownSegment[] = []
  let from = 0
  let drawn = 0
  let chars = 0
  // Only the standalone markers and round ids core recorded on this hand-off. Markdown images stay disabled.
  const screens = new Map(opts.screens?.map((s) => [s.key, s.roundId]))
  const flush = (to: number) => {
    if (to > from) out.push({ kind: 'html', html: it.renderer.render(tokens.slice(from, to), it.options, env) })
  }
  tokens.forEach((tok, i) => {
    if (screens.size && tok.type === 'paragraph_open' && tok.level === 0 && tokens[i + 2]?.type === 'paragraph_close') {
      const match = SCREEN_MARK.exec(tokens[i + 1]!.content)
      const roundId = match && screens.get(match[2]!)
      if (match && roundId) {
        flush(i)
        out.push({ kind: 'screen', roundId, alt: it.utils.unescapeAll(match[1]!) })
        screens.delete(match[2]!)
        from = i + 3
      }
    }
    if (tok.type !== 'fence' || tok.level !== 0 || tok.info.trim().toLowerCase() !== 'mermaid') return
    const code = tok.content.trim()
    if (!code || code.length > MARKDOWN_DIAGRAM_CHARS_MAX || drawn >= MARKDOWN_DIAGRAMS_MAX) return
    if (chars + code.length > MARKDOWN_DIAGRAM_TOTAL_CHARS_MAX) return
    flush(i)
    out.push({ kind: 'mermaid', code })
    drawn++
    chars += code.length
    from = i + 1
  })
  flush(tokens.length)
  return out
}
