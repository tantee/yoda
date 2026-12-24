import { posix } from 'node:path'
import { strFromU8, unzipSync } from 'fflate'
import { expect } from 'vitest'

/**
 * The Office Open XML rules our builder library has broken before, checked without Microsoft's validator (which needs
 * .NET; docs/design/presentation-export.md says how to run it): PowerPoint asks to repair a file that breaks one.
 */
export function expectOfficeFile(file: Buffer): void {
  const parts = unzipSync(new Uint8Array(file))
  const text = (name: string) => strFromU8(parts[name]!)
  const names = Object.keys(parts)

  for (const name of names.filter((n) => /^ppt\/(?:slides|notesSlides)\/[^/]+\.xml$/.test(n))) {
    for (const p of text(name).match(/<a:p>[\s\S]*?<\/a:p>/g) ?? []) {
      // CT_TextParagraph: settings at most once and first, then runs, breaks and fields, then the end settings.
      const inner = p.slice('<a:p>'.length, -'</a:p>'.length)
      expect(inner, `${name}: ${p.slice(0, 300)}`).toMatch(/^(?:<a:pPr\b[^>]*\/>|<a:pPr\b(?:(?!<a:pPr\b)[\s\S])*?<\/a:pPr>)?(?:<a:(r|br|fld)\b(?:(?!<a:pPr\b)[\s\S])*?(?:<\/a:\1>|\/>))*(?:<a:endParaRPr\b[\s\S]*)?$/)
    }
  }

  const order = ['sldMasterIdLst', 'notesMasterIdLst', 'handoutMasterIdLst', 'sldIdLst', 'sldSz', 'notesSz', 'defaultTextStyle']
  const at = order.map((tag) => text('ppt/presentation.xml').indexOf(`<p:${tag}`)).filter((i) => i >= 0)
  expect(at).toEqual([...at].sort((a, b) => a - b))

  const typed = [...text('[Content_Types].xml').matchAll(/<Override PartName="\/([^"]+)"/g)].map((m) => m[1]!)
  expect(typed.filter((n) => !parts[n])).toEqual([])
  for (const rels of names.filter((n) => n.endsWith('.rels'))) {
    const from = posix.dirname(posix.dirname(rels))
    const targets = [...text(rels).matchAll(/<Relationship\b[^>]*>/g)].filter((m) => !m[0].includes('TargetMode="External"')).map((m) => /\bTarget="([^"]+)"/.exec(m[0])![1]!)
    expect(targets.map((t) => (t.startsWith('/') ? t.slice(1) : posix.join(from, t))).filter((t) => !parts[t]), rels).toEqual([])
  }
}
