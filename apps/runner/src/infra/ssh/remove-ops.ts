import { OPS_USER, REMOVE_OPS_KEY_ONLY, REMOVE_OPS_SCRIPT, type ReportSshJobInput, type SshJob } from '@yoda/shared'
import { shQuote } from './exec.js'
import { connectHost, type SshJobDeps } from './jobs.js'

type Job = Extract<SshJob, { kind: 'remove_ops' }>
type Report = Extract<ReportSshJobInput, { kind: 'remove_ops' }>

/**
 * 1.120.0: a retired or deleted server. Logs in as `yoda-ops` with the site key (the usual pinned host key and checks)
 * and runs the runner's own removal: with sudo, the sudoers file, the key and then the account go; without sudo, only
 * the key (the account stays until root removes it). Codes only are reported.
 */
export async function runRemoveOps(deps: SshJobDeps, job: Job): Promise<Report> {
  const base = { jobId: job.id, kind: 'remove_ops' as const, keyRemoved: false, sudoRemoved: false, accountRemoved: false, accountRemoving: false }
  if (job.host.login.loginUser !== OPS_USER || job.host.login.kind !== 'ssh_key') return { ...base, ok: false, outcome: 'no_login', error: 'not the yoda-ops key' }
  // The site key's base64 body: a `yoda-ops` Yoda did not make loses only that line (security review of #280, S5).
  const blob = (job.host.login.publicKey ?? '').trim().split(/\s+/)[1] ?? ''
  if (!/^[A-Za-z0-9+/=]{16,}$/.test(blob)) return { ...base, ok: false, outcome: 'no_login', error: 'no site key' }
  const opened = await connectHost(deps, job.host, 120)
  if (!opened.ok) {
    const outcome = opened.outcome === 'unreachable' || opened.outcome === 'auth_failed' || opened.outcome === 'host_key_changed' || opened.outcome === 'no_login' ? opened.outcome : 'failed'
    return { ...base, ok: false, outcome, error: outcome }
  }
  const { session } = opened.c
  try {
    const sudo = job.host.sudoMode === 'nopasswd'
    const r = sudo
      ? await session.exec(`sudo -n /bin/sh -c ${shQuote('exec /bin/sh -c "$0" yoda-remove "$1" </dev/null')} ${shQuote(REMOVE_OPS_SCRIPT)} ${shQuote(blob)}`, { timeoutMs: 60_000 })
      : await session.exec(`/bin/sh -c ${shQuote(REMOVE_OPS_KEY_ONLY)} yoda-remove ${shQuote(blob)}`, { timeoutMs: 30_000 })
    const keyRemoved = r.stdout.includes('@@key_removed@@')
    const sudoRemoved = r.stdout.includes('@@sudo_removed@@')
    // The account Yoda made goes a few seconds after this session ends: being removed, not removed (S5).
    const accountRemoving = r.stdout.includes('@@account_removing@@')
    const kept = r.stdout.includes('@@account_kept@@')
    // Re-check of #280, A2: done only when the script says the sudo file and the site key are really gone.
    const ok = sudo ? r.stdout.includes('@@ok@@') && !r.stdout.includes('@@fail') && keyRemoved && sudoRemoved : keyRemoved
    const outcome = !ok ? 'failed' : accountRemoving ? 'removed' : kept ? 'account_kept' : 'key_removed'
    deps.log(`yoda-runner: ssh remove ${OPS_USER} on ${job.host.assetId}: ${ok ? outcome : 'did not finish'}`)
    return { ...base, ok, outcome, keyRemoved, sudoRemoved, accountRemoved: false, accountRemoving, ...(ok ? {} : { error: 'failed' }) }
  } finally {
    await session.close().catch(() => undefined)
    opened.c.secrets.length = 0
  }
}
