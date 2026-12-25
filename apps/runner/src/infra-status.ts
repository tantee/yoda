import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { scrub } from './git.js'

/**
 * 1.124.0: what the infra runner's service says about itself, in its own user's home: which process it is, when Yoda last
 * answered it, and its recent log lines. Only processes of that same user read it: the menu, doctor, and the check
 * after an update (`contactProblem`). Root never opens it (infra-update.ts): it runs the check as the infra user and
 * takes the exit code.
 */
export const InfraStatus = z.object({
  pid: z.number().int(),
  version: z.string().max(64),
  startedAt: z.string(),
  contactAt: z.string().nullable(),
  recent: z.array(z.string().max(1000)).max(200),
})
export type InfraStatus = z.infer<typeof InfraStatus>

export const infraStatusPath = (home = homedir()) => join(home, '.local', 'state', 'yoda-runner-infra', 'status.json')

export function readInfraStatus(path = infraStatusPath()): InfraStatus | null {
  try {
    const parsed = InfraStatus.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

const RECENT = 200
/** The runner logs none of these; if a line ever holds one, the menu and this file do not. */
const masked = (text: string) => scrub(text).replace(/yoda_(rt|pat)_[A-Za-z0-9_-]+/g, 'yoda_$1_***').replace(/YODA-PEER-[A-Za-z0-9_-]+/g, 'YODA-PEER-***')

/** Keeps the status file: every log line and contact goes in, written at most once a second. A failure to write is ignored. */
export function infraStatusWriter(o: { version: string; path?: string; pid?: number; now?: () => Date }) {
  const path = o.path ?? infraStatusPath()
  const now = o.now ?? (() => new Date())
  const status: InfraStatus = { pid: o.pid ?? process.pid, version: o.version, startedAt: now().toISOString(), contactAt: null, recent: readInfraStatus(path)?.recent ?? [] }
  let timer: NodeJS.Timeout | null = null
  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = null
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      rmSync(`${path}.new`, { force: true })
      writeFileSync(`${path}.new`, `${JSON.stringify(status)}\n`, { mode: 0o600, flag: 'wx' })
      renameSync(`${path}.new`, path)
    } catch {
      // Only shown by the menu; an update then sees no contact and puts the previous version back.
    }
  }
  const soon = () => {
    timer ??= setTimeout(flush, 1000)
    timer.unref()
  }
  flush()
  return {
    line(text: string) {
      status.recent = [...status.recent, `${now().toISOString().slice(0, 19).replace('T', ' ')} ${masked(text)}`.slice(0, 1000)].slice(-RECENT)
      soon()
    },
    contact() {
      const first = status.contactAt === null
      status.contactAt = now().toISOString()
      if (first) flush()
      else soon()
    },
    flush,
  }
}

/** Why process `pid` is not version `version` in contact with Yoda, or null (`yoda-runner infra-contact PID VERSION`). */
export function contactProblem(pid: number, version: string, status = readInfraStatus()): string | null {
  if (!status) return 'the service has written no status'
  if (status.pid !== pid) return `the status is of process ${status.pid}, not ${pid}`
  if (status.version !== version) return `the service runs ${status.version}, not ${version}`
  return status.contactAt ? null : 'the service has not reached Yoda yet'
}
