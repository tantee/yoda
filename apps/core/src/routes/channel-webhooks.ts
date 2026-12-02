import { createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { HttpError } from '../auth/plugin.js'
import { tokenMatches } from '../gitlab/webhook.js'
import { lineConfigured, lineSend } from '../notifications/channels/line.js'
import { telegramConfigured } from '../notifications/channels/telegram.js'
import { and, eq, gte, lte } from 'drizzle-orm'
import { channelLinks } from '../db/schema.js'
import { linkWithCode, unlinkExternal } from '../notifications/linking.js'
import { answerDecision, channelChatIdle, inOrder, lineDownload, receive, type InboundFile } from '../channel-chat/service.js'
import { background, codeIn, handleTelegramUpdate, linkReplies, type TelegramUpdate } from '../channel-chat/telegram-inbound.js'

const WEBHOOK_BODY_LIMIT = 1024 * 1024
const unauthorized = () => new HttpError(401, { error: 'unauthorized' })
/** A webhook whose channel has no credentials (or, Telegram, that long-polls instead) does not exist. */
const off = () => new HttpError(404, { error: 'not_found' })

/** `X-Line-Signature`: base64 HMAC-SHA256 of the raw body keyed by the channel secret, compared in constant time. */
export function lineSignatureMatches(secret: string, raw: Buffer, given: unknown): boolean {
  if (typeof given !== 'string' || !given) return false
  const expected = createHmac('sha256', secret).update(raw).digest()
  const got = Buffer.from(given, 'base64')
  return got.length === expected.length && timingSafeEqual(got, expected)
}

type LineEvent = {
  type?: unknown
  /** When the event happened (ms); a redelivery keeps the original time. */
  timestamp?: unknown
  deliveryContext?: { isRedelivery?: unknown }
  replyToken?: unknown
  source?: { type?: unknown; userId?: unknown }
  message?: { type?: unknown; id?: unknown; text?: unknown; fileName?: unknown; fileSize?: unknown; contentProvider?: { type?: unknown } }
  postback?: { data?: unknown }
  /** LINE's id of the event, the same on a redelivery. */
  webhookEventId?: unknown
}
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** The file in a LINE message (image, audio, video, file); null for text, stickers, locations and external content. */
function lineFile(deps: Parameters<typeof lineDownload>[0], ev: LineEvent): InboundFile | null {
  const m = ev.message
  const id = str(m?.id)
  if (!m || !id || m.contentProvider?.type === 'external') return null
  const download = lineDownload(deps, id)
  switch (m.type) {
    case 'image':
      return { name: `line-image-${id}.jpg`, download }
    case 'audio':
      return { name: `line-voice-${id}.m4a`, download }
    case 'video':
      return { name: `line-video-${id}.mp4`, type: 'video/mp4', download }
    case 'file':
      return { name: str(m.fileName) ?? `line-file-${id}`, size: num(m.fileSize), download }
    default:
      return null
  }
}

/**
 * Public webhooks for LINE and Telegram. Each is verified before anything is read or bound (LINE: signature over
 * the raw body; Telegram: the secret token header), answers 200 once verified, and sends chat replies in the
 * background so a slow provider never delays the answer. Logs carry error codes only.
 */
export function channelWebhookRoutes(app: FastifyInstance): void {
  // Config is read per request (app.deps.config is the live settings snapshot); only the db is fixed.
  const { db } = app.deps
  // Chat messages are handled after the webhook answers; closing the app waits for them.
  app.addHook('onClose', async () => channelChatIdle())

  const linkedSince = async (userId: string, at: Date) =>
    (
      await db
        .select({ personId: channelLinks.personId })
        .from(channelLinks)
        .where(and(eq(channelLinks.channel, 'line'), eq(channelLinks.externalId, userId), gte(channelLinks.linkedAt, at)))
    ).length > 0

  // Scoped so the raw-body JSON parser applies to this route only.
  void app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT }, (_req, body, done) => done(null, body))
    scope.post(
      '/webhooks/line',
      {
        config: { public: true },
        bodyLimit: WEBHOOK_BODY_LIMIT,
        onRequest: async (request) => {
          if (!lineConfigured(app.deps.config)) throw off()
          if (!request.headers['x-line-signature']) throw unauthorized()
        },
      },
      async (request) => {
        const config = app.deps.config
        // Again here: the settings may have changed while the body was read.
        if (!lineConfigured(config)) throw off()
        const raw = request.body
        if (!Buffer.isBuffer(raw) || !lineSignatureMatches(config.lineChannelSecret!, raw, request.headers['x-line-signature'])) throw unauthorized()
        let events: LineEvent[]
        try {
          const parsed = JSON.parse(raw.toString('utf8')) as { events?: unknown }
          events = Array.isArray(parsed.events) ? (parsed.events as LineEvent[]) : []
        } catch {
          throw new HttpError(400, { error: 'bad_request' })
        }
        const text = linkReplies(config.portalUrl)
        for (const ev of events) {
          const userId = ev.source?.type === 'user' && typeof ev.source.userId === 'string' ? ev.source.userId : null
          if (!userId) continue
          const replyToken = typeof ev.replyToken === 'string' ? ev.replyToken : null
          const reply = (msg: string) => replyToken && background('line', () => lineSend(app.deps, '/v2/bot/message/reply', { replyToken }, msg))
          const at = typeof ev.timestamp === 'number' ? new Date(ev.timestamp) : null
          if (ev.type === 'unfollow') {
            // Only links made before the unfollow: a late redelivery must not undo a newer link.
            if (at) await db.delete(channelLinks).where(and(eq(channelLinks.channel, 'line'), eq(channelLinks.externalId, userId), lte(channelLinks.linkedAt, at)))
            else await unlinkExternal(db, 'line', userId)
          } else if (ev.type === 'follow') {
            reply(text.instructions)
          } else if (ev.type === 'message' && ev.message?.type === 'text' && typeof ev.message.text === 'string') {
            const code = codeIn(ev.message.text)
            if (!code) {
              // Not a link code: a message for the secretary (when chat is on; the service checks).
              const id = str(ev.message.id)
              if (id) receive(app.deps, { channel: 'line', externalId: userId, messageId: id, text: ev.message.text, files: [], replyToken })
              continue
            }
            // A redelivered code message whose link already happened (we answered, LINE did not hear it).
            if (ev.deliveryContext?.isRedelivery === true && at && (await linkedSince(userId, at))) continue
            const result = await linkWithCode(app.deps, 'line', code, userId)
            if (result !== 'throttled') reply(result === 'linked' ? text.linked : text.invalid)
          } else if (ev.type === 'message') {
            const file = lineFile(app.deps, ev)
            const id = str(ev.message?.id)
            if (file && id) receive(app.deps, { channel: 'line', externalId: userId, messageId: id, text: '', files: [file], replyToken })
          } else if (ev.type === 'postback' && typeof ev.postback?.data === 'string') {
            const data = ev.postback.data
            const eventId = str(ev.webhookEventId) ?? null
            inOrder('line', userId, () => answerDecision(app.deps, 'line', userId, data, replyToken, eventId))
          }
        }
        return {}
      },
    )
  })

  app.post(
    '/webhooks/telegram',
    {
      config: { public: true },
      bodyLimit: WEBHOOK_BODY_LIMIT,
      // Before the body is read; the secret and the headers are never logged or echoed.
      onRequest: async (request) => {
        const config = app.deps.config
        // Long polling: Telegram must not deliver here (and could not, with getUpdates in use).
        if (!telegramConfigured(config) || config.telegramDeliveryMode === 'polling') throw off()
        if (!tokenMatches(config.telegramWebhookSecret, request.headers['x-telegram-bot-api-secret-token'])) throw unauthorized()
      },
    },
    async (request) => {
      const update = (request.body ?? {}) as TelegramUpdate
      if (update && typeof update === 'object') await handleTelegramUpdate(app.deps, update)
      return {}
    },
  )
}
