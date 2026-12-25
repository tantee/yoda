import { z } from 'zod'
import { AssetCriticality, AssetEnvironment } from './infra.js'
import { AuthMethod, FromAddress, HostAddress, LoginUser, SealInput, WizardSudoMode, parsePublicKeyLine } from './infra-ssh.js'

/**
 * Servers → Add server (1.115.0, docs/design/2026-12-21-infra-easy-setup.md §4.4, E6–E9): admins and infra operators
 * add a server in one flow. The host key is shown and trusted first (E6); then either an existing account's password,
 * sealed in the browser to the site's runners and bound to the trusted host key, used once by a runner to create
 * `yoda-ops` (E9), or a snippet the person runs on the server. `yoda-ops` gets the site's generated key, restricted by
 * `from=`, and sudo none or full (E7). Then a fact run.
 */

const uuid = z.string().uuid()

/** The login the wizard leaves behind. */
export const OPS_USER = 'yoda-ops'
/** Runners older than this do not know the `bootstrap` job. */
export const BOOTSTRAP_RUNNER_VERSION = '1.115.0'
/** How long a sealed one-time password may wait for its runner (core and the runner both enforce it). */
export const BOOTSTRAP_TTL_MINUTES = 15
/**
 * Runners older than this (1.120.0) cannot say which login methods a server offers, answer keyboard-interactive, check
 * their own work after Add server, or take `yoda-ops` off a server. They still make `yoda-ops` with a password.
 */
export const ADD_SERVER_RUNNER_VERSION = '1.120.0'
/** Key-only servers: how long Yoda keeps trying the new login after showing the command. */
export const KEY_WAIT_MINUTES = 15
/** Wrong passwords in an hour for one account after which the page says another try could lock it. */
export const LOCK_WARNING_AFTER = 2
/**
 * Wrong passwords in an hour for one account at one address and port (whatever server record it was tried through)
 * after which core refuses another try until the oldest of them is an hour old (security review of #280, S4).
 */
export const WRONG_PASSWORD_LIMIT = 5
/**
 * Key-only servers: at most this many login checks in any 10 minutes (security review of #280, S3). Each check that
 * fails before the command ran is an "Invalid user yoda-ops" line in the server's log, and fail2ban's sshd filter bans
 * after 5 in 10 minutes by default; a ban would stop all of Yoda's work on that server.
 */
export const KEY_WAIT_TRIES_PER_10_MIN = 4
/** A removal of `yoda-ops` no runner took in this time ends (the account is still on the server; the page says so). */
export const REMOVE_OPS_TTL_MINUTES = 60

/** An IPv4 address as `inet_aton` reads it (1 to 4 parts; decimal, 0x hex or 0 octal), as a 32-bit number. */
function looseIpv4(a: string): number | null {
  const parts = a.split('.')
  if (parts.length > 4 || parts.some((p) => !/^(0x[0-9a-f]*|[0-9]+)$/.test(p))) return null
  const nums = parts.map((p) => (p.startsWith('0x') ? parseInt(p.slice(2) || '0', 16) : /^0[0-7]+$/.test(p) ? parseInt(p, 8) : /^0[0-9]+$/.test(p) ? NaN : Number(p)))
  if (nums.some((n) => !Number.isFinite(n))) return null
  const last = nums.pop()!
  if (nums.some((n) => n > 255) || last >= 2 ** (8 * (4 - nums.length))) return null
  return nums.reduce((acc, n, i) => acc + n * 2 ** (8 * (3 - i)), 0) + last
}

/** An IPv6 address (with `::`, a dotted IPv4 tail and a `%zone`) as 16 bytes. */
function ipv6Bytes(a: string): number[] | null {
  const s = a.replace(/%.*$/, '')
  if (!/^[0-9a-f:.]+$/.test(s) || (s.match(/::/g) ?? []).length > 1) return null
  let tail: number[] = []
  let head = s
  const v4 = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s)
  if (v4) {
    const q = v4[1]!.split('.').map(Number)
    if (q.some((n) => n > 255)) return null
    tail = q
    head = s.slice(0, -v4[1]!.length - 1)
    if (head.endsWith(':')) head += ':'
  }
  const groupsWanted = 8 - tail.length / 2
  const [l, r] = head.includes('::') ? head.split('::') : [head, null]
  const left = l ? l.split(':') : []
  const right = r ? r.split(':') : []
  if ([...left, ...right].some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null
  const fill = groupsWanted - left.length - right.length
  if (r === null ? fill !== 0 : fill < 1) return null
  const groups = [...left, ...Array(fill).fill('0'), ...right].map((g) => parseInt(g, 16))
  return [...groups.flatMap((g) => [g >> 8, g & 255]), ...tail]
}

const refusedV4 = (n: number) => {
  const x = Math.floor(n / 2 ** 24)
  const y = Math.floor(n / 2 ** 16) % 256
  return x === 127 || x === 0 || (x === 169 && y === 254)
}

function refusedV6(b: number[]): boolean {
  const zeros = (from: number, to: number) => b.slice(from, to).every((x) => x === 0)
  const v4 = () => ((b[12]! * 256 + b[13]!) * 256 + b[14]!) * 256 + b[15]!
  if (zeros(0, 15) && (b[15] === 0 || b[15] === 1)) return true // :: and ::1
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return true // fe80::/10
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return refusedV4(v4()) // ::ffff:a.b.c.d
  if (zeros(0, 12)) return refusedV4(v4()) // the old ::a.b.c.d
  // NAT64 (1.121.1): 64:ff9b::/96 and the local-use 64:ff9b:1::/48 carry an IPv4 address in the last 32 bits.
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && (zeros(4, 12) || (b[4] === 0 && b[5] === 1))) return refusedV4(v4())
  return false
}

/** Names that are this machine on common systems. */
const LOCAL_NAMES = new Set(['localhost', 'localhost.localdomain', 'localhost6', 'localhost6.localdomain6', 'ip6-localhost', 'ip6-loopback', 'ip6-localnet'])

/**
 * Whether an IP address (as a resolver returns it, or written in any form a resolver accepts) is loopback, link-local or
 * unspecified (re-check of #280, A9). Not an IP address: false.
 */
export function refusedIp(address: string): boolean {
  const a = address.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (a.includes(':')) {
    const b = ipv6Bytes(a)
    return !!b && refusedV6(b)
  }
  const n = looseIpv4(a)
  return n !== null && refusedV4(n)
}

/**
 * Addresses Add server refuses (security review of #280, N1; re-check A9): loopback, link-local and unspecified ones,
 * which would point a runner at itself or at its own network's metadata services, in every form a resolver reads
 * (127.1, 2130706433, 0x7f000001, 0177.0.0.1, ::ffff:7f00:1) and the names for this machine. Private addresses stay
 * allowed: hospital servers use them. Any other name is checked by the runner, on what it resolves to.
 */
export function refusedServerAddress(address: string): boolean {
  const a = address.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (LOCAL_NAMES.has(a) || a.endsWith('.localhost')) return true
  return refusedIp(a)
}

/** Step 1, where: the asset is found by its address and port, or made. */
export const AddServerStart = z.object({
  siteId: uuid,
  address: HostAddress,
  port: z.number().int().min(1).max(65535).default(22),
  name: z.string().trim().min(1).max(120).optional(),
  projectId: uuid,
  environment: AssetEnvironment,
  criticality: AssetCriticality.default('normal'),
  holdsPatientData: z.boolean().default(false),
  noAi: z.boolean().default(false),
  /** 1.120.0: the account the person will log in with; the runner asks the server which login methods it offers it. */
  loginUser: LoginUser.optional(),
  /** 1.120.0: the address belongs to a retired server: `restore` it, or delete it for good and `fresh` start again. */
  retired: z.enum(['restore', 'fresh']).optional(),
})
export type AddServerStart = z.infer<typeof AddServerStart>

export const AddServerStarted = z.object({
  assetId: uuid,
  /** A new asset, or one that already had this address and port. */
  created: z.boolean(),
  /** The host key scan (none when the host already has a key a vault manager pinned). */
  scanJobId: uuid.nullable(),
  /** Production or patient data: trusting the host key needs "I compared it" (E6), even when it was pinned before. */
  compareRequired: z.boolean(),
  /** What Yoda has for the server (an existing one keeps its own; review of #233, N3). */
  stored: z.object({ name: z.string(), environment: AssetEnvironment, holdsPatientData: z.boolean() }),
  /** The login the server uses now: Add server replaces it only when asked to (review of #233, M4). */
  credential: z.object({ id: uuid, name: z.string() }).nullable(),
})
export type AddServerStarted = z.infer<typeof AddServerStarted>

/**
 * Step 2: trust the scanned host key, or confirm the key a vault manager pinned before (the same fingerprint: recorded,
 * not pinned again). `compared`: the person ticked "I compared it with the server's console".
 */
export const AddServerTrust = z.object({
  fingerprint: z.string().trim().min(10).max(100),
  /** The person compared it with the server's console (optional; recorded when they say so). */
  compared: z.boolean().default(false),
  /**
   * 1.120.0, patient-data servers: the person clicked "trust this server" with the key shown. An acknowledgement that
   * Yoda trusts what answered at this address first, not a verification.
   */
  acknowledged: z.boolean().optional(),
})
export type AddServerTrust = z.infer<typeof AddServerTrust>

/**
 * Step 3a: an existing account's password, sealed in the browser to every confirmed runner key of the site with the
 * one target (address, port, user, trusted host key) and an expiry inside the seal; `bootstrapId` is the browser's
 * random id the seals are bound to. A sudo password that differs from the login's goes the same way.
 */
export const AddServerBootstrap = z.object({
  bootstrapId: uuid,
  /** Not `yoda-ops` itself (re-check of #233, N-B): the run would end its own login. */
  loginUser: LoginUser.refine((u) => u !== OPS_USER, { message: 'login_is_ops' }),
  sudoMode: WizardSudoMode,
  seals: z.array(SealInput).min(1).max(10),
  sudoSeals: z.array(SealInput).max(10).default([]),
  /** The server has another login: replace it with yoda-ops (recorded; review of #233, M4). */
  replace: z.boolean().default(false),
  /** 1.120.0: keyboard-interactive when the server offers no plain password login (default password). */
  authMethod: AuthMethod.optional(),
})
export type AddServerBootstrap = z.infer<typeof AddServerBootstrap>

/** 1.120.0, a retry with another address or port (a server not reached yet). */
export const AddServerRetarget = z.object({ address: HostAddress, port: z.number().int().min(1).max(65535) })
export type AddServerRetarget = z.infer<typeof AddServerRetarget>

/** 1.120.0, key-only servers: Yoda tries the new login for a while (`KEY_WAIT_MINUTES`) after the command is shown. */
export const AddServerKeyWait = z.object({ sudoMode: WizardSudoMode, replace: z.boolean().default(false), loginUser: LoginUser.optional() })
export type AddServerKeyWait = z.infer<typeof AddServerKeyWait>

/**
 * What the key-only wait gives the page. The short address is in this answer only (Yoda keeps the hash of its token):
 * a page opened again asks for a new command, and the one before stops working.
 */
export const AddServerKeyWaitStarted = z.object({
  /** `pending` while a runner makes the site key: ask again. */
  status: z.enum(['pending', 'active']),
  until: z.string(),
  onServer: z.string().nullable(),
  fromComputer: z.string().nullable(),
  /** The complete script, the same text in every form. */
  script: z.string().nullable(),
  /** The short address (1.123.0); null when Yoda's public URL is not https. */
  link: z.object({ id: uuid, url: z.string() }).nullable(),
})
export type AddServerKeyWaitStarted = z.infer<typeof AddServerKeyWaitStarted>

/** Step 3b: the site key for a sudo mode (made on first use) and the snippet to run on the server as root. */
export const AddServerKeyInput = z.object({ sudoMode: WizardSudoMode, replace: z.boolean().default(false) })
export const AddServerKey = z.object({
  credentialId: uuid,
  /** `pending` while a runner makes the key: ask again. */
  status: z.enum(['pending', 'active']),
  /** The public half and its SHA256 fingerprint (sealed with the password; review of #233, M2). */
  publicKey: z.string().nullable(),
  fingerprint: z.string().nullable(),
  /** The site's runner addresses, the `from=` list (sealed with the password). */
  fromAddresses: z.array(z.string()),
  authorizedKeysLine: z.string().nullable(),
  snippet: z.string().nullable(),
})
export type AddServerKey = z.infer<typeof AddServerKey>

/** What the wizard's last step follows: the bootstrap job (password way), then the fact run. */
export const AddServerProgress = z.object({
  assetId: uuid,
  bootstrap: z
    .object({
      jobId: uuid,
      status: z.enum(['queued', 'running', 'done', 'failed', 'cancelled']),
      outcome: z.string().nullable(),
      step: z.string().nullable(),
      /** Done, but the server's login was changed meanwhile, so `yoda-ops` is not used (re-review of #233, R4). */
      attached: z.boolean().nullable(),
      /** The `yoda-ops` an earlier wizard run made was used again. */
      reused: z.boolean(),
      /**
       * While queued: the runner that made the site key, the only one that takes the job (re-check of #233, N-C).
       * `removed`: revoked or gone; another runner makes a new key after a rotation.
       */
      maker: z.object({ name: z.string().nullable(), online: z.boolean(), removed: z.boolean() }).nullable(),
    })
    .nullable(),
  factsJobId: uuid.nullable(),
})
export type AddServerProgress = z.infer<typeof AddServerProgress>

/** One line of the result list (1.120.0): what Yoda checked by itself. */
export const AddServerCheckKey = z.enum(['hostKey', 'account', 'sudo', 'restricted', 'newLogin', 'facts', 'passwordDiscarded'])
export type AddServerCheckKey = z.infer<typeof AddServerCheckKey>
export const AddServerCheck = z.object({ key: AddServerCheckKey, state: z.enum(['ok', 'failed', 'pending', 'skipped']) })
export type AddServerCheck = z.infer<typeof AddServerCheck>

/**
 * 1.120.0: everything the one-page Add server shows, for a server being added (also when the page is opened again).
 *
 * `stage`: `scanning` (the runner reads the host key and the login methods), `trust` (a patient-data server: one click),
 * `login` (the password or the key-only command), `working` (the runner makes `yoda-ops`, then the checks run),
 * `key_wait` (key-only: Yoda tries the new login), `done`, `failed` (a plain reason, retry on the page),
 * `host_key_changed` (stops; a person decides).
 */
export const AddServerState = z.object({
  assetId: uuid,
  name: z.string(),
  siteId: uuid,
  siteName: z.string(),
  address: z.string(),
  port: z.number().int(),
  environment: AssetEnvironment,
  holdsPatientData: z.boolean(),
  retired: z.boolean(),
  stage: z.enum(['scanning', 'trust', 'login', 'working', 'key_wait', 'done', 'failed', 'host_key_changed']),
  hostKey: z.object({
    status: z.enum(['none', 'scanned', 'pinned', 'changed']),
    algorithm: z.string().nullable(),
    fingerprint: z.string().nullable(),
    /** Pinned on first contact (trusted as it answered), not compared. */
    firstContact: z.boolean(),
    pinnedByName: z.string().nullable(),
    pinnedAt: z.string().nullable(),
    /** `changed`: what the server shows now. */
    seen: z.string().nullable(),
    /** What the last scan read (shown on patient-data servers before the click). */
    scanned: z.array(z.object({ algorithm: z.string(), fingerprint: z.string() })),
  }),
  /** The last scan could not reach the server: `unreachable`, `refused` or `timeout`. */
  scanError: z.string().nullable(),
  /** The login methods the server offers the account (null: not known, an older runner or no account given). */
  authMethods: z.array(z.string()).nullable(),
  /** The account the methods are for. */
  probeUser: z.string().nullable(),
  /** The server's login now, when it is another one than `yoda-ops` (replaced only when asked). */
  credential: z.object({ id: uuid, name: z.string() }).nullable(),
  bootstrap: AddServerProgress.shape.bootstrap,
  /** The runner keys the password was sealed to (to check afterwards). */
  sealedTo: z.array(z.object({ runnerName: z.string().nullable(), fingerprint: z.string() })),
  /** `nextAt`: when Yoda tries the login next (or a "check now" may run): at most `KEY_WAIT_TRIES_PER_10_MIN` in 10 minutes. */
  keyWait: z
    .object({
      until: z.string(),
      tries: z.number().int(),
      last: z.string().nullable(),
      sudoMode: WizardSudoMode,
      nextAt: z.string().nullable(),
      /** 1.123.0: the short address that works now (by id, never the address), and when and from where it was fetched. */
      link: z.object({ id: uuid, fetches: z.number().int(), lastFetchedAt: z.string().nullable(), lastFetchedFrom: z.string().nullable() }).nullable(),
    })
    .nullable(),
  checks: z.array(AddServerCheck),
  /** `stage: failed`: the reason code, the step, and the question keyboard-interactive asked. */
  failure: z.object({ reason: z.string(), step: z.string().nullable(), prompt: z.string().nullable() }).nullable(),
  /** Wrong passwords for this account here in the last hour; `lockWarning` once another could lock it. */
  failedAttempts: z.number().int(),
  lockWarning: z.boolean(),
  /** `WRONG_PASSWORD_LIMIT` wrong passwords in the hour: core refuses another try until this time. */
  retryAt: z.string().nullable(),
  /** No runner of the site is 1.120.0 or newer: no login-method check, keyboard-interactive or self-check. */
  runnerOld: z.boolean(),
  factsJobId: uuid.nullable(),
})
export type AddServerState = z.infer<typeof AddServerState>

/** What a retire or a permanent delete asks of the server (1.120.0). */
export const AssetRemoveInput = z.object({ removeOps: z.boolean().default(false) })
export type AssetRemoveInput = z.infer<typeof AssetRemoveInput>
export const AssetRemoveResult = z.object({ removeJobId: uuid.nullable(), removeReason: z.string().nullable() })
export type AssetRemoveResult = z.infer<typeof AssetRemoveResult>

// ---------------------------------------------------------------------------------------------------------------
// The fixed scripts (run as root on the server; the runner's own copy, never built by core or a model)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Root's own records of the runs (security review of #233, M3, L2, N2): one folder per run under this one (re-review
 * R8: named by the bootstrap id, or the snippet's process id), made fresh, removed when the run is over.
 */
export const BOOTSTRAP_STATE_DIR = '/var/lib/yoda-ops-setup'

/** A run id: the bootstrap id, or the snippet's own process id. */
const RUN_ID_CHECK = `case "$run" in '' | *[!A-Za-z0-9-]*) printf '@@fail run@@\\n'; exit 1 ;; esac`

/**
 * The record that the wizard made `yoda-ops` (re-check of #233, N-A): a root-owned file in the state folder holding the
 * account's uid, its home's inode, its home's birth time (`-` where the system has none) and its home; used again only
 * while the account still has no usable password (final check of #233, F1). Not a run id (it has a dot), so no run
 * removes it; the undo of the run that made the account does, and so does a run that finds no account.
 */
export const BOOTSTRAP_MADE_FILE = `${BOOTSTRAP_STATE_DIR}/account.made`

/**
 * Shared by the script and the undo: run a command as `yoda-ops` (never root in its home, whose links it controls),
 * and put back what the run recorded in its state folder. Sets `undone=no` when an account it made is still there.
 * Needs `run` set.
 */
/** The account's live processes, and killing them (needs `u`). Also run on their own by the removal's detached part. */
const PROC_FUNCTIONS = `# The account's live processes (zombies aside), read from /proc: procps may be missing.
user_procs() {
  n=$(id -u "$u" 2>/dev/null) || return 0
  for p in /proc/[0-9]*; do
    [ "$(stat -c %u "$p" 2>/dev/null)" = "$n" ] || continue
    st=$(sed -n 's/^State:[[:space:]]*\\([A-Z]\\).*/\\1/p' "$p/status" 2>/dev/null)
    [ "$st" = Z ] || [ -z "$st" ] || printf '%s\\n' "\${p#/proc/}"
  done
}
kill_user() {
  for i in 1 2 3; do
    l=$(user_procs)
    [ -n "$l" ] || return 0
    for p in $l; do kill -KILL "$p" 2>/dev/null; done
    sleep 1
  done
  [ -z "$(user_procs)" ]
}`

const SETUP_FUNCTIONS = `u=${OPS_USER}
sd=/etc/sudoers.d
f=$sd/$u
B=${BOOTSTRAP_STATE_DIR}
S=$B/$run
M=$B/account.made
undone=yes
as_user() { if command -v runuser >/dev/null 2>&1; then runuser -u "$u" -- /bin/sh -c "$1"; else su -s /bin/sh "$u" -c "$1"; fi; }
home_of() { awk -F: -v u="$u" '$1 == u { print $6 }' /etc/passwd; }
q() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\\\\\''/g")"; }
set_pw() { usermod -p "$1" "$u" >/dev/null 2>&1 || printf '%s:%s\\n' "$u" "$1" | chpasswd -e >/dev/null 2>&1; }
${PROC_FUNCTIONS}
# Who the account is: its uid, home and the home's inode (an account removed and made again by hand gets a new home).
# Its home's birth time where the system has one (final check of #233, F1), else -: busybox stat has no %W, and
# overlayfs and some older file systems report 0. There the check rests on the uid, the inode and the home, and on the
# password field below, which an account made again by hand does not have ('*' or '!*'; useradd leaves '!').
born() { b=$(stat -c %W "$1" 2>/dev/null) || b=-; case "$b" in '' | 0 | *[!0-9]*) b=- ;; esac; printf '%s' "$b"; }
ident() { h=$(home_of); [ -d "$h" ] && [ ! -L "$h" ] && printf '%s %s %s %s\n' "$(id -u "$u")" "$(stat -c %i "$h")" "$(born "$h")" "$h"; }
# The account is the one the wizard made: the root-owned record says who it was, and it is still as the wizard left it
# (F1): no usable password ('*', or '*' locked).
made_here() {
  [ -d "$B" ] && [ ! -L "$B" ] && [ -f "$M" ] && [ ! -L "$M" ] || return 1
  [ "$(stat -c %u "$B")" = 0 ] && [ "$(stat -c %u "$M")" = 0 ] || return 1
  case "$(awk -F: -v u="$u" '$1 == u { print $2 }' /etc/shadow 2>/dev/null)" in '*' | '!*') ;; *) return 1 ;; esac
  i=$(ident) && [ -n "$i" ] || return 1
  r=$(cat "$M")
  [ "$r" != "$i" ] || return 0
  # A record written by 1.115.0 (uid, inode, home: no birth time; security review of #234, N2): taken when the rest
  # matches, and written again with the birth time. Where the home has a birth time, it must not be later than the
  # record (written right after the account was made): a home made again by hand that got the same inode is newer
  # (re-review of #234, R4).
  h=$(home_of)
  [ -n "$r" ] && [ "$r" = "$(id -u "$u") $(stat -c %i "$h") $h" ] || return 1
  b=$(born "$h")
  [ "$b" = - ] || [ "$b" -le "$(stat -c %Y "$M")" ] || return 1
  printf '%s\n' "$i" > "$M.tmp" && mv -f "$M.tmp" "$M"
}
undo() {
  [ -d "$S" ] && [ ! -L "$S" ] || return 0
  if [ -f "$S/sudoers" ]; then cp "$S/sudoers" "$f.tmp" && chmod 440 "$f.tmp" && mv -f "$f.tmp" "$f"
  elif [ -f "$S/sudoers_none" ]; then rm -f "$f"
  fi
  if [ -f "$S/created" ]; then
    kill_user
    if [ -f "$S/home_existed" ]; then userdel "$u" >/dev/null 2>&1 || deluser "$u" >/dev/null 2>&1
    else userdel -r "$u" >/dev/null 2>&1 || deluser --remove-home "$u" >/dev/null 2>&1
    fi
    if id "$u" >/dev/null 2>&1; then undone=no; else rm -f "$M"; fi
  elif id "$u" >/dev/null 2>&1; then
    hq=$(q "$(home_of)")
    if [ -f "$S/ak" ]; then as_user "umask 077; cd $hq && cat > .ssh/.authorized_keys.yoda && mv -f .ssh/.authorized_keys.yoda .ssh/authorized_keys" < "$S/ak"
    elif [ -f "$S/ak_none" ]; then as_user "cd $hq && rm -f .ssh/authorized_keys" </dev/null
    fi
    [ ! -f "$S/pw" ] || set_pw "$(cat "$S/pw")"
  fi
  rm -rf "$S"
  rmdir "$B" 2>/dev/null
}`

/**
 * Creates `yoda-ops` (never uid 0). An existing `yoda-ops` is used again only when an earlier run of this script made
 * it (the root-owned record in the state folder holds its uid); any other is refused, `exists`, and the admin removes or
 * renames it first (re-check of #233, N-A: what such an account left behind, a setuid file or a mail hook, cannot be
 * cleaned reliably). Refused, `self`, when run through sudo by `yoda-ops` itself (N-B). Then it locks the password,
 * writes `authorized_keys` with the site key, `restrict` and `from=` (the only line), writes or removes
 * `/etc/sudoers.d/yoda-ops` for the mode (checked with `visudo -cf`; with no sudo, refuses an account sudo still lets in
 * through another rule), and checks that sshd lets `yoda-ops` in. Root never writes, reads or chowns in the account's
 * home: that is done as the account. What it changes is recorded first in a root-only folder, and any failure puts back
 * the account's keys, password and sudoers (or removes the account it made, and the record).
 *
 * Arguments: mode (none|full), the from list (comma-separated addresses), the public key line, the client address the
 * runner connects from (may be empty), `keep` when a runner will finish or undo it afterwards (the snippet leaves
 * nothing behind), and the run id (the bootstrap id; the snippet uses its process id). Prints `@@created yes|no@@`
 * (no: the account an earlier run made, used again), then `@@ok@@` or `@@fail <code>@@`.
 */
export const BOOTSTRAP_SCRIPT = `set -u
umask 077
PATH=/usr/sbin:/usr/bin:/sbin:/bin; LC_ALL=C; export PATH LC_ALL
mode=$1 from=$2 key=$3 client=\${4:-} keep=\${5:-} run=\${6:-$$}
${RUN_ID_CHECK}
${SETUP_FUNCTIONS}
fail() { undo; printf '@@fail %s@@\\n' "$1"; exit 1; }
early() { printf '@@fail %s@@\\n' "$1"; exit 1; }
case "$mode" in none | full) ;; *) early mode ;; esac
case "$from,$client" in *[!0-9A-Fa-f.:/,]*) early from ;; esac
case "$key" in 'ssh-ed25519 '*) ;; *) early key ;; esac
case "$key" in *[!A-Za-z0-9+/=@._\\ -]*) early key ;; esac
[ "$(id -u)" = 0 ] || early not_root
[ -z "$client" ] || from="$from\${from:+,}$client"
[ -n "$from" ] || early from
line="restrict,from=\\"$from\\" $key"
[ "\${SUDO_USER:-}" != "$u" ] || early self
existing=no
if id "$u" >/dev/null 2>&1; then
  existing=yes
  [ "$(id -u "$u")" != 0 ] || early uid_zero
  made_here || early exists
fi
{ [ -d "$B" ] && [ ! -L "$B" ]; } || { rm -f "$B" && mkdir -m 700 "$B"; } || early state
rm -rf "$S" && mkdir -m 700 "$S" || early state
if [ -f "$f" ]; then cp "$f" "$S/sudoers" || fail state; else : > "$S/sudoers_none"; fi
if [ "$existing" = no ]; then
  # No account: a record left from one removed by hand goes now (F1).
  rm -f "$M"
  [ ! -e "/home/$u" ] || : > "$S/home_existed"
  if command -v useradd >/dev/null 2>&1; then useradd -m -s /bin/sh "$u" >/dev/null 2>&1 || fail useradd
  else adduser -D -s /bin/sh "$u" >/dev/null 2>&1 || fail useradd
  fi
  : > "$S/created"
  ident > "$M.tmp" && mv -f "$M.tmp" "$M" || fail state
else
  awk -F: -v u="$u" '$1 == u { print $2 }' /etc/shadow > "$S/pw" 2>/dev/null || rm -f "$S/pw"
  [ -s "$S/pw" ] || rm -f "$S/pw"
fi
set_pw '*' || fail password
printf '@@created %s@@\\n' "$([ "$existing" = no ] && echo yes || echo no)"
h=$(home_of)
case "$h" in /?*) ;; *) fail home ;; esac
[ -d "$h" ] || fail home
hq=$(q "$h")
as_user "cd $hq && [ ! -L .ssh ] && [ ! -L .ssh/authorized_keys ]" </dev/null || fail ssh_link
if [ "$existing" = yes ] && as_user "cd $hq && [ -f .ssh/authorized_keys ]" </dev/null; then
  as_user "cd $hq && cat .ssh/authorized_keys" </dev/null > "$S/ak" || { rm -f "$S/ak"; fail backup; }
else
  : > "$S/ak_none"
fi
printf '%s\\n' "$line" | as_user "umask 077; cd $hq && mkdir -p .ssh && chmod 700 .ssh && cat > .ssh/.authorized_keys.yoda && chmod 600 .ssh/.authorized_keys.yoda && mv -f .ssh/.authorized_keys.yoda .ssh/authorized_keys" || fail authorized_keys
if [ "$mode" = full ]; then
  command -v visudo >/dev/null 2>&1 || fail no_sudo
  [ -d "$sd" ] || fail no_sudoers_d
  printf '%s ALL=(ALL) NOPASSWD: ALL\\n' "$u" >"$f.tmp" && chmod 440 "$f.tmp" && visudo -cf "$f.tmp" >/dev/null 2>&1 && mv -f "$f.tmp" "$f" || { rm -f "$f.tmp"; fail sudoers; }
else
  rm -f "$f"
  if command -v sudo >/dev/null 2>&1; then
    case "$(sudo -n -l -U "$u" 2>&1)" in *"not allowed to run sudo"*) ;; *) fail sudo_elsewhere ;; esac
  fi
fi
s=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)
if [ -x "$s" ]; then
  cfg=$("$s" -T -C "user=$u,host=yoda,addr=\${client:-127.0.0.1}" 2>/dev/null | tr 'A-Z' 'a-z') || cfg=''
  if [ -n "$cfg" ]; then
    printf '%s\\n' "$cfg" | grep -qx 'pubkeyauthentication no' && fail sshd_pubkey
    v=$(printf '%s\\n' "$cfg" | sed -n 's/^allowusers //p' | tr ' ' '\\n')
    [ -z "$v" ] || printf '%s\\n' "$v" | grep -qx -e "$u" -e '\\*' || fail sshd_allowusers
    printf '%s\\n' "$cfg" | sed -n 's/^denyusers //p' | tr ' ' '\\n' | grep -qx "$u" && fail sshd_denyusers
    v=$(printf '%s\\n' "$cfg" | sed -n 's/^allowgroups //p' | tr ' ' '\\n')
    if [ -n "$v" ]; then
      ok=no
      for x in $(id -Gn "$u"); do printf '%s\\n' "$v" | grep -qx -e "$x" -e '\\*' && ok=yes; done
      [ "$ok" = yes ] || fail sshd_allowgroups
    fi
    for x in $(id -Gn "$u"); do printf '%s\\n' "$cfg" | sed -n 's/^denygroups //p' | tr ' ' '\\n' | grep -qx "$x" && fail sshd_denygroups; done
  fi
fi
[ "$keep" = keep ] || { rm -rf "$S"; rmdir "$B" 2>/dev/null; }
printf '@@ok@@\\n'
`

/**
 * After the new login failed: put back what the run recorded. Argument: the run id. Prints `@@undone@@`;
 * `@@fail userdel@@` when an account it made could not be removed, or `@@fail nostate@@` when the run's record is gone
 * (another run removed it; re-review of #233, R8).
 */
export const BOOTSTRAP_UNDO_SCRIPT = `set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin; LC_ALL=C; export PATH LC_ALL
run=\${1:-}
${RUN_ID_CHECK}
${SETUP_FUNCTIONS}
if [ ! -d "$S" ] || [ -L "$S" ]; then printf '@@fail nostate@@\\n'; exit 1; fi
undo
if [ "$undone" = yes ]; then printf '@@undone@@\\n'; else printf '@@fail userdel@@\\n'; fi
`

/** After the new login worked: the record of the run is no longer needed. Argument: the run id. */
export const BOOTSTRAP_FINISH_SCRIPT = `run=\${1:-}
${RUN_ID_CHECK}
rm -rf ${BOOTSTRAP_STATE_DIR}/"$run"; rmdir ${BOOTSTRAP_STATE_DIR} 2>/dev/null; printf '@@finished@@\\n'
`

/**
 * 1.120.0: takes `yoda-ops` off a server, run as root through `yoda-ops`'s own sudo (the account cannot be removed
 * while its login runs, so that is left to a detached root process that waits for it to end). Prints
 * `@@sudo_removed@@`, `@@key_removed@@`, `@@account_removing@@`, then `@@ok@@`.
 */
/**
 * The removal (1.120.0), run as root through `yoda-ops`'s own sudo; its one argument is the site key's base64 body.
 *
 * - An account Yoda made (`made_here`, the same root-owned record the setup checks): its sudoers file, its password
 *   and its keys go at once; the account, its home and its processes go a few seconds later, from a detached part
 *   (the runner is logged in as `yoda-ops` while this runs). Prints `@@account_removing@@`: the runner reports the
 *   account as being removed, not removed.
 * - Any other `yoda-ops` (made by hand; security review of #280, S5): only what Yoda put there goes, the sudoers file
 *   and the line with the site key. The account, its home, its password and its other keys stay. Prints
 *   `@@account_kept@@`.
 */
/**
 * Takes the line with the site key (\`$key\`, its base64 body) out of \`.ssh/authorized_keys\`, run as the account in its
 * home (security re-check of #280, A2): umask 077; the file is replaced only when grep read it all and the copy has every
 * byte it should (busybox grep does not report a full disk), so a full disk or a folder it cannot write leaves it as it
 * was; then it checks the key is really gone.
 */
const DROP_SITE_KEY = `umask 077; a=.ssh/authorized_keys; t=.ssh/.authorized_keys.yoda; [ -f "$a" ] || exit 0; rm -f "$t"; grep -v -F -- "$key" "$a" > "$t"; r=$?; if [ "$r" -gt 1 ] || [ ! -f "$t" ] || [ "$(grep -v -F -- "$key" "$a" | wc -c)" -ne "$(wc -c < "$t")" ]; then rm -f "$t"; exit 1; fi; mv -f "$t" "$a" || { rm -f "$t"; exit 1; }; ! grep -q -F -- "$key" "$a"`

export const REMOVE_OPS_SCRIPT = `set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin; LC_ALL=C; export PATH LC_ALL
run=remove
${SETUP_FUNCTIONS}
key=\${1:-}
[ "$(id -u)" = 0 ] || { printf '@@fail not_root@@\\n'; exit 1; }
id "$u" >/dev/null 2>&1 || { printf '@@ok@@\\n'; exit 0; }
[ "$(id -u "$u")" != 0 ] || { printf '@@fail uid_zero@@\\n'; exit 1; }
case "$key" in '' | *[!A-Za-z0-9+/=]*) printf '@@fail key@@\\n'; exit 1 ;; esac
h=$(home_of)
hq=
case "$h" in /?*) hq=$(q "$h") ;; esac
# ok only when the sudo file and the site key are really gone (re-check A2).
sok=; kok=
done_sudo() { rm -f "$f"; [ -e "$f" ] || { sok=1; printf '@@sudo_removed@@\\n'; }; }
finish() { if [ -n "$sok" ] && [ -n "$kok" ]; then printf "$1"'@@ok@@\\n'; else printf '@@fail partial@@\\n'; fi; }
if made_here; then
  done_sudo
  set_pw '!*'
  if [ -z "$hq" ]; then kok=1; elif as_user "umask 077; cd $hq && rm -f .ssh/authorized_keys && [ ! -e .ssh/authorized_keys ]" </dev/null; then kok=1; fi
  [ -z "$kok" ] || printf '@@key_removed@@\\n'
  rm -f "$M"
  t=$(mktemp /tmp/yoda-ops-remove.XXXXXX) || { printf '@@fail mktemp@@\\n'; exit 1; }
  cat > "$t" <<'YODA_REMOVE'
u=${OPS_USER}
rm -f "$0"
${PROC_FUNCTIONS}
sleep 3
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  id "$u" >/dev/null 2>&1 || break
  kill_user
  userdel -r "$u" >/dev/null 2>&1 || deluser --remove-home "$u" >/dev/null 2>&1
  sleep 1
done
YODA_REMOVE
  setsid /bin/sh "$t" </dev/null >/dev/null 2>&1 &
  finish '@@account_removing@@\\n'
else
  done_sudo
  # Only the site key's line, written back as the account (root never writes in its home).
  drop='${DROP_SITE_KEY}'
  if [ -z "$hq" ]; then kok=1; elif as_user "cd $hq && key=$(q "$key") && ( $drop )" </dev/null; then kok=1; fi
  [ -z "$kok" ] || printf '@@key_removed@@\\n'
  finish '@@account_kept@@\\n'
fi
`

/**
 * Without sudo, `yoda-ops` can only take its own key off: the line with the site key (`$1`, its base64 body); any
 * other line stays. The account stays until root removes it.
 */
export const REMOVE_OPS_KEY_ONLY = `key=\${1:-}
case "$key" in '' | *[!A-Za-z0-9+/=]*) exit 1 ;; esac
cd "$HOME" || exit 1
( ${DROP_SITE_KEY} ) && printf '@@key_removed@@\\n'
`

/** Quotes `text` for a POSIX shell. */
export const posixQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`

/**
 * "I'll add it myself": the same script, for the person to paste into a root shell on the server (no client address:
 * `from=` is the site's runner addresses).
 */
/** What the key-only script is filled with: the rights, the runner addresses and the site's public key. No secret. */
export type OpsScriptInput = { mode: WizardSudoMode; fromAddresses: readonly string[]; publicKey: string }

/** The key-only script's arguments: each checked against its whole shape, then quoted. Throws on anything else. */
function opsScriptArgs(p: OpsScriptInput): string {
  const mode = WizardSudoMode.parse(p.mode)
  const from = p.fromAddresses.map((a) => FromAddress.parse(a))
  if (!from.length) throw new Error('ops script: no runner address')
  const key = parsePublicKeyLine(p.publicKey)
  if (key?.type !== 'ssh-ed25519') throw new Error('ops script: not an ed25519 public key')
  // The key's own comment names the site: a fixed one instead, since the script can be read by anyone with the address.
  return [mode, from.join(','), `ssh-ed25519 ${key.base64} ${OPS_USER}`].map(posixQuote).join(' ')
}

/**
 * The key-only script, complete (1.123.0): `BOOTSTRAP_SCRIPT` with its values filled in. The one source of every way to
 * run it: the short address serves this text, and both long commands carry it.
 *
 * All of it is one function, and the last line calls it inside braces, so a download or a paste cut off at any byte is a
 * syntax error or does nothing: a shell runs a function or a brace group only once it has read its end.
 */
export function opsScript(p: OpsScriptInput): string {
  return [
    `# Yoda: creates the login ${OPS_USER} for server operations over SSH, with this site's public key, usable only from`,
    "# this site's runner addresses. There is no secret here. It is safe to run twice. Run it as root.",
    'yoda_ops_setup() {',
    '# The rights (full: sudo, none: no sudo), the runner addresses, the public key.',
    `set -- ${opsScriptArgs(p)}`,
    BOOTSTRAP_SCRIPT.trimEnd(),
    '}',
    '{ yoda_ops_setup; }',
    '',
  ].join('\n')
}

/**
 * Servers that take keys only (1.120.0): the script as ONE command in two long forms, for a server that cannot reach
 * Yoda. Holds no secret (the public key only), safe to run twice (an account the script made is used again), readable
 * before it runs.
 *
 * - `onServer`: pasted into a session the person already has on the server; sudo asks for their password as usual.
 * - `fromComputer`: pasted on their own computer; it copies the script with their own SSH key, then runs it with
 *   `ssh -t` so sudo can ask for a password on the terminal.
 */
export function opsCommands(p: OpsScriptInput & { address: string; port: number; user: string | null }): { onServer: string; fromComputer: string } {
  const script = opsScript(p).trimEnd()
  const onServer = [`sudo sh <<'YODA_OPS'`, script, 'YODA_OPS', ''].join('\n')
  const target = `${p.user ?? 'YOUR_ACCOUNT'}@${p.address}`
  const ssh = `ssh -p ${p.port}`
  const file = '.yoda-ops-setup.sh'
  const fromComputer = [
    `${ssh} ${posixQuote(target)} 'umask 077; cat > ${file}' <<'YODA_OPS'`,
    script,
    'YODA_OPS',
    `${ssh} -t ${posixQuote(target)} ${posixQuote(`sudo sh ${file}; rm -f ${file}`)}`,
    '',
  ].join('\n')
  return { onServer, fromComputer }
}

/** The short address's token: 24 random bytes (192 bits), base64url. */
export const SETUP_TOKEN_RE = /^[A-Za-z0-9_-]{32}$/

/**
 * The short address of the key-only script (1.123.0), under Yoda's configured public URL. Under `/api/`, which the
 * portal already passes to core, so no proxy needs a new rule. Null unless the public URL is https with a plain host:
 * what it serves runs as root, so it is never offered over http.
 */
export function setupScriptUrl(publicUrl: string, token: string): string | null {
  const base = setupScriptBase(publicUrl)
  return base !== null && SETUP_TOKEN_RE.test(token) ? `${base}/api/s/${token}` : null
}

/** The public URL as the short command uses it, or null when the short command is not offered (1.124.1: the page asks too). */
export function setupScriptBase(publicUrl: string): string | null {
  let u: URL
  try {
    u = new URL(publicUrl)
  } catch {
    return null
  }
  // The address is pasted into a root shell unquoted: only characters no shell reads as anything else.
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || !/^[a-z0-9.-]+(:[0-9]+)?$/.test(u.host) || !/^[A-Za-z0-9._/-]*$/.test(u.pathname)) return null
  return `https://${u.host}${u.pathname.replace(/\/+$/, '')}`
}

/**
 * The one short line, for curl and for wget, and the same address read first. No `-L`: the address answers by itself,
 * and following a redirect could only fetch something else. GNU wget follows them unless told not to; and BusyBox wget,
 * which often checks no certificate, does not know that option, so it stops before it asks (security review of #286, M1).
 * The file read first goes in the person's home folder: in a shared one, another user could change it before it runs.
 */
export function setupScriptCommands(url: string, asRoot = false): { curl: string; wget: string; read: string; run: string } {
  const sh = asRoot ? 'sh' : 'sudo sh'
  const file = '~/yoda-setup.sh'
  return {
    curl: `curl -fsS ${url} | ${sh}`,
    wget: `wget --max-redirect=0 -qO- ${url} | ${sh}`,
    // Apart: pasted together, leaving `less` would run a script the reader has just turned down.
    read: `curl -fsS ${url} -o ${file} && less ${file}`,
    run: `${sh} ${file}`,
  }
}

export function bootstrapSnippet(p: { mode: WizardSudoMode; fromAddresses: readonly string[]; publicKey: string }): string {
  return [
    '# Yoda: create yoda-ops for server operations over SSH. Run as root (sudo -i); Yoda notices the new login by itself.',
    `sh -s -- ${posixQuote(p.mode)} ${posixQuote(p.fromAddresses.join(','))} ${posixQuote(p.publicKey.trim())} <<'YODA_OPS'`,
    BOOTSTRAP_SCRIPT.trimEnd(),
    'YODA_OPS',
    '',
  ].join('\n')
}
