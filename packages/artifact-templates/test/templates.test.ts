import { describe, expect, it } from 'vitest'
import { artifactTemplate, FONT_PLACEHOLDER, inlineArtifactFonts } from '../src/index.js'

describe('artifact templates', () => {
  it('every format has a guide in the Yoda style', () => {
    for (const f of ['md', 'html', 'svg', 'mermaid', 'csv', 'pdf', 'docx', 'pptx', 'xlsx'] as const) {
      const t = artifactTemplate(f)
      expect(t.guide, f).toContain('#1F5FBF')
      expect(t.guide, f).toContain('IBM Plex Sans Thai')
    }
    expect(artifactTemplate('md', 'minutes').files[0]!.content).toContain('# บันทึกการประชุม')
    expect(artifactTemplate('md', 'agenda').files[0]!.name).toBe('agenda.md')
  })

  it('the HTML deck is self-contained: no scripts, nothing loaded from elsewhere', () => {
    const html = artifactTemplate('html', 'deck').files[0]!.content
    expect(html).toContain(FONT_PLACEHOLDER)
    expect(html).not.toMatch(/<script|<link|src=|@import|url\(http/i)
    expect(html).toContain('class="decision"')
  })

  it('embeds the fonts at the placeholder, in the first style, or in a new one; once', () => {
    const html = artifactTemplate('html', 'deck').files[0]!.content
    const out = inlineArtifactFonts(html)
    expect(out).not.toContain(FONT_PLACEHOLDER)
    expect(out.match(/@font-face/g)).toHaveLength(4)
    expect(inlineArtifactFonts(out)).toBe(out)
    expect(inlineArtifactFonts('<html><head><style>p{}</style></head></html>')).toMatch(/<style>\n@font-face/)
    expect(inlineArtifactFonts('<html><head><title>x</title></head></html>')).toMatch(/<head>\n<style>\n@font-face/)
    expect(inlineArtifactFonts('<p>x</p>').startsWith('<style>')).toBe(true)
  })
})
