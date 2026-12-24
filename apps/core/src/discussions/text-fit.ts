/**
 * How much room a text takes in Tahoma, so a slide's font size is chosen when the file is made: PowerPoint shrinks an
 * overfull box only once somebody edits it. Average advances measured from Tahoma's own tables (regular, bold), in em;
 * Thai vowels and tone marks above and below take no width.
 */

const MARK = /[\u0e31\u0e34-\u0e3a\u0e47-\u0e4e]/
const WIDTHS: [RegExp, number, number][] = [
  [MARK, 0, 0],
  [/[\u0e00-\u0e7f]/, 0.6, 0.67],
  [/\s/, 0.32, 0.32],
  [/[a-z]/, 0.51, 0.59],
  [/[A-Z]/, 0.63, 0.71],
  [/[0-9]/, 0.55, 0.64],
  [/[.,:;\-/()'|!]/, 0.37, 0.42],
]
const LINE = 1.21
const PT = 72

const em = (c: string, bold: boolean): number => {
  const w = WIDTHS.find(([re]) => re.test(c))
  return w ? w[bold ? 2 : 1] : 0.8
}

const words = new Intl.Segmenter('th', { granularity: 'word' })

/** What a line may be broken between: Thai words, and anything else only at its spaces (a long API path stays whole). */
const pieces = (s: string): string[] => (s.match(/\s+|[\u0e00-\u0e7f]+|[^\s\u0e00-\u0e7f]+/g) ?? []).flatMap((p) => (/[\u0e00-\u0e7f]/.test(p) ? [...words.segment(p)].map((w) => w.segment) : [p]))

export type FitRun = { text: string; bold?: boolean }

/** Lines the runs take in a box `width` inches wide at `size` points: broken between words, a word longer than a line anywhere. */
export function lineCount(runs: readonly FitRun[], width: number, size: number): number {
  const room = (width * PT) / size
  let lines = 1
  let x = 0
  for (const r of runs) {
    for (const segment of pieces(r.text)) {
      const w = [...segment].reduce((n, c) => n + em(c, !!r.bold), 0)
      if (x + w > room && segment.trim()) {
        lines += 1 + Math.floor(w / room)
        x = w % room
      } else x += w
    }
  }
  return lines
}

/** Height in inches of paragraphs, `gap` points after each. */
export const textHeight = (paras: readonly (readonly FitRun[])[], width: number, size: number, gap = 0): number =>
  paras.reduce((h, p) => h + (lineCount(p, width, size) * size * LINE + gap) / PT, 0)

/** The largest of `sizes` (largest first) at which the paragraphs fit, or null. */
export const fitSize = (paras: readonly (readonly FitRun[])[], box: { w: number; h: number }, sizes: readonly number[], gap = 0): number | null =>
  sizes.find((s) => textHeight(paras, box.w, s, gap) <= box.h) ?? null
