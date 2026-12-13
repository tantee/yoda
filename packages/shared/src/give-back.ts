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
 * The category of a failed git command that talked to the code host (fetch, clone, ls-remote, push), read from git's
 * own lines of its stderr. Security review of 1.81.0 (M2): never from text the agent can choose. Lines the remote
 * sent (`remote: …`, which may echo file names) are skipped, and each rule matches a whole line in git's own wording
 * (after an optional `git <cmd> failed: ` the runner puts in front). Anything else is `other`.
 */
export function classifyGitRemote(stderr: string): GiveBackCategory {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^git [a-z-]+ failed: /, ''))
    .filter((l) => l && !/^remote:/i.test(l))
  const any = (re: RegExp) => lines.some((l) => re.test(l))
  const access = String.raw`^fatal: unable to access '[^'\n]*': `
  if (any(new RegExp(`${access}The requested URL returned error: 5\\d\\d$`)) || any(/^error: RPC failed; HTTP 5\d\d curl \d+/)) return 'upstream_http_5xx'
  if (
    any(new RegExp(`${access}The requested URL returned error: 40[13]$`)) ||
    any(/^fatal: Authentication failed for '[^'\n]*'$/) ||
    any(/^fatal: could not read (Username|Password) for '[^'\n]*': (terminal prompts disabled|No such device or address)$/) ||
    any(/^[^\s:]+: Permission denied \(publickey[^)]*\)\.$/) ||
    any(/^Host key verification failed\.$/)
  )
    return 'git_auth'
  if (
    any(new RegExp(`${access}(Could not resolve host: \\S+|Failed to connect to .+|Connection timed out.*|Operation timed out.*|Recv failure: .+|SSL .+|OpenSSL .+|gnutls_handshake\\(\\) failed: .+|Empty reply from server)$`)) ||
    any(/^ssh: (connect to host \S+ port \d+: .+|Could not resolve hostname \S+: .+)$/) ||
    any(/^fatal: the remote end hung up unexpectedly$/) ||
    any(/^fatal: early EOF$/) ||
    any(/^error: RPC failed; .+$/)
  )
    return 'git_fetch'
  return 'other'
}

/** The category of an error code of the file system (`ENOSPC`, …), or null. */
export const giveBackOfErrno = (code: unknown): GiveBackCategory | null => (code === 'ENOSPC' || code === 'EDQUOT' || code === 'EROFS' ? 'disk' : null)

/**
 * The category of an older runner's `runner_environment: …` reason (it sends no cause): only its git lines count.
 * @deprecated a 1.81 runner sends the category it read from structured fields.
 */
export const classifyGiveBack = classifyGitRemote

/**
 * A runner's give-backs of one cause in a row after which each further one counts as a failed run (a strike), so a
 * cause that never passes ends with the task back with people instead of retries without end (M2).
 */
export const GIVE_BACK_STRIKE_AFTER = 6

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
