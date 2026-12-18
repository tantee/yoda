/**
 * Diagrams are drawn one at a time (security review of #189, L3): Mermaid lays a diagram out on the main thread, so a
 * document with many diagrams draws them in turn, and a diagram whose turn comes after it left the page is skipped
 * by its caller.
 */
let tail: Promise<unknown> = Promise.resolve()

export function oneDiagramAtATime<T>(draw: () => Promise<T>): Promise<T> {
  const run = tail.then(draw, draw)
  tail = run.catch(() => undefined)
  return run
}

/**
 * Mermaid's own limits, lower than its defaults (50 000 characters): what Yoda writes stays far below them, and a
 * larger text is not laid out at all. Documents also stop drawing after MARKDOWN_DIAGRAMS_MAX diagrams.
 */
export const MERMAID_LIMITS = { maxTextSize: 20_000, maxEdges: 500 } as const
