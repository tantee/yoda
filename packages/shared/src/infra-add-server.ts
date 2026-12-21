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
  /** Production or patient data: trusting the host key needs "I compared it" (E6). */
  compareRequired: z.boolean(),
})
export type AddServerStarted = z.infer<typeof AddServerStarted>

/** Step 2: trust the scanned host key. `compared`: the person ticked "I compared it with the server's console". */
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
})
export type AddServerBootstrap = z.infer<typeof AddServerBootstrap>

/** Step 3b: the site key for a sudo mode (made on first use) and the snippet to run on the server as root. */
export const AddServerKeyInput = z.object({ sudoMode: WizardSudoMode })
export const AddServerKey = z.object({
  credentialId: uuid,
  /** `pending` while a runner makes the key: ask again. */
  status: z.enum(['pending', 'active']),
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

/**
 * Creates `yoda-ops` (no usable password), writes its `authorized_keys` line for the site key with `restrict` and
 * `from=`, writes or removes `/etc/sudoers.d/yoda-ops` for the mode (checked with `visudo -cf`), and checks that sshd
 * lets `yoda-ops` in. Undoes what it did on any failure. Arguments: mode (none|full), the from list (comma-separated
 * addresses), the public key line, and the client address the runner connects from (may be empty). Prints
 * `@@created yes|no@@`, then `@@ok@@` or `@@fail <code>@@`.
 */
export const BOOTSTRAP_SCRIPT = `set -u
umask 077
u=${OPS_USER}
mode=$1 from=$2 key=$3 client=\${4:-}
created=no wrote=no sud=no
sd=/etc/sudoers.d
f=$sd/$u
undo() {
  [ "$sud" = no ] || { if [ -f "$sd/.$u.bak" ]; then mv -f "$sd/.$u.bak" "$f"; else rm -f "$f"; fi; }
  if [ "$created" = yes ]; then userdel -r "$u" >/dev/null 2>&1 || deluser --remove-home "$u" >/dev/null 2>&1 || :
  elif [ "$wrote" = yes ] && [ -f "$ak" ]; then grep -vF "$blob" "$ak" >"$ak.yoda-undo"; cat "$ak.yoda-undo" >"$ak"; rm -f "$ak.yoda-undo"; fi
}
fail() { undo; printf '@@fail %s@@\\n' "$1"; exit 1; }
case "$mode" in none | full) ;; *) printf '@@fail mode@@\\n'; exit 1 ;; esac
case "$from,$client" in *[!0-9A-Fa-f.:/,]*) printf '@@fail from@@\\n'; exit 1 ;; esac
case "$key" in 'ssh-ed25519 '*) ;; *) printf '@@fail key@@\\n'; exit 1 ;; esac
case "$key" in *[!A-Za-z0-9+/=@._\\ -]*) printf '@@fail key@@\\n'; exit 1 ;; esac
[ "$(id -u)" = 0 ] || { printf '@@fail not_root@@\\n'; exit 1; }
blob=$(printf '%s\\n' "$key" | cut -d' ' -f2)
[ -z "$client" ] || from="$from\${from:+,}$client"
[ -n "$from" ] || { printf '@@fail from@@\\n'; exit 1; }
line="restrict,from=\\"$from\\" $key"
if ! id "$u" >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then useradd -m -s /bin/sh "$u" >/dev/null 2>&1 || fail useradd
  else adduser -D -s /bin/sh "$u" >/dev/null 2>&1 || fail useradd
  fi
  created=yes
  usermod -p '*' "$u" >/dev/null 2>&1 || printf '%s:*\\n' "$u" | chpasswd -e >/dev/null 2>&1 || fail password
fi
printf '@@created %s@@\\n' "$created"
h=$(awk -F: -v u="$u" '$1 == u { print $6 }' /etc/passwd)
g=$(id -gn "$u") || fail group
case "$h" in /?*) ;; *) fail home ;; esac
case "$h" in */../* | */..) fail home ;; esac
ak="$h/.ssh/authorized_keys"
[ ! -L "$h" ] && [ ! -L "$h/.ssh" ] && [ ! -L "$ak" ] || fail symlink
[ -d "$h" ] || { mkdir -p "$h" && chown "$u:$g" "$h" && chmod 750 "$h"; } || fail home
[ -d "$h/.ssh" ] || mkdir "$h/.ssh" || fail ssh_dir
tmp="$h/.ssh/.authorized_keys.yoda"
rm -f "$tmp"
{ [ ! -f "$ak" ] || grep -vF "$blob" "$ak"; printf '%s\\n' "$line"; } >"$tmp" || fail authorized_keys
chown "$u:$g" "$h/.ssh" "$tmp" && chmod 700 "$h/.ssh" && chmod 600 "$tmp" && mv -f "$tmp" "$ak" || fail authorized_keys
wrote=yes
if [ "$mode" = full ]; then
  command -v visudo >/dev/null 2>&1 || fail no_sudo
  [ -d "$sd" ] || fail no_sudoers_d
  [ ! -f "$f" ] || [ -f "$sd/.$u.bak" ] || cp -p "$f" "$sd/.$u.bak" || fail sudoers
  sud=yes
  printf '%s ALL=(ALL) NOPASSWD: ALL\\n' "$u" >"$f.tmp" && chmod 440 "$f.tmp" && visudo -cf "$f.tmp" >/dev/null 2>&1 && mv -f "$f.tmp" "$f" || { rm -f "$f.tmp"; fail sudoers; }
elif [ -f "$f" ]; then
  [ -f "$sd/.$u.bak" ] || cp -p "$f" "$sd/.$u.bak" || fail sudoers
  sud=yes
  rm -f "$f"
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
printf '@@ok@@\\n'
`

/** After the new login failed: undo what the script made. Arguments: created (yes|no), the public key line. */
export const BOOTSTRAP_UNDO_SCRIPT = `set -u
u=${OPS_USER}
sd=/etc/sudoers.d
if [ -f "$sd/.$u.bak" ]; then mv -f "$sd/.$u.bak" "$sd/$u"; else rm -f "$sd/$u"; fi
if [ "$1" = yes ]; then userdel -r "$u" >/dev/null 2>&1 || deluser --remove-home "$u" >/dev/null 2>&1 || :
else
  h=$(awk -F: -v u="$u" '$1 == u { print $6 }' /etc/passwd)
  ak="$h/.ssh/authorized_keys"
  blob=$(printf '%s\\n' "$2" | cut -d' ' -f2)
  if [ -n "$h" ] && [ -f "$ak" ] && [ ! -L "$ak" ] && [ -n "$blob" ]; then grep -vF "$blob" "$ak" >"$ak.yoda-undo"; cat "$ak.yoda-undo" >"$ak"; rm -f "$ak.yoda-undo"; fi
fi
printf '@@undone@@\\n'
`

/** After the new login worked: the sudoers backup is no longer needed. */
export const BOOTSTRAP_FINISH_SCRIPT = `rm -f /etc/sudoers.d/.${OPS_USER}.bak; printf '@@finished@@\\n'`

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
