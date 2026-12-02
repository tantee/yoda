import { EMBEDDED_FONTS } from './fonts.js'

/**
 * Yoda's artifact templates (docs/design/agent-tasks-proposal.md §9): the style guide and starting files an agent
 * builds meeting notes, decks, reports and diagrams from, served by core's `get_artifact_template` and versioned with
 * releases. Colours are the portal theme's; the font is IBM Plex Sans Thai (embedded in HTML, named with a Tahoma
 * fallback elsewhere); Thai first.
 */

export const ARTIFACT_COLORS = {
  blue: '#1F5FBF',
  darkBlue: '#0B2545',
  background: '#F4F6F9',
  text: '#1A2433',
  softBlue: '#E8F0FB',
} as const

export const ARTIFACT_FONT_STACK = "'IBM Plex Sans Thai', Tahoma, 'Noto Sans Thai', sans-serif"

/** Formats with a template (the same list as `ArtifactFormat` in @yoda/shared). */
export type TemplateFormat = 'md' | 'html' | 'svg' | 'mermaid' | 'csv' | 'pdf' | 'docx' | 'pptx' | 'xlsx'

export type ArtifactTemplate = {
  format: TemplateFormat
  kind: string | null
  /** How to build a file of this format the Yoda way (markdown, for the agent). */
  guide: string
  /** Starting files: copy, fill and hand back. */
  files: { name: string; content: string }[]
}

/** The placeholder an HTML artifact keeps in its `<style>`; core puts the embedded fonts there when the file is attached. */
export const FONT_PLACEHOLDER = '/*yoda:fonts*/'

const STYLE_GUIDE = `# Yoda style for files

- Colours: blue ${ARTIFACT_COLORS.blue} (headings, accents), dark blue ${ARTIFACT_COLORS.darkBlue} (title backgrounds, strong text), gray background ${ARTIFACT_COLORS.background}, text ${ARTIFACT_COLORS.text}, soft blue ${ARTIFACT_COLORS.softBlue} for callouts. No other accent colours; red only for a real risk.
- Font: IBM Plex Sans Thai (embedded in HTML by Yoda; in docx / pptx / xlsx name "IBM Plex Sans Thai" with Tahoma as the fallback).
- Thai first: Thai titles and body; English terms in parentheses where the team uses them (เช่น การยืนยันตัวตน (authentication)).
- Dates in Thai documents in the Thai style with the Buddhist year: 2 ธ.ค. 2569; times as 14:30 น.
- Plain words, short sentences, no filler. Numbers with their unit and source.
- Never put patient data, HNs, ID-card numbers, passwords or tokens in a file.
- A logo only if the brief gives one; the organisation name as the project context gives it.`

const AGENDA_MD = `# วาระการประชุม: {ชื่อการประชุม}

**วันที่:** {2 ธ.ค. 2569} เวลา {14:00–15:00 น.} · **สถานที่ / ลิงก์:** {…}
**ผู้เข้าร่วม:** {…} · **เวลารวม:** {60 นาที}

## 1. {หัวข้อ} ({10 นาที})

- **ความเป็นมา:** {หนึ่งบรรทัด}
- **ทางเลือก:** {ก. … / ข. …}
- **สิ่งที่ต้องตัดสินใจ:** {…}
- **ผู้นำเสนอ:** {…}

## 2. {หัวข้อ} ({… นาที})

…

## เรื่องอื่น ๆ
`

const MINUTES_MD = `# บันทึกการประชุม: {ชื่อการประชุม}

**วันที่:** {2 ธ.ค. 2569} เวลา {14:00–15:00 น.}
**ผู้เข้าร่วม:** {…} · **ผู้บันทึก:** {…}

## 1. {หัวข้อ}

**สรุปการหารือ:** {…}

**มติ:** {มติที่บันทึกแล้ว หรือ "ยังไม่มีมติ (เสนอ: …)"}

**สิ่งที่ต้องทำต่อ:**

| งาน | ผู้รับผิดชอบ | กำหนด |
|---|---|---|
| {…} | {…} | {…} |

## สิ่งที่ต้องทำต่อทั้งหมด

| งาน | ผู้รับผิดชอบ | กำหนด |
|---|---|---|
`

const REPORT_MD = `# {ชื่อรายงาน}

**วันที่:** {2 ธ.ค. 2569} · **โครงการ:** {…} · **ผู้จัดทำ:** {…}

## สรุป

{3–5 บรรทัด: สิ่งที่สำคัญที่สุดก่อน}

## {หัวข้อ}

{…}

> {ข้อสังเกตหรือความเสี่ยงที่ต้องรู้}

## สิ่งที่ต้องทำต่อ

- {…}

## แหล่งข้อมูล

- {repo/path:line, ความรู้, หรือ URL}
`

/**
 * A self-contained HTML deck: one section per slide, 16:9, scroll-snap, print one slide per page. No scripts, no
 * external requests: the portal previews it in a sandboxed frame. Layouts: title, agenda, section, two-columns,
 * chart (an inline SVG), decision, summary.
 */
const DECK_HTML = `<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{ชื่อการนำเสนอ}</title>
<style>
${FONT_PLACEHOLDER}
:root { --blue: ${ARTIFACT_COLORS.blue}; --dark: ${ARTIFACT_COLORS.darkBlue}; --bg: ${ARTIFACT_COLORS.background}; --text: ${ARTIFACT_COLORS.text}; --soft: ${ARTIFACT_COLORS.softBlue}; }
* { box-sizing: border-box; }
html { scroll-snap-type: y mandatory; }
body { margin: 0; background: var(--bg); color: var(--text); font-family: ${ARTIFACT_FONT_STACK}; }
.slide { scroll-snap-align: start; width: min(100vw, 177.78vh); aspect-ratio: 16 / 9; margin: 0 auto 2vh; background: #fff; padding: 6% 7%; display: flex; flex-direction: column; overflow: hidden; font-size: clamp(12px, 1.6vw, 28px); line-height: 1.5; }
.slide h1 { font-size: 2.4em; margin: 0 0 .4em; color: var(--dark); font-weight: 600; }
.slide h2 { font-size: 1.6em; margin: 0 0 .6em; color: var(--blue); font-weight: 600; }
.slide p, .slide li { margin: .3em 0; }
.slide footer { margin-top: auto; font-size: .6em; color: #5b6573; display: flex; justify-content: space-between; }
.title { background: var(--dark); color: #fff; justify-content: center; }
.title h1 { color: #fff; }
.title .sub { color: var(--soft); font-size: 1.1em; }
.section { background: var(--blue); color: #fff; justify-content: center; }
.section h2 { color: #fff; font-size: 2em; }
.cols { display: grid; grid-template-columns: 1fr 1fr; gap: 5%; }
.callout { background: var(--soft); border-left: .3em solid var(--blue); padding: .6em 1em; border-radius: .3em; }
.decision { border: .15em solid var(--blue); border-radius: .4em; padding: .8em 1.2em; }
.decision .ask { font-weight: 600; color: var(--dark); }
table { border-collapse: collapse; width: 100%; font-size: .8em; }
th { background: var(--soft); text-align: left; }
th, td { padding: .35em .6em; border-bottom: 1px solid #d5dbe4; }
@media print { html { scroll-snap-type: none; } body { background: #fff; } .slide { width: 100%; margin: 0; page-break-after: always; } @page { size: 16in 9in; margin: 0; } }
</style>
</head>
<body>

<section class="slide title">
  <h1>{ชื่อการนำเสนอ}</h1>
  <p class="sub">{หัวข้อย่อย} · {2 ธ.ค. 2569}</p>
</section>

<section class="slide">
  <h2>วาระ</h2>
  <ol><li>{…}</li><li>{…}</li><li>{…}</li></ol>
  <footer><span>{โครงการ}</span><span>2</span></footer>
</section>

<section class="slide section"><h2>{ส่วนที่ 1}</h2></section>

<section class="slide">
  <h2>{หัวข้อ}</h2>
  <div class="cols">
    <div><ul><li>{ประเด็น}</li><li>{ประเด็น}</li></ul></div>
    <div class="callout">{ตัวเลขหรือข้อสังเกตสำคัญ พร้อมแหล่งที่มา}</div>
  </div>
  <footer><span>{โครงการ}</span><span>4</span></footer>
</section>

<section class="slide">
  <h2>{แผนภาพ / กราฟ}</h2>
  <!-- An inline <svg> chart or diagram in the theme colours (no images from the web). -->
  <footer><span>{โครงการ}</span><span>5</span></footer>
</section>

<section class="slide">
  <h2>สิ่งที่ต้องตัดสินใจ</h2>
  <div class="decision">
    <p class="ask">{คำถามที่ต้องตัดสินใจ}</p>
    <p>ก. {…} · ข. {…}</p>
    <p>ข้อเสนอ: {…}</p>
  </div>
  <footer><span>{โครงการ}</span><span>6</span></footer>
</section>

<section class="slide">
  <h2>สรุป</h2>
  <ul><li>{…}</li><li>{…}</li></ul>
  <footer><span>{โครงการ}</span><span>7</span></footer>
</section>

</body>
</html>
`

/** A single-page HTML document (report, agenda, minutes) in the same style. */
const DOC_HTML = `<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{ชื่อเอกสาร}</title>
<style>
${FONT_PLACEHOLDER}
body { margin: 0; background: ${ARTIFACT_COLORS.background}; color: ${ARTIFACT_COLORS.text}; font-family: ${ARTIFACT_FONT_STACK}; line-height: 1.6; }
main { max-width: 820px; margin: 0 auto; background: #fff; padding: 48px 56px; }
h1 { color: ${ARTIFACT_COLORS.darkBlue}; font-weight: 600; } h2 { color: ${ARTIFACT_COLORS.blue}; font-weight: 600; }
blockquote { background: ${ARTIFACT_COLORS.softBlue}; border-left: 4px solid ${ARTIFACT_COLORS.blue}; margin: 1em 0; padding: .6em 1em; }
table { border-collapse: collapse; width: 100%; } th { background: ${ARTIFACT_COLORS.softBlue}; text-align: left; } th, td { padding: 6px 10px; border-bottom: 1px solid #d5dbe4; }
@media print { body { background: #fff; } main { padding: 0; } }
</style>
</head>
<body>
<main>
<h1>{ชื่อเอกสาร}</h1>
<p>{2 ธ.ค. 2569}</p>
</main>
</body>
</html>
`

const MERMAID = `%% Yoda diagram: keep labels short, Thai first.
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "${ARTIFACT_COLORS.softBlue}", "primaryBorderColor": "${ARTIFACT_COLORS.blue}", "primaryTextColor": "${ARTIFACT_COLORS.text}", "lineColor": "${ARTIFACT_COLORS.darkBlue}", "fontFamily": "IBM Plex Sans Thai, Tahoma, sans-serif"}}}%%
flowchart LR
  A[ผู้ใช้] --> B[ระบบ]
`

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540" font-family="IBM Plex Sans Thai, Tahoma, sans-serif">
  <rect width="960" height="540" fill="${ARTIFACT_COLORS.background}"/>
  <rect x="80" y="220" width="200" height="80" rx="8" fill="${ARTIFACT_COLORS.softBlue}" stroke="${ARTIFACT_COLORS.blue}" stroke-width="2"/>
  <text x="180" y="266" text-anchor="middle" font-size="20" fill="${ARTIFACT_COLORS.text}">{กล่อง}</text>
</svg>
`

const KINDS: Record<string, string> = {
  agenda: AGENDA_MD,
  minutes: MINUTES_MD,
  report: REPORT_MD,
}

/** Starting files and the guide for a format and (optionally) a kind: `agenda`, `minutes`, `report`, `deck`. */
export function artifactTemplate(format: TemplateFormat, kind?: string | null): ArtifactTemplate {
  const k = kind?.trim().toLowerCase() || null
  const md = (k && KINDS[k]) || REPORT_MD
  const fromMd = `Write it in Markdown first (the ${k ?? 'report'} template below), then convert`
  const office = (what: string) =>
    [
      STYLE_GUIDE,
      '',
      `## ${what}`,
      '',
      `- ${fromMd} with the office tools on this machine (for example \`pandoc\` with a reference document, \`soffice --headless --convert-to\`, or python-docx / python-pptx / openpyxl), in the out/ folder.`,
      '- Set the document font to "IBM Plex Sans Thai" (Tahoma fallback) and the theme colours above; keep tables plain.',
      '- Also hand back a PDF render of a docx, pptx or xlsx (`previewOf` the original) so people can preview it in Yoda.',
    ].join('\n')
  switch (format) {
    case 'md':
      return { format, kind: k, guide: `${STYLE_GUIDE}\n\n## Markdown\n\n- Fill the template; keep its headings. Tables in GitHub style. No HTML.`, files: [{ name: `${k ?? 'report'}.md`, content: md }] }
    case 'html':
      return {
        format,
        kind: k,
        guide: [
          STYLE_GUIDE,
          '',
          '## HTML',
          '',
          `- Self-contained: inline CSS, no scripts, no external fonts, images or links that load anything; charts and diagrams as inline SVG. Keep the \`${FONT_PLACEHOLDER}\` line in the <style>: Yoda embeds the fonts there.`,
          k === 'deck' || !k
            ? '- A deck: one <section class="slide"> per slide, with the layouts of deck.html (title, agenda, section, cols, chart, decision, summary). Usually 6 to 12 slides.'
            : '- A document: doc.html, with the headings of the Markdown template.',
        ].join('\n'),
        files: k === 'deck' || !k ? [{ name: 'deck.html', content: DECK_HTML }] : [{ name: 'doc.html', content: DOC_HTML }, { name: `${k}.md`, content: md }],
      }
    case 'svg':
      return { format, kind: k, guide: `${STYLE_GUIDE}\n\n## SVG\n\n- A plain SVG (no scripts, no external references), viewBox 960×540 or as needed, the theme colours, text as <text> in the Yoda font.`, files: [{ name: 'diagram.svg', content: SVG }] }
    case 'mermaid':
      return { format, kind: k, guide: `${STYLE_GUIDE}\n\n## Mermaid\n\n- Mermaid source with the init line of the template (theme colours). Hand back an SVG render too when you can make one (\`mmdc\`).`, files: [{ name: 'diagram.mmd', content: MERMAID }] }
    case 'csv':
      return { format, kind: k, guide: `${STYLE_GUIDE}\n\n## CSV\n\n- UTF-8 with a BOM (so Excel shows Thai), comma separated, one header row in Thai with English in parentheses, ISO dates (2026-12-02) in data columns.`, files: [] }
    case 'pdf':
      return { format, kind: k, guide: office('PDF'), files: [{ name: `${k ?? 'report'}.md`, content: md }, { name: 'doc.html', content: DOC_HTML }] }
    case 'docx':
      return { format, kind: k, guide: office('Word (docx)'), files: [{ name: `${k ?? 'report'}.md`, content: md }] }
    case 'pptx':
      return { format, kind: 'deck', guide: office('PowerPoint (pptx)') + '\n- Slides 16:9 with the deck layouts of deck.html (build the HTML deck first, then the pptx from the same content).', files: [{ name: 'deck.html', content: DECK_HTML }] }
    case 'xlsx':
      return { format, kind: k, guide: office('Excel (xlsx)') + '\n- One sheet per table, a header row in the soft blue, frozen; numbers as numbers, not text.', files: [] }
  }
}

/** The `@font-face` rules of the embedded fonts (base64 woff2). */
export function embeddedFontCss(): string {
  return EMBEDDED_FONTS.map(
    (f) =>
      `@font-face{font-family:'${f.family}';font-style:normal;font-weight:${f.weight};font-display:swap;src:url(data:font/woff2;base64,${f.woff2Base64}) format('woff2');unicode-range:${f.unicodeRange};}`,
  ).join('\n')
}

/**
 * Embeds the Yoda fonts in an HTML artifact: at the placeholder when it has one, else at the start of its first
 * `<style>` (or a new one in `<head>`). A file that already embeds them is returned as is.
 */
export function inlineArtifactFonts(html: string): string {
  if (html.includes("font-family:'IBM Plex Sans Thai';font-style:normal")) return html
  const css = embeddedFontCss()
  if (html.includes(FONT_PLACEHOLDER)) return html.replace(FONT_PLACEHOLDER, () => css)
  if (/<style[^>]*>/i.test(html)) return html.replace(/<style[^>]*>/i, (m) => `${m}\n${css}\n`)
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}\n<style>\n${css}\n</style>\n`)
  return `<style>\n${css}\n</style>\n${html}`
}
