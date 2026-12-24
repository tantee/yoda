import { OPS_USER, REMOVE_OPS_KEY_ONLY, REMOVE_OPS_SCRIPT, type ReportSshJobInput, type SshJob } from '@yoda/shared'
import { shQuote } from './exec.js'
import { connectHost, type SshJobDeps } from './jobs.js'

type Job = Extract<SshJob, { kind: 'remove_ops' }>
type Report = Extract<ReportSshJobInput, { kind: 'remove_ops' }>

/**
 * 1.119.0: a retired or deleted server. Logs in as `yoda-ops` with the site key (the usual pinned host key and checks)
 * and runs the runner's own removal: with sudo, the sudoers file, the key and then the account go; without sudo, only
 * the key (the account stays until root removes it). Codes only are reported.
 */
export async function runRemoveOps(deps: SshJobDeps, job: Job): Promise<Report> {
  const base = { jobId: job.id, kind: 'remove_ops' as const, keyRemoved: false, sudoRemoved: false, accountRemoved: false }
  if (job.host.login.loginUser !== OPS_USER || job.host.login.kind !== 'ssh_key') return { ...base, ok: false, outcome: 'no_login', error: 'not the yoda-ops key' }
  const opened = await connectHost(deps, job.host, 120)
  if (!opened.ok) {
    const outcome = opened.outcome === 'unreachable' || opened.outcome === 'auth_failed' || opened.outcome === 'host_key_changed' || opened.outcome === 'no_login' ? opened.outcome : 'failed'
    return { ...base, ok: false, outcome, error: outcome }
  }
  const { session } = opened.c
  try {
    const r =
      job.host.sudoMode === 'nopasswd'
        ? await session.exec(`sudo -n /bin/sh -c ${shQuote('exec /bin/sh -c "$0" yoda-remove </dev/null')} ${shQuote(REMOVE_OPS_SCRIPT)}`, { timeoutMs: 60_000 })
        : await session.exec(REMOVE_OPS_KEY_ONLY, { timeoutMs: 30_000 })
    const keyRemoved = r.stdout.includes('@@key_removed@@')
    const sudoRemoved = r.stdout.includes('@@sudo_removed@@')
    const accountRemoved = r.stdout.includes('@@account_removing@@')
    const ok = job.host.sudoMode === 'nopasswd' ? r.stdout.includes('@@ok@@') : keyRemoved
    deps.log(`yoda-runner: ssh remove ${OPS_USER} on ${job.host.assetId}: ${ok ? (accountRemoved ? 'removed' : 'key removed') : 'did not finish'}`)
    return { ...base, ok, outcome: ok ? (accountRemoved ? 'removed' : 'key_removed') : 'failed', keyRemoved, sudoRemoved, accountRemoved, ...(ok ? {} : { error: 'failed' }) }
  } finally {
    await session.close().catch(() => undefined)
    opened.c.secrets.length = 0
  }
}
