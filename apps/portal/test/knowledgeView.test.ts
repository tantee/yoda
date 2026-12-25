import { readFileSync } from 'node:fs'
import type { KnowledgeEntry, Repo } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import KnowledgeArticle from '../app/components/knowledge/Article.vue'
import KnowledgeCard from '../app/components/knowledge/Card.vue'
import KnowledgeToc from '../app/components/knowledge/Toc.vue'
import {
  authorOf,
  facetsOf,
  headingSlug,
  isNavKey,
  knowledgeHref,
  matchesFilters,
  needsReview,
  neighbours,
  plainExcerpt,
  relatedEntries,
  sortEntries,
  sourceHref,
} from '../app/utils/knowledgeView'
import { renderMarkdownDoc } from '../app/utils/markdown'
import { render } from './support/render'

let n = 0
function entry(over: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  n += 1
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  return {
    id,
    lineageId: id,
    version: 1,
    scope: 'project',
    projectId: 'p1',
    workItemId: null,
    type: 'fact',
    title: `Entry ${n}`,
    body: '',
    status: 'confirmed',
    sourceKind: 'person',
    sourceRef: null,
    noAi: false,
    attachmentId: null,
    createdById: null,
    createdByName: 'สมชาย',
    supersededAt: null,
    createdAt: `2026-12-0${(n % 9) + 1}T00:00:00Z`,
    checkedAt: null,
    sources: [],
    supersedesId: null,
    due: null,
    ...over,
  }
}

const repo = (over: Partial<Repo> = {}): Repo => ({
  id: 'r1',
  projectId: 'p1',
  externalId: 1,
  gitlabProjectId: 1,
  pathWithNamespace: 'his/app',
  webUrl: 'https://gitlab.example/his/app',
  defaultBranch: 'main',
  connection: { id: 'c1', slug: 'gl', name: 'GitLab', type: 'gitlab' },
  createdAt: '2026-12-01T00:00:00Z',
  ...over,
})

describe('plainExcerpt', () => {
  it('turns Markdown into plain text: no table pipes, separator rows, headings, emphasis or link targets', () => {
    const md = ['# หัวข้อ', '', '| ชื่อ | ค่า |', '| --- | :---: |', '| port | 5432 |', '', '- [x] **ทำแล้ว** ดู [คู่มือ](https://x.y/z)', '```sh', 'pnpm i', '```'].join('\n')
    const out = plainExcerpt(md)
    expect(out).toBe('หัวข้อ ชื่อ · ค่า port · 5432 ทำแล้ว ดู คู่มือ pnpm i')
    expect(out).not.toMatch(/\||---|\*\*|#|\]\(/)
  })
  it('cuts long text on a word with an ellipsis', () => {
    const out = plainExcerpt('word '.repeat(100), 40)
    expect(out.length).toBeLessThanOrEqual(41)
    expect(out.endsWith('word…')).toBe(true)
  })
})

describe('renderMarkdownDoc', () => {
  it('renders GitHub-flavoured Markdown: headings with anchors, scrolling tables, task lists, code', () => {
    const { html, headings } = renderMarkdownDoc('# ภาพรวม\n\n## Setup\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done\n- [ ] todo\n\n```js\nx()\n```')
    expect(headings).toEqual([
      { level: 1, text: 'ภาพรวม', id: 'kb-ภาพรวม' },
      { level: 2, text: 'Setup', id: 'kb-setup' },
    ])
    expect(html).toContain('<h1 id="kb-ภาพรวม">')
    expect(html).toContain('<div class="md-table" tabindex="0"><table>')
    expect(html).toContain('<input class="md-task" type="checkbox" disabled checked')
    expect(html).toContain('<input class="md-task" type="checkbox" disabled aria-hidden')
    expect(html).toContain('<pre><code class="language-js">')
  })
  it('stays safe: raw HTML is escaped, no images, no javascript: links', () => {
    const { html } = renderMarkdownDoc('<img src=x onerror=alert(1)>\n\n![a](https://t.example/p.gif)\n\n[x](javascript:alert(1))\n\n- [ ] <b>x</b>')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<b>')
    expect(html).not.toContain('href="javascript:')
  })
  it('numbers repeated heading anchors', () => {
    const taken = new Set<string>()
    expect([headingSlug('A b', taken), headingSlug('A b', taken), headingSlug('!!!', taken)]).toEqual(['kb-a-b', 'kb-a-b-2', 'kb-section'])
  })
})

describe('filters, facets and sorting', () => {
  const draft = entry({ status: 'draft', sourceKind: 'ai', type: 'decision', title: 'ข' })
  const stale = entry({ due: 'review_period', title: 'ก', sources: [{ repo: 'His/App', path: 'README.md' }] })
  const plain = entry({ type: 'document', title: 'ค', sources: [{ repo: 'his/app', path: 'docs/a.md' }, { repo: 'his/api', path: 'x' }] })
  const list = [draft, stale, plain]

  it('filters by type, status (stale is confirmed and due), repository and author', () => {
    expect(list.filter(e => matchesFilters(e, { status: 'stale' }))).toEqual([stale])
    expect(list.filter(e => matchesFilters(e, { status: 'draft' }))).toEqual([draft])
    expect(list.filter(e => matchesFilters(e, { repo: 'his/app' }))).toEqual([stale, plain])
    expect(list.filter(e => matchesFilters(e, { author: 'ai' }))).toEqual([draft])
    expect(list.filter(e => matchesFilters(e, { type: 'document' }))).toEqual([plain])
    expect(authorOf(entry({ sourceKind: 'task' }))).toBe('ai')
  })
  it('counts types, review, repositories (most cited first) and authors', () => {
    const f = facetsOf(list)
    expect(f.total).toBe(3)
    expect(f.types).toMatchObject({ fact: 1, decision: 1, document: 1, progress: 0 })
    expect(f.review).toBe(2)
    expect(f.repos).toEqual([{ repo: 'his/app', count: 2 }, { repo: 'his/api', count: 1 }])
    expect(f.authors).toEqual({ ai: 1, person: 2 })
  })
  it('sorts by title (Thai order), by needing review first, or newest first', () => {
    expect(sortEntries(list, 'title').map(e => e.title)).toEqual(['ก', 'ข', 'ค'])
    expect(sortEntries(list, 'review').slice(0, 2).every(needsReview)).toBe(true)
    expect(sortEntries(list, 'recent')[0]!.createdAt >= sortEntries(list, 'recent')[2]!.createdAt).toBe(true)
  })
})

describe('sources and related entries', () => {
  it('links a cited file to GitLab or GitHub at its commit, a web page as is, another entry to its reader page', () => {
    expect(sourceHref({ repo: 'his/app', path: './src/a b.ts', commit: 'abc' }, [repo()], 'p1')).toBe('https://gitlab.example/his/app/-/blob/abc/src/a%20b.ts')
    expect(sourceHref({ repo: 'HIS/app', path: 'x.md' }, [repo({ connection: { id: 'c', slug: 'gh', name: 'GitHub', type: 'github' } })], 'p1')).toBe('https://gitlab.example/his/app/blob/main/x.md')
    expect(sourceHref({ repo: 'other/app', path: 'x.md' }, [repo()], 'p1')).toBeNull()
    expect(sourceHref({ url: 'https://docs.example/a' }, [], 'p1')).toBe('https://docs.example/a')
    expect(sourceHref({ knowledgeId: 'k1' }, [], 'p1')).toBe('/projects/p1/knowledge/k1')
    expect(knowledgeHref('p1', 'k1')).toBe('/projects/p1/knowledge/k1')
  })
  it('ranks entries citing the same files, then the same repositories, then title words; never itself', () => {
    const me = entry({ title: 'Database backup schedule', sources: [{ repo: 'his/app', path: 'ops/backup.sh' }] })
    const sameFile = entry({ title: 'Other', sources: [{ repo: 'his/app', path: 'ops/backup.sh' }] })
    const sameRepo = entry({ title: 'Other 2', sources: [{ repo: 'his/app', path: 'README.md' }] })
    const sameWords = entry({ title: 'Backup restore steps' })
    const unrelated = entry({ title: 'Lunch menu' })
    const older = entry({ lineageId: me.lineageId, title: me.title, sources: me.sources })
    expect(relatedEntries(me, [unrelated, sameWords, sameRepo, sameFile, older, me]).map(e => e.id)).toEqual([sameFile.id, sameRepo.id, sameWords.id])
  })
})

describe('keyboard and neighbours', () => {
  const key = (k: string, over: Partial<KeyboardEvent> = {}, target: Partial<HTMLElement> | null = null) =>
    ({ key: k, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, defaultPrevented: false, target, ...over }) as unknown as KeyboardEvent
  it('← / → move unless typing or a modifier is held', () => {
    expect(isNavKey(key('ArrowLeft'))).toBe('prev')
    expect(isNavKey(key('ArrowRight'))).toBe('next')
    expect(isNavKey(key('ArrowRight', { metaKey: true }))).toBeNull()
    expect(isNavKey(key('ArrowRight', {}, { tagName: 'TEXTAREA', isContentEditable: false, closest: () => null } as never))).toBeNull()
    expect(isNavKey(key('Enter'))).toBeNull()
  })
  it('finds the previous and next entry in the shown order', () => {
    const l = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    expect(neighbours(l, 'a')).toEqual({ prev: null, next: { id: 'b' } })
    expect(neighbours(l, 'c')).toEqual({ prev: { id: 'b' }, next: null })
    expect(neighbours(l, 'x')).toEqual({ prev: null, next: null })
  })
})

describe('knowledge components', () => {
  it('a card shows a plain-text excerpt, never the Markdown source, and links to the reader page', async () => {
    const e = entry({ title: 'พอร์ตฐานข้อมูล', body: '| ชื่อ | ค่า |\n| --- | --- |\n| port | **5432** |', status: 'draft', sourceKind: 'ai', due: null })
    const html = await render(KnowledgeCard, { entry: e, href: '/projects/p1/knowledge/x', showType: true })
    expect(html).toContain('href="/projects/p1/knowledge/x"')
    expect(html).toContain('ชื่อ · ค่า port · 5432')
    expect(html).not.toContain('| ---')
    expect(html).not.toContain('**')
    expect(html).toContain('knowledge.types.fact')
    expect(html).toContain('data-status="draft"')
  })
  it('the article renders the HTML it is given; the table of contents lists headings and marks the active one', async () => {
    const doc = renderMarkdownDoc('# A\n\n## B\n\ntext')
    expect(await render(KnowledgeArticle, { html: doc.html })).toContain('<h2 id="kb-b">B</h2>')
    const toc = await render(KnowledgeToc, { headings: doc.headings, active: 'kb-b' })
    expect(toc).toContain('href="#kb-a"')
    expect(toc).toContain('aria-current="location"')
  })
  it('the reader opens on the rendered text and only edits on แก้ไข or for a new entry', () => {
    const src = readFileSync(new URL('../app/components/knowledge/Reader.vue', import.meta.url), 'utf8')
    // `editing` starts false and becomes true only in startEdit() or for a new entry (no id).
    expect(src).toContain('const editing = ref(false)')
    expect([...src.matchAll(/editing\.value = true/g)].length).toBe(2)
    expect(src).toMatch(/function startEdit\(\)[\s\S]*?editing\.value = true/)
    expect(src).toMatch(/\} else \{\s*draft\.value = \{[^}]*\}\s*editing\.value = true/)
    expect(src).toContain('data-testid="entry-ask-ai"')
    expect(src).toContain('data-testid="entry-copy-link"')
  })
  it('the list opens the wide side panel; the reader has its own page', () => {
    const tab = readFileSync(new URL('../app/components/project/KnowledgeTab.vue', import.meta.url), 'utf8')
    expect(tab).toContain('<KnowledgePanel')
    expect(tab).not.toContain('KnowledgeEntryDialog')
    const page = readFileSync(new URL('../app/pages/projects/[id]/knowledge/[entryId].vue', import.meta.url), 'utf8')
    expect(page).toContain('<KnowledgeReader')
    const panel = readFileSync(new URL('../app/components/knowledge/Panel.vue', import.meta.url), 'utf8')
    expect(panel).toContain("e.key === 'Escape'")
    expect(panel).toContain('isNavKey(e)')
  })
})

describe('summaries of files (1.122.0)', () => {
  it('the card says the AI wrote it from files, not from work', async () => {
    const e = entry({ status: 'draft', sourceKind: 'ai', sourceRef: 'screen:f1', sources: [{ workItemId: '00000000-0000-4000-8000-000000000001' }] as never })
    const html = await render(KnowledgeCard, { entry: e, href: '/x' })
    expect(html).toContain('data-testid="files-chip"')
    expect(html).not.toContain('captured-chip')
  })
  it('the reader lists the original files to download', () => {
    const src = readFileSync(new URL('../app/components/knowledge/Reader.vue', import.meta.url), 'utf8')
    expect(src).toContain('`/knowledge/${e.id}/files`')
    expect(src).toContain('data-testid="entry-file"')
  })
})

describe('knowledge capture (1.48)', () => {
  it('a captured entry cites its work item or task, linked inside the portal', () => {
    expect(sourceHref({ workItemId: 'w1' } as never, [], 'p1')).toBe('/work-items/w1')
    expect(sourceHref({ workItemId: 'w1', taskId: 't1' } as never, [], 'p1')).toBe('/todo/t1')
  })
  it('the knowledge card marks an AI draft captured during work', async () => {
    const e = entry({ status: 'draft', sourceKind: 'ai', sources: [{ workItemId: '00000000-0000-4000-8000-000000000001' }] as never })
    expect(await render(KnowledgeCard, { entry: e, href: '/x' })).toContain('data-testid="captured-chip"')
    expect(await render(KnowledgeCard, { entry: entry({ status: 'draft', sourceKind: 'ai' }), href: '/x' })).not.toContain('captured-chip')
  })
  it('the capture panel, the work item and task pages and every kind, state and reason have words in both languages', () => {
    const en = JSON.parse(readFileSync(new URL('../i18n/locales/en.json', import.meta.url), 'utf8'))
    const th = JSON.parse(readFileSync(new URL('../i18n/locales/th.json', import.meta.url), 'utf8'))
    for (const loc of [en, th]) {
      for (const k of ['requirements', 'design', 'code', 'tests', 'decision']) expect(loc.capture.kind[k]).toBeTruthy()
      for (const k of ['queued', 'drafted', 'confirmed', 'auto_confirmed', 'dropped', 'skipped']) expect(loc.capture.state[k]).toBeTruthy()
      for (const k of ['no_ai', 'sensitive', 'no_material', 'ai_unavailable', 'budget', 'nothing_new', 'replaced']) expect(loc.capture.reason[k]).toBeTruthy()
    }
    expect(th.capture.title).toBe('ความรู้ที่จะบันทึก')
    const page = readFileSync(new URL('../app/pages/work-items/[id].vue', import.meta.url), 'utf8')
    const task = readFileSync(new URL('../app/pages/todo/[id].vue', import.meta.url), 'utf8')
    expect(page).toContain('<KnowledgeCapturePanel')
    expect(task).toContain(':task-id="task.id"')
  })
})
