import type { Me } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { notFound } from '../auth/plugin.js'
import type { AiGateway } from '../ai/gateway.js'
import type { Db } from '../db/client.js'
import { projects, releases } from '../db/schema.js'
import { sensitiveDefectIds } from '../defects/ai-view.js'
import { canSeeProject } from '../work/queries.js'
import { changeKind, type ItemFacts, itemFacts, itemStatus } from './view.js'

/**
 * D7: the changelog Yoda drafts for a release, in Thai and English, for a person to edit before the tag. Items are
 * grouped (breaking, features, fixes, other); a held item is left out; a sensitive defect gets a neutral line, never
 * its title. With AI allowed for the project the AI polishes the wording of that list (it sees only the titles the
 * list shows); without AI, or when it fails, the list itself is the draft.
 *
 * Security review of #113: an item of a patient-data or access workflow gets a neutral line too, before the AI sees the
 * list and in the host release notes (the tag refuses notes that still carry such a title), and a no-AI project never
 * reaches the AI.
 */

export type ChangelogLine = { kind: 'breaking' | 'feature' | 'fix' | 'other'; title: string; stream: string | null; flag: string | null }

const HEAD = {
  th: { breaking: '### เปลี่ยนแปลงที่ไม่เข้ากับรุ่นเดิม', feature: '### ความสามารถใหม่', fix: '### แก้ไข', other: '### อื่น ๆ', flag: 'เปิดด้วย flag', sensitive: 'แก้ไขข้อบกพร่อง (รายละเอียดจำกัดการเปิดเผย)', restricted: 'การเปลี่ยนแปลงที่เกี่ยวกับข้อมูลหรือสิทธิ์ (รายละเอียดจำกัดการเปิดเผย)' },
  en: { breaking: '### Breaking changes', feature: '### Features', fix: '### Fixes', other: '### Other', flag: 'behind flag', sensitive: 'Defect fix (details restricted)', restricted: 'Data or access change (details restricted)' },
} as const

export function deterministicChangelog(version: string, lines: ChangelogLine[], lang: 'th' | 'en'): string {
  const h = HEAD[lang]
  const out: string[] = [`## ${version}`]
  for (const kind of ['breaking', 'feature', 'fix', 'other'] as const) {
    const group = lines.filter((l) => l.kind === kind)
    if (!group.length) continue
    out.push('', h[kind])
    for (const l of group) out.push(`- ${l.title}${l.stream ? ` (${l.stream})` : ''}${l.flag ? ` — ${h.flag} \`${l.flag}\`` : ''}`)
  }
  return out.join('\n')
}

/** Policy tags whose items' titles never leave Yoda in a changelog. */
const RESTRICTED_TAGS = ['patient-data', 'access']

/** The items whose title a changelog never carries: sensitive defects, and items of patient-data or access workflows. */
export async function restrictedItems(db: Db, facts: ItemFacts[]): Promise<{ sensitive: Set<string>; restricted: Set<string> }> {
  const sensitive = await sensitiveDefectIds(db, facts.map((f) => f.item.id))
  const restricted = new Set(facts.filter((f) => !sensitive.has(f.item.id) && f.policyTags.some((t) => RESTRICTED_TAGS.includes(t))).map((f) => f.item.id))
  return { sensitive, restricted }
}

const SYSTEM = `You write release notes for an internal hospital software team. You get a release version and a grouped list
of changes. Rewrite each line as a short, plain sentence a staff user understands, keep every group heading and the
order, keep feature flag names in backticks, add nothing that is not in the list. Answer with exactly two Markdown
documents separated by a line containing only "=====": first Thai, then English.`

export async function draftChangelog(deps: { db: Db; ai: AiGateway }, me: Me, id: string): Promise<{ th: string; en: string; ai: boolean }> {
  const [r] = await deps.db.select().from(releases).where(eq(releases.id, id))
  if (!r || !me.isStaff || !(await canSeeProject(deps.db, me, r.projectId))) throw notFound()
  const facts = (await itemFacts(deps.db, id)).filter((f) => itemStatus(f).status !== 'held')
  const { sensitive, restricted } = await restrictedItems(deps.db, facts)
  const line = (lang: 'th' | 'en') => (f: (typeof facts)[number]): ChangelogLine => {
    const kind = changeKind(f.item.requestType, f.templateKey)
    return {
      kind: f.item.breaking ? 'breaking' : kind,
      title: sensitive.has(f.item.id) ? HEAD[lang].sensitive : restricted.has(f.item.id) ? HEAD[lang].restricted : f.item.title,
      stream: f.streamName,
      flag: f.item.featureFlag,
    }
  }
  const th = deterministicChangelog(r.version, facts.map(line('th')), 'th')
  const en = deterministicChangelog(r.version, facts.map(line('en')), 'en')
  const [p] = await deps.db.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, r.projectId))
  if (!facts.length || p?.noAi || !deps.ai.available('fast')) return { th, en, ai: false }
  try {
    // The gateway refuses a no-AI project itself (AiRefused): the list is the draft then.
    const out = await deps.ai.generateText({
      feature: 'release-changelog',
      job: 'fast',
      projectId: r.projectId,
      system: SYSTEM,
      prompt: `Version: ${r.version}\n\n${en}`,
      maxOutputTokens: 2000,
    })
    const [aiTh, aiEn] = out.text.split(/^=====\s*$/m).map((x) => x.trim())
    if (aiTh && aiEn) return { th: aiTh, en: aiEn, ai: true }
  } catch (err) {
    console.warn(`release-changelog ${id}: AI draft failed, the list is the draft: ${err instanceof Error ? err.name : 'error'}`)
  }
  return { th, en, ai: false }
}
