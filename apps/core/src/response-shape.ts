import type { ZodIssue, ZodTypeAny, z } from 'zod'

/**
 * Data core built for a response does not fit its shared schema: a bug on our side, not a bad request. Kept apart from
 * a `ZodError` (which the error handler answers with 400 `validation`, for request input), so it is answered 500,
 * logged, and written to the admin error log under the request id. Before 1.47.3 such a failure answered 400 and was
 * logged nowhere: a task whose runner attached evidence just showed "something went wrong" (the role was missing
 * from the Attachment schema).
 */
export class ResponseShapeError extends Error {
  constructor(
    readonly schema: string,
    readonly issues: ZodIssue[],
  ) {
    super(`${schema} response does not fit its schema: ${issues.slice(0, 5).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`)
    this.name = 'ResponseShapeError'
  }
}

/** `schema.parse(data)` for data core built itself (a response): a mismatch throws `ResponseShapeError`, not `ZodError`. */
export function shaped<T extends ZodTypeAny>(schema: T, data: unknown, name: string): z.output<T> {
  const r = schema.safeParse(data)
  if (!r.success) throw new ResponseShapeError(name, r.error.issues)
  return r.data
}
