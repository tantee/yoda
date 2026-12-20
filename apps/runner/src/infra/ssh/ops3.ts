import {
  NETWORK_FS,
  OPS_BACKUP_DIR,
  OPS_GUARD_SECONDS,
  composeFileProblem,
  credentialsFileProblem,
  dataImage,
  dcm4cheeAddStorage,
  dcm4cheeKeepsStorages,
  dcm4cheeStorages,
  dcm4cheeWriteStorage,
  mountOptionProblem,
  mountSourceProblem,
  mountTargetProblem,
  sshdConfigProblems,
  ufwCommand,
  ufwRuleProblems,
  type ConfigTestTool,
  type OpsCheck,
  type OpsStep,
  OPS_BACKUP_KEEP_DAYS,
  stepHosts,
} from '@yoda/shared'
import YAML from 'yaml'
import { shQuote, type RunResult } from './exec.js'
import { cEcho } from './dicom.js'
import { SAFE_PATH, both, done, editMeta, readFile, sha256, sleepFor, symlinkOutcome, unifiedDiff, writeDisplay, writeScript, type HostCtx, type OpsDeps, type StepCtx, type StepOutcome } from './ops.js'

/**
 * Phase 3 of the step catalogue on the infra runner (docs/design/2026-12-19-infra-ssh-operations.md §7.3, §7.4, §11):
 * compose (pull, pinned up with a health wait and the previous images back on failure, a bind mount), a database
 * dump and a VM snapshot before an upgrade (O10; backups stay on the host or in Proxmox, never in core), storage (a
 * mount with fstab and a write test, formatting an empty disk only), sshd and firewall changes under the lock-out
 * guard, and the dcm4chee storage descriptor (O15). Every command is rendered here from the typed step; the shared
 * rules are checked again before anything runs.
 */

type Mode = 'check' | 'run'
type Ctx = StepCtx & { backupDir: string }

const fail = (command: string, note: string, output = ''): StepOutcome => ({ status: 'failed', exitCode: null, changed: false, command, output, diff: null, note })
const okNote = (command: string, note: string, output = '', changed: boolean | null = false): StepOutcome => ({ status: changed ? 'changed' : 'ok', exitCode: 0, changed, command, output, diff: null, note })

/** The folder a compose file's writes are checked up to (`/srv` or `/opt`): every folder on the way is root's alone. */
const composeRoot = (file: string) => `/${file.split('/')[1]}`
const composeAllowed = (p: string) => !composeFileProblem(p)
const dc = (file: string) => `docker compose -f ${shQuote(file)}`
const svcList = (s: readonly string[] | undefined) => (s?.length ? ` ${s.map(shQuote).join(' ')}` : '')

// ---------------------------------------------------------------------------------------------------------------
// Compose file edits (YAML, comments kept)
// ---------------------------------------------------------------------------------------------------------------

const YAML_OUT = { lineWidth: 0 } as const

/** The compose file with the services' `image:` set to the pinned references. */
export function composeSetImages(text: string, images: Record<string, string>): { ok: true; text: string } | { ok: false; why: string } {
  const doc = YAML.parseDocument(text)
  if (doc.errors.length) return { ok: false, why: 'the compose file is not valid YAML' }
  for (const [svc, ref] of Object.entries(images)) {
    if (!doc.hasIn(['services', svc])) return { ok: false, why: `no service ${svc} in the compose file` }
    doc.setIn(['services', svc, 'image'], ref)
  }
  return { ok: true, text: doc.toString(YAML_OUT) }
}

/** The compose file with one more `volumes:` entry for a service (refused when the container folder is bound already). */
export function composeAddVolume(text: string, service: string, source: string, target: string, readOnly: boolean): { ok: true; text: string } | { ok: false; why: string } {
  const doc = YAML.parseDocument(text)
  if (doc.errors.length) return { ok: false, why: 'the compose file is not valid YAML' }
  if (!doc.hasIn(['services', service])) return { ok: false, why: `no service ${service} in the compose file` }
  const vols = doc.getIn(['services', service, 'volumes'])
  const entry = `${source}:${target}${readOnly ? ':ro' : ''}`
  if (vols === undefined || vols === null) {
    doc.setIn(['services', service, 'volumes'], doc.createNode([entry]))
    return { ok: true, text: doc.toString(YAML_OUT) }
  }
  if (!YAML.isSeq(vols)) return { ok: false, why: 'the service volumes are not a list' }
  for (const v of vols.items) {
    const js = YAML.isNode(v) ? v.toJSON() : v
    const t = typeof js === 'string' ? js.split(':')[1] : (js as { target?: string })?.target
    if (t && t.replace(/\/+$/, '') === target.replace(/\/+$/, '')) return { ok: false, why: `${target} is already bound in ${service}` }
  }
  vols.add(doc.createNode(entry))
  return { ok: true, text: doc.toString(YAML_OUT) }
}

/** Reads a compose file (or its check-mode state), compares the dry run's pre-image in a run. */
async function composeFile(x: HostCtx, file: string, mode: Mode, stepId: string): Promise<{ ok: true; content: string; meta: string; pre: string } | { ok: false; o: StepOutcome }> {
  if (composeFileProblem(file)) return { ok: false, o: fail(`read ${file}`, 'refused on the runner: not a compose file under /srv or /opt') }
  const cur = await readFile(x, file, mode, composeAllowed)
  if (!cur.ok) return { ok: false, o: cur.r.code === 4 ? symlinkOutcome(file, cur.r) : done(cur.r, `read ${file}`) }
  if (!cur.exists) return { ok: false, o: fail(`read ${file}`, 'the compose file does not exist') }
  const pre = `sha256:${sha256(cur.content)} ${cur.meta}`
  if (mode === 'run' && x.expect?.[stepId] !== undefined && x.expect[stepId] !== pre) return { ok: false, o: fail(`read ${file}`, 'base changed: the compose file is not as in the dry run') }
  return { ok: true, content: cur.content, meta: cur.meta, pre }
}

/** `docker compose config -q` of a new version of the file, from a temporary copy beside nothing (removed after). */
async function composeConfigTest(x: HostCtx, file: string, content: string): Promise<RunResult> {
  const dir = file.slice(0, file.lastIndexOf('/'))
  const b64 = Buffer.from(content, 'utf8').toString('base64')
  return x.root(`set -e; umask 077; T=$(mktemp -d /var/tmp/yoda-compose-XXXXXX); printf '%s' ${shQuote(b64)} | base64 -d > "$T/compose.yml"; rc=0; docker compose -f "$T/compose.yml" --project-directory ${shQuote(dir)} config -q 2>&1 || rc=$?; rm -rf -- "$T"; exit $rc`, 120_000)
}

/** Writes a compose file the way the file steps write (backup, temp file, owner and mode kept root's, rename). */
async function writeCompose(x: HostCtx, file: string, before: string, meta: string, next: string, backupDir: string): Promise<RunResult> {
  const [, group, mode] = editMeta(meta).split(' ')
  return x.root(writeScript(file, next, { backupDir: `${backupDir}/files`, expectSha: sha256(before), owner: 'root', group: group ?? 'root', mode: (mode ?? '644').padStart(4, '0'), root: composeRoot(file) }), 120_000)
}

/** What each service of a compose project runs now: `service → { ref, id }` (image reference and image id). */
async function runningImages(x: HostCtx, file: string): Promise<Map<string, { ref: string; id: string }>> {
  // `docker inspect` with a format prints only these fields (never the environment).
  const r = await x.root(`${dc(file)} ps -a -q | xargs -r docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}} {{.Config.Image}} {{.Image}}'`, 60_000)
  const out = new Map<string, { ref: string; id: string }>()
  if (r.code !== 0) return out
  for (const line of r.stdout.split('\n')) {
    const [svc, ref, id] = line.trim().split(' ')
    if (svc && ref && id && /^sha256:[a-f0-9]{64}$/.test(id) && !out.has(svc)) out.set(svc, { ref, id })
  }
  return out
}

/** Every container of the services running, and healthy where it has a health check; waits up to `seconds`. */
async function waitHealthy(x: HostCtx, file: string, services: readonly string[] | undefined, seconds: number, deps: OpsDeps): Promise<{ ok: boolean; detail: string }> {
  const sleep = deps.sleep ?? sleepFor
  const deadline = Date.now() + seconds * 1000
  let last = ''
  for (;;) {
    const r = await x.root(`${dc(file)} ps -a -q${svcList(services)} | xargs -r docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}'`, 60_000)
    const rows = r.stdout
      .split('\n')
      .map((l) => l.trim().split(' '))
      .filter((p) => p.length === 3)
    last = rows.map((p) => p.join(' ')).join('\n')
    if (r.code === 0 && rows.length) {
      const bad = rows.find(([, state, health]) => state === 'exited' || state === 'dead' || health === 'unhealthy')
      if (bad) return { ok: false, detail: `${bad[0]}: ${bad[1]}${bad[2] !== 'none' ? ` (${bad[2]})` : ''}\n${last}` }
      if (rows.every(([, state, health]) => state === 'running' && (health === 'healthy' || health === 'none'))) return { ok: true, detail: last }
    }
    if (Date.now() >= deadline) return { ok: false, detail: `not healthy within ${seconds} s\n${last}` }
    await sleep(5000)
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The lock-out guard (§7.3): sshd and firewall changes
// ---------------------------------------------------------------------------------------------------------------

/** Reload sshd, with or without systemd. */
const RELOAD_SSH = 'if [ -d /run/systemd/system ]; then systemctl reload ssh 2>/dev/null || systemctl reload sshd; elif [ -f /run/sshd.pid ]; then kill -HUP "$(cat /run/sshd.pid)"; else pkill -HUP -x sshd; fi'

/**
 * Runs `apply` under the lock-out guard: first an on-host timer that runs `revert` in `seconds` (systemd-run, or a
 * detached sleeper without systemd), so the host undoes the change by itself even when nobody can log in any more;
 * then the change; then a fresh login (every exec is a new SSH connection) as the login and as root. Only when both
 * work is the timer cancelled. When they fail, the runner waits for the timer and logs in again to confirm the change
 * was undone (`locked_out` when it still cannot).
 */
async function underGuard(x: HostCtx, ctx: Ctx, revert: string, apply: () => Promise<StepOutcome>): Promise<StepOutcome> {
  const seconds = ctx.deps.guardSeconds ?? OPS_GUARD_SECONDS
  const unit = `yoda-guard-${ctx.job.id.slice(0, 8)}-${Math.random().toString(16).slice(2, 8)}`
  const g = `${ctx.backupDir}/guard.sh`
  // The script leaves a mark when it starts and another when it has finished, so a cancel that comes too late is seen
  // and waits for the revert to end instead of stopping it halfway (re-review of #214, R1).
  const b64 = Buffer.from(`#!/bin/sh\ntouch ${shQuote(`${g}.fired`)}\n${revert}\ntouch ${shQuote(`${g}.done`)}\n`, 'utf8').toString('base64')
  const arm = await x.root(
    [
      'set -e',
      'umask 077',
      `mkdir -p -- ${shQuote(ctx.backupDir)}`,
      `printf '%s' ${shQuote(b64)} | base64 -d > ${shQuote(g)}`,
      `chmod 0700 ${shQuote(g)}`,
      `if command -v systemd-run >/dev/null 2>&1 && [ -d /run/systemd/system ]; then systemd-run --quiet --unit=${unit} --on-active=${seconds} /bin/sh ${shQuote(g)}; echo "@@guard@@ systemd ${unit}"; else nohup setsid /bin/sh -c ${shQuote(`sleep ${seconds} && /bin/sh ${g}`)} >/dev/null 2>&1 & echo $! > ${shQuote(`${g}.pid`)}; echo "@@guard@@ sleeper $(cat ${shQuote(`${g}.pid`)})"; fi`,
    ].join('\n'),
    60_000,
  )
  if (arm.code !== 0 || !arm.stdout.includes('@@guard@@')) return { ...done(arm, 'arm the lock-out guard'), status: 'failed', note: 'the lock-out guard could not be armed: nothing changed' }
  // Only the timer is stopped, never a revert that already runs (its service, or the sleeper's child, which outlives
  // the killed parent). A revert that started is waited for: "fired" once it finished, "firing" if it still runs.
  const disarm = [
    `systemctl stop ${unit}.timer >/dev/null 2>&1 || true`,
    `if [ -f ${shQuote(`${g}.pid`)} ]; then kill "$(cat ${shQuote(`${g}.pid`)})" 2>/dev/null || true; rm -f -- ${shQuote(`${g}.pid`)}; sleep 1; fi`,
    `if [ -e ${shQuote(`${g}.fired`)} ] || systemctl is-active -q ${unit}.service 2>/dev/null; then i=0; while [ ! -e ${shQuote(`${g}.done`)} ] && [ "$i" -lt 90 ]; do sleep 1; i=$((i+1)); done; if [ -e ${shQuote(`${g}.done`)} ]; then echo fired; else echo firing; fi; else echo disarmed; fi`,
  ].join('; ')
  const o = await apply()
  if (o.status === 'failed') {
    // The change failed while the session still works: undo it now and cancel the timer.
    const back = await x.root(`/bin/sh ${shQuote(g)}; ${disarm}`, 120_000)
    return { ...o, rollback: done(back, 'lock-out guard: put back now', { changed: true, note: back.code === 0 ? 'undone at once (the change failed)' : 'the undo failed: the guard timer stays armed' }) }
  }
  const sleep = ctx.deps.sleep ?? sleepFor
  // A reload restarts sshd's listener; a login refused in that moment is tried again (up to three tries, 2 s apart,
  // within the first half of the guard's time) before the change counts as a lock-out.
  const probe = async () => {
    const until = Date.now() + (seconds * 1000) / 2
    for (let i = 0; i < 3; i++) {
      if (i) {
        if (Date.now() + 2000 > until) break
        await sleep(2000)
      }
      if ((await x.user('true', 30_000)).code === 0 && (await x.root('true', 30_000)).code === 0) return true
    }
    return false
  }
  if (await probe()) {
    for (let i = 0; i < 3; i++) {
      const d = await x.root(disarm, 150_000)
      if (d.code === 0 && /^firing$/m.test(d.stdout)) {
        // The revert started and did not finish in 90 s: neither the change nor the old state can be vouched for.
        return { ...o, status: 'failed', note: 'the lock-out guard started putting the change back before it could be cancelled, and has not finished: check the host', rollback: { status: 'failed', exitCode: null, changed: true, command: `guard timer ${unit}`, output: '', diff: null, note: 'the revert is still running or stopped: check the files and reload the service by hand' } }
      }
      if (d.code === 0 && /^fired$/m.test(d.stdout)) {
        // The timer ran before the cancel: the host put the change back.
        return { ...o, status: 'failed', note: 'the lock-out guard put the change back before it could be cancelled (the new login came late): run the plan again', rollback: { status: 'changed', exitCode: null, changed: true, command: `guard timer ${unit}`, output: '', diff: null, note: 'reverted by the host' } }
      }
      if (d.code === 0 && /^disarmed$/m.test(d.stdout)) return { ...o, note: `${o.note ? `${o.note}; ` : ''}a new login works (lock-out guard cancelled)` }
      await sleep(5000)
    }
    // The timer could not be cancelled (security review of #214, L2): the host will undo the good change, so the step
    // is not reported applied. Wait for the timer and check a login still works.
    await sleep((seconds + 20) * 1000)
    const backIn = await probe()
    return {
      ...o,
      status: 'failed',
      note: `the lock-out guard could not be cancelled: the host put the change back after ${seconds} s (run the plan again)`,
      rollback: { status: backIn ? 'changed' : 'failed', exitCode: null, changed: true, command: `guard timer ${unit}`, output: '', diff: null, note: backIn ? 'reverted by the host' : 'no login after the revert: use the console' },
      lockedOut: !backIn,
    }
  }
  await sleep((seconds + 20) * 1000)
  const backIn = await probe()
  return {
    ...o,
    status: 'failed',
    note: backIn ? 'a new login failed after the change: the lock-out guard put it back' : `locked out: a new login failed and still fails after the guard's ${seconds} s`,
    rollback: { status: backIn ? 'changed' : 'failed', exitCode: null, changed: true, command: `guard timer ${unit}`, output: '', diff: null, note: backIn ? 'reverted by the host' : 'the host may not have reverted: use the console' },
    lockedOut: !backIn,
  }
}

/**
 * sshd keeps the first value it reads and reads the drop-ins in name order, so Yoda's comes first (`00-`) and beats
 * cloud-init's `50-cloud-init.conf` (security review of #214, L4).
 */
const sshDropIn = (marker: string) => `/etc/ssh/sshd_config.d/00-yoda-${marker}.conf`

async function sshConfig(x: HostCtx, s: Extract<OpsStep, { kind: 'ssh.config' }>, mode: Mode, ctx: Ctx): Promise<StepOutcome> {
  const path = sshDropIn(s.params.marker)
  const bad = sshdConfigProblems(s.params.block)
  if (bad.length) return fail(`write ${path}`, `refused on the runner: ${bad[0]}`)
  // A Match block would capture the lines sshd_config has after its Include: `Match all` ends it (L4).
  const matchAll = /^\s*Match\b/im.test(s.params.block) ? 'Match all\n' : ''
  const content = `# Written by Yoda (${s.id}); the lock-out guard tested a new login after it.\n${s.params.block.trim()}\n${matchAll}`
  const q = shQuote(path)
  const b64 = Buffer.from(content, 'utf8').toString('base64')
  // The drop-ins only count when sshd_config includes the folder (Debian and Ubuntu do, at the top).
  const read = await x.root(
    `P=${q}; ${SAFE_PATH}; grep -Eq '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\\.d/\\*\\.conf' /etc/ssh/sshd_config || { echo 'sshd_config does not include sshd_config.d/*.conf' >&2; exit 3; }; if [ -f ${q} ]; then echo "@@exists@@ $(sha256sum < ${q} | cut -d' ' -f1)"; cat -- ${q}; else echo @@missing@@; fi`,
    60_000,
  )
  if (read.code === 4) return symlinkOutcome(path, read)
  if (read.code !== 0) return { ...done(read, `read ${path}`), note: read.code === 3 ? 'sshd_config does not include sshd_config.d' : null }
  const first = read.stdout.split('\n')[0] ?? ''
  const exists = first.startsWith('@@exists@@')
  const before = exists ? read.stdout.slice(first.length + 1) : null
  const pre = exists ? `sha256:${first.slice(11).trim()}` : 'missing'
  if (mode === 'run' && x.expect?.[s.id] !== undefined && x.expect[s.id] !== pre) return fail(`read ${path}`, 'base changed: the sshd drop-in is not as in the dry run')
  const diff = unifiedDiff(path, before, content)
  // sshd -t on the new drop-in, read before the system's own config (first value wins in sshd), from a temp folder.
  const test = `T=$(mktemp -d /var/tmp/yoda-sshd-XXXXXX); printf '%s' ${shQuote(b64)} | base64 -d > "$T/new.conf"; printf 'Include %s\\nInclude /etc/ssh/sshd_config\\n' "$T/new.conf" > "$T/sshd_config"; rc=0; sshd -t -f "$T/sshd_config" 2>&1 || rc=$?; rm -rf -- "$T"; exit $rc`
  if (mode === 'check') {
    const r = await x.root(test, 60_000)
    return { ...done(r, `sshd -t with ${path}`, { changed: before !== content, diff: diff || null, note: r.code === 0 ? 'sshd accepts the drop-in; the run applies it under the lock-out guard' : 'sshd refuses the drop-in' }), expect: pre }
  }
  const backup = `${ctx.backupDir}/files${path}`
  const revert = `if [ -f ${shQuote(backup)} ]; then cp -a -- ${shQuote(backup)} ${q}; else rm -f -- ${q}; fi; ${RELOAD_SSH}`
  return underGuard(x, ctx, revert, async () => {
    const t = await x.root(test, 60_000)
    if (t.code !== 0) return done(t, `sshd -t with ${path}`, { note: 'sshd refuses the drop-in: nothing written' })
    const w = await x.root(`${writeScript(path, content, { backupDir: `${ctx.backupDir}/files`, expectSha: exists ? first.slice(11).trim() : null, owner: 'root', group: 'root', mode: '0644', root: '/etc/ssh' })}\nsshd -t\n${RELOAD_SSH}`, 120_000)
    if (w.code === 4) return symlinkOutcome(path, w)
    return done(w, `${writeDisplay(path, content.length)}; sshd -t; reload ssh`, { changed: true, diff: diff || null })
  })
}

async function firewallUfw(x: HostCtx, s: Extract<OpsStep, { kind: 'firewall.ufw' }>, mode: Mode, ctx: Ctx): Promise<StepOutcome> {
  const bad = ufwRuleProblems(s.params.rules, x.h.port)
  if (bad.length) return fail('ufw', `refused on the runner: ${bad[0]}`)
  const cmds = s.params.rules.map(ufwCommand)
  const files = ['/etc/ufw/user.rules', '/etc/ufw/user6.rules', '/etc/ufw/ufw.conf']
  const state = await x.root(`command -v ufw >/dev/null || { echo 'ufw is not installed' >&2; exit 3; }; ufw status | head -n 1; cat ${files.map(shQuote).join(' ')} 2>/dev/null | sha256sum | cut -d' ' -f1`, 60_000)
  if (state.code !== 0) return done(state, 'ufw status', { note: state.code === 3 ? 'ufw is not installed' : null })
  const [statusLine, sum] = state.stdout.trim().split('\n')
  const active = /Status: active/.test(statusLine ?? '')
  const pre = `sha256:${(sum ?? '').trim()} ${active ? 'active' : 'inactive'}`
  // Enabling ufw needs an allow for the SSH port among the rules it will have.
  const allowsSsh = async () => (await x.root(`ufw show added 2>/dev/null | grep -Eq 'allow.*( |^)${x.h.port}(/tcp)?( |$)' || ufw show added 2>/dev/null | grep -Eqi 'allow (in )?(ssh|openssh)'`, 30_000)).code === 0
  if (mode === 'check') {
    const r = await x.root(cmds.map((c) => c.replace(/^ufw /, 'ufw --dry-run ')).join('; '), 60_000)
    const willAllow = s.params.rules.some((r) => r.action === 'allow' && !r.delete && (r.port === x.h.port || (typeof r.port === 'string' && Number(r.port.split(':')[0]) <= x.h.port && x.h.port <= Number(r.port.split(':')[1]))))
    if (s.params.enable && !active && !willAllow && !(await allowsSsh())) return fail(cmds.join('; '), `enabling ufw needs an allow rule for the SSH port ${x.h.port}`)
    return { ...done(r, cmds.join('; '), { changed: true, note: `ufw ${active ? 'active' : 'inactive'}; ${cmds.length} rule(s)${s.params.enable && !active ? ', then enable' : ''}; the run applies them under the lock-out guard` }), output: both(r).slice(0, 20_000), expect: pre }
  }
  if (x.expect?.[s.id] !== undefined && x.expect[s.id] !== pre) return fail('ufw', 'base changed: the firewall rules are not as in the dry run')
  const b = `${ctx.backupDir}/ufw`
  const saved = await x.root(`set -e; umask 077; mkdir -p -- ${shQuote(b)}; for f in ${files.map(shQuote).join(' ')}; do [ -f "$f" ] && cp -a -- "$f" ${shQuote(b)}/; done; echo saved`, 60_000)
  if (saved.code !== 0) return done(saved, 'back up the ufw rules', { note: 'the rules could not be backed up: nothing changed' })
  const revert = `for f in ${files.map(shQuote).join(' ')}; do n=$(basename "$f"); [ -f ${shQuote(b)}/"$n" ] && cp -a -- ${shQuote(b)}/"$n" "$f"; done; ${active ? 'ufw reload' : 'ufw --force disable'}`
  return underGuard(x, ctx, revert, async () => {
    const enable = s.params.enable && !active ? '; ufw --force enable' : ''
    if (enable && !(await allowsSsh()) && !s.params.rules.some((r) => r.action === 'allow' && !r.delete && r.port === x.h.port)) return fail('ufw enable', `enabling ufw needs an allow rule for the SSH port ${x.h.port}`)
    const r = await x.root(`set -e; ${cmds.join('; ')}${enable}; ufw status`, 120_000)
    return done(r, `${cmds.join('; ')}${enable}`, { changed: true })
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------------------------

/** The fstab line a mount step adds: `nofail` always, `_netdev` for network storage, the SMB credentials file. */
export function fstabLine(spec: string, target: string, fstype: string, options: readonly string[], credentialsFile?: string): string {
  // nosuid,nodev on every mount (security review of #214, L3): a NAS or a disk never brings setuid programs or device
  // nodes the host would trust.
  const opts = [...new Set([...(options.length ? options : ['defaults']), 'nosuid', 'nodev', 'nofail', ...(NETWORK_FS.includes(fstype as never) ? ['_netdev'] : []), ...(credentialsFile ? [`credentials=${credentialsFile}`] : [])])]
  const pass = fstype === 'ext4' ? 2 : 0
  return `${spec} ${target} ${fstype} ${opts.join(',')} 0 ${pass}`
}

async function storageMount(x: HostCtx, s: Extract<OpsStep, { kind: 'storage.mount' }>, mode: Mode, ctx: Ctx): Promise<StepOutcome> {
  const p = s.params
  const problems = [mountTargetProblem(p.target), mountSourceProblem(p.source, p.fstype), ...p.options.map(mountOptionProblem), p.credentialsFile ? credentialsFileProblem(p.credentialsFile) : null].filter(Boolean)
  if (problems.length) return fail(`mount ${p.target}`, `refused on the runner: ${problems[0]}`)
  const T = shQuote(p.target)
  const byId = p.source.startsWith('/dev/disk/by-id/')
  // A disk named by id is written to fstab by its filesystem UUID (read when the step runs; a format may come first).
  const spec = byId ? '"UUID=$(blkid -s UUID -o value "$D")"' : shQuote(p.source)
  const lineTpl = fstabLine('@@SPEC@@', p.target, p.fstype, p.options, p.credentialsFile)
  const checks = [
    `P=${T}; ${SAFE_PATH}`,
    `if mountpoint -q ${T} 2>/dev/null; then echo 'already a mount point' >&2; exit 3; fi`,
    `if [ -e ${T} ] && [ ! -d ${T} ]; then echo 'the target is not a folder' >&2; exit 3; fi`,
    `if [ -d ${T} ] && [ -n "$(ls -A ${T})" ]; then echo 'the folder is not empty: mounting over it would hide its files' >&2; exit 3; fi`,
    `if awk '!/^[[:space:]]*#/ {print $2}' /etc/fstab | grep -qxF ${T}; then echo 'fstab already has this folder' >&2; exit 3; fi`,
    ...(byId ? [`D=$(realpath -e -- ${shQuote(p.source)}) || { echo 'no such disk' >&2; exit 3; }`] : []),
    ...(p.fstype === 'ext4' || p.fstype === 'xfs'
      ? byId
        ? [`[ "$(blkid -s TYPE -o value "$D")" = ${shQuote(p.fstype)} ] || { echo 'the disk has no ${p.fstype} filesystem (yet)' >&2; exit 6; }`]
        : [`blkid -U ${shQuote(p.source.slice(5))} >/dev/null || { echo 'no filesystem with this UUID' >&2; exit 3; }`]
      : [`command -v mount.${p.fstype === 'cifs' ? 'cifs' : 'nfs'} >/dev/null || { echo 'the mount helper is not installed' >&2; exit 3; }`]),
    ...(p.credentialsFile ? [`[ -f ${shQuote(p.credentialsFile)} ] && [ "$(stat -c '%u %a' -- ${shQuote(p.credentialsFile)})" = '0 600' ] || { echo 'the credentials file is missing or not root-only (0600)' >&2; exit 3; }`] : []),
  ]
  if (mode === 'check') {
    const r = await x.root(`${checks.join('\n')}\necho ${shQuote(`fstab: ${fstabLine(byId ? '<UUID of the disk>' : p.source, p.target, p.fstype, p.options, p.credentialsFile)}`)}`, 60_000)
    if (r.code === 4) return symlinkOutcome(p.target, r)
    // A disk formatted earlier in the same plan has no filesystem yet: its check is the format's own.
    const formatted = byId && r.code === 6 && ctx.steps.slice(0, ctx.steps.indexOf(s)).some((o) => o.kind === 'storage.format' && o.params.device === p.source)
    if (r.code === 0 || formatted) x.mounts.add(p.target)
    const sum = await x.root('sha256sum < /etc/fstab | cut -d" " -f1', 30_000)
    return { ...done(formatted ? { ...r, code: 0 } : r, `mount ${p.source} at ${p.target} (${p.fstype})`, { changed: true, note: r.code === 0 || formatted ? 'would add the fstab line, mount and test a write' : null }), expect: `fstab:${sum.stdout.trim()}` }
  }
  const sum = await x.root('sha256sum < /etc/fstab | cut -d" " -f1', 30_000)
  if (x.expect?.[s.id] !== undefined && x.expect[s.id] !== `fstab:${sum.stdout.trim()}`) return fail('read /etc/fstab', 'base changed: fstab is not as in the dry run')
  const b = `${ctx.backupDir}/files/etc`
  const script = [
    'set -e',
    ...checks,
    `umask 077; mkdir -p -- ${shQuote(b)}; cp -a /etc/fstab ${shQuote(`${b}/fstab`)}`,
    'umask 022',
    `if [ ! -d ${T} ]; then mkdir -p -- ${T}; echo @@created@@; fi`,
    `L=$(printf '%s' ${shQuote(lineTpl)} | sed "s#@@SPEC@@#$(printf '%s' ${spec} | sed 's/[#&\\\\]//g')#")`,
    'F=$(mktemp /etc/.fstab-yoda-XXXXXX); cat /etc/fstab > "$F"; printf \'%s\\n\' "$L" >> "$F"; chown root:root "$F"; chmod 0644 "$F"; mv -fT -- "$F" /etc/fstab',
    'echo "added: $L"',
    'if [ -d /run/systemd/system ]; then systemctl daemon-reload; fi',
    `mount ${T}`,
    `findmnt -n -o SOURCE,FSTYPE,SIZE,AVAIL ${T}`,
    // The write test: one temporary file of this step, read back and removed (no other file is touched).
    `W=${T}/.yoda-mount-test-$$; printf 'yoda mount test\\n' > "$W"; sync; [ "$(cat "$W")" = 'yoda mount test' ]; rm -f -- "$W"; echo 'write and read test passed'`,
  ].join('\n')
  const r = await x.root(script, 300_000)
  if (r.code === 4) return symlinkOutcome(p.target, r)
  if (r.code === 0) return done(r, `mount ${p.source} at ${p.target}`, { changed: true, note: `mounted; fstab backup ${b}/fstab` })
  // §7.4: unmount, fstab back, and the folder removed when this step made it (only if empty).
  const created = r.stdout.includes('@@created@@')
  const back = await x.root(`umount ${T} 2>/dev/null || true; [ -f ${shQuote(`${b}/fstab`)} ] && cp -a -- ${shQuote(`${b}/fstab`)} /etc/fstab; ${created ? `rmdir -- ${T} 2>/dev/null || true; ` : ''}if [ -d /run/systemd/system ]; then systemctl daemon-reload; fi; echo restored`, 120_000)
  return { ...done(r, `mount ${p.source} at ${p.target}`, { changed: false }), rollback: done(back, 'unmount and restore /etc/fstab', { changed: true, note: back.code === 0 ? 'fstab restored' : 'the automatic rollback failed: restore fstab from the backup by hand' }) }
}

async function storageFormat(x: HostCtx, s: Extract<OpsStep, { kind: 'storage.format' }>, mode: Mode): Promise<StepOutcome> {
  const p = s.params
  const checks = [
    `D=$(realpath -e -- ${shQuote(p.device)}) || { echo 'no such disk' >&2; exit 3; }`,
    `[ -b "$D" ] || { echo 'not a block device' >&2; exit 3; }`,
    `[ "$(lsblk -dno TYPE "$D")" = disk ] || { echo 'not a whole disk' >&2; exit 3; }`,
    `S=$(lsblk -dno SERIAL "$D" | tr -d '[:space:]'); [ "$S" = ${shQuote(p.serial)} ] || { echo "the disk's serial is not the plan's" >&2; exit 3; }`,
    `[ "$(lsblk -no NAME "$D" | wc -l)" -eq 1 ] || { echo 'the disk has partitions' >&2; exit 3; }`,
    `[ -z "$(lsblk -no MOUNTPOINT "$D" | tr -d '[:space:]')" ] || { echo 'the disk is mounted' >&2; exit 3; }`,
    `if grep -q "^$D " /proc/swaps; then echo 'the disk is swap' >&2; exit 3; fi`,
    // Any filesystem, RAID, LVM or partition table signature: never formatted (§9 "never allowed at all").
    // `blkid -p` exits 2 for "nothing found" only: 0 is a signature, 4 an error and 8 an ambivalent result (several
    // conflicting signatures, a reused RAID or LVM member): all refused (security review of #214, M4). wipefs reads
    // every signature it knows too, and a disk another device holds (RAID, LVM, dm) is refused.
    `rc=0; blkid -p "$D" >/dev/null 2>&1 || rc=$?; [ "$rc" -eq 2 ] || { echo "the disk has a filesystem or partition table signature, or could not be probed (blkid $rc)" >&2; exit 3; }`,
    `command -v wipefs >/dev/null || { echo 'wipefs is not installed' >&2; exit 3; }`,
    `W=$(wipefs -n --noheadings "$D" 2>&1) || { echo 'wipefs could not read the disk' >&2; exit 3; }; [ -z "$W" ] || { echo 'the disk has a signature (wipefs)' >&2; exit 3; }`,
    `[ -z "$(ls -A "/sys/class/block/$(basename "$D")/holders" 2>/dev/null)" ] || { echo 'another device holds the disk (RAID, LVM or device mapper)' >&2; exit 3; }`,
    `command -v mkfs.${p.fstype} >/dev/null || { echo 'mkfs.${p.fstype} is not installed' >&2; exit 3; }`,
    `echo "empty disk $D, $(lsblk -dno SIZE "$D" | tr -d ' ')"`,
  ]
  if (mode === 'check') {
    const r = await x.root(checks.join('\n'), 60_000)
    return done(r, `check ${p.device} is empty`, { changed: r.code === 0, note: r.code === 0 ? `would format as ${p.fstype}` : 'not an empty disk: refused' })
  }
  const label = p.label ? ` -L ${shQuote(p.label)}` : ''
  const r = await x.root(['set -e', ...checks, `mkfs.${p.fstype} -q${label} "$D"`, 'echo "formatted: UUID $(blkid -s UUID -o value "$D")"'].join('\n'), 30 * 60_000)
  return done(r, `mkfs.${p.fstype}${label} ${p.device}`, { changed: true })
}

// ---------------------------------------------------------------------------------------------------------------
// Backups (O10)
// ---------------------------------------------------------------------------------------------------------------

const DUMP: Record<'postgres' | 'mysql' | 'mariadb' | 'openldap', { cmd: string; ext: string; tool: string }> = {
  // The container's own variables are read inside the container; no value passes through this runner.
  postgres: { cmd: 'exec pg_dump -Fc -U "${POSTGRES_USER:-postgres}" "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"', ext: 'pgdump', tool: 'pg_dump' },
  mysql: { cmd: 'MYSQL_PWD="${MYSQL_ROOT_PASSWORD:-}"; export MYSQL_PWD; exec mysqldump -uroot --all-databases --single-transaction --routines --events', ext: 'sql', tool: 'mysqldump' },
  mariadb: { cmd: 'MYSQL_PWD="${MARIADB_ROOT_PASSWORD:-${MYSQL_ROOT_PASSWORD:-}}"; export MYSQL_PWD; exec "$(command -v mariadb-dump || command -v mysqldump)" -uroot --all-databases --single-transaction --routines --events', ext: 'sql', tool: 'mariadb-dump || command -v mysqldump' },
  openldap: { cmd: 'exec slapcat', ext: 'ldif', tool: 'slapcat' },
}

async function dbDump(x: HostCtx, s: Extract<OpsStep, { kind: 'db.dump' }>, mode: Mode, ctx: Ctx): Promise<StepOutcome> {
  const p = s.params
  if (composeFileProblem(p.file)) return fail('db.dump', 'refused on the runner: not a compose file under /srv or /opt')
  const d = DUMP[p.engine]
  const display = `dump ${p.engine} of ${p.service} (${p.file}) to ${ctx.backupDir}/${p.service}.${d.ext} on the host`
  const pre = [
    `P=${shQuote(p.file)}; ${SAFE_PATH}`,
    `C=$(${dc(p.file)} ps -q ${shQuote(p.service)}); [ -n "$C" ] || { echo 'the service has no running container' >&2; exit 5; }`,
    `${dc(p.file)} exec -T ${shQuote(p.service)} sh -c ${shQuote(`command -v ${d.tool} >/dev/null`)} || { echo 'the dump tool is not in the container' >&2; exit 5; }`,
    // Free space: the data the container mounts is an upper bound for its dump.
    `need=$(docker inspect --format '{{range .Mounts}}{{println .Source}}{{end}}' "$C" | xargs -r du -sk 2>/dev/null | awk '{s+=$1} END {print s+0}')`,
    `mkdir -p -- ${shQuote(OPS_BACKUP_DIR)}; free=$(df -Pk ${shQuote(OPS_BACKUP_DIR)} | awk 'NR==2 {print $4}')`,
    'if [ "$need" -ge "$free" ]; then echo "not enough space for the dump: data $need KB, free $free KB" >&2; exit 6; fi',
    'echo "data $need KB, free $free KB"',
  ]
  if (mode === 'check') {
    const r = await x.root(pre.join('\n'), 120_000)
    if (r.code === 4) return symlinkOutcome(p.file, r)
    if (r.code === 0) x.dumps.add(`${p.file}|${p.service}`)
    return done(r, display, { changed: false, note: r.code === 0 ? 'would dump to the backup folder on the host (never to Yoda)' : null })
  }
  const out = `${ctx.backupDir}/${p.service}.${d.ext}`
  const r = await x.root(
    [
      'set -e',
      ...pre,
      `umask 077; mkdir -p -- ${shQuote(ctx.backupDir)}`,
      `${dc(p.file)} exec -T ${shQuote(p.service)} sh -c ${shQuote(d.cmd)} > ${shQuote(out)}`,
      `s=$(stat -c %s -- ${shQuote(out)}); [ "$s" -gt 0 ] || { echo 'the dump is empty' >&2; exit 7; }`,
      `echo "dump: ${out} $s bytes"; sha256sum -- ${shQuote(out)}`,
    ].join('\n'),
    3 * 3600_000,
  )
  if (r.code === 0) x.dumps.add(`${p.file}|${p.service}`)
  return done(r, display, { changed: true, note: r.code === 0 ? `dump ${out} (kept ${OPS_BACKUP_KEEP_DAYS} days)` : r.code === 6 ? 'not enough space for the dump' : null })
}

async function vmSnapshot(x: HostCtx, s: Extract<OpsStep, { kind: 'vm.snapshot' }>, mode: Mode, ctx: Ctx): Promise<StepOutcome> {
  const vm = ctx.job.plan.vms?.[x.h.assetId]
  if (!vm) return fail('vm.snapshot', 'the plan names no Proxmox VM for this host')
  const px = ctx.deps.proxmox
  const base = `/nodes/${encodeURIComponent(vm.node)}/${vm.type}/${vm.vmid}`
  if (!px) return fail(`snapshot ${vm.type}/${vm.vmid}`, 'this runner has no Proxmox snapshot access (infra.proxmoxSnapshot)')
  try {
    const list = ((await px('GET', `${base}/snapshot`)) as { data?: { name?: string }[] })?.data ?? []
    if (mode === 'check') {
      x.dumps.add('@vm')
      return okNote(`snapshot ${vm.node}/${vm.type}/${vm.vmid}`, `would snapshot the VM (${list.filter((l) => l.name !== 'current').length} snapshots now)`)
    }
    const name = `yoda_${ctx.job.kind === 'ops_run' ? ctx.job.runId.slice(0, 8) : 'check'}_${s.id}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)
    const upid = ((await px('POST', `${base}/snapshot`, { snapname: name, description: `Yoda plan ${ctx.job.plan.planId}` })) as { data?: string })?.data
    if (!upid || !/^UPID:[A-Za-z0-9:._@-]+$/.test(upid)) return fail(`snapshot ${name}`, 'Proxmox did not start the snapshot')
    const sleep = ctx.deps.sleep ?? sleepFor
    const deadline = Date.now() + 30 * 60_000
    while (Date.now() < deadline) {
      const st = ((await px('GET', `/nodes/${encodeURIComponent(vm.node)}/tasks/${encodeURIComponent(upid)}/status`)) as { data?: { status?: string; exitstatus?: string } })?.data
      if (st?.status === 'stopped') return st.exitstatus === 'OK' ? okNote(`snapshot ${name}`, `snapshot ${name} of ${vm.type}/${vm.vmid}`, '', true) : fail(`snapshot ${name}`, `Proxmox: ${String(st.exitstatus ?? 'failed').slice(0, 120)}`)
      await sleep(5000)
    }
    return fail(`snapshot ${name}`, 'the snapshot did not finish within 30 minutes')
  } catch (e) {
    return fail(`snapshot ${vm.type}/${vm.vmid}`, `Proxmox: ${e instanceof Error ? e.message.slice(0, 120) : 'failed'}`)
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Compose steps
// ---------------------------------------------------------------------------------------------------------------

async function composePull(x: HostCtx, s: Extract<OpsStep, { kind: 'compose.pull' }>, mode: Mode): Promise<StepOutcome> {
  const p = s.params
  const named = Object.entries(p.images ?? {})
  if (composeFileProblem(p.file)) return fail('compose.pull', 'refused on the runner: not a compose file under /srv or /opt')
  const cmd = named.length ? named.map(([, ref]) => `docker pull ${shQuote(ref)}`).join('; ') : `${dc(p.file)} pull${svcList(p.services)}`
  if (mode === 'check') {
    const r = await x.root(`P=${shQuote(p.file)}; ${SAFE_PATH}; ${dc(p.file)} config --images 2>&1${named.length ? `; for r in ${named.map(([, ref]) => shQuote(ref)).join(' ')}; do docker image inspect "$r" >/dev/null 2>&1 && echo "present: $r" || echo "to pull: $r"; done` : ''}`, 120_000)
    if (r.code === 4) return symlinkOutcome(p.file, r)
    return done(r, cmd, { changed: false, note: 'pulls images only; nothing restarts' })
  }
  return done(await x.root(cmd, 60 * 60_000), cmd, { changed: true })
}

async function composeUp(x: HostCtx, s: Extract<OpsStep, { kind: 'compose.up' }>, mode: Mode, ctx: Ctx): Promise<StepOutcome> {
  const p = s.params
  const images = p.images ?? {}
  const f = await composeFile(x, p.file, mode, s.id)
  if (!f.ok) return f.o
  let next = f.content
  if (Object.keys(images).length) {
    const e = composeSetImages(f.content, images)
    if (!e.ok) return fail(`edit ${p.file}`, e.why)
    next = e.text
  }
  const prev = await runningImages(x, p.file)
  // O10: a stack with data is dumped before its images change (checked again here from what runs on the host): pinned
  // images, or images an earlier compose.pull of the same file brought (re-review of #214, N3).
  const steps = ctx.job.plan.steps
  const pulled = steps.slice(0, steps.findIndex((e) => e.id === s.id)).some((e) => e.kind === 'compose.pull' && e.params.file === p.file && stepHosts(e, ctx.job.plan.targets).includes(x.h.assetId))
  if (Object.keys(images).length || pulled) {
    const missing = [...prev].filter(([svc, v]) => dataImage(v.ref) && !x.dumps.has(`${p.file}|${svc}`)).map(([svc]) => svc)
    if (missing.length) return fail(`compose up ${p.file}`, `a db.dump of ${missing.join(', ')} must come first (O10)`)
  }
  const diff = next !== f.content ? unifiedDiff(p.file, f.content, next) : ''
  const upCmd = `${dc(p.file)} up -d --no-build${svcList(p.services)}`
  const before = [...prev].map(([svc, v]) => `${svc}: ${v.ref}`).join('\n')
  if (mode === 'check') {
    const t = await composeConfigTest(x, p.file, next)
    if (next !== f.content && t.code === 0) x.virtual.set(p.file, { exists: true, content: next, meta: editMeta(f.meta) })
    return { ...done(t, upCmd, { changed: true, diff: diff || null, note: t.code === 0 ? `would ${diff ? 'set the images, pull and ' : ''}run up -d, then wait for health (${p.waitSeconds} s)` : 'docker compose config refuses the new compose file' }), output: `running now:\n${before}\n${both(t)}`.trim(), expect: f.pre }
  }
  const lines: string[] = [`running before:\n${before}`]
  if (next !== f.content) {
    const w = await writeCompose(x, p.file, f.content, f.meta, next, ctx.backupDir)
    if (w.code !== 0) return w.code === 4 ? symlinkOutcome(p.file, w) : done(w, writeDisplay(p.file, next.length), { note: 'the compose file could not be written' })
    x.written.push({ path: p.file, backup: `${ctx.backupDir}/files${p.file}` })
    const pull = await x.root(`${dc(p.file)} pull${svcList(Object.keys(images))}`, 60 * 60_000)
    lines.push(both(pull))
    if (pull.code !== 0) return { ...(await composeBack(x, p, prev, ctx, done(pull, `${dc(p.file)} pull`, { changed: true, diff: diff || null, note: 'the pull failed' }), s.rollback === 'previous-images')) }
  }
  const up = await x.root(upCmd, 30 * 60_000)
  lines.push(both(up))
  const health = up.code === 0 ? await waitHealthy(x, p.file, p.services, p.waitSeconds, ctx.deps) : { ok: false, detail: 'up failed' }
  lines.push(health.detail)
  const o: StepOutcome = { status: health.ok ? 'changed' : 'failed', exitCode: up.code, changed: true, command: upCmd, output: lines.join('\n'), diff: diff || null, note: health.ok ? 'up and healthy' : `not healthy: ${health.detail.split('\n')[0]}` }
  if (health.ok) return o
  return composeBack(x, p, prev, ctx, o, s.rollback === 'previous-images')
}

/** §7.4: the old compose file and the images the stack ran before, then up again (when the plan said so). */
async function composeBack(x: HostCtx, p: Extract<OpsStep, { kind: 'compose.up' }>['params'], prev: Map<string, { ref: string; id: string }>, ctx: Ctx, o: StepOutcome, enabled: boolean): Promise<StepOutcome> {
  if (!enabled) return { ...o, status: 'failed' }
  const backup = `${ctx.backupDir}/files${p.file}`
  const tags = [...prev].filter(([svc]) => !p.services?.length || p.services.includes(svc)).map(([, v]) => `docker tag ${shQuote(v.id)} ${shQuote(v.ref)}`)
  const r = await x.root(`set -e; if [ -f ${shQuote(backup)} ]; then cp -a -- ${shQuote(backup)} ${shQuote(p.file)}; fi; ${tags.join('; ')}${tags.length ? '; ' : ''}${dc(p.file)} up -d --no-build${svcList(p.services)}`, 30 * 60_000)
  const health = r.code === 0 ? await waitHealthy(x, p.file, p.services, p.waitSeconds, ctx.deps) : { ok: false, detail: 'up failed' }
  x.written = x.written.filter((w) => w.path !== p.file)
  return { ...o, status: 'failed', rollback: { ...done(r, 'previous compose file and images, up -d', { changed: true }), status: health.ok ? 'changed' : 'failed', output: `${both(r)}\n${health.detail}`, note: health.ok ? 'back on the previous images and healthy' : 'the rollback did not come back healthy: look at the host now' } }
}

async function composeMount(x: HostCtx, s: Extract<OpsStep, { kind: 'compose.mount' }>, mode: Mode, ctx: Ctx): Promise<StepOutcome> {
  const p = s.params
  if (mountTargetProblem(p.source)) return fail(`bind ${p.source}`, 'refused on the runner: the source is not a folder under /mnt, /srv or /data')
  const f = await composeFile(x, p.file, mode, s.id)
  if (!f.ok) return f.o
  // Only a mounted folder (or one an earlier step of the plan mounts) is bound: never a folder of the host's own disk.
  if (!(mode === 'check' && x.mounts.has(p.source))) {
    const m = await x.root(`P=${shQuote(p.source)}; ${SAFE_PATH}; findmnt -rn --mountpoint ${shQuote(p.source)} >/dev/null || { echo 'the source is not a mount point' >&2; exit 3; }`, 30_000)
    if (m.code !== 0) return done(m, `findmnt ${p.source}`, { note: m.code === 4 ? 'refused: the path goes through a symlink' : 'the source is not a mounted folder' })
  }
  const e = composeAddVolume(f.content, p.service, p.source, p.target, p.readOnly)
  if (!e.ok) return fail(`edit ${p.file}`, e.why)
  const diff = unifiedDiff(p.file, f.content, e.text)
  const t = await composeConfigTest(x, p.file, e.text)
  if (t.code !== 0) return done(t, `docker compose config (with ${p.source}:${p.target})`, { note: 'docker compose config refuses the new compose file' })
  if (mode === 'check') {
    x.virtual.set(p.file, { exists: true, content: e.text, meta: editMeta(f.meta) })
    x.binds.add(p.target)
    return { ...okNote(writeDisplay(p.file, e.text.length), `would bind ${p.source} into ${p.service} at ${p.target}${p.readOnly ? ' (read only)' : ''}; a compose.up applies it`, '', true), diff, expect: f.pre }
  }
  const w = await writeCompose(x, p.file, f.content, f.meta, e.text, ctx.backupDir)
  if (w.code === 4) return symlinkOutcome(p.file, w)
  if (w.code === 0) x.written.push({ path: p.file, backup: `${ctx.backupDir}/files${p.file}` })
  return done(w, writeDisplay(p.file, e.text.length), { changed: true, diff, note: w.code === 0 ? `backup ${ctx.backupDir}/files${p.file}` : null })
}

// ---------------------------------------------------------------------------------------------------------------
// dcm4chee (O15)
// ---------------------------------------------------------------------------------------------------------------

const arcUrl = (port: number, path: string) => `http://127.0.0.1:${port}/dcm4chee-arc${path}`

/** The device configuration from the archive's REST API on the host (unsecured, localhost); never logged. */
async function getDevice(x: HostCtx, port: number, device: string): Promise<{ ok: true; device: unknown } | { ok: false; why: string }> {
  const r = await x.user(`curl -fsS --max-time 30 ${shQuote(arcUrl(port, `/devices/${encodeURIComponent(device)}`))}`, 60_000)
  if (r.code !== 0) return { ok: false, why: /401|403/.test(r.stderr) ? 'the archive asks for a login: only an unsecured configuration API on the host is supported' : `the archive's configuration API did not answer (curl exit ${r.code})` }
  try {
    return { ok: true, device: JSON.parse(r.stdout) }
  } catch {
    return { ok: false, why: 'the archive did not answer with JSON' }
  }
}

/** What the steps show and compare of a device: its storage ids and folders, and the AE's write storage. */
export function storageSummary(device: unknown, aeTitle: string): string {
  return [...dcm4cheeStorages(device).map((s) => `storage ${s.id} ${s.uri}`), `write storage of ${aeTitle}: ${(dcm4cheeWriteStorage(device, aeTitle) ?? ['(no such AE)']).join(', ')}`].join('\n')
}

async function dcm4cheeStorage(x: HostCtx, s: Extract<OpsStep, { kind: 'app.dcm4chee.storage' }>, mode: Mode): Promise<StepOutcome> {
  const p = s.params
  const display = `add storage ${p.storageId} (${p.path}) to ${p.device}${p.writeStorage ? `, write storage of ${p.aeTitle}` : ''}`
  const got = await getDevice(x, p.port, p.device)
  if (!got.ok) return fail(display, got.why)
  const add = dcm4cheeAddStorage(got.device, { storageId: p.storageId, path: p.path, aeTitle: p.aeTitle, writeStorage: p.writeStorage })
  if (!add.ok) return fail(display, add.why)
  if (!dcm4cheeKeepsStorages(got.device, add.device)) return fail(display, 'refused on the runner: the change would remove or alter existing storage')
  const before = storageSummary(got.device, p.aeTitle)
  const after = storageSummary(add.device, p.aeTitle)
  const diff = unifiedDiff(`${p.device} storage`, before, after)
  const pre = `sha256:${sha256(before)}`
  // The folder must exist and be writable inside the archive's container before the archive is told to write there.
  const folder = `${dc(p.file)} exec -T ${shQuote(p.service)} sh -c ${shQuote(`test -d ${shQuote(p.path)} && test -w ${shQuote(p.path)}`)}`
  if (mode === 'check') {
    if (!x.binds.has(p.path)) {
      const f = await x.root(folder, 60_000)
      if (f.code !== 0) return fail(display, `the folder ${p.path} is not writable in ${p.service} (bind it with compose.mount and compose.up first)`)
    }
    return { ...okNote(display, `would add the storage; existing storage stays as it is (${dcm4cheeStorages(got.device).length} now)`, '', true), diff, expect: pre }
  }
  if (x.expect?.[s.id] !== undefined && x.expect[s.id] !== pre) return fail(display, 'base changed: the archive storage is not as in the dry run')
  const f = await x.root(folder, 60_000)
  if (f.code !== 0) return fail(display, `the folder ${p.path} is not writable in ${p.service}: nothing changed`)
  const put = (body: unknown) => x.c.session.exec(`/bin/sh -c ${shQuote(`curl -fsS --max-time 60 -X PUT -H 'Content-Type: application/json' --data-binary @- ${shQuote(arcUrl(p.port, `/devices/${encodeURIComponent(p.device)}`))}`)}`, { stdin: JSON.stringify(body), timeoutMs: 120_000 })
  const reload = () => x.user(`curl -fsS --max-time 120 -X POST ${shQuote(arcUrl(p.port, '/ctrl/reload'))}`, 180_000)
  const w = await put(add.device)
  if (w.code !== 0) return fail(display, `the archive refused the configuration (curl exit ${w.code})`)
  const rl = await reload()
  const check = await getDevice(x, p.port, p.device)
  const there = check.ok && dcm4cheeStorages(check.device).some((st) => st.id === p.storageId)
  if (rl.code === 0 && there) return { status: 'changed', exitCode: 0, changed: true, command: display, output: storageSummary(check.ok ? check.device : add.device, p.aeTitle), diff, note: 'storage added and the archive reloaded' }
  // The configuration as it was, sent back (the same step; nothing else was changed).
  const back = await put(got.device)
  const rl2 = back.code === 0 ? await reload() : back
  return { ...fail(display, 'the archive did not take the new storage'), diff, rollback: { status: rl2.code === 0 ? 'changed' : 'failed', exitCode: rl2.code, changed: true, command: 'previous device configuration, reload', output: '', diff: null, note: rl2.code === 0 ? 'previous configuration back' : 'the rollback failed: check the archive configuration now' } }
}

// ---------------------------------------------------------------------------------------------------------------
// Config tests on a temporary copy (check mode)
// ---------------------------------------------------------------------------------------------------------------

const TOOL_ROOT: Partial<Record<ConfigTestTool, string[]>> = { nginx: ['/etc/nginx'], caddy: ['/etc/caddy'], haproxy: ['/etc/haproxy'], apache: ['/etc/apache2', '/etc/httpd'] }

/**
 * In a dry run, a config test after file steps of the plan that write in the server's folder is not run (security
 * review of #214, B1 and M1): a server test runs as root and can load modules, run embedded code (Lua, njs, Perl) or
 * source shell (Apache's envvars) from the files, and nobody has approved them yet. The run tests them after the
 * approvals, before the reload, and puts the old files back when the test fails. Null: the plan writes no file there,
 * so the files as they are now are tested.
 */
export async function testConfigCopy(x: HostCtx, tool: ConfigTestTool, _file: string | undefined): Promise<StepOutcome | null> {
  const roots = TOOL_ROOT[tool]
  if (!roots) return null
  const root = roots.find((r) => [...x.virtual.keys()].some((p) => p.startsWith(`${r}/`)))
  if (!root) return null
  const n = [...x.virtual.keys()].filter((p) => p.startsWith(`${root}/`)).length
  return {
    status: 'not_checked',
    exitCode: null,
    changed: false,
    command: `${tool} test of ${root} with the plan's ${n} file(s)`,
    output: '',
    diff: null,
    note: 'not tested in the dry run: a server test runs the new files as root before anyone approved them (tested in the run, after the approvals, before the reload)',
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------------------------------------------

export async function runStep3(x: HostCtx, s: OpsStep, mode: Mode, ctx: Ctx): Promise<StepOutcome> {
  switch (s.kind) {
    case 'compose.pull':
      return composePull(x, s, mode)
    case 'compose.up':
      return composeUp(x, s, mode, ctx)
    case 'compose.mount':
      return composeMount(x, s, mode, ctx)
    case 'db.dump':
      return dbDump(x, s, mode, ctx)
    case 'vm.snapshot':
      return vmSnapshot(x, s, mode, ctx)
    case 'storage.mount':
      return storageMount(x, s, mode, ctx)
    case 'storage.format':
      return storageFormat(x, s, mode)
    case 'ssh.config':
      return sshConfig(x, s, mode, ctx)
    case 'firewall.ufw':
      return firewallUfw(x, s, mode, ctx)
    case 'app.dcm4chee.storage':
      return dcm4cheeStorage(x, s, mode)
    default:
      return fail(s.kind, 'not a phase 3 step')
  }
}

export async function runCheck3(x: HostCtx, c: OpsCheck, deps: OpsDeps): Promise<StepOutcome> {
  switch (c.kind) {
    case 'compose.healthy': {
      if (composeFileProblem(c.file)) return { status: 'failed', exitCode: null, changed: false, command: 'compose.healthy', output: '', diff: null, note: 'refused on the runner: not a compose file under /srv or /opt' }
      const h = await waitHealthy(x, c.file, c.services, 60, deps)
      return { status: h.ok ? 'ok' : 'failed', exitCode: h.ok ? 0 : 1, changed: false, command: `${dc(c.file)} ps (health)`, output: h.detail, diff: null, note: h.ok ? 'running and healthy' : h.detail.split('\n')[0]! }
    }
    case 'dicom.echo': {
      const r = await (deps.dicomEcho ?? cEcho)({ host: x.h.address, port: c.port, calledAe: c.calledAe, callingAe: c.callingAe, timeoutMs: 20_000 })
      return { status: r.ok ? 'ok' : 'failed', exitCode: r.ok ? 0 : 1, changed: false, command: `C-ECHO ${c.callingAe} → ${c.calledAe} at port ${c.port}`, output: r.detail, diff: null, note: r.ok ? 'C-ECHO success' : r.detail }
    }
    case 'dcm4chee.version': {
      const got = await getDevice(x, c.port, c.device)
      const cmd = `GET /dcm4chee-arc/devices/${c.device} (dicomSoftwareVersion only)`
      if (!got.ok) return fail(cmd, got.why)
      const v = (got.device as { dicomSoftwareVersion?: unknown }).dicomSoftwareVersion
      const version = (Array.isArray(v) ? v : [v]).map(String).filter((x) => /^[A-Za-z0-9._-]{1,40}$/.test(x))[0] ?? null
      const ok = !!version && (!c.expect || version === c.expect)
      return { status: ok ? 'ok' : 'failed', exitCode: ok ? 0 : 1, changed: false, command: cmd, output: `version ${version ?? 'unknown'}`, diff: null, note: ok ? `version ${version}` : c.expect ? `version ${version ?? 'unknown'}, expected ${c.expect}` : 'no version in the device configuration' }
    }
    case 'http.check': {
      const name = c.serverName ?? 'localhost'
      const url = `${c.tls ? 'https' : 'http'}://${name}:${c.port}${c.path}`
      const r = await x.user(`curl -sk -o /dev/null -D - --max-time 15 --resolve ${shQuote(`${name}:${c.port}:127.0.0.1`)} ${shQuote(url)}`, 60_000)
      const status = Number(/^HTTP\/[0-9.]+ (\d{3})/m.exec(r.stdout)?.[1] ?? 0)
      // Header names only: values may carry cookies or tokens.
      const names = [...r.stdout.matchAll(/^([A-Za-z0-9-]+):/gm)].map((m) => m[1]!.toLowerCase())
      const missing = c.headers.filter((h) => !names.includes(h.toLowerCase()))
      const ok = r.code === 0 && status === c.expectStatus && !missing.length
      return { status: ok ? 'ok' : 'failed', exitCode: r.code, changed: false, command: `GET ${url} (on the host)`, output: `status ${status || 'none'}\nheaders: ${[...new Set(names)].join(' ')}`, diff: null, note: ok ? `status ${status}` : status !== c.expectStatus ? `status ${status || 'none'}, expected ${c.expectStatus}` : `missing headers: ${missing.join(' ')}` }
    }
    case 'tls.minimum': {
      const sni = c.serverName ? ` -servername ${shQuote(c.serverName)}` : ''
      const below = c.minimum === '1.3' ? '-tls1_2' : '-tls1_1 -cipher DEFAULT@SECLEVEL=0'
      const at = c.minimum === '1.3' ? '-tls1_3' : '-tls1_2'
      const probe = (flags: string) => `openssl s_client -connect 127.0.0.1:${c.port}${sni} ${flags} </dev/null >/dev/null 2>&1 && echo accepted || echo refused`
      const r = await x.user(`command -v openssl >/dev/null || { echo 'openssl is not installed' >&2; exit 3; }; echo "below: $(${probe(below)})"; echo "minimum: $(${probe(at)})"`, 60_000)
      const ok = r.code === 0 && /below: refused/.test(r.stdout) && /minimum: accepted/.test(r.stdout)
      return { status: ok ? 'ok' : 'failed', exitCode: r.code, changed: false, command: `openssl s_client 127.0.0.1:${c.port} (TLS below ${c.minimum}, then ${c.minimum})`, output: both(r), diff: null, note: ok ? `TLS ${c.minimum}+ only` : 'TLS is not as wanted' }
    }
    default:
      return fail(c.kind, 'not a phase 3 check')
  }
}

/** The backup folder of a guarded or storage step on the host (for the runbook and tests). */
export const stepBackupDir = (root: string, stepId: string) => `${root}/${stepId}`
