import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export type TelegramRequest = { method: string; path: string; body: unknown }

/** In-memory Telegram Bot API stand-in (`sendMessage`). The token (in the URL path) is only checked. */
export class FakeTelegram {
  readonly requests: TelegramRequest[] = []
  private server: Server | null = null
  private fails: { status: number; count: number; description: string } | null = null
  private token: string | null = null
  url = ''
  /** What `getMe` answers. */
  username = 'yoda_test_bot'
  /** The last `setWebhook` body. */
  webhook: { url: string; secret_token?: string; drop_pending_updates?: boolean } | null = null
  /** Extra `getWebhookInfo` fields (`last_error_date`, `last_error_message`, `ip_address`, `pending_update_count`). */
  webhookInfo: Record<string, unknown> = {}
  /** `setWebhook` answers 400 with this description (as Telegram refuses a reserved address). */
  rejectWebhook: string | null = null
  /** Runs while a `setWebhook` is in flight (before it is answered): a test's concurrent change. */
  onSetWebhook: (() => Promise<void>) | null = null
  /** Updates Telegram holds for `getUpdates` (an offset confirms and drops the ones before it). */
  pending: Record<string, unknown>[] = []
  private nextUpdateId = 100
  /** Queues an update for `getUpdates` with the next `update_id`; returns that id. */
  queueUpdate(update: Record<string, unknown>): number {
    const id = this.nextUpdateId++
    this.pending.push({ update_id: id, ...update })
    return id
  }

  /** Messages sent through `sendMessage`: `{ chatId, text }`. */
  get messages(): { chatId: string; text: string; parseMode?: string }[] {
    return this.requests
      .filter((r) => r.path.endsWith('/sendMessage'))
      .map((r) => {
        const b = r.body as { chat_id: string | number; text: string; parse_mode?: string }
        return { chatId: String(b.chat_id), text: b.text, parseMode: b.parse_mode }
      })
  }

  /** Files `getFile` knows: file id → its path, type and bytes (downloaded from `/file/bot<token>/<path>`). */
  readonly files = new Map<string, { path: string; type: string; body: Buffer }>()
  /** `sendChatAction` calls: `{ chatId, action }`. */
  get actions(): { chatId: string; action: string }[] {
    return this.requests.filter((r) => r.path.endsWith('/sendChatAction')).map((r) => {
      const b = r.body as { chat_id: string | number; action: string }
      return { chatId: String(b.chat_id), action: b.action }
    })
  }
  /** `editMessageText` calls (the work-status line, 1.41.0): `{ chatId, messageId, text }`. */
  get edits(): { chatId: string; messageId: number; text: string }[] {
    return this.requests.filter((r) => r.path.endsWith('/editMessageText')).map((r) => {
      const b = r.body as { chat_id: string | number; message_id: number; text: string }
      return { chatId: String(b.chat_id), messageId: b.message_id, text: b.text }
    })
  }
  /** Inline buttons under sent messages: `callback_data` per message that had any. */
  get buttons(): { text: string; data: string }[][] {
    return this.requests
      .filter((r) => r.path.endsWith('/sendMessage'))
      .flatMap((r) => {
        const k = (r.body as { reply_markup?: { inline_keyboard?: { text: string; callback_data: string }[][] } }).reply_markup?.inline_keyboard
        return k ? [k.flat().map((b) => ({ text: b.text, data: b.callback_data }))] : []
      })
  }

  /** The next `count` calls answer `status` with Telegram's error shape and this description. */
  failNext(status: number, count = 1, description = 'injected failure') { this.fails = { status, count, description } }
  requireToken(token: string | null) { this.token = token }

  async start(port = 0): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', async () => {
        const raw = Buffer.concat(chunks).toString()
        let body: unknown
        try { body = raw ? JSON.parse(raw) : undefined } catch { body = raw }
        const path = (req.url ?? '/').split('?')[0]!
        this.requests.push({ method: req.method ?? 'GET', path, body })
        const send = (status: number, data: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(data))
        }
        const dl = path.match(/^\/file\/bot([^/]+)\/(.+)$/)
        if (dl && req.method === 'GET') {
          if (this.token !== null && dl[1] !== this.token) return send(401, { ok: false, error_code: 401, description: 'Unauthorized' })
          const f = [...this.files.values()].find((x) => x.path === dl[2])
          if (!f) return send(404, { ok: false, error_code: 404, description: 'Not Found' })
          res.writeHead(200, { 'content-type': f.type, 'content-length': String(f.body.length) })
          return res.end(f.body)
        }
        const m = path.match(/^\/bot([^/]+)\/(\w+)$/)
        if (!m || (this.token !== null && m[1] !== this.token)) return send(401, { ok: false, error_code: 401, description: 'Unauthorized' })
        if (this.fails && this.fails.count > 0) {
          this.fails.count--
          return send(this.fails.status, { ok: false, error_code: this.fails.status, description: this.fails.description })
        }
        // The settings test (getMe, getWebhookInfo) and webhook registration (setWebhook).
        // The bot's id is the token's own (the part before the colon), as Telegram's.
        if (m[2] === 'getMe') return send(200, { ok: true, result: { id: Number(m[1]!.split(':')[0]) || 1001, is_bot: true, first_name: 'Yoda', username: this.username } })
        if (m[2] === 'getWebhookInfo') return send(200, { ok: true, result: { url: this.webhook?.url ?? '', pending_update_count: 0, ...this.webhookInfo } })
        if (m[2] === 'setWebhook' && req.method === 'POST') {
          if (this.rejectWebhook) return send(400, { ok: false, error_code: 400, description: this.rejectWebhook })
          if (this.onSetWebhook) {
            const hook = this.onSetWebhook
            this.onSetWebhook = null
            await hook()
          }
          this.webhook = body as NonNullable<FakeTelegram['webhook']>
          return send(200, { ok: true, result: true, description: 'Webhook was set' })
        }
        if (m[2] === 'deleteWebhook' && req.method === 'POST') {
          this.webhook = null
          if ((body as { drop_pending_updates?: boolean } | undefined)?.drop_pending_updates) this.pending = []
          return send(200, { ok: true, result: true, description: 'Webhook was deleted' })
        }
        if (m[2] === 'getUpdates') {
          if (this.webhook) return send(409, { ok: false, error_code: 409, description: "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first" })
          const offset = (body as { offset?: number } | undefined)?.offset
          if (typeof offset === 'number') this.pending = this.pending.filter((u) => (u.update_id as number) >= offset)
          return send(200, { ok: true, result: this.pending })
        }
        if (m[2] === 'sendChatAction' || m[2] === 'answerCallbackQuery') return send(200, { ok: true, result: true })
        if (m[2] === 'editMessageText') return send(200, { ok: true, result: { message_id: (body as { message_id?: number }).message_id } })
        if (m[2] === 'getFile') {
          const id = (body as { file_id?: string } | undefined)?.file_id ?? ''
          const f = this.files.get(id)
          if (!f) return send(400, { ok: false, error_code: 400, description: 'Bad Request: invalid file_id' })
          return send(200, { ok: true, result: { file_id: id, file_path: f.path, file_size: f.body.length } })
        }
        if (req.method !== 'POST' || m[2] !== 'sendMessage') return send(404, { ok: false, error_code: 404, description: 'Not Found' })
        const b = (body ?? {}) as { chat_id?: unknown; text?: string }
        if (b.chat_id === undefined || !b.text || b.text.length > 4096) return send(400, { ok: false, error_code: 400, description: 'Bad Request: message is too long' })
        return send(200, { ok: true, result: { message_id: this.requests.length, text: b.text } })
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

export async function startFakeTelegram(): Promise<FakeTelegram> {
  const f = new FakeTelegram()
  await f.start()
  return f
}
