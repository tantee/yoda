import { createHash, randomBytes } from 'node:crypto'
import {
  MASK,
  blockEdit,
  configPathProblem,
  newConfigDirectiveProblem,
  OPS_BACKUP_DIR,
  OPS_BACKUP_KEEP_DAYS,
  OPS_OUTPUT_MAX,
  OPS_REBOOT_WAIT_MINUTES,
  canonicalJson,
  commandProblem,
  maskValues,
  planProblems,
  protectedWritePath,
  secretLine,
  stepHosts,
  writeRoot,
  type BundleHost,
  type OpsCheck,
  type OpsHostResult,
  type OpsJob,
  type OpsPhase,
  type OpsProgressInput,
  type OpsStep,
  type OpsStepResult,
  type OpsStepStatus,
  type StepSpace,
  type ReportSshJobInput,
  type ResolvedPlan,
} from '@yoda/shared'
import { shQuote, type RunResult } from './exec.js'
import { connectHost, inBatches, reason, seenFingerprint, type Connected, type SshJobDeps } from './jobs.js'
import { runRemove } from './ops-remove.js'
import { runCheck3, runStep3, testConfigCopy } from './ops3.js'
import { opsLogWriter } from './ops-log.js'

/**
 * Plans on this infra runner (phase 2, §5, §7): a dry run (`ops_check`, every step in check mode) or one batch of an
 * approved plan (`ops_run`). No model here: every command is rendered by this file from the typed step catalogue in
 * `@yoda/shared`; the only text taken as is, a free `command`, is checked against the refused lists again here. The
 * plan hash is recomputed and must match. Every byte that leaves is masked: the exact values opened for the job (and
 * their encodings), then lines that still look like a secret.
 */

export type OpsDeps = SshJobDeps & {
  /** Sends finished steps and the step each host is on; answers whether the job still stands. */
  progress?: (input: OpsProgressInput) => Promise<{ active: boolean }>
  /** Waits (tests pass a fast clock). */
  sleep?: (ms: number) => Promise<void>
  /** How long a reboot may take before the host counts as not back. */
  rebootWaitMs?: number
  /** Tests: a fake connection instead of ssh (the real one is `connectHost`, with every phase 1 check). */
  connect?: typeof connectHost
  /** Phase 3: the lock-out guard's wait before the host undoes an sshd or firewall change itself (tests shorten it). */
  guardSeconds?: number
  /** Phase 3: a DICOM C-ECHO (tests pass a fake; the real one speaks DICOM from this runner). */
  dicomEcho?: (o: { host: string; port: number; calledAe: string; callingAe: string; timeoutMs: number }) => Promise<{ ok: boolean; detail: string }>
}

export const sleepFor = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// ---------------------------------------------------------------------------------------------------------------
// Masking and diffs
// ---------------------------------------------------------------------------------------------------------------

/**
 * The exact values opened for the job (and their encodings), then lines that name or look like a secret (`DB_PASS=`,
 * `MYSQL_PWD=`, a URL with a password…, shared `secretLine`); capped.
 */
export function maskOutput(text: string, secrets: readonly string[], max = OPS_OUTPUT_MAX): string {
  const masked = maskValues(text, secrets)
    .split('\n')
    .map((line) => (secretLine(line) ? '[hidden: looks like a secret]' : line))
    .join('\n')
  return masked.length > max ? `${masked.slice(0, max)}\n[… cut at ${Math.round(max / 1024)} KB]` : masked
}

const diffLine = (prefix: string, line: string) => `${prefix}${secretLine(line) ? '[hidden line: names a secret]' : line}`

/**
 * A unified diff of two texts: the common head and tail trimmed, the middle shown as one hunk with 3 lines of
 * context. Enough for config files; lines that name a secret are hidden on both sides.
 */
export function unifiedDiff(path: string, before: string | null, after: string): string {
  const a = before === null ? [] : before.split('\n')
  const b = after.split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  if (head === a.length && head === b.length) return ''
  const ctx = 3
  const from = Math.max(0, head - ctx)
  const aEnd = a.length - tail
  const bEnd = b.length - tail
  const aTo = Math.min(a.length, aEnd + ctx)
  const bTo = Math.min(b.length, bEnd + ctx)
  const out = [`--- ${before === null ? '/dev/null' : path}`, `+++ ${path}`, `@@ -${from + 1},${aTo - from} +${from + 1},${bTo - from} @@`]
  for (let i = from; i < head; i++) out.push(diffLine(' ', a[i]!))
  for (let i = head; i < aEnd; i++) out.push(diffLine('-', a[i]!))
  for (let i = head; i < bEnd; i++) out.push(diffLine('+', b[i]!))
  for (let i = aEnd; i < aTo; i++) out.push(diffLine(' ', a[i]!))
  return out.join('\n')
}

/** `file.edit`'s block edit lives in shared (the plan checks compose it too); re-exported for the tests. */
export { blockEdit }

export const sha256 = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex')

// ---------------------------------------------------------------------------------------------------------------
// One host's session: commands as the login or as root
// ---------------------------------------------------------------------------------------------------------------

export type HostCtx = {
  h: BundleHost
  c: Connected
  /** Runs a script as root (root login, sudo without a password, or sudo with the sealed password on stdin). */
  root: (script: string, timeoutMs?: number) => Promise<RunResult>
  user: (script: string, timeoutMs?: number) => Promise<RunResult>
  /** Files written in this run (newest last), for the automatic file rollback (§7.4). */
  written: { path: string; backup: string | null }[]
  reloaded: string[]
  failedBefore: string[] | null
  /**
   * Check mode only: files as the earlier steps of the plan would leave them, so a later step's diff and pre-image
   * are what the run will find (review of #210, M1).
   */
  virtual: Map<string, { exists: boolean; content: string; meta: string }>
  /** Check mode only: a private copy of the package lists `apt.update` refreshed, for the later simulations. */
  aptLists: string | null
  /** The dry run's expectations for this host (`ops_run`), by step id. */
  expect: Record<string, string> | null
  /** Phase 3: `file|service` of the dumps made (or, in check mode, that would be made) earlier for this host (O10). */
  dumps: Set<string>
  /** Phase 3: folders an earlier `storage.mount` of the plan mounts (check mode: not mounted yet). */
  mounts: Set<string>
  /** Phase 3: container folders an earlier `compose.mount` binds (check mode). */
  binds: Set<string>
}

/** The prefix that makes a script run as root for this host's login (never a password on a command line). */
export function becomeCommand(h: Pick<BundleHost, 'sudoMode' | 'login'>, script: string, hasSudoPassword: boolean): { command: string; stdinPassword: boolean } | null {
  const sh = `/bin/sh -c ${shQuote(`LC_ALL=C; export LC_ALL; ${script}`)}`
  if (h.login.loginUser === 'root' || h.sudoMode === 'root') return { command: sh, stdinPassword: false }
  if (h.sudoMode === 'nopasswd') return { command: `sudo -n ${sh}`, stdinPassword: false }
  if (h.sudoMode === 'password' && hasSudoPassword) return { command: `sudo -S -p '' ${sh}`, stdinPassword: true }
  return null
}

function hostCtx(h: BundleHost, c: Connected): HostCtx {
  return {
    h,
    c,
    root: async (script, timeoutMs = 600_000) => {
      const b = becomeCommand(h, script, !!c.sudoPassword)
      if (!b) return { code: 126, stdout: '', stderr: 'this login cannot become root', timedOut: false }
      return c.session.exec(b.command, { stdin: b.stdinPassword && c.sudoPassword ? `${c.sudoPassword}\n` : undefined, timeoutMs })
    },
    user: (script, timeoutMs = 600_000) => c.session.exec(`/bin/sh -c ${shQuote(`LC_ALL=C; export LC_ALL; ${script}`)}`, { timeoutMs }),
    written: [],
    reloaded: [],
    failedBefore: null,
    virtual: new Map(),
    aptLists: null,
    expect: null,
    dumps: new Set(),
    mounts: new Set(),
    binds: new Set(),
  }
}

export type StepOutcome = {
  status: OpsStepStatus
  exitCode: number | null
  changed: boolean | null
  command: string
  output: string
  diff: string | null
  note: string | null
  expect?: string | null
  /** 1.128.0: what a step that removes things gave back (run), or which items could not go and why (check). */
  space?: StepSpace | null
  /** Phase 3: an automatic rollback this step ran (compose images, a mount, a guarded change), logged as its own row. */
  rollback?: StepOutcome
  /** Phase 3: the lock-out guard could not get back in (the host outcome becomes `locked_out`). */
  lockedOut?: boolean
}

export const both = (r: RunResult) => [r.stdout, r.stderr].filter(Boolean).join(r.stdout && r.stderr ? '\n--- stderr ---\n' : '')
export const done = (r: RunResult, command: string, extra: Partial<StepOutcome> = {}): StepOutcome => ({
  status: r.code === 0 ? (extra.changed ? 'changed' : 'ok') : 'failed',
  exitCode: r.timedOut ? null : r.code,
  changed: extra.changed ?? null,
  command,
  output: `${both(r)}${r.timedOut ? '\n[timed out]' : ''}`,
  diff: extra.diff ?? null,
  note: extra.note ?? (r.timedOut ? 'timed out' : null),
})

const APT_ENV = 'DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l; export DEBIAN_FRONTEND NEEDRESTART_MODE;'
const APT_OPTS = '-q -o DPkg::Lock::Timeout=120'
const KEEP_CONFIG = '-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold'

/**
 * A fresh name for the dry run's private copy of the apt lists. Lowercase hex, never `mktemp`'s mixed-case letters
 * and digits: the path is in the step's command, and a mixed-case name looks like a key to `secretLine`, which then
 * hid the whole command (about half of all `mktemp` names). `mkdir` without `-p` refuses a name that already exists,
 * a symlink included, so the random name is as safe as `mktemp -d`'s.
 */
export const aptListsDir = () => `/var/tmp/yoda-apt-${randomBytes(8).toString('hex')}`

/** `N upgraded, M newly installed, K to remove` from apt-get (simulated or real). */
export function aptCounts(out: string): { upgraded: number; installed: number; removed: number } | null {
  const m = /(\d+) upgraded, (\d+) newly installed, (\d+) to remove/.exec(out)
  return m ? { upgraded: Number(m[1]), installed: Number(m[2]), removed: Number(m[3]) } : null
}

/** The packages a simulated upgrade would change (`Inst name [old] (new …)`). */
export function aptSimulated(out: string): string[] {
  return [...out.matchAll(/^Inst (\S+)/gm)].map((m) => m[1]!)
}

/**
 * What a simulated apt run would do, exactly: `install:pkg=ver …;remove:pkg …`, sorted. The dry run records it, and
 * the run refuses to go on when its own simulation differs (review of #210, M1: "14 packages" never become 40).
 */
export function aptPlan(out: string): { install: string[]; remove: string[]; text: string } {
  const install = [...out.matchAll(/^Inst (\S+) (?:\[[^\]]*\] )?\((\S+)/gm)].map((m) => `${m[1]}=${m[2]}`).sort()
  const remove = [...out.matchAll(/^Remv (\S+)/gm)].map((m) => m[1]!).sort()
  return { install, remove, text: `install:${install.join(' ')};remove:${remove.join(' ')}` }
}
/**
 * Reads an expectation back, or null when it is not one this runner wrote: every entry a package (and a version for
 * installs), so nothing core sends can become an apt option (re-review of #210, nit).
 */
const APT_INSTALL_ENTRY = /^[a-z0-9][a-z0-9+.-]*(:[a-z0-9-]+)?=[A-Za-z0-9.+~:-]+$/
const APT_REMOVE_ENTRY = /^[a-z0-9][a-z0-9+.-]*(:[a-z0-9-]+)?$/
export const parseAptPlan = (text: string): { install: string[]; remove: string[] } | null => {
  const m = /^install:(.*);remove:(.*)$/.exec(text)
  if (!m) return null
  const install = m[1]!.split(' ').filter(Boolean)
  const remove = m[2]!.split(' ').filter(Boolean)
  return install.every((e) => APT_INSTALL_ENTRY.test(e)) && remove.every((e) => APT_REMOVE_ENTRY.test(e)) ? { install, remove } : null
}

/**
 * apt in check mode changes nothing on the host (re-review of #210, N3): no update hooks (they run as root), and no
 * rewrite of the package cache files. `$L` is the private lists folder.
 */
// The config sits beside the lists folder: apt update removes files it does not know from the lists folder.
const APT_CHECK_CONF = `printf '%s\\n' '#clear APT::Update::Pre-Invoke;' '#clear APT::Update::Post-Invoke;' '#clear APT::Update::Post-Invoke-Success;' '#clear APT::Update::Post-Invoke-Stats;' > "$L/apt.conf"`
const APT_CHECK_OPTS = '-o Debug::NoLocking=1 -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache='

/**
 * A shell check that `$P` is exactly the path it names: no symlink anywhere on the way, the last part included
 * (review of #210, B2). Exit 4 otherwise. `realpath -m` resolves every symlink, so any difference is one.
 */
export const SAFE_PATH = `R=$(realpath -m -- "$P") || exit 4; if [ "$R" != "$P" ]; then echo 'the path goes through a symlink' >&2; exit 4; fi`
/** The path step note for exit 4. */
export const symlinkOutcome = (path: string, r: RunResult): StepOutcome => ({ status: 'failed', exitCode: r.code, changed: false, command: `check ${path}`, output: both(r), diff: null, note: 'refused: the path goes through a symlink' })

const pkgList = (p: string[] | undefined) => (p?.length ? ` ${p.map(shQuote).join(' ')}` : '')

/**
 * Reads a file for a diff: its owner, group, mode and content (at most 1 MB), or that it is missing. Only paths under
 * the write roots reach here (the plan rules, checked again on this runner), and never through a symlink. In check
 * mode a file an earlier step of the plan would write is read as that step left it.
 */
export async function readFile(x: HostCtx, path: string, mode: 'check' | 'run', allowed: (p: string) => boolean = (p) => !!writeRoot(p) && !protectedWritePath(p)): Promise<{ ok: true; exists: boolean; content: string; meta: string } | { ok: false; r: RunResult }> {
  if (!allowed(path)) return { ok: false, r: { code: 3, stdout: '', stderr: 'refused on the runner: not under a write root', timedOut: false } }
  const v = mode === 'check' ? x.virtual.get(path) : undefined
  if (v) return { ok: true, ...v }
  const q = shQuote(path)
  const r = await x.root(`P=${q}; ${SAFE_PATH}; if [ -f ${q} ]; then s=$(wc -c < ${q}); if [ "$s" -gt 1048576 ]; then echo @@toolarge@@; exit 0; fi; echo "@@exists@@ $(stat -c '%U %G %a' -- ${q})"; cat -- ${q}; elif [ -e ${q} ]; then echo @@notafile@@; else echo @@missing@@; fi`, 60_000)
  if (r.code !== 0) return { ok: false, r }
  const nl = r.stdout.indexOf('\n')
  const first = nl >= 0 ? r.stdout.slice(0, nl) : r.stdout
  if (first.startsWith('@@missing@@')) return { ok: true, exists: false, content: '', meta: '' }
  if (first.startsWith('@@exists@@')) return { ok: true, exists: true, content: r.stdout.slice(nl + 1), meta: first.slice(11).trim() }
  return { ok: false, r: { ...r, code: 3, stderr: first.includes('toolarge') ? 'the file is larger than 1 MB' : 'the path is not a regular file' } }
}

/**
 * Writes `content` to `path` as root: backup first (to the mirrored path under the backup folder; not `cp --parents`,
 * which GNU cp 9.1 on Debian 12 fails for an absolute source), a temp file in the same folder, owner and mode, then a
 * rename.
 */
export function writeScript(path: string, content: string, opts: { backupDir: string; expectSha: string | null; owner: string | null; group: string | null; mode: string | null; root?: string }): string {
  const q = shQuote(path)
  const root = opts.root ?? writeRoot(path)?.root ?? '/nonexistent'
  const b64 = Buffer.from(content, 'utf8').toString('base64')
  return [
    'set -e',
    'umask 077',
    `P=${q}`,
    SAFE_PATH,
    `B=${shQuote(opts.backupDir)}`,
    opts.expectSha ? `if [ -e "$P" ] && [ "$(sha256sum < "$P" | cut -d' ' -f1)" != ${shQuote(opts.expectSha)} ]; then echo 'the file changed since it was read' >&2; exit 3; fi` : `if [ -e "$P" ]; then echo 'the file appeared since it was read' >&2; exit 3; fi`,
    'if [ -e "$P" ]; then mkdir -p -- "$B$(dirname -- "$P")"; cp -a -- "$P" "$B$P"; echo "backup: $B$P"; fi',
    'D=$(dirname -- "$P"); mkdir -p -- "$D"',
    // Again after mkdir, for the folder too, and every folder from it up to the write root must be root's and not
    // writable by anyone else, so nobody can swap one for a symlink in between (re-review of #210, N8).
    SAFE_PATH,
    `P0="$P"; P="$D"; ${SAFE_PATH}; P="$P0"`,
    `W=${shQuote(root)}; X="$D"; while :; do if [ "$(stat -c '%u' -- "$X")" != 0 ] || [ -n "$(find "$X" -maxdepth 0 -perm /022)" ]; then echo "a folder on the way is not root's alone: $X" >&2; exit 4; fi; [ "$X" = "$W" ] && break; case "$X" in "$W"/*) X=$(dirname -- "$X");; *) echo 'outside the write root' >&2; exit 4;; esac; done`,
    'if [ -d "$P" ]; then echo "the path is a folder" >&2; exit 3; fi',
    'T=$(mktemp "$D/.yoda-XXXXXX")',
    `printf '%s' ${shQuote(b64)} | base64 -d > "$T"`,
    opts.owner ? `chown ${shQuote(`${opts.owner}:${opts.group ?? opts.owner}`)} "$T"` : 'if [ -e "$P" ]; then chown --reference="$P" "$T"; chown root "$T"; fi',
    opts.mode ? `chmod ${shQuote(opts.mode)} "$T"` : 'if [ -e "$P" ]; then chmod --reference="$P" "$T"; chmod u-s,g-s,go-w "$T"; else chmod 0644 "$T"; fi',
    'mv -fT -- "$T" "$P"',
    'echo "written: $P"',
  ].join('\n')
}

/** The owner and mode an edit leaves (`stat -c '%U %G %a'`): root's, no group or other write, no setuid or setgid. */
export function editMeta(meta: string): string {
  const [, group, mode] = meta.split(' ')
  const m = Number.parseInt(mode ?? '644', 8) & ~0o6022
  return `root ${group} ${m.toString(8)}`
}

/** What a written file looks like in the log: the script without the content. */
export const writeDisplay = (path: string, bytes: number) => `write ${path} (${bytes} bytes from the plan; backed up first)`

// ---------------------------------------------------------------------------------------------------------------
// The step catalogue, rendered (check mode and run mode)
// ---------------------------------------------------------------------------------------------------------------

export type StepCtx = { backupRoot: string; deps: OpsDeps; rebootLock: () => Promise<() => void>; job: OpsJob; steps: readonly OpsStep[] }

async function runStep(x: HostCtx, s: OpsStep, mode: 'check' | 'run', ctx: StepCtx): Promise<StepOutcome> {
  const backupDir = `${ctx.backupRoot}/${s.id}`
  switch (s.kind) {
    case 'compose.pull':
    case 'compose.up':
    case 'compose.mount':
    case 'db.dump':
    case 'vm.snapshot':
    case 'storage.mount':
    case 'storage.format':
    case 'ssh.config':
    case 'firewall.ufw':
    case 'app.dcm4chee.storage':
      return runStep3(x, s, mode, { ...ctx, backupDir })
    case 'remove.files':
    case 'remove.folder':
    case 'remove.images':
    case 'remove.packages':
    case 'journal.trim':
    case 'program':
    case 'aside.finish':
      return runRemove(x, s, mode, ctx)
    case 'apt.update': {
      const cmd = `apt-get ${APT_OPTS} update`
      if (mode === 'check') {
        // A private copy of the lists, refreshed, so the simulated upgrade after it shows what the run will install
        // (review of #210, M1). The system's own lists are untouched.
        const r = await x.root(
          // Private copies left by a runner that died before cleaning up are removed after a day.
          `set -e; find /var/tmp -maxdepth 1 -name 'yoda-apt-*' -type d -mtime +0 -exec rm -rf -- {} + 2>/dev/null || true; L=${aptListsDir()}; mkdir -m 700 -- "$L"; mkdir -p "$L/lists/partial"; cp -a /var/lib/apt/lists/. "$L/lists/" 2>/dev/null || true; rm -f "$L/lists/lock"; ${APT_CHECK_CONF}; ${APT_ENV} apt-get -q -c "$L/apt.conf" ${APT_CHECK_OPTS} -o Dir::State::Lists="$L/lists" update >&2; echo "@@lists@@ $L"`,
          600_000,
        )
        const m = /@@lists@@ (\/var\/tmp\/yoda-apt-[0-9a-f]{16})$/m.exec(r.stdout)
        if (r.code === 0 && m) x.aptLists = m[1]!
        return done({ ...r, stdout: r.stdout.replace(/@@lists@@.*\n?/, '') }, `${cmd} (into a private copy of the lists)`, { changed: false, note: r.code === 0 ? 'package lists refreshed for the dry run only' : null })
      }
      return done(await x.root(`${APT_ENV} ${cmd}`, 600_000), cmd, { changed: true })
    }
    case 'apt.upgrade':
    case 'apt.full-upgrade': {
      const verb = s.kind === 'apt.full-upgrade' ? 'full-upgrade' : s.params.packages?.length ? 'install --only-upgrade' : 'upgrade'
      const pkgs = s.kind === 'apt.upgrade' ? pkgList(s.params.packages) : ''
      if (mode === 'check') {
        const lists = x.aptLists ? ` -c ${shQuote(`${x.aptLists}/apt.conf`)} -o Dir::State::Lists=${shQuote(`${x.aptLists}/lists`)}` : ''
        const cmd = `apt-get -s ${APT_CHECK_OPTS}${lists} ${verb}${pkgs}`
        const r = await x.root(cmd, 300_000)
        const counts = aptCounts(r.stdout)
        const planned = aptPlan(r.stdout)
        const note = counts ? `${counts.upgraded} to upgrade${counts.installed ? `, ${counts.installed} new` : ''}${counts.removed ? `, ${counts.removed} to remove` : ''}${planned.install.length ? `: ${planned.install.slice(0, 12).join(' ')}${planned.install.length > 12 ? ' …' : ''}` : ''}` : null
        return { ...done(r, cmd, { changed: counts ? counts.upgraded + counts.installed + counts.removed > 0 : null, note }), expect: r.code === 0 ? planned.text : null }
      }
      // The run installs exactly what the dry run showed: the versions it simulated (upgrade), or a full-upgrade whose
      // own simulation must match (review of #210, M1). Anything else is "base changed".
      const want = x.expect?.[s.id] ? parseAptPlan(x.expect[s.id]!) : null
      if (!want) return { status: 'failed', exitCode: null, changed: false, command: `apt-get ${verb}`, output: x.expect?.[s.id] ? 'the dry-run result is not a package list this runner wrote' : 'no dry-run result for this step', diff: null, note: 'base changed: no dry run to compare with' }
      if (s.kind === 'apt.upgrade' && !want.install.length && !want.remove.length) return { status: 'ok', exitCode: 0, changed: false, command: `apt-get ${verb}${pkgs}`, output: '', diff: null, note: 'nothing to upgrade (as in the dry run)' }
      const exact = s.kind === 'apt.upgrade' ? `install --only-upgrade ${want.install.map(shQuote).join(' ')}` : 'full-upgrade'
      const sim = await x.root(`apt-get -s -o Debug::NoLocking=1 ${exact}`, 300_000)
      const now = aptPlan(sim.stdout)
      if (sim.code !== 0 || now.install.join(' ') !== [...want.install].sort().join(' ') || now.remove.join(' ') !== [...want.remove].sort().join(' ')) {
        return { status: 'failed', exitCode: sim.code, changed: false, command: `apt-get -s ${exact}`, output: both(sim), diff: null, note: 'base changed: apt would now change other packages than the dry run showed' }
      }
      const cmd = `apt-get ${APT_OPTS} -y ${KEEP_CONFIG} ${exact}`
      const r = await x.root(`${APT_ENV} echo '## upgradable before'; apt list --upgradable 2>/dev/null; echo '## ${verb}'; ${cmd}; rc=$?; [ -f /var/run/reboot-required ] && echo '*** System restart required ***'; exit $rc`, 45 * 60_000)
      const counts = aptCounts(r.stdout)
      const reboot = r.stdout.includes('*** System restart required ***')
      return done(r, cmd, { changed: counts ? counts.upgraded + counts.installed + counts.removed > 0 : true, note: `${counts ? `${counts.upgraded} upgraded` : ''}${reboot ? `${counts ? '; ' : ''}reboot required` : ''}` || null })
    }
    case 'apt.hold':
    case 'apt.unhold': {
      const held = await x.root('apt-mark showhold', 60_000)
      if (held.code !== 0) return done(held, 'apt-mark showhold')
      const now = new Set(held.stdout.split('\n').map((l) => l.trim()).filter(Boolean))
      const change = s.params.packages.filter((p) => (s.kind === 'apt.hold' ? !now.has(p) : now.has(p)))
      const cmd = `apt-mark ${s.kind === 'apt.hold' ? 'hold' : 'unhold'}${pkgList(s.params.packages)}`
      if (mode === 'check' || !change.length) return { status: change.length ? 'changed' : 'ok', exitCode: 0, changed: change.length > 0, command: cmd, output: held.stdout, diff: null, note: change.length ? `would change: ${change.join(' ')}` : 'already as wanted' }
      return done(await x.root(cmd, 120_000), cmd, { changed: true, note: change.join(' ') })
    }
    case 'file.backup': {
      const paths = s.params.paths.map(shQuote).join(' ')
      if (mode === 'check') {
        const cmd = `ls -ld -- ${paths}`
        const r = await x.root(
          `for P in ${paths}; do ${SAFE_PATH}; done; for p in ${paths}; do if [ -e "$p" ]; then ls -ld -- "$p"; else echo "missing: $p"; fi; done; echo "size: $(du -sk -- ${paths} 2>/dev/null | awk '{s+=$1} END {print s+0}') KB; free: $(df -Pk / | awk 'NR==2 {print $4}') KB"; echo "older backups (over 30 days): $(find /var/backups/yoda -mindepth 1 -maxdepth 1 -type d -mtime +30 2>/dev/null | wc -l)"`,
          60_000,
        )
        if (r.code === 4) return symlinkOutcome(s.params.paths.join(' '), r)
        const old = /older backups \(over 30 days\): (\d+)/.exec(r.stdout)?.[1]
        return done(r, cmd, { changed: false, note: [/missing: /.test(r.stdout) ? 'some paths are missing (they are skipped)' : '', old && old !== '0' ? `${old} backups over 30 days old in /var/backups/yoda` : ''].filter(Boolean).join('; ') || null })
      }
      const cmd = `cp -a -- <each path> ${backupDir}<path>`
      // Never through a symlink, and only when it fits: at most 1 GB, and half the free space (review of #210, L2).
      const r = await x.root(
        `set -e; umask 077; B=${shQuote(backupDir)}; for P in ${paths}; do ${SAFE_PATH}; done; need=$(du -sk -- ${paths} 2>/dev/null | awk '{s+=$1} END {print s+0}'); mkdir -p -- /var/backups/yoda; free=$(df -Pk /var/backups/yoda | awk 'NR==2 {print $4}'); if [ "$need" -gt 1048576 ] || [ $((need * 2)) -gt "$free" ]; then echo "too large to back up here: $need KB, $free KB free" >&2; exit 5; fi; mkdir -p -- "$B"; for p in ${paths}; do if [ -e "$p" ]; then mkdir -p -- "$B$(dirname -- "$p")"; cp -a -- "$p" "$B$p"; else echo "missing: $p"; fi; done; echo "backup: $B"; du -sk -- "$B" | cut -f1 | sed 's/$/ KB/'; cd "$B" && find . -type f | head -n 200 | while read -r f; do sha256sum -- "$f"; done`,
        600_000,
      )
      if (r.code === 4) return symlinkOutcome(s.params.paths.join(' '), r)
      return done(r, cmd, { changed: true, note: r.code === 5 ? 'too large to back up on this host' : `backup ${backupDir}` })
    }
    case 'file.write':
    case 'file.edit': {
      const path = s.params.path
      if (protectedWritePath(path) || !writeRoot(path)) return { status: 'failed', exitCode: null, changed: false, command: `write ${path}`, output: 'refused on the runner: not under a write root', diff: null, note: 'path not allowed' }
      const cur = await readFile(x, path, mode)
      if (!cur.ok) return cur.r.code === 4 ? symlinkOutcome(path, cur.r) : done(cur.r, `read ${path}`)
      // The pre-image the dry run saw; the run refuses a file that moved since (review of #210, M1).
      const pre = cur.exists ? `sha256:${sha256(cur.content)} ${cur.meta}` : 'missing'
      if (mode === 'run' && x.expect?.[s.id] !== pre) return { status: 'failed', exitCode: null, changed: false, command: `read ${path}`, output: '', diff: null, note: 'base changed: the file is not as in the dry run' }
      let next: string
      if (s.kind === 'file.write') next = s.params.content
      else {
        if (!cur.exists) return { status: 'failed', exitCode: null, changed: false, command: `edit ${path}`, output: 'the file does not exist', diff: null, note: 'file not found' }
        next = blockEdit(cur.content, s.params.marker, s.params.block, s.params.state, s.params.comment)
      }
      // The file as it ends up, against the file as it was: no step adds a config line the filter refuses, even split
      // across steps or around lines already there (re-review 2 of #210, R1). In check mode `cur` is the plan's own
      // earlier write, so every step's change is checked.
      const bad = configPathProblem(path) ?? newConfigDirectiveProblem(cur.exists ? cur.content : '', next, path)
      if (bad) return { status: 'failed', exitCode: null, changed: false, command: writeDisplay(path, Buffer.byteLength(next)), output: `refused on the runner: ${bad}`, diff: null, note: 'config line not allowed' }
      const [owner, group, fmode] = cur.meta.split(' ')
      // An edit keeps the file's group, but the owner becomes root and group or other write, setuid and setgid go
      // (re-review 2 of #210, nit 2).
      const wantMeta = s.kind === 'file.write' ? `${s.params.owner} ${s.params.group} ${s.params.mode.replace(/^0/, '')}` : editMeta(cur.meta)
      const contentChanged = !cur.exists || cur.content !== next
      const metaChanged = cur.exists && `${owner} ${group} ${fmode}` !== wantMeta
      const diff = contentChanged ? unifiedDiff(path, cur.exists ? cur.content : null, next) : ''
      const display = writeDisplay(path, Buffer.byteLength(next))
      if (!contentChanged && !metaChanged) return { status: 'ok', exitCode: 0, changed: false, command: display, output: '', diff: null, note: 'already as wanted', expect: pre }
      if (mode === 'check') {
        x.virtual.set(path, { exists: true, content: next, meta: wantMeta })
        return { status: 'changed', exitCode: 0, changed: true, command: display, output: '', diff: diff || null, note: cur.exists ? (metaChanged && !contentChanged ? `owner or mode to ${wantMeta}` : 'would change the file') : 'would create the file', expect: pre }
      }
      const script = writeScript(path, next, {
        backupDir: `${backupDir}/files`,
        expectSha: cur.exists ? sha256(cur.content) : null,
        owner: s.kind === 'file.write' ? s.params.owner : null,
        group: s.kind === 'file.write' ? s.params.group : null,
        mode: s.kind === 'file.write' ? s.params.mode : null,
      })
      const r = await x.root(script, 120_000)
      if (r.code === 0) x.written.push({ path, backup: cur.exists ? `${backupDir}/files${path}` : null })
      if (r.code === 4) return symlinkOutcome(path, r)
      return done(r, display, { changed: true, diff: diff || null, note: r.code === 3 ? 'the file changed since it was read (base changed)' : cur.exists ? `backup ${backupDir}/files${path}` : 'created' })
    }
    case 'config.test': {
      const f = s.params.file ? shQuote(s.params.file) : ''
      const cmd = {
        nginx: 'nginx -t',
        caddy: `caddy validate --config ${f}`,
        haproxy: `haproxy -c -f ${f}`,
        apache: 'apachectl configtest',
        sshd: 'sshd -t',
        compose: `docker compose -f ${f} config -q`,
      }[s.params.tool]
      // Check mode with files the plan writes earlier: the test runs on a temporary copy of the server's folder with
      // those files in it (the design's "nginx -t against the new files in a temp copy"), and the copy is removed.
      if (mode === 'check') {
        const copy = await testConfigCopy(x, s.params.tool, s.params.file)
        if (copy) return copy
      }
      const r = await x.root(s.params.file ? `P=${f}; ${SAFE_PATH}; ${cmd} 2>&1` : `${cmd} 2>&1`, 120_000)
      if (r.code === 4 && /symlink/.test(r.stderr)) return symlinkOutcome(s.params.file!, r)
      return done(r, cmd, { changed: false, note: mode === 'check' ? 'tests the files as they are now (the plan writes none of them)' : null })
    }
    case 'service.reload':
    case 'service.restart': {
      const u = shQuote(s.params.unit)
      const verb = s.kind === 'service.reload' ? 'reload' : 'restart'
      if (mode === 'check') {
        const cmd = `systemctl cat -- ${u}`
        const r = await x.root(`systemctl cat -- ${u} >/dev/null && echo "unit found; now: $(systemctl is-active -- ${u})"`, 60_000)
        return done(r, cmd, { changed: false, note: r.code === 0 ? `would ${verb}` : 'unit not found' })
      }
      const cmd = `systemctl ${verb} -- ${u}`
      const r = await x.root(`${cmd} && systemctl is-active -- ${u}`, 300_000)
      if (r.code === 0 && verb === 'reload') x.reloaded.push(s.params.unit)
      return done(r, cmd, { changed: true })
    }
    case 'reboot': {
      const cmd = 'systemctl reboot'
      if (mode === 'check') return { status: 'not_checked', exitCode: null, changed: null, command: cmd, output: '', diff: null, note: 'a reboot is not dry-run; it runs one host at a time in the real run' }
      // §8.4: one host at a time within the batch, then wait for SSH and a new boot id.
      const release = await ctx.rebootLock()
      try {
        const before = await x.user('cat /proc/sys/kernel/random/boot_id', 30_000)
        const bootId = before.stdout.trim()
        const r = await x.root("nohup /bin/sh -c 'sleep 2; systemctl reboot || /sbin/reboot' >/dev/null 2>&1 &", 60_000)
        if (r.code !== 0) return done(r, cmd)
        const sleep = ctx.deps.sleep ?? sleepFor
        const deadline = Date.now() + (ctx.deps.rebootWaitMs ?? OPS_REBOOT_WAIT_MINUTES * 60_000)
        await sleep(15_000)
        while (Date.now() < deadline) {
          const now = await x.user('cat /proc/sys/kernel/random/boot_id', 20_000)
          if (now.code === 0 && now.stdout.trim() && now.stdout.trim() !== bootId) {
            return { status: 'changed', exitCode: 0, changed: true, command: cmd, output: 'rebooted; SSH is back', diff: null, note: 'back after reboot' }
          }
          await sleep(10_000)
        }
        return { status: 'failed', exitCode: null, changed: true, command: cmd, output: `not back within ${OPS_REBOOT_WAIT_MINUTES} minutes`, diff: null, note: 'not_back' }
      } finally {
        release()
      }
    }
    case 'command': {
      const why = commandProblem(s.params.command)
      if (why) return { status: 'failed', exitCode: null, changed: false, command: s.params.command, output: `refused on the runner: ${why}`, diff: null, note: 'refused' }
      if (mode === 'check') return { status: 'not_checked', exitCode: null, changed: null, command: s.params.command, output: '', diff: null, note: 'a free command cannot be dry-run' }
      const r = s.params.asRoot ? await x.root(s.params.command, 30 * 60_000) : await x.user(s.params.command, 30 * 60_000)
      return done(r, s.params.command, { changed: true })
    }
  }
}

/** Units that are failed now (the baseline for `no-new-failed-units`). */
async function failedUnits(x: HostCtx): Promise<string[] | null> {
  const r = await x.root("systemctl list-units --state=failed --no-legend --plain 2>/dev/null | awk '{print $1}'", 60_000)
  return r.code === 0 ? r.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : null
}

async function runCheck(x: HostCtx, c: OpsCheck, deps: OpsDeps): Promise<StepOutcome> {
  switch (c.kind) {
    case 'compose.healthy':
    case 'dicom.echo':
    case 'dcm4chee.version':
    case 'http.check':
    case 'tls.minimum':
      return runCheck3(x, c, deps)
    case 'service.active': {
      const cmd = `systemctl is-active -- ${shQuote(c.unit)}`
      return done(await x.root(cmd, 60_000), cmd, { changed: false })
    }
    case 'port.listening': {
      const cmd = `ss -H -lnt sport = :${c.port}`
      const r = await x.root(`ss -H -lnt 'sport = :${c.port}' | grep -q . && echo listening`, 60_000)
      return done(r, cmd, { changed: false })
    }
    case 'no-new-failed-units': {
      const now = await failedUnits(x)
      const cmd = 'systemctl list-units --state=failed'
      if (!now) return { status: 'failed', exitCode: null, changed: false, command: cmd, output: 'could not list units', diff: null, note: null }
      const fresh = now.filter((u) => !(x.failedBefore ?? []).includes(u))
      return { status: fresh.length ? 'failed' : 'ok', exitCode: fresh.length ? 1 : 0, changed: false, command: cmd, output: now.join('\n'), diff: null, note: fresh.length ? `newly failed: ${fresh.join(' ')}` : 'no new failed units' }
    }
  }
}

/** §7.4: files written in this run are put back (newest first), then the units reloaded in this run are reloaded again. */
async function rollbackFiles(x: HostCtx): Promise<StepOutcome> {
  const lines: string[] = []
  for (const w of [...x.written].reverse()) {
    lines.push(w.backup ? `cp -a -- ${shQuote(w.backup)} ${shQuote(w.path)}` : `rm -f -- ${shQuote(w.path)}`)
  }
  for (const u of x.reloaded) lines.push(`systemctl reload -- ${shQuote(u)}`)
  const cmd = lines.join('; ')
  const r = await x.root(`set -e; ${cmd}`, 300_000)
  return done(r, `restore ${x.written.length} file(s)${x.reloaded.length ? `, reload ${x.reloaded.join(' ')}` : ''}`, { changed: true, note: r.code === 0 ? 'files restored' : 'the automatic rollback failed: restore by hand from the backup' })
}

// ---------------------------------------------------------------------------------------------------------------
// A job: every host of the dry run, or the hosts of one batch
// ---------------------------------------------------------------------------------------------------------------

/** The plan hash, as core computes it (sha256 of the canonical JSON). */
export const planHash = (plan: ResolvedPlan) => sha256(canonicalJson(plan))

/** A run's folder name under the backup folder: the run's id, or `check-<plan id>` for a dry run. */
const BACKUP_NAME = '????????-????-????-????-????????????'

/**
 * Removes this host's run folders under the backup folder older than `OPS_BACKUP_KEEP_DAYS` (review of #214, L5): file
 * backups, database dumps and guard scripts of old runs. Only folders named like a run; a failure changes nothing else.
 */
export async function pruneBackups(x: HostCtx): Promise<void> {
  const d = shQuote(OPS_BACKUP_DIR)
  await x
    .root(`[ -d ${d} ] && [ ! -L ${d} ] || exit 0; find ${d} -mindepth 1 -maxdepth 1 -type d \\( -name '${BACKUP_NAME}' -o -name 'check-${BACKUP_NAME}' \\) -mtime +${OPS_BACKUP_KEEP_DAYS - 1} -exec rm -rf -- {} + 2>/dev/null; exit 0`, 300_000)
    .catch(() => undefined)
}

/** The servers of this job that count as production: when the plan was made, or now (core says so with every job since 1.128.0). */
export const jobProduction = (job: Pick<OpsJob, 'plan' | 'production'>): string[] => [...new Set([...(job.plan.production ?? []), ...(job.production ?? [])])]

/** Why this runner refuses the whole job, or null: the hash, the catalogue's own rules (checked again here). */
export function opsJobProblem(job: OpsJob): string | null {
  if (planHash(job.plan) !== job.planHash) return 'the plan does not match its hash'
  const problems = planProblems({ ...job.plan, production: jobProduction(job), canary: job.plan.batches[0]?.[0], pauseBetween: job.plan.pauseBetween })
  if (problems.length) return `the plan breaks the catalogue rules (${problems[0]!.reason})`
  if (job.kind === 'ops_run' && !job.hosts.every((h) => job.plan.batches[job.batch]?.includes(h.assetId))) return 'a host is not in this batch'
  if (!job.hosts.every((h) => job.plan.targets.includes(h.assetId))) return 'a host is not a target of the plan'
  return null
}

export async function runOpsJob(deps: OpsDeps, job: OpsJob): Promise<Extract<ReportSshJobInput, { kind: 'ops_check' | 'ops_run' }>> {
  const mode = job.kind === 'ops_check' ? 'check' : 'run'
  const problem = opsJobProblem(job)
  if (problem) {
    deps.log(`yoda-runner: ssh ${job.kind} refused: ${problem}`)
    return { jobId: job.id, kind: job.kind, ok: false, error: problem, hosts: [], steps: [] }
  }
  const unsent: OpsStepResult[] = []
  let remoteStopped = false
  // Stop on first failure, or (phase 3, maxFailPercent) once more hosts failed than core's budget for this batch.
  let failures = 0
  const budget = job.kind === 'ops_run' ? (job.failBudget ?? 0) : 0
  const tooMany = () => failures > budget
  // §7.1 step 7: the whole masked log stays on this runner for 30 days (core keeps up to 1 MB per host and step).
  const keep = deps.opsLogDir ? opsLogWriter(deps.opsLogDir, job, deps.log) : null
  const current = new Map<string, string>()
  // Sends what finished and where each host is; the answer says whether to go on.
  const report = async (results: OpsStepResult[]) => {
    if (!deps.progress) {
      unsent.push(...results)
      if (deps.stillActive && !(await deps.stillActive().catch(() => false))) remoteStopped = true
      return
    }
    try {
      const { active } = await deps.progress({ jobId: job.id, steps: results, current: [...current].map(([assetId, stepId]) => ({ assetId, stepId })) })
      if (!active) remoteStopped = true
    } catch {
      unsent.push(...results)
    }
  }
  // One reboot at a time across the batch (§8.4).
  let rebootChain = Promise.resolve()
  const rebootLock = async () => {
    let release!: () => void
    const next = new Promise<void>((r) => (release = r))
    const prev = rebootChain
    rebootChain = prev.then(() => next)
    await prev
    return release
  }
  const root = `${OPS_BACKUP_DIR}/${job.kind === 'ops_run' ? job.runId : `check-${job.plan.planId}`}`

  const hostResults = await inBatches(job.hosts, Math.max(1, Math.min(deps.parallel, 5)), async (h): Promise<OpsHostResult> => {
    const result = (outcome: OpsHostResult['outcome'], error?: string): OpsHostResult => ({ assetId: h.assetId, outcome, ...(error ? { error: error.slice(0, 300) } : {}) })
    if (mode === 'run' && (remoteStopped || tooMany())) return result('stopped', 'not started')
    const opened = await (deps.connect ?? connectHost)(deps, h, mode === 'run' ? 3 * 3600 : 1800)
    if (!opened.ok) {
      if (mode === 'run') failures++
      const r = result(opened.outcome === 'partial' ? 'failed' : opened.outcome, opened.error)
      if (opened.outcome === 'host_key_changed') r.seenFingerprint = await seenFingerprint(h, deps.tools)
      return r
    }
    const x = hostCtx(h, opened.c)
    x.expect = job.kind === 'ops_run' ? (job.expect[h.assetId] ?? {}) : null
    const mask = (t: string) => maskOutput(t, x.c.secrets)
    const record = (stepId: string, kind: string, phase: OpsPhase, started: Date, o: StepOutcome): OpsStepResult => {
      keep?.({ assetId: h.assetId, stepId, kind, phase, status: o.status, exitCode: o.exitCode, command: maskOutput(o.command, x.c.secrets, 64 * 1024), output: maskOutput(o.output, x.c.secrets, 16 * 1024 * 1024), diff: o.diff === null ? null : maskOutput(o.diff, x.c.secrets, 16 * 1024 * 1024), note: o.note ? mask(o.note) : null, startedAt: started.toISOString(), endedAt: new Date().toISOString() })
      return {
      assetId: h.assetId,
      stepId,
      kind,
      phase,
      status: o.status,
      exitCode: o.exitCode,
      changed: o.changed,
      command: mask(o.command).slice(0, 8000),
      output: mask(o.output),
      diff: o.diff === null ? null : mask(o.diff),
      note: o.note ? mask(o.note).slice(0, 500) : null,
      expect: o.expect ?? null,
      space: o.space ?? null,
      startedAt: started.toISOString(),
      endedAt: new Date().toISOString(),
      }
    }
    try {
      if (mode === 'run') await pruneBackups(x)
      if (mode === 'run' && job.plan.verify.some((c) => c.kind === 'no-new-failed-units')) x.failedBefore = await failedUnits(x)
      const steps = job.plan.steps.filter((s) => stepHosts(s, job.plan.targets).includes(h.assetId))
      let failure: string | null = null
      let lockedOut = false
      let pending: OpsStepResult[] = []
      for (const s of steps) {
        current.set(h.assetId, s.id)
        await report(pending)
        pending = []
        // Stop on first failure (another host failed) or a person's stop: this host starts nothing new.
        if (mode === 'run' && (remoteStopped || tooMany())) return result('stopped', remoteStopped ? 'stopped by a person' : 'another host failed')
        const started = new Date()
        let o: StepOutcome
        try {
          o = await runStep(x, s, mode, { backupRoot: root, deps, rebootLock, job, steps: job.plan.steps })
        } catch (e) {
          o = { status: 'failed', exitCode: null, changed: null, command: s.kind, output: reason(e), diff: null, note: null }
        }
        if (o.exitCode === 255 && /Permission denied|Connection|Host key/i.test(o.output)) o.note = o.note ?? 'the SSH connection failed'
        pending.push(record(s.id, s.kind, mode, started, o))
        if (o.rollback) pending.push(record('rollback', 'rollback', 'rollback', new Date(), o.rollback))
        if (o.lockedOut) lockedOut = true
        if (o.status === 'failed') {
          failure = `${s.id}: ${o.note ?? `exit ${o.exitCode ?? '?'}`}`
          if (mode === 'run') {
            failures++
            // §7.4: a failed config test or reload puts the files of this run back at once.
            if ((s.kind === 'config.test' || s.kind === 'service.reload') && x.written.length) {
              const rs = new Date()
              pending.push(record('rollback', 'rollback', 'rollback', rs, await rollbackFiles(x)))
            }
            break
          }
        }
      }
      if (mode === 'run' && !failure) {
        for (const [i, c] of job.plan.verify.entries()) {
          const started = new Date()
          const o = await runCheck(x, c, deps)
          pending.push(record(`verify-${i + 1}`, c.kind, 'verify', started, o))
          if (o.status === 'failed') failure = failure ?? `verify-${i + 1}: ${o.note ?? 'failed'}`
        }
        if (failure) {
          failures++
          if (x.reloaded.length && x.written.length) pending.push(record('rollback', 'rollback', 'rollback', new Date(), await rollbackFiles(x)))
        }
      }
      current.delete(h.assetId)
      await report(pending)
      if (failure) {
        if (lockedOut) return result('locked_out', failure)
        const notBack = /not_back/.test(failure)
        const based = /base changed/.test(failure)
        return result(notBack ? 'not_back' : based ? 'base_changed' : 'failed', failure)
      }
      return result('ok')
    } catch (e) {
      if (mode === 'run') failures++
      return result('failed', reason(e))
    } finally {
      current.delete(h.assetId)
      if (x.aptLists) await x.root(`rm -rf -- ${shQuote(x.aptLists)}`, 60_000).catch(() => undefined)
      await x.c.session.close().catch(() => undefined)
      x.c.secrets.length = 0
    }
  })
  const skipped: OpsHostResult[] = job.skipped.map((s) => ({ assetId: s.assetId, outcome: s.outcome }))
  return { jobId: job.id, kind: job.kind, ok: true, hosts: [...hostResults, ...skipped], steps: unsent.slice(0, 200) }
}

/** For tests: the mask placeholder. */
export { MASK }
