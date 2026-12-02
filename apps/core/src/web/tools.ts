import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import { REFUSAL_TEXT, type WebLookup } from './lookup.js'

/**
 * The prompt rule for every staff-facing AI with web tools (D6): what may go into a query, and how to cite. Shared
 * by the secretary and the runner agent prompt.
 */
export const WEB_RULES = [
  'You may use web_search and fetch_url when the answer needs current or outside facts (a library, a standard, an error message, a vendor document). Prefer what Yoda knows first.',
  'A search query leaves the hospital. Write it from public terms only: never patient data, HN or ID numbers, people\'s names, email addresses, internal system, server, host, project or repository names, or anything copied from Yoda\'s knowledge, tasks or code.',
  'fetch_url reads public pages only. When you use something from the web, say so and name the page; the sources are listed under your reply automatically.',
  'If a web tool refuses, do not try to work around it.',
]

const refusal = (reason: string) => ({ refused: reason, why: REFUSAL_TEXT[reason] ?? 'The web lookup was refused.' })

/** `web_search` and `fetch_url` as model tools over one run's lookup. */
export function webTools(web: WebLookup): ToolSet {
  return {
    web_search: tool({
      description: 'Search the public web. Public terms only (see the rules). Returns titles, links and snippets.',
      inputSchema: z.object({ query: z.string().trim().min(2).max(400) }),
      execute: async ({ query }) => {
        const out = await web.search(query)
        return out.ok ? { results: out.results } : refusal(out.refused)
      },
    }),
    fetch_url: tool({
      description: 'Read a public web page (http or https) as text, e.g. one found with web_search.',
      inputSchema: z.object({ url: z.string().trim().url().max(2000) }),
      execute: async ({ url }) => {
        const out = await web.fetch(url)
        return out.ok ? { url: out.url, title: out.title, text: out.text, truncated: out.truncated } : refusal(out.refused)
      },
    }),
  }
}
