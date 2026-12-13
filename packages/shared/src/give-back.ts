import { z } from 'zod'

/**
 * 1.81.0: why a runner gave a run back (docs/design/runner-supervised-approvals.md, part G).
 *
 * Before 1.81 a runner that could not work a run (GitLab answered 500 to its `git fetch`) logged the reason on its own
 * machine and released the run; the task page showed only "คืนงานแล้ว" and "รอรันเนอร์ว่าง". Now the runner sends the
 * cause with the release (`release_task`'s `cause`): a category, a short message with secrets and hosts cut out, and
 * the time. Core keeps it on the run, shows it in Thai, retries a transient cause with backoff, and tells people when
 * a cause needs them, or when a round has been blocked for half an hour.
 */

export const GiveBackCategory = z.enum(['git_fetch', 'git_auth', 'upstream_http_5xx', 'disk', 'agent_missing', 'other'])
export type GiveBackCategory = z.infer<typeof GiveBackCategory>

/** The cause a runner sends with `release_task`. */
export const GiveBackCause = z.object({
  category: GiveBackCategory,
  /** One line, secrets and hosts cut out (`redactGiveBack`, give-back-text.ts); core cuts them again. */
  message: z.string().min(1).max(300),
  at: z.string().datetime({ offset: true }),
})
export type GiveBackCause = z.infer<typeof GiveBackCause>

/** As the task page shows the latest run's give-back: the cause, how many times in a row, and when core retries. */
export const GiveBackView = GiveBackCause.extend({
  count: z.number().int().min(1),
  /** The first give-back of this cause in a row. */
  since: z.string(),
  /** When the task may be claimed again (null: no backoff left). */
  retryAt: z.string().nullable(),
  transient: z.boolean(),
  /** The code host the run's repositories are on, for the Thai text. */
  host: z.enum(['GitLab', 'GitHub']),
})
export type GiveBackView = z.infer<typeof GiveBackView>

/** Causes that pass by themselves (the code host's 5xx, the network): retried with backoff, nobody is asked. */
export const TRANSIENT_GIVE_BACKS: ReadonlySet<GiveBackCategory> = new Set(['git_fetch', 'upstream_http_5xx'])

/** Minutes before the task may be claimed again, after the 1st, 2nd, … give-back of one cause in a row (capped). */
export const GIVE_BACK_BACKOFF_MINUTES = [1, 2, 5, 10, 15] as const
export const giveBackBackoffMinutes = (count: number) => GIVE_BACK_BACKOFF_MINUTES[Math.min(Math.max(count, 1), GIVE_BACK_BACKOFF_MINUTES.length) - 1]!

/** After this long blocked on one cause, the assignee and the PMs hear it once. */
export const GIVE_BACK_BLOCKED_MINUTES = 30

/**
 * The category of a runner's error text (a git command's stderr, an executor that would not start, a full disk).
 * Read before the hosts are cut out; the first rule that matches wins.
 */
export function classifyGiveBack(text: string): GiveBackCategory {
  const s = text.toLowerCase()
  if (/\b(enospc|edquot)\b|no space left|disk quota|disk is full|read-only file system|\berofs\b/.test(s)) return 'disk'
  if (/could not be started|is it installed|command not found|executable file not found|spawn \S+ enoent/.test(s)) return 'agent_missing'
  if (/(returned error|http|status|error|response)[: ]+5\d\d\b|\b5\d\d (internal server error|bad gateway|service unavailable|gateway time-?out)/.test(s)) return 'upstream_http_5xx'
  if (/authentication failed|could not read (username|password)|terminal prompts disabled|permission denied \(publickey|(returned error|http)[: ]+40[13]\b|access denied|invalid (username|password|credentials|token)|host key verification failed|repository not found/.test(s)) return 'git_auth'
  if (/\bgit\b.*\b(fetch|clone|ls-remote|pull)\b|could not resolve host|unable to access|connection (refused|reset|timed out)|operation timed out|network is unreachable|early eof|rpc failed|ssl_error|tls|remote end hung up|could not read from remote/.test(s)) return 'git_fetch'
  return 'other'
}

/** The code host's name for a message (`GitLab` by default). */
export type HostName = 'GitLab' | 'GitHub'

/** The cause in Thai, as the task page and the notices say it: "GitLab ตอบ 500 ตอน git fetch". */
export function giveBackThai(c: Pick<GiveBackCause, 'category' | 'message'>, host: HostName = 'GitLab'): string {
  const status = /\b(5\d\d)\b/.exec(c.message)?.[1]
  const op = /\bgit (fetch|clone|ls-remote|pull|push)\b/i.exec(c.message)?.[1]?.toLowerCase()
  const during = op ? ` ตอน git ${op}` : ''
  switch (c.category) {
    case 'upstream_http_5xx':
      return `${host} ตอบ ${status ?? '5xx'}${during}`
    case 'git_fetch':
      return `ติดต่อ ${host} ไม่ได้${during}`
    case 'git_auth':
      return `${host} ไม่ยอมรับสิทธิ์ของรันเนอร์${during}`
    case 'disk':
      return 'ดิสก์ของเครื่องรันเนอร์เต็มหรือเขียนไม่ได้'
    case 'agent_missing':
      return 'เครื่องรันเนอร์ไม่มีโปรแกรม AI (agent) ที่ต้องใช้'
    default:
      return 'รันเนอร์ทำงานนี้ไม่ได้'
  }
}

/** Why a round is blocked, for the half-hour notice: "รอบพัฒนาไม่เริ่ม เพราะ GitLab ใช้ไม่ได้". */
export function giveBackBlockedThai(category: GiveBackCategory, host: HostName = 'GitLab'): string {
  const why = ['git_fetch', 'upstream_http_5xx', 'git_auth'].includes(category)
    ? `${host} ใช้ไม่ได้`
    : category === 'disk'
      ? 'ดิสก์ของเครื่องรันเนอร์เต็ม'
      : category === 'agent_missing'
        ? 'เครื่องรันเนอร์ไม่มีโปรแกรม AI'
        : 'รันเนอร์ทำงานนี้ไม่ได้'
  return `รอบพัฒนาไม่เริ่ม เพราะ ${why}`
}

/** The cause in English (the portal's English locale): "GitLab answered 500 on git fetch". */
export function giveBackEnglish(c: Pick<GiveBackCause, 'category' | 'message'>, host: HostName = 'GitLab'): string {
  const status = /\b(5\d\d)\b/.exec(c.message)?.[1]
  const op = /\bgit (fetch|clone|ls-remote|pull|push)\b/i.exec(c.message)?.[1]?.toLowerCase()
  const during = op ? ` on git ${op}` : ''
  switch (c.category) {
    case 'upstream_http_5xx':
      return `${host} answered ${status ?? '5xx'}${during}`
    case 'git_fetch':
      return `Could not reach ${host}${during}`
    case 'git_auth':
      return `${host} refused the runner's access${during}`
    case 'disk':
      return "The runner's disk is full or read-only"
    case 'agent_missing':
      return 'The runner does not have the AI agent it needs'
    default:
      return 'The runner could not work this task'
  }
}
