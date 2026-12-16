// @vitest-environment happy-dom
import { flowMermaid, useCaseMermaid } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { v7 } from '../app/mockups/workspace/sample'
import { cleanDiagramSvg, mermaidCodeSafe } from '../app/utils/diagramSafety'

// Security review of #176, B1: a workspace diagram never fetches anything when it is drawn.

describe('diagram safety', () => {
  it('draws the code Yoda makes, and refuses shape data, directives and links', () => {
    for (const f of v7.flows) expect(mermaidCodeSafe(flowMermaid(v7, f.id))).toBe(true)
    expect(mermaidCodeSafe(useCaseMermaid(v7, undefined, 'OPD "https://x.example" Digital'))).toBe(true)
    expect(mermaidCodeSafe('flowchart TD\n  A["ok"]\n  B@{ img: "https://evil.example/p.png", label: "x" }')).toBe(false)
    expect(mermaidCodeSafe('flowchart TD\n  A@{ shape: rect }')).toBe(false)
    expect(mermaidCodeSafe('%%{init: {"securityLevel": "loose"}}%%\nflowchart TD\n  A')).toBe(false)
    expect(mermaidCodeSafe('flowchart TD\n  A["x"]\n  click A href "https://evil.example"')).toBe(false)
    expect(mermaidCodeSafe('flowchart TD\n  classDef x fill:url(https://evil.example/a)')).toBe(false)
    // A URL inside a quoted label is text.
    expect(mermaidCodeSafe('flowchart TD\n  A["see https://example.org"]')).toBe(true)
  })

  it('cleans anything that could fetch out of the SVG and keeps the drawing', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" id="m1" viewBox="0 0 10 10">
<style>#m1 .node rect{fill:#E8F0FB;} @import url(https://evil.example/a.css); .x{background:url(https://evil.example/b.png)}</style>
<defs><marker id="arrow"><path d="M0,0 L1,1"/></marker></defs>
<g class="node"><rect width="5" height="5" style="background-image:url(https://evil.example/c.png)"/><text>Patient</text></g>
<path d="M0,0 L5,5" marker-end="url(#arrow)"/>
<image href="https://evil.example/d.png" width="5" height="5"/>
<image xlink:href="https://evil.example/e.png"/>
<foreignObject><img xmlns="http://www.w3.org/1999/xhtml" src="https://evil.example/f.png"/></foreignObject>
<a href="https://evil.example/g"><text>link</text></a>
<use href="https://evil.example/h.svg#x"/>
<filter id="f"><feImage href="https://evil.example/i.png"/></filter>
<script>fetch('https://evil.example/j')</script>
</svg>`
    const out = cleanDiagramSvg(svg)
    expect(out).not.toContain('evil.example')
    expect(out).not.toMatch(/<(image|foreignObject|script|use|a|feImage)\b/i)
    expect(out).toMatch(/<text[^>]*>Patient<\/text>/)
    expect(out).toContain('marker-end="url(#arrow)"')
    expect(out).toMatch(/<rect width="5" height="5"\s*\/?>/)
  })
  it('sees through CSS escapes (security re-review L-3)', () => {
    const svg = String.raw`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">
<style>.a{background:\75 rl(http://127.0.0.1:9/a.png)} @\69mport "http://127.0.0.1:9/b.css"; @font-face{src:url(http://127.0.0.1:9/f.woff)}</style>
<rect width="5" height="5" style="background:u\72l(http://127.0.0.1:9/c)"/>
<rect width="6" height="6" style="fill:image-set('http://127.0.0.1:9/d.png' 1x)"/>
<text>Patient</text>
</svg>`
    const out = cleanDiagramSvg(svg)
    expect(out).not.toContain('127.0.0.1')
    expect(out).not.toContain('\\')
    expect(out).toMatch(/<text[^>]*>Patient<\/text>/)
  })
})
