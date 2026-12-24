import { forwardedHeaders, trustedHops } from '../../utils/forwarded'

// Runtime proxy to core: the target comes from NUXT_CORE_URL at runtime, not at build time. Core reads the
// client's address, scheme and host from the X-Forwarded-* headers set here (server/utils/forwarded.ts): with
// YODA_TRUSTED_PROXY_HOPS = 1 the host is the portal's own Host and an incoming https is honoured (upgrade only);
// with more, the reverse proxy's scheme and host are passed on.
//
// Accept is passed on explicitly: h3's proxyRequest leaves it out of the headers it copies (its ignoredHeaders),
// and fetch then sends `*/*`. Core's MCP endpoint (/api/mcp, the runners' default) refuses a POST whose Accept
// lacks application/json or text/event-stream (406 "Not Acceptable"), so without it no runner could connect here.
export default defineEventHandler((event) => {
  const { coreUrl } = useRuntimeConfig(event)
  const path = event.path.replace(/^\/api/, '') || '/'
  const headers: Record<string, string> = forwardedHeaders({
    peer: event.node.req.socket.remoteAddress ?? '',
    encrypted: (event.node.req.socket as { encrypted?: boolean }).encrypted === true,
    headers: {
      forwardedFor: getRequestHeader(event, 'x-forwarded-for'),
      forwardedProto: getRequestHeader(event, 'x-forwarded-proto'),
      forwardedHost: getRequestHeader(event, 'x-forwarded-host'),
      host: getRequestHeader(event, 'host'),
    },
    hops: trustedHops(process.env.YODA_TRUSTED_PROXY_HOPS),
  })
  const accept = getRequestHeader(event, 'accept')
  if (accept) headers.accept = accept
  // A client that goes away (a closed page, a proxy that gave up) ends the request to core too, so a stream closes with
  // its page. Core does not stop AI work for it (1.117.22): that runs to its end and is there when the person is back.
  const gone = new AbortController()
  const res = event.node.res
  res.once('close', () => {
    if (!res.writableEnded) gone.abort()
  })
  return proxyRequest(event, `${String(coreUrl).replace(/\/+$/, '')}${path}`, { headers, fetchOptions: { signal: gone.signal } })
})
