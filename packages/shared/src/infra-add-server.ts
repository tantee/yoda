import { z } from 'zod'
import { AssetCriticality, AssetEnvironment } from './infra.js'
import { HostAddress, LoginUser, SealInput, WizardSudoMode } from './infra-ssh.js'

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
export const AddServerTrust = z.object({ fingerprint: z.string().trim().min(10).max(100), compared: z.boolean().default(false) })
export type AddServerTrust = z.infer<typeof AddServerTrust>

/**
 * Step 3a: an existing account's password, sealed in the browser to every confirmed runner key of the site with the
 * one target (address, port, user, trusted host key) and an expiry inside the seal; `bootstrapId` is the browser's
 * random id the seals are bound to. A sudo password that differs from the login's goes the same way.
 */
export const AddServerBootstrap = z.object({
  bootstrapId: uuid,
  loginUser: LoginUser,
  sudoMode: WizardSudoMode,
  seals: z.array(SealInput).min(1).max(10),
  sudoSeals: z.array(SealInput).max(10).default([]),
  /** The server has another login: replace it with yoda-ops (recorded; review of #233, M4). */
  replace: z.boolean().default(false),
})
export type AddServerBootstrap = z.infer<typeof AddServerBootstrap>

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
    .object({ jobId: uuid, status: z.enum(['queued', 'running', 'done', 'failed', 'cancelled']), outcome: z.string().nullable(), step: z.string().nullable() })
    .nullable(),
  factsJobId: uuid.nullable(),
})
export type AddServerProgress = z.infer<typeof AddServerProgress>

// ---------------------------------------------------------------------------------------------------------------
// The fixed scripts (run as root on the server; the runner's own copy, never built by core or a model)
// ---------------------------------------------------------------------------------------------------------------

/** Root's own record of one run (security review of #233, M3, L2, N2): made fresh each run, removed when it is over. */
export const BOOTSTRAP_STATE_DIR = '/var/lib/yoda-ops-setup'

/**
 * Shared by the script and the undo: run a command as `yoda-ops` (never root in its home, whose links it controls),
 * and put back what the run recorded in the state folder. Sets `undone=no` when an account it made is still there.
 */
const SETUP_FUNCTIONS = `u=${OPS_USER}
sd=/etc/sudoers.d
f=$sd/$u
S=${BOOTSTRAP_STATE_DIR}
undone=yes
as_user() { if command -v runuser >/dev/null 2>&1; then runuser -u "$u" -- /bin/sh -c "$1"; else su -s /bin/sh "$u" -c "$1"; fi; }
home_of() { awk -F: -v u="$u" '$1 == u { print $6 }' /etc/passwd; }
q() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\\\\\''/g")"; }
set_pw() { usermod -p "$1" "$u" >/dev/null 2>&1 || printf '%s:%s\\n' "$u" "$1" | chpasswd -e >/dev/null 2>&1; }
undo() {
  [ -d "$S" ] && [ ! -L "$S" ] || return 0
  if [ -f "$S/sudoers" ]; then cp "$S/sudoers" "$f.tmp" && chmod 440 "$f.tmp" && mv -f "$f.tmp" "$f"
  elif [ -f "$S/sudoers_none" ]; then rm -f "$f"
  fi
  if [ -f "$S/created" ]; then
    pkill -KILL -u "$u" >/dev/null 2>&1 && sleep 1
    if [ -f "$S/home_existed" ]; then userdel "$u" >/dev/null 2>&1 || deluser "$u" >/dev/null 2>&1
    else userdel -r "$u" >/dev/null 2>&1 || deluser --remove-home "$u" >/dev/null 2>&1
    fi
    ! id "$u" >/dev/null 2>&1 || undone=no
  elif id "$u" >/dev/null 2>&1; then
    hq=$(q "$(home_of)")
    if [ -f "$S/ak" ]; then as_user "umask 077; cd $hq && cat > .ssh/.authorized_keys.yoda && mv -f .ssh/.authorized_keys.yoda .ssh/authorized_keys" < "$S/ak"
    elif [ -f "$S/ak_none" ]; then as_user "cd $hq && rm -f .ssh/authorized_keys" </dev/null
    fi
    [ ! -f "$S/pw" ] || set_pw "$(cat "$S/pw")"
  fi
  rm -rf "$S"
}`

/**
 * Creates `yoda-ops`, or resets the one that exists (password locked, every other `authorized_keys` line removed;
 * never uid 0), writes its `authorized_keys` with the site key, `restrict` and `from=`, writes or removes
 * `/etc/sudoers.d/yoda-ops` for the mode (checked with `visudo -cf`; with no sudo, refuses an account sudo still lets
 * in through another rule), and checks that sshd lets `yoda-ops` in. Root never writes, reads or chowns in the
 * account's home: that is done as the account. What it changes is recorded first in a root-only folder, and any failure
 * puts it all back (the account removed if it made it, the keys file, sudoers and password as they were).
 *
 * Arguments: mode (none|full), the from list (comma-separated addresses), the public key line, the client address the
 * runner connects from (may be empty), and `keep` when a runner will finish or undo it afterwards (the snippet leaves
 * nothing behind). Prints `@@created yes|no@@`, `@@reset yes@@` for an account that existed, then `@@ok@@` or
 * `@@fail <code>@@`.
 */
export const BOOTSTRAP_SCRIPT = `set -u
umask 077
PATH=/usr/sbin:/usr/bin:/sbin:/bin; export PATH
${SETUP_FUNCTIONS}
mode=$1 from=$2 key=$3 client=\${4:-} keep=\${5:-}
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
rm -rf "$S" && mkdir -m 700 "$S" || early state
existing=no
if id "$u" >/dev/null 2>&1; then
  existing=yes
  [ "$(id -u "$u")" != 0 ] || early uid_zero
fi
if [ -f "$f" ]; then cp "$f" "$S/sudoers" || fail state; else : > "$S/sudoers_none"; fi
if [ "$existing" = no ]; then
  [ ! -e "/home/$u" ] || : > "$S/home_existed"
  if command -v useradd >/dev/null 2>&1; then useradd -m -s /bin/sh "$u" >/dev/null 2>&1 || fail useradd
  else adduser -D -s /bin/sh "$u" >/dev/null 2>&1 || fail useradd
  fi
  : > "$S/created"
else
  awk -F: -v u="$u" '$1 == u { print $2 }' /etc/shadow > "$S/pw" 2>/dev/null || rm -f "$S/pw"
  [ -s "$S/pw" ] || rm -f "$S/pw"
fi
set_pw '*' || fail password
printf '@@created %s@@\\n' "$([ "$existing" = no ] && echo yes || echo no)"
[ "$existing" = no ] || printf '@@reset yes@@\\n'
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
[ "$keep" = keep ] || rm -rf "$S"
printf '@@ok@@\\n'
`

/** After the new login failed: put back what the script recorded. Prints `@@undone@@`, or `@@fail userdel@@` when an account it made could not be removed. */
export const BOOTSTRAP_UNDO_SCRIPT = `set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin; export PATH
${SETUP_FUNCTIONS}
undo
if [ "$undone" = yes ]; then printf '@@undone@@\\n'; else printf '@@fail userdel@@\\n'; fi
`

/** After the new login worked: the record of the run is no longer needed. */
export const BOOTSTRAP_FINISH_SCRIPT = `rm -rf ${BOOTSTRAP_STATE_DIR}; printf '@@finished@@\\n'`

/** Quotes `text` for a POSIX shell. */
export const posixQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`

/**
 * "I'll add it myself": the same script, for the person to paste into a root shell on the server (no client address:
 * `from=` is the site's runner addresses).
 */
export function bootstrapSnippet(p: { mode: WizardSudoMode; fromAddresses: readonly string[]; publicKey: string }): string {
  return [
    '# Yoda: create yoda-ops for server operations over SSH. Run as root (sudo -i), then press Check in Yoda.',
    `sh -s -- ${posixQuote(p.mode)} ${posixQuote(p.fromAddresses.join(','))} ${posixQuote(p.publicKey.trim())} <<'YODA_OPS'`,
    BOOTSTRAP_SCRIPT.trimEnd(),
    'YODA_OPS',
    '',
  ].join('\n')
}
