import { z } from 'zod'

/**
 * One capture of a Yoda Tester report (1.38): a screenshot, a clip or the replay buffer, in the order the tester
 * put them, with an optional caption and the page it was taken on. A buffer is one capture of several files
 * (`segment` 1, 2, …). Kept apart from extension.ts so the attachment schema (knowledge.ts) can use it too.
 */
export const DEFECT_CAPTION_MAX = 500
/** Captures (screenshots, clips, buffer parts) one report may hold: the files of the captures count. */
export const DEFECT_MAX_MEDIA_FILES = 20

export const DefectCapturePage = z.object({ url: z.string().max(2048), title: z.string().max(300) })
export type DefectCapturePage = z.infer<typeof DefectCapturePage>

export const DefectCaptureInfo = z.object({
  /** 0-based position in the report. */
  index: z.number().int().min(0).max(DEFECT_MAX_MEDIA_FILES - 1),
  caption: z.string().max(DEFECT_CAPTION_MAX).default(''),
  page: DefectCapturePage.optional(),
  capturedAt: z.string().datetime({ offset: true }).optional(),
  /** A replay buffer's part, 1-based. */
  segment: z.number().int().min(1).max(DEFECT_MAX_MEDIA_FILES).optional(),
})
export type DefectCaptureInfo = z.infer<typeof DefectCaptureInfo>
