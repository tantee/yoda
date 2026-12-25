import {
  ANY_LOG,
  FOLDER_ROOTS,
  LOG_KEEP_DAYS,
  REMOVE_MAX_ENTRIES,
  REMOVE_MAX_JOURNAL,
  SEEN_LOG_NAMES,
  SIGN_IN_LOG,
  ImageId,
  asideFolder,
  asidePath,
  parseSeen,
  signInLog,
  withoutHidden,
  type OpsStep,
  type RemoveSeen,
  type SkipReason,
  type StepSpace,
} from '@yoda/shared'
import { shQuote, type RunResult } from './exec.js'
import { aptPlan, both, jobProduction, type HostCtx, type StepCtx, type StepOutcome } from './ops.js'

/**
 * Removing what a plan lists by name (1.128.0, docs/design/2026-12-25-ai-server-investigation.md §5.4). Every script is
 * fixed text here; the plan gives only names. The dry run records what each thing is; the run looks again right before it
 * removes, skips what is no longer the same and says why, and never adds anything to the list.
 */

type Step<K extends OpsStep['kind']> = Extract<OpsStep, { kind: K }>
type Mode = 'check' | 'run'
type Skipped = StepSpace['skipped'][number]

const q = shQuote
const fail = (command: string, note: string, output = '', space: StepSpace | null = null): StepOutcome => ({ status: 'failed', exitCode: null, changed: false, command, output, diff: null, note, space })
const space = (o: Partial<StepSpace>): StepSpace => ({ removed: 0, freed: 0, atMost: false, aside: false, unsure: false, before: null, after: null, skipped: [], ...o })
const REASONS: readonly string[] = ['gone', 'changed', 'link', 'in_use', 'referenced', 'not_allowed', 'sign_in_log', 'failed'] satisfies SkipReason[]
const rows = (r: RunResult, tag: string): string[][] => r.stdout.split('\n').filter((l) => l.startsWith(`@@${tag}\t`)).map((l) => l.split('\t').slice(1))
/**
 * Did a removal break off: the connection went, its time was up or it was killed, before its last line (`@@space`)? Then more
 * may be gone than was heard of. `begun`: it had said something that shows it was at work. 5, 6 and 7 are the scripts' own ways
 * out, before anything went. (Security review of #296, S6.)
 */
const brokeOff = (r: RunResult, begun: boolean): boolean => !rows(r, 'space').length && ![5, 6, 7].includes(r.code) && !/^ssh: (connect to host|Could not resolve)/m.test(r.stderr) && (begun || r.timedOut || r.code > 127 || r.code < 0)
const BROKE_OFF = 'stopped part way: some may be gone'
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

/** Shell functions every script here starts with. */
const LIB = `
fsdev() { stat -c %d -- "$1"; }
avail() { df -B1 --output=avail -- "$1" 2>/dev/null | tail -n 1 | tr -dc 0-9; }
# Everything any process holds: open and mapped files, working folders, programs; and what the kernel holds (swap, loop disks).
held() {
  { find /proc/[0-9]*/fd /proc/[0-9]*/map_files -mindepth 1 -maxdepth 1 -exec stat -L -c '%d:%i' -- {} +
    stat -L -c '%d:%i' /proc/[0-9]*/cwd /proc/[0-9]*/root /proc/[0-9]*/exe
    awk 'NR>1 {print $1}' /proc/swaps | while read -r s; do stat -L -c '%d:%i' -- "$s"; done
    for l in /sys/block/loop*/loop/backing_file; do stat -L -c '%d:%i' -- "$(cat "$l")"; done
  } 2>/dev/null | sort -u
}
# The folders on the way belong to root and nobody else writes in them. /var/log is group syslog's on Ubuntu: a file there goes by its name from inside the folder.
ours() {
  X=$1
  while :; do
    [ "$(stat -c %u -- "$X")" = 0 ] || return 1
    M=022; [ "$X" = /var/log ] && [ "\${2:-}" = file ] && M=002
    [ -z "$(find "$X" -maxdepth 0 -perm /$M)" ] || return 1
    [ "$X" = / ] && return 0
    X=$(dirname -- "$X")
  done
}
enter() { [ -d "$1" ] || return 1; [ "$(realpath -m -- "$1")" = "$1" ] && cd -P -- "$1" && [ "$(pwd -P)" = "$1" ]; }
`

// ---------------------------------------------------------------------------------------------------------------
// Files (and the journal's own archived files)
// ---------------------------------------------------------------------------------------------------------------

/** One line per file: `@@f <n> <ok|reason> <identity> <bytes> <mtime>`; with `remove`, an unchanged one goes. */
function filesScript(files: { path: string; identity?: string }[], remove: boolean): string {
  return `${LIB}
HELD=$(held); [ -n "$HELD" ] || { echo 'cannot see which files are open' >&2; exit 6; }
one() (
  D=$(dirname -- "$2"); B=$(basename -- "$2")
  say() { printf '@@f\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$1" "$2" "\${3:-}" "\${4:-0}" "\${5:-0}"; exit 0; }
  [ -e "$D" ] || say "$1" gone
  enter "$D" || say "$1" link
  ours "$D" file || say "$1" not_allowed
  [ -L "./$B" ] && say "$1" link
  [ -e "./$B" ] || say "$1" gone
  [ -f "./$B" ] || say "$1" not_allowed
  I=$(stat -c '%d:%i:%f:%s:%.9Y:%.9Z:%u:%g:%h' -- "./$B") || say "$1" gone
  set -- "$1" "$2" "$3" $(stat -c '%d:%i %b %B %Y' -- "./$B")
  [ "\${I##*:}" = 1 ] || say "$1" link
  [ -z "$3" ] || [ "$3" = "$I" ] || say "$1" changed
  printf '%s\\n' "$HELD" | grep -qxF -- "$4" && say "$1" in_use
  ${remove ? `[ -n "$3" ] || say "$1" changed\n  rm -f -- "./$B"; [ -e "./$B" ] && say "$1" failed` : ''}
  say "$1" ok "$I" $(($5 * $6)) "$7"
)
# The free space of every disk these files are on, each counted once (btrfs gives one disk several numbers, tmpfs one name to all).
room() { for d in ${[...new Set(files.map((f) => dirOf(f.path)))].map(q).join(' ')}; do [ -d "$d" ] || continue; S=$(df --output=source -- "$d" 2>/dev/null | tail -n 1); case "$S" in /*) ;; *) S=$(fsdev "$d");; esac; printf '%s\t%s\n' "$S" "$(avail "$d")"; done | awk -F'\t' '!s[$1]++ { n += $2; k = 1 } END { if (k) printf "%.0f", n }'; }
A0=$(room)
${files.map((f, i) => `one ${i} ${q(f.path)} ${q(f.identity ?? '')}`).join('\n')}
printf '@@space\\t%s\\t%s\\n' "$A0" "$(room)"`
}
const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/'

type FileLine = { why: SkipReason | 'ok'; identity: string; bytes: number; mtime: number }
function fileLines(r: RunResult, n: number): FileLine[] | null {
  const got = new Map(rows(r, 'f').map((c) => [Number(c[0]), c]))
  const out: FileLine[] = []
  for (let i = 0; i < n; i++) {
    const c = got.get(i)
    if (!c || (c[1] !== 'ok' && !REASONS.includes(c[1]!))) return null
    out.push({ why: c[1] as FileLine['why'], identity: c[2] ?? '', bytes: Number(c[3]) || 0, mtime: Number(c[4]) || 0 })
  }
  return out
}
const spaceOf = (r: RunResult) => {
  const c = rows(r, 'space')[0]
  const n = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : null)
  return { before: n(c?.[0]), after: n(c?.[1]) }
}

async function checkFiles(x: HostCtx, paths: string[], command: string): Promise<StepOutcome> {
  const r = await x.root(filesScript(paths.map((path) => ({ path })), false), 300_000)
  const lines = r.code === 0 ? fileLines(r, paths.length) : null
  if (!lines) return fail(command, 'the files could not be looked at', both(r))
  const skipped: Skipped[] = lines.flatMap((l, i) => (l.why === 'ok' ? [] : [{ item: paths[i]!, why: l.why }]))
  if (skipped.length) return fail(command, `${plural(skipped.length, 'item')} cannot go`, '', space({ skipped }))
  const seen: RemoveSeen = { what: 'files', items: lines.map((l, i) => ({ path: paths[i]!, identity: l.identity, bytes: l.bytes, mtime: l.mtime })) }
  return found(command, seen, plural(paths.length, 'file'))
}

/** A dry run that found every item: what it saw is what the run compares with, and it must fit whole. */
function found(command: string, seen: RemoveSeen, note: string): StepOutcome {
  const expect = JSON.stringify(seen)
  if (expect.length > 60_000) return fail(command, 'too many items for one step: the list would be cut')
  return { status: 'changed', exitCode: 0, changed: true, command, output: '', diff: null, note: `would remove ${note}`, expect }
}

async function removeFiles(x: HostCtx, items: { path: string; identity: string; bytes: number }[], command: string): Promise<StepOutcome> {
  const r = await x.root(filesScript(items, true), 600_000)
  if (brokeOff(r, rows(r, 'f').length > 0)) {
    const heard = new Map(rows(r, 'f').map((c) => [Number(c[0]), c]))
    return gone(command, r, items.map((i, n) => ({ item: i.path, why: whyOf(heard.get(n)?.[1]), bytes: Number(heard.get(n)?.[3]) || 0 })), { unsure: true })
  }
  const lines = r.code === 0 ? fileLines(r, items.length) : null
  if (!lines) return fail(command, 'the files could not be looked at again', both(r))
  return gone(command, r, lines.map((l, i) => ({ item: items[i]!.path, why: l.why, bytes: l.bytes })))
}

/** What a line said of an item; `unknown` when no line came. */
const whyOf = (said: string | undefined): SkipReason | 'ok' => (said === 'ok' ? 'ok' : said && REASONS.includes(said) ? (said as SkipReason) : 'unknown')
/** What went and what stayed. Nothing is a failure here but a thing that would not go: a changed item is meant to stay. */
function gone(command: string, r: RunResult, items: { item: string; why: SkipReason | 'ok'; bytes: number }[], o: Partial<StepSpace> = {}): StepOutcome {
  const removed = items.filter((i) => i.why === 'ok')
  const skipped = items.flatMap((i) => (i.why === 'ok' ? [] : [{ item: i.item, why: i.why }]))
  const s = space({ removed: removed.length, freed: o.aside ? 0 : removed.reduce((n, i) => n + i.bytes, 0), ...spaceOf(r), skipped, ...o })
  const unknown = skipped.filter((k) => k.why === 'unknown').length
  if (o.unsure) return { status: 'failed', exitCode: r.timedOut ? null : r.code, changed: removed.length > 0 ? true : null, command, output: r.stderr, diff: null, note: `${BROKE_OFF} (${removed.length} removed, ${unknown} not known)`, space: s }
  const note = `${removed.length} ${o.aside ? 'moved aside' : 'removed'}${skipped.length ? `, ${skipped.length} left as they are` : ''}`
  return { status: skipped.some((k) => k.why === 'failed') ? 'failed' : removed.length ? 'changed' : 'skipped', exitCode: 0, changed: removed.length > 0, command, output: r.stderr, diff: null, note, space: s }
}

const JOURNAL_FILE = /^\/var\/log\/journal\/[0-9a-f]{32}(\.[A-Za-z0-9_-]+)?\/[A-Za-z0-9@._-]+\.journal~?$/
/** Whole archived files whose last entry is older than the days to keep; the files being written now never. */
async function checkJournal(x: HostCtx, s: Step<'journal.trim'>, production: boolean): Promise<StepOutcome> {
  const command = `remove archived journal files whose last entry is older than ${s.params.keepDays} days`
  if (production && s.params.keepDays < LOG_KEEP_DAYS) return fail(command, 'refused on the runner: younger entries stay on a production server')
  const r = await x.root(
    `J=/var/log/journal; [ -d $J ] || { echo '@@none'; exit 0; }
C=$(( $(date +%s) - ${s.params.keepDays * 86_400} ))
last() { journalctl --file "$1" --quiet --no-pager -n 1 -o short-unix 2>/dev/null | awk '{print int($1); exit}'; }
first() { journalctl --file "$1" --quiet --no-pager -o short-unix 2>/dev/null | head -n 1 | awk '{print int($1)}'; }
N=0; K=
L=$(find $J -mindepth 2 -maxdepth 2 -type f \\( -name '*.journal' -o -name '*.journal~' \\) -printf '%Ts %p\\n' | sort -n)
IFS='
'
for l in $L; do
  t=\${l%% *}; f=\${l#* }; e=
  case "$f" in *@*) [ $N -lt ${REMOVE_MAX_JOURNAL} ] && [ "$t" -lt $C ] && e=$(last "$f");; esac
  if [ -n "$e" ] && [ "$e" -lt $C ]; then N=$((N+1)); printf '@@j\\t%s\\t%s\\n' "$f" "$e"; continue; fi
  b=$(first "$f"); [ -n "$b" ] && { [ -z "$K" ] || [ "$b" -lt "$K" ]; } && K=$b
done
printf '@@kept\\t%s\\n' "$K"`,
    600_000,
  )
  if (r.code !== 0) return fail(command, 'the journal could not be looked at', both(r))
  const old = rows(r, 'j')
  if (!old.length) return { status: 'ok', exitCode: 0, changed: false, command, output: '', diff: null, note: 'nothing that old in the journal' }
  if (old.some((c) => !JOURNAL_FILE.test(c[0]!))) return fail(command, 'a journal file has a name Yoda does not know')
  const f = await x.root(filesScript(old.map((c) => ({ path: c[0]! })), false), 300_000)
  const lines = f.code === 0 ? fileLines(f, old.length) : null
  if (!lines) return fail(command, 'the journal files could not be looked at', both(f))
  // A file somebody reads now is simply not on the list; the plan shows the ones that go.
  const items = old.flatMap((c, i) => (lines[i]!.why === 'ok' ? [{ path: c[0]!, identity: lines[i]!.identity, bytes: lines[i]!.bytes, mtime: Number(c[1]) }] : []))
  if (!items.length) return fail(command, 'the old journal files are in use')
  const kept = Number(rows(r, 'kept')[0]?.[0])
  return found(command, { what: 'journal', items, keptFrom: kept > 0 ? kept : null }, plural(items.length, 'journal file'))
}

// ---------------------------------------------------------------------------------------------------------------
// A folder
// ---------------------------------------------------------------------------------------------------------------

const ROOTS = FOLDER_ROOTS.join(' ')
/** The whole list of the folder we are in, as one hash; its own times are left out, because moving it changes them. */
const LIST = `list() (
  cd -P -- "$1" || exit 1
  E=$(find . -mindepth 1 -printf x 2>/dev/null | head -c ${REMOVE_MAX_ENTRIES + 1} | wc -c)
  [ "$E" -le ${REMOVE_MAX_ENTRIES} ] || { echo "more than ${REMOVE_MAX_ENTRIES} files and folders" >&2; exit 7; }
  H=$( { stat -c '%d:%i:%f:%u:%g' .; find . -mindepth 1 -printf '%P\\t%y\\t%D:%i\\t%s\\t%T@\\t%C@\\t%m:%U:%G:%n\\t%l\\0' | sort -z; } | sha256sum | cut -d' ' -f1)
  T=$(find . -mindepth 1 -printf '%Ts\\n' | sort -n | tail -n 1)
  # What deleting it gives back: a file that has a name outside it too gives nothing.
  B=$(find . -xdev -printf '%y %D:%i %n %b\\n' | awk '$1 == "d" { n += $4; next } { c[$2]++; l[$2] = $3; b[$2] = $4 } END { for (i in c) if (c[i] >= l[i]) n += b[i]; printf "%.0f", n * 512 }')
  printf '%s\\t%s\\t%s\\t%s\\n' "$H" "$E" "$B" "\${T:-0}"
)
# The logs in folder $1, by the names they have below $2: sign-in and audit logs, and logs younger
# than the days to keep. Counted, and some named. Anything that goes wrong here stops the step.
logs() (
  cd -P -- "$1" || exit 1
  tell() { LC_ALL=C grep -aiE -- "$2" "$W/names" >"$W/logs"; [ $? -le 1 ] || exit 1; printf '@@logs\\t%s\\t%s\\n' "$1" "$(wc -l <"$W/logs" | tr -dc 0-9)"; head -n ${SEEN_LOG_NAMES} "$W/logs" | sed "s/^/@@log\\t$1\\t/"; }
  find . -mindepth 1 ! -type d -printf "$2/%P\\0" >"$W/all" && tr '\\n\\t\\000' '??\\n' <"$W/all" >"$W/names" || exit 1
  tell signin ${q(SIGN_IN_LOG)} || exit 1
  find . -mindepth 1 -type f -mtime -${LOG_KEEP_DAYS} -printf "$2/%P\\0" >"$W/all" && tr '\\n\\t\\000' '??\\n' <"$W/all" >"$W/names" || exit 1
  tell young ${q(ANY_LOG)} || exit 1
)
# Is anything in it, or the folder itself, open somewhere (in any container too)?
# One after the other: a list still being made would hold the folder open itself.
busy() { find "$1" -printf '%D:%i\\n' >"$2/in" || return 0; sort -u -o "$2/in" "$2/in" || return 0; held >"$2/held" || return 0; [ -s "$2/held" ] || return 0; comm -12 "$2/in" "$2/held" | grep -q .; }`

/** Everything that would make a folder one that is still needed. Prints the reason and leaves with 5. */
const USED = `no() { printf '@@no\\t%s\\n' "$1"; echo "$2" >&2; exit 5; }
# A path that is the folder, something in it, or a folder above it that is not one of the roots.
near() { awk -v P="$P" -v R=${q(ROOTS)} 'BEGIN { n = split(R, a, " "); for (i = 1; i <= n; i++) root[a[i]] = 1 }
  { sub(/\\/+$/, ""); if ($0 == P || index($0, P "/") == 1 || (index(P, $0 "/") == 1 && split($0, d, "/") > 2 && !root[$0])) { print; exit } }'; }
[ "$(stat -f -c %T -- "$P")" = btrfs ] && [ "$(stat -c %i -- "$P")" = 256 ] && no not_allowed 'it is a subvolume'
awk -v P="$P" '{ if ($5 == P || index($5, P "/") == 1) f = 1 } END { exit !f }' /proc/self/mountinfo && no not_allowed 'a disk or folder is mounted there'
B=$(awk -v P="$P" '{ m = $5 == "/" ? "" : $5; if ((m == "" || P == m || index(P, m "/") == 1) && length(m) >= best) { best = length(m); d = $3; r = $4 == "/" ? "" : $4; l = length(m) } } END { print d "\\t" r substr(P, l + 1) }' /proc/self/mountinfo)
cat /proc/[0-9]*/mountinfo 2>/dev/null | cut -d' ' -f3,4 | sort -u | awk -v B="$B" 'BEGIN { split(B, b, "\\t") } $1 == b[1] && ($2 == b[2] || index($2, b[2] "/") == 1) { f = 1 } END { exit !f }' && no referenced 'it is mounted into a container or service'
if command -v docker >/dev/null 2>&1; then
  C=$(timeout 30 docker ps -aq 2>/dev/null) || { [ -d /var/lib/docker ] && no failed 'Docker does not answer, so its containers could not be asked'; C=; }
  if [ -n "$C" ]; then
    S=$(timeout 60 docker inspect --type container -f '{{range .Mounts}}{{.Source}}{{"\\n"}}{{end}}{{index .Config.Labels "com.docker.compose.project.working_dir"}}' $C 2>/dev/null) || no failed 'the containers could not be read'
    printf '%s\\n' "$S" | near | grep -q . && no referenced 'a container uses it, or a folder around it'
  fi
fi
Y=$( { find /opt /srv -maxdepth 5 -type f \\( -name '*compose*.yml' -o -name '*compose*.yaml' \\) 2>/dev/null; timeout 30 docker compose ls --all --format json 2>/dev/null | grep -oE '"ConfigFiles":"[^"]*"' | cut -d'"' -f4 | tr ',' '\\n'; } | sort -u | grep -vF -- "$P/")
{ printf '%s\\n' "$Y" | while read -r f; do [ -f "$f" ] || continue; cat -- "$f"; echo; grep -oE '(^|[^A-Za-z0-9._/])\\.{1,2}/[A-Za-z0-9._@+/-]+' -- "$f" | grep -oE '\\.{1,2}/.*' | while read -r p; do realpath -m -- "$(dirname -- "$f")/$p"; done; done
  find /etc/systemd/system /run/systemd/system /usr/lib/systemd/system /lib/systemd/system /etc/fstab /etc/exports /etc/exports.d /etc/samba /etc/nginx /etc/apache2 /etc/httpd /etc/caddy /etc/haproxy /etc/cron* /etc/logrotate.d /var/spool/cron -type f -size -1024k -exec cat -- {} + 2>/dev/null
} | grep -oE '/(opt|srv|var/cache)(/[A-Za-z0-9._@+-]+)+' | sort -u | near | grep -q . && no referenced 'a compose file, service, mount, web server or cron job names it, or a folder around it'
find "$D" "$(dirname -- "$D")" -maxdepth 1 -type l -exec readlink -f -- {} + 2>/dev/null | awk -v P="$P" '$0 == P || index($0, P "/") == 1 { f = 1 } END { exit !f }' && no referenced 'a link beside it leads into it'
find "$P" \\( -type b -o -type c -o -type s -o -type p -o -name .git -o -name PG_VERSION -o -iname 'ibdata*' -o -iname 'ib_logfile*' -o -name 'WiredTiger*' -o -iname DICOMDIR -o -iname '*.ibd' -o -iname '*.frm' -o -iname '*.mdf' -o -iname '*.ldf' -o -iname '*.dcm' -o -iname '*.sqlite' -o -iname '*.sqlite3' -o -iname '*.db' -o -iname '*.rdb' -o -iname '*.aof' -o -iname '*.qcow2' -o -iname '*.vmdk' -o -iname '*.vdi' -o -iname '*.vhd' -o -iname '*.vhdx' -o -iname '*.img' -o -iname 'swap*' -o -iname '*.sql' -o -iname '*.sql.*' -o -iname '*.dump' -o -iname '*.bak' -o -iname '*backup*' \\) -print -quit 2>/dev/null | grep -q . && no not_allowed 'it holds something that looks like data, a backup or a checkout'
busy "$P" "$W" && no in_use 'a program has something in it open'`

type Logs = { signIn: { count: number; names: string[] }; young: { count: number; names: string[] } }
function logsOf(r: RunResult): Logs | null {
  const one = (which: string) => {
    const count = rows(r, 'logs').find((c) => c[0] === which)?.[1]
    return /^\d+$/.test(count ?? '') ? { count: Number(count), names: rows(r, 'log').filter((c) => c[0] === which).slice(0, SEEN_LOG_NAMES).map((c) => withoutHidden(c[1] ?? '').slice(0, 300)) } : null
  }
  const [signIn, young] = [one('signin'), one('young')]
  return signIn && young && { signIn, young }
}
const NO_LOGS: Logs = { signIn: { count: 0, names: [] }, young: { count: 0, names: [] } }
/** On a production server the sign-in and audit logs in a folder keep all of it there (security review of #296, M1). */
const KEEP_LOGS = `G=$(logs "$P" "$NAME") || exit 7
printf '%s\\n' "$G"
[ "$PRODUCTION" = no ] || [ "$(printf '%s\\n' "$G" | awk -F'\\t' '$1 == "@@logs" && $2 == "signin" { print $3 }')" = 0 ] || no sign_in_log 'it holds sign-in or audit logs, which stay on a production server'`

function folderScript(path: string, production: boolean, run: { hash: string; aside: string; at: string; now: boolean } | null): string {
  return `${LIB}
${LIST}
P=${q(path)}; D=$(dirname -- "$P"); N=$(basename -- "$P"); NAME=$P; PRODUCTION=${production ? 'yes' : 'no'}
W=$(mktemp -d /run/yoda-rm-XXXXXXXX) || exit 6; trap 'rm -rf -- "$W"' EXIT
[ -e "$P" ] || [ -L "$P" ] || { printf '@@no\\tgone\\n'; exit 5; }
enter "$P" || { printf '@@no\\tlink\\n'; exit 5; }
ours "$D" || { printf '@@no\\tnot_allowed\\n'; echo 'a folder on the way is not only root'"'"'s' >&2; exit 5; }
cd /
${USED}
L=$(list "$P") || exit 7
printf '@@list\\t%s\\n' "$L"
${KEEP_LOGS}
${
  run
    ? `[ "$(printf '%s' "$L" | cut -f1)" = ${q(run.hash)} ] || no changed 'it is not as in the dry run'
A=${q(run.aside)}; A0=$(avail "$D"); cd -P -- "$D" || exit 6
mkdir -m 700 -- "$A" || no failed 'the folder to move it to is there already'
mv -T -n -- "./$N" "$A/$N"; [ -d "$A/$N" ] && [ ! -e "./$N" ] || { rmdir -- "$A" 2>/dev/null; no failed 'it could not be moved'; }
# Something may have its old name by now: then it still waits in $A, and this ends like a removal that broke off (\`brokeOff\`).
back() { mv -T -n -- "$A/$N" "./$N"; [ -d "./$N" ] && [ ! -e "$A/$N" ] || { echo "$2, and it could not be put back" >&2; exit 8; }; rmdir -- "$A"; no "$1" "$2, so it was put back"; }
[ "$(list "$A/$N" | cut -f1)" = ${q(run.hash)} ] || back changed 'it changed while it was moved'
busy "$A/$N" "$W" && back in_use 'a program has something in it open'
printf '@@moved\\n'
${run.now ? `cd -P -- "$A" && rm -rf --one-file-system -- "./$N"; cd /; [ -e "$A/$N" ] || { rmdir -- "$A"; printf '@@deleted\\n'; }` : ''}
printf '@@space\\t%s\\t%s\\n' "$A0" "$(avail "$D")"`
    : ''
}`
}

async function folder(x: HostCtx, s: Step<'remove.folder'>, mode: Mode, ctx: StepCtx, production: boolean): Promise<StepOutcome> {
  const { path, now } = s.params
  const command = now ? `move ${path} aside, look at it again, then delete it` : `move ${path} aside (nothing is deleted)`
  if (production && signInLog(path)) return fail(command, 'refused on the runner: sign-in and audit logs stay on a production server')
  if (mode === 'check') {
    const r = await x.root(folderScript(path, production, null), 600_000)
    const no = rows(r, 'no')[0]?.[0] as SkipReason | undefined
    const l = rows(r, 'list')[0]
    const logs = logsOf(r)
    if (no || r.code !== 0 || !l || !logs) return fail(command, r.stderr.trim().split('\n').at(-1)?.slice(0, 200) || 'the folder cannot go', both(r), space({ skipped: [{ item: path, why: no && REASONS.includes(no) ? no : 'failed' }] }))
    return found(command, { what: 'folder', items: [{ path, hash: l[0]!, entries: Number(l[1]), bytes: Number(l[2]), mtime: Number(l[3]), ...logs }] }, `1 folder with ${plural(Number(l[1]), 'entry').replace('entrys', 'entries')}`)
  }
  const want = parseSeen(x.expect?.[s.id])
  if (want?.what !== 'folder' || want.items[0]!.path !== path || ctx.job.kind !== 'ops_run') return fail(command, 'base changed: no dry run to compare with')
  const r = await x.root(folderScript(path, production, { hash: want.items[0]!.hash, aside: asideFolder(path, ctx.job.runId, s.id), at: asidePath(path, ctx.job.runId, s.id), now }), 1_800_000)
  const no = rows(r, 'no')[0]?.[0]
  if (no) return gone(command, r, [{ item: path, why: REASONS.includes(no) ? (no as SkipReason) : 'failed', bytes: 0 }])
  const moved = r.stdout.includes('@@moved')
  const deleted = r.stdout.includes('@@deleted')
  // Where it is, or how much of it, nobody can say: it goes on the server's list as not certain, and a person finishes it.
  if (brokeOff(r, moved || rows(r, 'list').length > 0)) return { ...gone(command, r, [{ item: path, why: deleted ? 'ok' : 'unknown', bytes: deleted ? want.items[0]!.bytes : 0 }], { unsure: true }), note: deleted ? 'the connection was lost after it was deleted' : BROKE_OFF }
  if (!moved) return fail(command, 'the folder could not be moved', both(r))
  const o = gone(command, r, [{ item: path, why: 'ok', bytes: want.items[0]!.bytes }], { aside: !deleted })
  return now && !deleted ? { ...o, status: 'failed', space: { ...o.space!, unsure: true }, note: 'moved aside, but it could not be deleted whole' } : o
}

async function asideFinish(x: HostCtx, s: Step<'aside.finish'>, mode: Mode, production: boolean): Promise<StepOutcome> {
  const { from, at, action } = s.params
  const command = action === 'delete' ? `delete ${at}` : `move ${at} back to ${from}`
  const run = mode === 'run'
  const del = action === 'delete'
  if (production && del && signInLog(from)) return fail(command, 'refused on the runner: sign-in and audit logs stay on a production server')
  // After a removal that broke off nobody knew what is left (`hash: null`): then the run compares with what the dry run listed.
  const want = parseSeen(x.expect?.[s.id])
  const hash = s.params.hash ?? (run && want?.what === 'folder' && want.items[0]!.path === at ? want.items[0]!.hash : null)
  if (run && !hash) return fail(command, 'base changed: no dry run to compare with')
  const r = await x.root(
    `${LIB}
${LIST}
A=${q(dirOf(at))}; N=${q(at.slice(at.lastIndexOf('/') + 1))}; F=${q(from)}; D=$(dirname -- "$F"); P=$A/$N; NAME=$F; PRODUCTION=${production ? 'yes' : 'no'}
no() { printf '@@no\\t%s\\n' "$1"; echo "$2" >&2; exit 5; }
W=$(mktemp -d /run/yoda-rm-XXXXXXXX) || exit 6; trap 'rm -rf -- "$W"' EXIT
[ -e "$A/$N" ] || no gone 'it is not there any more'
enter "$A" || no link 'the path goes through a link'
ours "$A" && [ "$(stat -c '%u:%a' .)" = 0:700 ] || no not_allowed 'the folder it waits in is not as Yoda left it'
[ -d "./$N" ] && [ ! -L "./$N" ] || no link 'it is not a folder any more'
awk -v P="$A" '{ if (index($5, P "/") == 1) f = 1 } END { exit !f }' /proc/self/mountinfo && no not_allowed 'something is mounted there'
L=$(list "./$N") || exit 7
${hash ? `[ "$(printf '%s' "$L" | cut -f1)" = ${q(hash)} ] || no changed 'it is not as when it was moved'` : ''}
${del ? KEEP_LOGS : ''}
busy "$A/$N" "$W" && no in_use 'a program has something in it open'
${action === 'restore' ? `[ ! -e "$F" ] && [ ! -L "$F" ] || no failed 'something has its old name now'\n[ -d "$D" ] && ours "$D" || no not_allowed 'the folder it was in is gone or not only root'"'"'s'` : ''}
printf '@@list\\t%s\\n' "$L"; A0=$(avail "$A")
${run ? (del ? `rm -rf --one-file-system -- "./$N"; [ ! -e "./$N" ] || no failed 'not all of it could be deleted'` : `mv -T -n -- "./$N" "$F"; [ -d "$F" ] && [ ! -e "./$N" ] || no failed 'it could not be moved back'`) + `\ncd /; rmdir -- "$A"; printf '@@space\\t%s\\t%s\\n' "$A0" "$(avail "$D")"` : ''}`,
    1_800_000,
  )
  const no = rows(r, 'no')[0]?.[0]
  const l = rows(r, 'list')[0]
  const logs = del ? logsOf(r) : NO_LOGS
  if (run && !no && brokeOff(r, !!l)) return { ...gone(command, r, [{ item: at, why: 'unknown', bytes: 0 }], { unsure: true }), note: BROKE_OFF }
  if (no || r.code !== 0 || !l || !logs) {
    const why = no && REASONS.includes(no) ? (no as SkipReason) : 'failed'
    return run && no ? gone(command, r, [{ item: at, why, bytes: 0 }], { unsure: del && no === 'failed' }) : fail(command, r.stderr.trim().split('\n').at(-1)?.slice(0, 200) || 'the folder could not be looked at', both(r), space({ skipped: [{ item: at, why }] }))
  }
  const bytes = Number(l[2])
  if (!run) return found(command, { what: 'folder', items: [{ path: at, hash: l[0]!, entries: Number(l[1]), bytes, mtime: Number(l[3]), ...logs }] }, del ? '1 folder' : 'nothing: it goes back')
  return del ? gone(command, r, [{ item: at, why: 'ok', bytes }]) : { ...gone(command, r, [{ item: at, why: 'ok', bytes }], { freed: 0 }), note: 'back where it was' }
}

// ---------------------------------------------------------------------------------------------------------------
// Docker images
// ---------------------------------------------------------------------------------------------------------------

const UNIT: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 }
export function dockerSize(text: string): number | null {
  const m = /^([\d.]+)\s*([kKMGT]?B)$/.exec(text.trim())
  return m ? Math.round(Number(m[1]) * UNIT[m[2]!.toUpperCase()]!) : null
}
/** `docker.io/library/nginx`, `nginx` and `nginx:latest` are one name. */
const plainTag = (t: string) => {
  const n = t.replace(/@sha256:.*$/, '').replace(/^(docker\.io\/)?(library\/)?/, '')
  return /:[^/]+$/.test(n) ? n : `${n}:latest`
}
/** Does a compose file's `image:` value name this tag? With a variable in it, by what comes before the variable. */
export function composeNames(value: string, tag: string): boolean {
  const v = value.trim().replace(/^(["'])(.*?)\1.*$/, '$2').replace(/\s+#.*$/, '').trim()
  if (!v) return false
  const at = v.indexOf('$')
  return at >= 0 ? plainTag(tag).startsWith(v.slice(0, at).replace(/^(docker\.io\/)?(library\/)?/, '')) : plainTag(v) === plainTag(tag)
}
const TAG = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,299}$/

type Image = { id: string; tags: string[]; bytes: number; shared: boolean; created: string }
/** What the images are now, and why one may not go. */
async function lookImages(x: HostCtx, ids: string[], sizes: boolean): Promise<{ images: Map<string, Image | SkipReason>; r: RunResult } | { r: RunResult; why: string }> {
  const r = await x.root(
    `command -v docker >/dev/null 2>&1 && timeout 30 docker info >/dev/null 2>&1 || { echo 'Docker does not answer' >&2; exit 6; }
[ "$(docker info --format '{{.Swarm.LocalNodeState}}')" = inactive ] || { echo 'this is a Swarm node' >&2; exit 6; }
{ [ -d /etc/kubernetes ] || [ -d /var/lib/kubelet/pods ] || [ -d /var/lib/rancher ]; } && { echo 'this is a Kubernetes node' >&2; exit 6; }
for i in ${ids.map(q).join(' ')}; do timeout 20 docker image inspect --format '@@i{{"\\t"}}{{.Id}}{{"\\t"}}{{.Size}}{{"\\t"}}{{.Created}}{{range .RepoTags}}{{"\\t"}}{{.}}{{end}}' "$i" 2>/dev/null || true; done
C=$(timeout 30 docker ps -aq --no-trunc) || exit 6
[ -z "$C" ] || timeout 60 docker inspect --type container --format '@@c{{"\\t"}}{{.Image}}{{"\\t"}}{{.Config.Image}}' $C || exit 6
{ find /opt /srv /home /root -maxdepth 6 -type f \\( -name '*compose*.yml' -o -name '*compose*.yaml' \\) 2>/dev/null; timeout 30 docker compose ls --all --format json 2>/dev/null | grep -oE '"ConfigFiles":"[^"]*"' | cut -d'"' -f4 | tr ',' '\\n'; } | sort -u | while read -r f; do [ -f "$f" ] && sed -nE 's/^[[:space:]]*image:[[:space:]]*(.+)$/@@y\\t\\1/p' -- "$f"; done
${sizes ? `timeout 120 docker system df -v --format '{{range .Images}}@@u{{"\\t"}}{{.ID}}{{"\\t"}}{{.UniqueSize}}{{"\\n"}}{{end}}' 2>/dev/null || true` : 'true'}`,
    420_000,
  )
  if (r.code !== 0) return { r, why: r.stderr.trim().split('\n').at(-1)?.slice(0, 200) || 'the images could not be looked at' }
  const used = rows(r, 'c')
  const named = rows(r, 'y').map((c) => c[0] ?? '')
  const unique = rows(r, 'u')
  const images = new Map<string, Image | SkipReason>()
  for (const id of ids) {
    const i = rows(r, 'i').find((c) => c[0] === id)
    if (!i) images.set(id, 'gone')
    else {
      const tags = i.slice(3).filter((t) => t && !t.includes('<none>')).sort()
      if (tags.some((t) => !TAG.test(t))) images.set(id, 'not_allowed')
      else if (used.some((c) => c[0] === id || tags.some((t) => plainTag(t) === plainTag(c[1] ?? '')))) images.set(id, 'in_use')
      else if (named.some((v) => tags.some((t) => composeNames(v, t)))) images.set(id, 'referenced')
      else {
        const short = id.slice(7)
        const u = unique.find((c) => /^[0-9a-f]{12,64}$/.test((c[0] ?? '').replace(/^sha256:/, '')) && short.startsWith(c[0]!.replace(/^sha256:/, '')))
        const own = u ? dockerSize(u[1] ?? '') : null
        images.set(id, { id, tags, bytes: own ?? (Number(i[1]) || 0), shared: own === null, created: (i[2] ?? '').slice(0, 40) })
      }
    }
  }
  return { images, r }
}

async function images(x: HostCtx, s: Step<'remove.images'>, mode: Mode): Promise<StepOutcome> {
  const command = `docker image rm --no-prune <${plural(s.params.ids.length, 'image')}, by id>`
  const look = await lookImages(x, s.params.ids, mode === 'check')
  if ('why' in look) return fail(command, look.why, both(look.r))
  if (mode === 'check') {
    const skipped = [...look.images].flatMap(([item, i]) => (typeof i === 'string' ? [{ item, why: i }] : []))
    if (skipped.length) return fail(command, `${plural(skipped.length, 'image')} cannot go`, '', space({ skipped }))
    return found(command, { what: 'images', items: s.params.ids.map((id) => look.images.get(id) as Image) }, plural(s.params.ids.length, 'image'))
  }
  const want = parseSeen(x.expect?.[s.id])
  if (want?.what !== 'images') return fail(command, 'base changed: no dry run to compare with')
  const why = new Map<string, SkipReason>()
  const go = want.items.filter((i) => {
    const now = look.images.get(i.id)
    if (!s.params.ids.includes(i.id) || !ImageId.safeParse(i.id).success || !now) return false
    if (typeof now === 'string') why.set(i.id, now)
    else if (now.tags.join(' ') !== i.tags.join(' ')) why.set(i.id, 'changed')
    return !why.has(i.id)
  })
  // By its tags, each checked to be this image still, so nothing has to be forced; Docker itself refuses one a container uses.
  const r = await x.root(
    `R=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null); avail() { df -B1 --output=avail -- "$1" 2>/dev/null | tail -n 1 | tr -dc 0-9; }; A0=$(avail "$R")
is() { [ "$(docker image inspect --format '{{.Id}}' "$1" 2>/dev/null)" = "$2" ]; }
${go.map((i) => `${i.tags.map((t) => `is ${q(t)} ${q(i.id)} && docker image rm --no-prune ${q(t)} >/dev/null`).join('; ')}${i.tags.length ? '; ' : ''}is ${q(i.id)} ${q(i.id)} && docker image rm --no-prune ${q(i.id)} >/dev/null; is ${q(i.id)} ${q(i.id)} || printf '@@gone\\t%s\\n' ${q(i.id)}`).join('\n')}
printf '@@space\\t%s\\t%s\\n' "$A0" "$(avail "$R")"`,
    1_200_000,
  )
  const removed = new Set(rows(r, 'gone').map((c) => c[0]))
  const unsure = go.length > 0 && brokeOff(r, removed.size > 0)
  return gone(command, r, want.items.map((i) => ({ item: i.tags[0] ?? i.id, why: why.get(i.id) ?? (removed.has(i.id) ? 'ok' : unsure ? 'unknown' : 'failed'), bytes: i.bytes })), { unsure, atMost: want.items.some((i) => i.shared && removed.has(i.id)) })
}

// ---------------------------------------------------------------------------------------------------------------
// Packages
// ---------------------------------------------------------------------------------------------------------------

type Pkg = { name: string; version: string; bytes: number }
const APT_ONLY_NAMED = '-o APT::Get::AutomaticRemove=false -o APT::AutoRemove::RecommendsImportant=true'
const kernelOf = (name: string) => /^linux-(?:image|image-unsigned|modules|modules-extra|headers|tools|kbuild)-(\d+\.\d+\.\S+)$/.exec(name)?.[1] ?? null

async function lookPackages(x: HostCtx, names: string[]): Promise<{ pkgs: Map<string, Pkg | SkipReason>; r: RunResult } | { r: RunResult; why: string }> {
  const r = await x.root(
    `command -v apt-get >/dev/null 2>&1 && command -v dpkg-query >/dev/null 2>&1 || { echo 'not a Debian or Ubuntu server' >&2; exit 6; }
printf '@@k\\t%s\\n' "$(uname -r)"
dpkg-query -W -f '\${db:Status-Status}\\t\${Package}\\n' 'linux-image-[0-9]*' 'linux-image-unsigned-[0-9]*' 2>/dev/null | awk -F'\\t' '$1 == "installed" { sub(/^linux-image-(unsigned-)?/, "", $2); print $2 }' | sort -V | tail -n 1 | sed 's/^/@@n\\t/'
for p in ${names.map(q).join(' ')}; do dpkg-query -W -f '@@p\\t'"$p"'\\t\${Version}\\t\${Installed-Size}\\t\${Essential}\\t\${Protected}\\t\${Priority}\\t\${db:Status-Status}\\n' -- "$p" 2>/dev/null || true; done`,
    120_000,
  )
  if (r.code !== 0) return { r, why: r.stderr.trim().slice(0, 200) || 'the packages could not be looked at' }
  const kernels = [rows(r, 'k')[0]?.[0], rows(r, 'n')[0]?.[0]].filter((k): k is string => !!k)
  const pkgs = new Map<string, Pkg | SkipReason>()
  for (const name of names) {
    const c = rows(r, 'p').filter((p) => p[0] === name && p[6] === 'installed')
    const k = kernelOf(name.replace(/:.*$/, ''))
    if (c.length !== 1) pkgs.set(name, c.length ? 'not_allowed' : 'gone')
    // The headers of the running kernel are named after it without its flavour too.
    else if (c[0]![3] === 'yes' || c[0]![4] === 'yes' || c[0]![5] === 'required' || (k && kernels.some((u) => u === k || u.startsWith(`${k}-`) || k.startsWith(`${u}-`)))) pkgs.set(name, 'not_allowed')
    else pkgs.set(name, { name, version: c[0]![1]!, bytes: (Number(c[0]![2]) || 0) * 1024 })
  }
  return { pkgs, r }
}
/** The simulated set must be the named one, no more and no less. */
async function simulate(x: HostCtx, names: string[]): Promise<{ ok: boolean; others: string[]; r: RunResult }> {
  const r = await x.root(`apt-get -s -o Debug::NoLocking=1 ${APT_ONLY_NAMED} remove ${names.map(q).join(' ')}`, 300_000)
  const plan = aptPlan(r.stdout)
  const plain = (n: string) => n.replace(/:.*$/, '')
  const want = new Set(names.map(plain))
  const others = [...plan.remove.filter((n) => !want.has(plain(n))), ...plan.install]
  return { ok: r.code === 0 && !others.length && plan.remove.length === names.length, others, r }
}

async function packages(x: HostCtx, s: Step<'remove.packages'>, mode: Mode): Promise<StepOutcome> {
  const names = s.params.packages
  const command = `apt-get remove --no-auto-remove ${names.join(' ')}`
  const look = await lookPackages(x, names)
  if ('why' in look) return fail(command, look.why, both(look.r))
  if (mode === 'check') {
    const skipped = [...look.pkgs].flatMap(([item, p]) => (typeof p === 'string' ? [{ item, why: p }] : []))
    if (skipped.length) return fail(command, `${plural(skipped.length, 'package')} cannot go`, '', space({ skipped }))
    const sim = await simulate(x, names)
    if (!sim.ok) return fail(command, sim.others.length ? `others would change too: ${sim.others.slice(0, 15).join(' ')}` : 'apt would not remove exactly these', both(sim.r))
    return found(command, { what: 'packages', items: names.map((n) => look.pkgs.get(n) as Pkg) }, plural(names.length, 'package'))
  }
  const want = parseSeen(x.expect?.[s.id])
  if (want?.what !== 'packages') return fail(command, 'base changed: no dry run to compare with')
  const why = new Map<string, SkipReason>()
  const go: string[] = []
  for (const i of want.items) {
    const now = names.includes(i.name) ? look.pkgs.get(i.name) : 'not_allowed'
    if (!now || typeof now === 'string') why.set(i.name, now || 'not_allowed')
    else if (now.version !== i.version) why.set(i.name, 'changed')
    else go.push(i.name)
  }
  if (go.length) {
    const sim = await simulate(x, go)
    if (!sim.ok) return fail(command, 'base changed: apt would now change other packages than the dry run showed', both(sim.r))
  }
  const r = go.length
    ? await x.root(
        `avail() { df -B1 --output=avail -- "$1" 2>/dev/null | tail -n 1 | tr -dc 0-9; }; A0=$(avail /usr)
DEBIAN_FRONTEND=noninteractive; NEEDRESTART_MODE=l; export DEBIAN_FRONTEND NEEDRESTART_MODE
apt-get -q -y -o DPkg::Lock::Timeout=120 ${APT_ONLY_NAMED} --no-auto-remove remove ${go.map(q).join(' ')} >&2; rc=$?
for p in ${go.map(q).join(' ')}; do [ "$(dpkg-query -W -f '\${db:Status-Status}' -- "$p" 2>/dev/null)" = installed ] || printf '@@gone\\t%s\\n' "$p"; done
printf '@@space\\t%s\\t%s\\n' "$A0" "$(avail /usr)"; exit $rc`,
        1_800_000,
      )
    : { code: 0, stdout: '', stderr: '', timedOut: false }
  const removed = new Set(rows(r, 'gone').map((c) => c[0]))
  const unsure = go.length > 0 && brokeOff(r, removed.size > 0)
  const o = gone(command, r, want.items.map((i) => ({ item: i.name, why: why.get(i.name) ?? (removed.has(i.name) ? 'ok' : unsure ? 'unknown' : 'failed'), bytes: i.bytes })), { unsure })
  return r.code === 0 ? o : { ...o, status: 'failed', exitCode: r.code }
}

// ---------------------------------------------------------------------------------------------------------------
// A program and its arguments
// ---------------------------------------------------------------------------------------------------------------

/** Each argument quoted whole: the shell that starts it has nothing left to read. An empty environment, no input. */
export const programLine = (c: { program: string; args: string[] }) => ['env', '-i', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL=C', 'HOME=/', c.program, ...c.args].map(q).join(' ')

async function program(x: HostCtx, s: Step<'program'>, mode: Mode): Promise<StepOutcome> {
  const command = [s.params.program, ...s.params.args].join(' ')
  // Nothing the AI wrote runs before people approved it, not even to try.
  if (mode === 'check') return { status: 'not_checked', exitCode: null, changed: null, command, output: '', diff: null, note: 'a command cannot be checked first' }
  const line = `cd / && exec ${programLine(s.params)} </dev/null`
  const r = s.params.asRoot ? await x.root(line, 30 * 60_000) : await x.user(line, 30 * 60_000)
  return { status: r.code === 0 ? 'changed' : 'failed', exitCode: r.timedOut ? null : r.code, changed: true, command, output: `${both(r)}${r.timedOut ? '\n[timed out]' : ''}`, diff: null, note: r.timedOut ? 'timed out' : null }
}

export type RemoveStep = Extract<OpsStep, { kind: 'remove.files' | 'remove.folder' | 'remove.images' | 'remove.packages' | 'journal.trim' | 'program' | 'aside.finish' }>

export async function runRemove(x: HostCtx, s: RemoveStep, mode: Mode, ctx: StepCtx): Promise<StepOutcome> {
  const production = jobProduction(ctx.job).includes(x.h.assetId)
  switch (s.kind) {
    case 'remove.files': {
      const command = `delete ${plural(s.params.paths.length, 'file')} by name`
      if (mode === 'check') return checkFiles(x, s.params.paths, command)
      const want = parseSeen(x.expect?.[s.id])
      if (want?.what !== 'files' || want.items.length !== s.params.paths.length || want.items.some((i, n) => i.path !== s.params.paths[n])) return fail(command, 'base changed: no dry run to compare with')
      return removeFiles(x, want.items, command)
    }
    case 'journal.trim': {
      if (mode === 'check') return checkJournal(x, s, production)
      const command = `remove archived journal files whose last entry is older than ${s.params.keepDays} days`
      if (!x.expect?.[s.id]) return { status: 'ok', exitCode: 0, changed: false, command, output: '', diff: null, note: 'nothing to remove (as in the dry run)' }
      const want = parseSeen(x.expect[s.id])
      const latest = Date.now() / 1000 - (production ? Math.max(LOG_KEEP_DAYS, s.params.keepDays) : s.params.keepDays) * 86_400
      if (want?.what !== 'journal' || want.items.some((i) => !JOURNAL_FILE.test(i.path) || i.mtime > latest)) return fail(command, 'base changed: no dry run to compare with')
      return removeFiles(x, want.items, command)
    }
    case 'remove.folder':
      return folder(x, s, mode, ctx, production)
    case 'aside.finish':
      return asideFinish(x, s, mode, production)
    case 'remove.images':
      return images(x, s, mode)
    case 'remove.packages':
      return packages(x, s, mode)
    case 'program':
      return program(x, s, mode)
  }
}
