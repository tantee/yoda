import { randomUUID } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError, tooLarge, unsupportedType } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { attachments } from '../db/schema.js'
import { extractText } from './extract.js'
import { orBusy } from '../extract/busy.js'
import type { RateLimiter } from '../settings/rate-limit.js'
import type { Storage } from '../storage/s3.js'
import { ALLOWED_TYPES, sanitizeFileName } from './service.js'

/** A single uploaded file read from a multipart request (type checked, size limited by the multipart plugin). */
export type UploadFile = { name: string; type: string; buf: Buffer }

/**
 * Reads the single `file` part of a multipart request and its text fields. The parse limiter counts each upload
 * per person (or per scoped token for a public link); allowed types are checked before buffering.
 */
export async function readUpload(
  request: FastifyRequest,
  reply: FastifyReply,
  limiter: RateLimiter,
  key: string,
): Promise<{ file: UploadFile; fields: Record<string, string> }> {
  if (!request.isMultipart()) throw unsupportedType()
  const limited = limiter.take(key)
  if (!limited.ok) {
    reply.header('retry-after', String(limited.retryAfter))
    throw new HttpError(429, { error: 'rate_limited', retryAfter: limited.retryAfter })
  }
  let file: UploadFile | undefined
  const fields: Record<string, string> = {}
  try {
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        if (file || part.fieldname !== 'file') {
          part.file.resume()
          continue
        }
        const type = part.mimetype.split(';')[0]!.trim().toLowerCase()
        if (!ALLOWED_TYPES.has(type)) {
          part.file.resume()
          throw unsupportedType()
        }
        file = { name: part.filename, type, buf: await part.toBuffer() }
      } else if (typeof part.value === 'string') {
        fields[part.fieldname] = part.value
      }
    }
  } catch (err) {
    if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge()
    throw err
  }
  if (!file) throw z.ZodError.create([{ code: 'custom', path: ['file'], message: 'file is required' }])
  return { file, fields }
}

/** Extracts text, stores the bytes under `<prefix>/<uuid>/<name>` and inserts the row (removing bytes on failure). */
export async function storeUpload(
  db: Db | Tx,
  storage: Pick<Storage, 'put' | 'remove'>,
  prefix: string,
  file: UploadFile,
  values: Pick<typeof attachments.$inferInsert, 'projectId' | 'conversationId' | 'workItemId' | 'taskId' | 'discussionId' | 'noAi' | 'uploadedBy'>,
): Promise<{ row: typeof attachments.$inferSelect; text: string | null }> {
  const fileName = sanitizeFileName(file.name)
  const storageKey = `${prefix}/${randomUUID()}/${fileName}`
  const text = await orBusy(() => extractText(file.buf, file.type, fileName, values.uploadedBy ?? null, 'throw'))
  await storage.put(storageKey, file.buf, file.type)
  try {
    const [row] = await db
      .insert(attachments)
      .values({ ...values, storageKey, fileName, contentType: file.type, sizeBytes: file.buf.length, extractedText: text })
      .returning()
    return { row: row!, text }
  } catch (err) {
    await storage.remove(storageKey).catch(() => {})
    throw err
  }
}
