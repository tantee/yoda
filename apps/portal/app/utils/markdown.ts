import MarkdownIt from 'markdown-it'
import { stripMachineNotes } from '@yoda/shared'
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
export function renderMarkdown(src: string, opts: { links?: boolean } = {}): string {
  // 1.84.0: the mark of a translated text goes with the notes; MarkdownView shows the original core kept behind a toggle.
  return (opts.links === false ? mdNoLinks : md).render(stripMachineNotes(src ?? ''))
}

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
