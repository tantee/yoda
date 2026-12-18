/**
 * The requirements workspace's diagrams are Mermaid made by code from the model (labels escaped there). Two guards on
 * top, so no diagram can fetch anything when it is drawn (security review of #176, B1):
 * - `mermaidCodeSafe`: the code holds no shape data (`@{ img: … }`), no directive or front matter, no click or link
 *   statement (see its own comment: it fails closed).
 * - `cleanDiagramSvg`: Mermaid's SVG kept to the elements a flowchart draws with, no event handler, no link to
 *   anything but `#…`, and no CSS `url()` or `@import` that reaches outside the SVG.
 */

/**
 * May this Mermaid code be drawn: nothing that loads, links or reconfigures. Fails closed (security review of #189,
 * L1): a directive (`%%{`) or shape data (`@{`) anywhere, labels included (Mermaid finds a directive inside a quoted
 * label too); YAML front matter (a leading `---` block, which can set the config); a `click` / `href` / `callback`
 * statement at the start of a line or after a `;`; a `javascript:` anywhere. A URL scheme is refused outside quoted
 * labels (inside a label it is text, and a link needs one of the statements above). Code Yoda makes never has any of
 * these; a diagram that does is shown as text only.
 */
export function mermaidCodeSafe(code: string): boolean {
  if (/%%\{|@\{|\bjavascript\s*:/i.test(code)) return false
  if (/^\s*---/.test(code)) return false
  // The `;` of an entity code (`#59;`, how a sequence label writes text) ends no statement.
  if (/(?:^|(?<!#[\p{L}\p{N}_]+);)\s*(?:click|href|callback)\b/imu.test(code)) return false
  const bare = code.replace(/"[^"\n]*"/g, '""')
  return !/\b(?:https?|ftp|data|file|vbscript)\s*:/i.test(bare)
}

/** What a Mermaid flowchart draws with (no image, foreignObject, use, a, script, animation or feImage). */
const ELEMENTS = new Set(
  [
    'svg', 'g', 'defs', 'style', 'marker', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'title', 'desc',
    'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'filter', 'feblend', 'fecolormatrix', 'fecomposite', 'feflood', 'fegaussianblur',
    'femerge', 'femergenode', 'feoffset', 'fedropshadow', 'femorphology',
  ],
)
const LINK_ATTRS = new Set(['href', 'xlink:href', 'src'])
/**
 * A CSS `url(…)` that points anywhere but at an element of the same SVG, an `@import`, a font or an image set, a script
 * URL, or any backslash: CSS decodes escapes before it reads a token (`\75 rl(` is `url(`, `@\69mport` is
 * `@import`), and Mermaid's own CSS has none (security re-review of #176, L-3).
 */
const OUTSIDE = /url\(\s*['"]?\s*(?!#)|@import|@font-face|image-set\(|javascript:|expression\(|\\/i

/**
 * Mermaid's SVG made safe to bind with v-html. Parsed as XML (Mermaid serializes it as HTML: `&nbsp;` is the one
 * entity that needs turning into a character reference). Throws when it is not an SVG.
 */
export function cleanDiagramSvg(svg: string): string {
  const doc = new DOMParser().parseFromString(svg.replace(/&nbsp;/g, '&#160;'), 'image/svg+xml')
  const root = doc.documentElement
  if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) throw new Error('not an SVG')
  const walk = (el: Element) => {
    for (const child of [...el.children]) {
      if (!ELEMENTS.has(child.localName.toLowerCase())) child.remove()
      else walk(child)
    }
    for (const a of [...el.attributes]) {
      const name = a.name.toLowerCase()
      const value = a.value.trim()
      if (name.startsWith('on') || (LINK_ATTRS.has(name) && !value.startsWith('#')) || OUTSIDE.test(value)) el.removeAttribute(a.name)
    }
    if (el.localName === 'style' && OUTSIDE.test(el.textContent ?? '')) el.textContent = ''
  }
  walk(root)
  return new XMLSerializer().serializeToString(root)
}

/**
 * Mermaid made before 1.95.1 wrote a quote, `#` and `%` in a label as entity codes (`#quot;`, `#35;`, `#37;`), which
 * Mermaid 12 without HTML labels draws as their literal text (`&quot;`) in a flowchart, ER or state diagram. A document
 * handed in then still holds them, so they are written the way `mermaidLabel` writes them now: curly quotes, and the
 * full-width `＃` / `％` where the plain character could start an entity code or a directive. A sequence diagram decodes
 * its codes itself and is left as it is. Nothing here makes a straight quote, so no label can be closed by it.
 */
export function readableMermaid(code: string): string {
  if (/^\s*sequenceDiagram\b/.test(code)) return code
  return code
    .split('\n')
    .map((line) => {
      let open = true
      return line
        .replace(/#quot;/g, () => ((open = !open) ? '”' : '“'))
        .replace(/#35;(?=[\p{L}\p{N}_]+;)/gu, '＃')
        .replace(/#35;/g, '#')
        .replace(/(?:#37;){2,}/g, (m) => '％'.repeat(m.length / 4))
        .replace(/#37;/g, '%')
    })
    .join('\n')
}
