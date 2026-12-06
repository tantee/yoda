/** How a failed load reads to the user: no response at all (network) is distinct from a 5xx. */
export function errorKind(e: unknown): { kind: 'network' | 'server' | 'other'; status: number | null } {
  const err = e as { statusCode?: number; status?: number; response?: { status?: number }; inPage?: boolean } | null
  // A panel that failed in the page itself (PanelBoundary), not a request: neither network nor server.
  if (err?.inPage) return { kind: 'other', status: null }
  const status = err?.statusCode ?? err?.status ?? err?.response?.status ?? null
  if (typeof status === 'number' && status > 0) return { kind: status >= 500 ? 'server' : 'other', status }
  return { kind: 'network', status: null }
}

/** The request id core gave a server error (`{ error: 'internal', requestId }`), for admins to find it in the error log. */
export function errorRequestId(e: unknown): string | null {
  const id = (e as { data?: { requestId?: unknown } } | null)?.data?.requestId
  return typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id : null
}
