import { withScriptPolicy } from '../utils/csp'

// Adds script-src to the page's Content-Security-Policy (server/utils/csp.ts). Production only: the dev server's
// Vite client injects scripts of its own, and dev is never exposed.
export default defineNitroPlugin((nitro) => {
  if (import.meta.dev) return
  nitro.hooks.hook('render:html', (html, { event }) => {
    const page = [...html.head, ...html.bodyPrepend, ...html.body, ...html.bodyAppend].join('\n')
    const current = getResponseHeader(event, 'content-security-policy')
    setResponseHeader(event, 'content-security-policy', withScriptPolicy(typeof current === 'string' ? current : undefined, page))
  })
})
