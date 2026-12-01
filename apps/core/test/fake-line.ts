import { createHmac } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export type LineRequest = { method: string; path: string; authorization: string | undefined; body: unknown; status?: number }
type LineText = { type: string; text: string }

/** `X-Line-Signature` for a webhook body: base64 HMAC-SHA256 keyed by the channel secret. */
export const lineSignature = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest('base64')

/** In-memory LINE Messaging API stand-in (push and reply). The token is only checked, never stored. */
export class FakeLine {
  readonly requests: LineRequest[] = []
  private server: Server | null = null
  private fails: { status: number; count: number } | null = null
  private token: string | null = null
  url = ''

  /** Messages pushed to a user: `{ to, text }`. */
  get pushes(): { to: string; text: string }[] {
    return this.requests
      .filter((r) => r.path === '/v2/bot/message/push')
      .map((r) => {
        const b = r.body as { to: string; messages: LineText[] }
        return { to: b.to, text: b.messages.map((m) => m.text).join('\n') }
      })
  }
  /** Replies to a webhook event: `{ replyToken, text }`. */
  get replies(): { replyToken: string; text: string }[] {
    return this.requests
      .filter((r) => r.path === '/v2/bot/message/reply')
      .map((r) => {
        const b = r.body as { replyToken: string; messages: LineText[] }
        return { replyToken: b.replyToken, text: b.messages.map((m) => m.text).join('\n') }
      })
  }

  /** Message content served by `GET /v2/bot/message/:id/content` (the data API; the fake serves both hosts). */
  readonly contents = new Map<string, { type: string; body: Buffer }>()
  /** Reply tokens already used: a second use is a 400, as on LINE. */
  private usedTokens = new Set<string>()
  /** The channel's webhook endpoint and its "Use webhook" switch (`PUT`/`GET /v2/bot/channel/webhook/endpoint`). */
  webhook: { endpoint: string; active: boolean } | null = null
  /** What `POST /v2/bot/channel/webhook/test` answers (LINE's delivery test to the endpoint). */
  webhookTest: { success: boolean; statusCode?: number; reason?: string; detail?: string } = { success: true, statusCode: 200, reason: 'OK', detail: '200' }
  /** The monthly push quota is used up: pushes answer 429. */
  pushQuotaExceeded = false

  /** Loading animations started: `{ chatId, loadingSeconds }`. */
  get loadings(): { chatId: string; loadingSeconds: number }[] {
    return this.requests.filter((r) => r.path === '/v2/bot/chat/loading/start').map((r) => r.body as { chatId: string; loadingSeconds: number })
  }
  /** Every message sent (replies and pushes), in order, with quick-reply data. */
  get sent(): { kind: 'reply' | 'push'; text: string; quickReplies: { label: string; data: string; text?: string }[] }[] {
    return this.requests
      .filter((r) => (r.path === '/v2/bot/message/push' || r.path === '/v2/bot/message/reply') && r.status === 200)
      .flatMap((r) => {
        const b = r.body as { messages: (LineText & { quickReply?: { items: { action: { type: string; label: string; data?: string; text?: string } }[] } })[] }
        return b.messages.map((m) => ({
          kind: r.path.endsWith('reply') ? ('reply' as const) : ('push' as const),
          text: m.text,
          // A postback carries `data`; a message action (an answer button) the `text` it sends as the person.
          quickReplies: (m.quickReply?.items ?? []).map((i) => (i.action.type === 'message' ? { label: i.action.label, data: '', text: i.action.text } : { label: i.action.label, data: i.action.data ?? '' })),
        }))
      })
  }

  failNext(status: number, count = 1) { this.fails = { status, count } }
  requireToken(token: string | null) { this.token = token }

  async start(port = 0): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString()
        let body: unknown
        try { body = raw ? JSON.parse(raw) : undefined } catch { body = raw }
        const path = (req.url ?? '/').split('?')[0]!
        this.requests.push({ method: req.method ?? 'GET', path, authorization: req.headers.authorization, body })
        const request = this.requests.at(-1)!
        const send = (status: number, data: unknown) => {
          request.status = status
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(data))
        }
        if (this.token !== null && req.headers.authorization !== `Bearer ${this.token}`) return send(401, { message: 'Authentication failed' })
        if (this.fails && this.fails.count > 0) {
          this.fails.count--
          return send(this.fails.status, { message: 'injected failure' })
        }
        const content = path.match(/^\/v2\/bot\/message\/([^/]+)\/content$/)
        if (req.method === 'GET' && content) {
          const c = this.contents.get(content[1]!)
          if (!c) return send(404, { message: 'Not found' })
          res.writeHead(200, { 'content-type': c.type, 'content-length': String(c.body.length) })
          return res.end(c.body)
        }
        if (req.method === 'POST' && path === '/v2/bot/chat/loading/start') return send(202, {})
        if (req.method === 'POST' && path === '/v2/bot/message/push' && this.pushQuotaExceeded) return send(429, { message: 'You have reached your monthly limit.' })
        if (req.method === 'POST' && path === '/v2/bot/message/reply') {
          const token = (body as { replyToken?: string } | undefined)?.replyToken ?? ''
          if (this.usedTokens.has(token) || token.startsWith('expired')) return send(400, { message: 'Invalid reply token' })
          this.usedTokens.add(token)
        }
        if (path === '/v2/bot/channel/webhook/endpoint') {
          if (req.method === 'PUT') {
            const endpoint = (body as { endpoint?: unknown } | undefined)?.endpoint
            if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) return send(400, { message: 'Invalid webhook endpoint URL' })
            this.webhook = { endpoint, active: this.webhook?.active ?? true }
            return send(200, {})
          }
          return send(200, this.webhook ?? { endpoint: '', active: false })
        }
        if (req.method === 'POST' && path === '/v2/bot/channel/webhook/test') return send(200, { timestamp: '2026-12-01T00:00:00Z', ...this.webhookTest })
        if (req.method === 'GET' && path === '/v2/bot/info') return send(200, { userId: 'U0000', basicId: '@yoda-test', displayName: 'Yoda' })
        if (req.method !== 'POST' || (path !== '/v2/bot/message/push' && path !== '/v2/bot/message/reply')) return send(404, { message: 'Not found' })
        const b = (body ?? {}) as { messages?: LineText[] }
        if (!Array.isArray(b.messages) || b.messages.length > 5 || b.messages.some((m) => m.type !== 'text' || m.text.length > 5000)) {
          return send(400, { message: 'The request body has 1 error(s)' })
        }
        return send(200, {})
      })
    })
    await new Promise<void>((r) => this.server!.listen(port, '127.0.0.1', r))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections()
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()))
  }
}

export async function startFakeLine(): Promise<FakeLine> {
  const f = new FakeLine()
  await f.start()
  return f
}
