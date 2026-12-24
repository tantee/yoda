import { MERMAID_LIMITS } from './mermaidQueue'

export type MermaidApi = { initialize: (c: object) => void; render: (id: string, code: string) => Promise<{ svg: string }> }

/** How every diagram is drawn: strict mode, SVG text (no HTML labels, no click handlers), blue and gray. */
export const mermaidConfig = (o: { fontFamily: string; fontSize: number }) => ({
  startOnLoad: false,
  securityLevel: 'strict',
  ...MERMAID_LIMITS,
  // Mermaid 12 reads htmlLabels at the root (the flowchart's own setting is ignored): SVG text, no foreignObject.
  htmlLabels: false,
  theme: 'base',
  fontFamily: o.fontFamily,
  flowchart: { htmlLabels: false, curve: 'basis' },
  // Blue / gray tokens only (1.94.1): the base theme derives the secondary and tertiary colours (edge labels,
  // ER relation labels) by turning the hue, which gave pale green; they are named here instead, dark text on each.
  themeVariables: {
    primaryColor: '#E8F0FB',
    primaryBorderColor: '#1F5FBF',
    primaryTextColor: '#1A2433',
    secondaryColor: '#EEF1F5',
    secondaryBorderColor: '#5B6B82',
    secondaryTextColor: '#1A2433',
    tertiaryColor: '#F4F6F9',
    tertiaryBorderColor: '#8A95A5',
    tertiaryTextColor: '#1A2433',
    edgeLabelBackground: '#FFFFFF',
    lineColor: '#5B6B82',
    fontSize: `${o.fontSize}px`,
  },
})

const PAGE = mermaidConfig({ fontFamily: '"IBM Plex Sans Thai", "IBM Plex Sans", sans-serif', fontSize: 14 })

let loading: Promise<MermaidApi> | null = null
/** Mermaid, loaded when the first diagram is drawn. Draw only inside `oneDiagramAtATime`: its settings are shared. */
export function mermaid(): Promise<MermaidApi> {
  loading ??= import('mermaid').then((m) => {
    const api = m.default as unknown as MermaidApi
    api.initialize(PAGE)
    return api
  })
  return loading
}

/** Runs `draw` with other settings, then puts the page's back (inside `oneDiagramAtATime`). */
export async function withMermaid<T>(config: object, draw: (api: MermaidApi) => Promise<T>): Promise<T> {
  const api = await mermaid()
  api.initialize(config)
  try {
    return await draw(api)
  } finally {
    api.initialize(PAGE)
  }
}
