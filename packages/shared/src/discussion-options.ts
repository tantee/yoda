import { z } from 'zod'

/** A discussion's options and the text of its decision. Imports nothing else here: runners and handoffs use it too. */

export const DiscussionOption = z.object({
  key: z.string().regex(/^[a-z0-9-]{1,40}$/),
  title: z.string().trim().min(1).max(200),
  pros: z.string().max(4000).default(''),
  cons: z.string().max(4000).default(''),
  /**
   * Who wrote the option (1.62). An AI brief keeps the options people wrote verbatim and adds its own after them,
   * marked `ai`; missing means a person (or, on an older AI brief, the brief's `source`).
   */
  by: z.enum(['person', 'ai']).optional(),
  /**
   * Choosing this option says nothing without more words ("something must change: say what"), so its decision needs a
   * detail (1.128.4). Set by whoever writes the option, never guessed from its title; missing means no.
   */
  needsDetail: z
    .boolean()
    .optional()
    .describe('true only when choosing this option is useless without the decider writing more, e.g. "Some points are wrong (say which)" or "Other".'),
})
export type DiscussionOption = z.infer<typeof DiscussionOption>

/**
 * An option as an agent's `ask_human` gives it: its title, or the title with `needsDetail` (1.128.4; older runners
 * and agents send titles only).
 */
export const AskOption = z.union([z.string(), z.object({ title: z.string(), needsDetail: DiscussionOption.shape.needsDetail })])
export type AskOption = z.infer<typeof AskOption>
export const askOptionTitle = (o: AskOption): string => (typeof o === 'string' ? o : o.title)
export const askedNeedsDetail = (o: AskOption): boolean => typeof o !== 'string' && o.needsDetail === true

/** The asked options as a discussion's: keys a, b, …, empty titles left out. */
export function askedOptions(options: readonly AskOption[] = []): DiscussionOption[] {
  return options
    .map((o) => ({ title: askOptionTitle(o).trim().slice(0, 200), needsDetail: askedNeedsDetail(o) }))
    .filter((o) => o.title)
    .map((o, i) => ({ key: String.fromCharCode(97 + i), title: o.title, pros: '', cons: '', ...(o.needsDetail ? { needsDetail: true } : {}) }))
}

/** Whether a decision needs words of its own: no option is chosen, or the chosen one needs a detail. */
export const decisionNeedsText = (option: Pick<DiscussionOption, 'needsDetail'> | null | undefined): boolean => !option || option.needsDetail === true

/**
 * The decision as recorded (1.128.4): the chosen option's title, with the detail after it when there is one, so it can
 * be read alone wherever a decision is shown or given to the AI. Text that already
 * starts with the title is kept.
 */
export function decisionText(option: Pick<DiscussionOption, 'title'> | null | undefined, detail: string): string {
  const title = option?.title.trim() ?? ''
  const text = detail.trim()
  if (!title) return text
  if (!text) return title
  if (text === title || (text.startsWith(title) && /^[\s:,.;]/.test(text.slice(title.length)))) return text
  return text.includes('\n') ? `${title}\n\n${text}` : `${title}: ${text}`
}

/** The recorded decision without the chosen option's title, for a view that shows the title on its own line. */
export function decisionDetail(option: Pick<DiscussionOption, 'title'> | null | undefined, decision: string): string {
  const title = option?.title.trim() ?? ''
  if (!title) return decision
  if (decision === title) return ''
  for (const sep of [': ', '\n\n']) if (decision.startsWith(title + sep)) return decision.slice(title.length + sep.length)
  return decision
}
