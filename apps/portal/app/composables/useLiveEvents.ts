import { LiveEvent } from '@yoda/shared'
import type Keycloak from 'keycloak-js'
import { devMockApi } from '~/utils/devMockApi'
import { loginLocale } from '~/utils/loginLocale'
import { requireKeycloak, sessionEnded } from '~/utils/session'
import { parseSse, streamStep, type SseEvent } from '~/utils/sse'

export type SseConnection = { start: () => void; stop: () => void }

/**
 * Streams a core SSE endpoint (`/api/...`) with fetch (EventSource cannot send Authorization). Reconnects with
 * backoff; only when the session really ended (the refresh token is gone or expired, or a 401 survives one forced
 * refresh while online) does it send the user to sign in again. A refresh that fails while offline just waits for
 * the next reconnect. `onReconnect` runs after every reconnect (not the first connect), to catch up on what was
 * missed. Call `start` / `stop` yourself (or use `useLiveEvents`, which ties them to the component).
 */
export function sseConnection(path: string, onEvent: (e: SseEvent) => void, onReconnect?: () => void, onState?: (up: boolean) => void): SseConnection {
  const $keycloak = requireKeycloak(useNuxtApp().$keycloak as Keycloak | null)
  let stopped = true
  let controller: AbortController | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let delay = 1000
  let connectedBefore = false

  function signIn() {
    stopped = true
    void $keycloak.login({ locale: loginLocale(document.cookie) })
  }

  function reconnectLater() {
    if (stopped) return
    timer = setTimeout(() => void connect(), delay)
    delay = Math.min(delay * 2, 30000)
  }

  async function connect(retriedAuth = false): Promise<void> {
    if (stopped) return
    let tokenOk = true
    try {
      await $keycloak.updateToken(retriedAuth ? -1 : 30)
    } catch {
      tokenOk = false
    }
    if (!tokenOk) {
      const step = streamStep({ tokenOk, sessionEnded: sessionEnded($keycloak), retriedAuth })
      return step === 'login' ? signIn() : reconnectLater()
    }
    const mine = new AbortController()
    controller = mine
    try {
      const res = await fetch(path, {
        headers: { Authorization: `Bearer ${$keycloak.token}`, Accept: 'text/event-stream' },
        signal: mine.signal,
      })
      const reason = res.status === 401 ? ((await res.json().catch(() => null)) as { reason?: string } | null)?.reason : undefined
      const step = streamStep({ tokenOk, status: res.status, retriedAuth, online: navigator.onLine, reason })
      if (step === 'stop') {
        stopped = true
        onState?.(false)
        return
      }
      if (step === 'refresh-retry') return connect(true)
      if (step === 'login') return signIn()
      if (step !== 'stream' || !res.body) throw new Error(`stream_${res.status}`)
      delay = 1000
      if (connectedBefore) onReconnect?.()
      connectedBefore = true
      onState?.(true)
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const parsed = parseSse(buffer)
        buffer = parsed.rest
        for (const ev of parsed.events) onEvent(ev)
      }
    } catch {
      // fall through to reconnect
    }
    if (controller === mine) {
      onState?.(false)
      reconnectLater()
    }
  }

  return {
    start() {
      if (!stopped) return
      stopped = false
      connectedBefore = false
      delay = 1000
      void connect()
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
      controller?.abort()
      controller = null
    },
  }
}

/**
 * Streams /api/stream for the component's lifetime (see `sseConnection`). `onState` (1.98.0) hears when the stream is up
 * and when it dropped (a page that must stay fresh looks again by itself meanwhile).
 */
export function useLiveEvents(onEvent: (e: LiveEvent) => void, onReconnect?: () => void, onState?: (up: boolean) => void): void {
  if (devMockApi()) return
  const conn = sseConnection(
    '/api/stream',
    (ev) => {
      if (ev.event !== 'live') return
      try {
        const r = LiveEvent.safeParse(JSON.parse(ev.data))
        if (r.success) onEvent(r.data)
      } catch {
        // ignore malformed payloads
      }
    },
    onReconnect,
    onState,
  )
  onMounted(() => conn.start())
  onBeforeUnmount(() => conn.stop())
}
