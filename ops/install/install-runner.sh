#!/bin/sh
# Installs the Yoda runner on a staff machine or server (macOS, Linux, Windows through WSL):
#
#   curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh
#   curl -fsSL …/install-runner.sh | sh -s -- --pair https://yoda.example.org ABCD-2345
#
# 1. Checks what the runner needs: Node.js 22 or later, git, and the coding agent's CLI (Claude Code, Codex or OpenCode), and
#    offers to install what is missing (asked first; --yes answers yes): git from the system's package manager (sudo),
#    Node.js 22 as a private copy from nodejs.org in ~/.local/lib/yoda-runner/node (no sudo; its SHA-256 checked
#    against nodejs.org's SHASUMS256.txt), the agent CLI with npm into ~/.local (no sudo).
# 2. Downloads the release's SHA256SUMS, SHA256SUMS.minisig and yoda-runner-<version>.mjs (one bundled file), checks
#    the minisign signature of SHA256SUMS with the release key embedded below (the same key as install.sh; Node does
#    the Ed25519 check, so minisign itself is not needed), that it was signed for this version, and the file's
#    SHA-256. Anything wrong: nothing is installed.
# 3. Installs it to ~/.local/lib/yoda-runner/yoda-runner.mjs and a `yoda-runner` command in ~/.local/bin (or, asked
#    first, /usr/local/bin with sudo when ~/.local/bin is not on PATH).
# 4. Runs `yoda-runner setup` (or `yoda-runner pair <url> <code>` with --pair) on the terminal, then offers the
#    background service (`yoda-runner service install`: systemd --user, or launchd on macOS).
# 5. (1.99) Setup tests the tool tags in the sandbox container and opts in to what runs there (browser: Docker or
#    Podman that renders the mockup image headless; python, node and office: their commands in the tag's image, no
#    network), printing what was found. A python3, node, soffice or pandoc on this machine is only reported, never
#    enabled. An upgrade only looks (tools detect --quick: no download, no container run). A tag set by hand is never
#    removed; --no-tool TAG (repeatable) opts out of one for good.
#
# 6. (1.114.0) Server operations over SSH, on Linux: with a pairing code that is for an infra runner, or that also
#    allows one (an admin ticks it when making the code; the installer asks, or --abilities infra-ssh), it creates a
#    separate OS user (yoda-infra; --infra-user: a new name, or an existing system account), installs Node.js and the
#    runner in /opt/yoda-runner as root (downloaded and checked again by root: nothing from this user's files), pairs
#    the infra runner as that user (its SSH sealing key made first and confirmed by the code; core puts it in a
#    site named after this network) and installs a system service, yoda-runner-infra, running as that user. The
#    sealing key opens the site's credentials, so no other runner, agent or shell work shares that user. macOS and WSL:
#    refused (use a Linux machine or VM in the servers' network), before the user or the service is made. An upgrade
#    downloads and checks the infra runner's copy again as root.
# 7. (1.124.0) The infra runner updates itself through root: a timer (yoda-runner-infra-update.timer, about every 6
#    hours) starts a root service that runs /opt/yoda-runner's own program (yoda-runner infra-update): it checks the
#    signed release, waits until no job runs, replaces the program, and puts the old one back when the new one does not
#    reach Yoda. The infra user can write none of what it reads. On for new installs; an infra runner installed before
#    1.124.0 gets the timer from one rerun of this script, which asks first (--infra-auto-update on|off answers it).
#    Root reads no file here that this user could change, but what runs as you could still put a false sudo in your PATH:
#    run the infra part from an admin account that runs no agent.
#
# Run again to upgrade in place: with a config that has an instance (~/.config/yoda-runner/config.json, or
# YODA_RUNNER_CONFIG), it verifies and installs the new version only. No setup, no pairing and no questions about the
# service or the agent CLI. The config is kept, a background service that is installed is restarted, and it prints
# "upgraded yoda-runner X → Y", the instances and a short `yoda-runner doctor`. --pair or --setup runs those again on
# purpose. `yoda-runner upgrade` does the same from the runner (it runs this script, checked against the release's
# signed SHA256SUMS, with --upgrade).
#
# Env (the options win): YODA_VERSION, YODA_RELEASE_BASE_URL, YODA_RELEASE_PUBKEY (a minisign public key replacing
# the embedded one; tests and key rotation only). For tests: YODA_TTY (the terminal questions are read from,
# /dev/tty; empty: none), YODA_OS_RELEASE (/etc/os-release), YODA_UNAME_S / YODA_UNAME_M / YODA_UNAME_R (uname -s /
# -m / -r), YODA_NODE_DIST (where Node.js is downloaded from), YODA_LATEST_URL, YODA_INFRA_ROOT (a directory the infra
# runner's /opt, /var/lib and /etc/systemd paths are under). The infra part runs as root, so it refuses
# YODA_INFRA_ROOT, another YODA_NODE_DIST, YODA_RELEASE_PUBKEY, YODA_RELEASE_BASE_URL, YODA_VERSION, YODA_LATEST_URL
# and YODA_TTY from the environment unless --allow-test-hooks says this is a test machine (1.115.0; --base-url and --version given on
# the command line stay fine).
# POSIX sh; run it as the user the runner works as (not root: the config, the agent's login and the service are
# per user). sudo only for what it asked about.
set -eu

constants() {
# The release signing public key: the same as install.sh's RELEASE_PUBKEY_EMBEDDED (keys/yoda-release.pub, second line).
RELEASE_PUBKEY_EMBEDDED='RWSErktAr/A+x5Gvgr0x29wiu41FmYEVlJYoXyB6oJk4kvwQLOZs9O9j'
DEFAULT_BASE_URL='https://github.com/tantee/yoda/releases/download/v{version}/'
# bundle.sh sets it in the published copy; empty in the repository (then: the latest release).
RELEASE_VERSION=''
LATEST_URL='https://github.com/tantee/yoda/releases/latest'
# The Node.js installed when none (22 or later) is found; the runner image uses the same line.
NODE_VERSION='22.23.5'
NODE_DIST='https://nodejs.org/dist'
# The SHA-256 of node-v$NODE_VERSION-linux-<arch>.tar.gz, from nodejs.org's SHASUMS256.txt: change them with NODE_VERSION.
# The infra runner's Node.js is checked against these (this script is signed); its updater reads them here too.
NODE_SHA256_X64='c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1'
NODE_SHA256_ARM64='8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3'
NODE_MIN=22
# The agent CLIs, the versions the runner was checked against (the runner image pins the same Claude Code; 1.117.0:
# Codex and OpenCode pinned too, as the runner's gate relies on their hook and plugin interfaces).
CLAUDE_PACKAGE='@anthropic-ai/claude-code@2.1.332'
CODEX_PACKAGE='@openai/codex@0.179.0'
OPENCODE_PACKAGE='@opencode/cli@2.6.7'
VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'
}

say() { printf 'install-runner: %s\n' "$*"; }
die() {
  printf 'install-runner: %s\n' "$*" >&2
  exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }

usage() {
  cat <<'EOF'
usage: curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh -s -- [options]
  --pair URL CODE     pair with the code the portal shows (Runners → Add runner) instead of asking
  --executor NAME     claude (default), codex, opencode or none (install no agent CLI)
  --version X.Y.Z     the release (default: this script's, or the latest)
  --base-url URL      an internal mirror's release directory ("{version}" becomes the version)
  --yes, -y           answer yes to every question (installing what is missing, the service)
  --setup             run yoda-runner setup even when the runner is already configured (a rerun upgrades only)
  --no-setup          install only: run yoda-runner setup later
  --upgrade           upgrade only: fail unless the runner is configured, never ask anything (but sudo's password, and
                      once whether the infra runner updates itself, on a terminal)
  --no-infra          with --upgrade: leave the infra runner of this machine alone
  --infra-only        with --upgrade: upgrade only the infra runner of this machine
  --unattended        with --upgrade: replace the runner only, restart nothing (the runner's own auto-update)
  --no-service        do not offer the background service
  --no-tool TAG       never enable this tool tag (browser, office, python, node); repeatable. Setup and upgrade
                      detect the tags this machine can do and enable them (yoda-runner tools lists them)
  --abilities LIST    what this machine does, instead of asking: tasks (code, tests, agent), infra-ssh (server
                      operations over SSH, as its own OS user; Linux), infra-apply (it also runs approved infra
                      changes, when the code allows it), comma-separated. Without it: tasks, or what an infra runner's
                      code is for (with such a code, --yes sets it up); with a task runner's code, --yes never adds
                      infra-ssh
  --infra-user NAME   the OS user of the infra runner (default yoda-infra; made when missing). Never root or you; an
                      existing one must be a system account with no login shell and its home under /var/lib
  --peer-invite FILE  the site already has SSH runners: a file holding the one-time invite made on one of them (sudo
                      yoda-runner-infra ssh invite there), so they trust this one and it trusts them; - asks for it on
                      the terminal. Never the invite itself: shell history and process lists keep a command line.
                      Without it on a terminal: asked
  --infra-auto-update on|off
                      whether the infra runner installs new releases by itself (new installs: on; one installed before
                      1.124.0: asked once, and off without an answer)
  --remove-infra      remove the infra runner: its services, update timer, program and command. Its OS user and home
                      (config, sealing key) stay; it says how to remove them
  --check             only report what is missing, install nothing
  --allow-test-hooks  a test machine: let YODA_INFRA_ROOT, YODA_NODE_DIST, YODA_RELEASE_PUBKEY and YODA_RELEASE_BASE_URL
                      from the environment decide what the infra part installs as root
EOF
  exit "${1:-0}"
}

# --- questions: on the terminal, also when piped -----------------------------------------------------------------
tty_ok() { [ -n "$tty" ] && (: <"$tty") 2>/dev/null; }
ask() {
  [ "$upgrade_only" = no ] || die "$1 An upgrade asks nothing: run install-runner.sh on a terminal${2:+, or $2}"
  if [ "$assume_yes" = yes ]; then
    say "$1 yes (--yes)"
    return 0
  fi
  tty_ok || die "$1 There is no terminal to ask on, and install-runner.sh never assumes yes: run it again with --yes${2:+, or $2}"
  printf 'install-runner: %s [y/N] ' "$1" >>"$tty"
  answer=''
  IFS= read -r answer <"$tty" || :
  case "$answer" in [Yy] | [Yy][Ee][Ss]) return 0 ;; esac
  return 1
}
# A yes/no question that --yes never answers yes (what would create an OS user or a service unasked).
ask_explicit() {
  tty_ok || return 1
  [ "$assume_yes" = no ] || return 1
  printf 'install-runner: %s [y/N] ' "$1" >>"$tty"
  answer=''
  IFS= read -r answer <"$tty" || :
  case "$answer" in [Yy] | [Yy][Ee][Ss]) return 0 ;; esac
  return 1
}
# A line of text from the terminal, without spaces (empty: none).
ask_text() {
  printf 'install-runner: %s: ' "$1" >>"$tty"
  answer=''
  IFS= read -r answer <"$tty" || :
  printf '%s' "$answer" | tr -d '[:space:]'
}
is_root() { [ "$(id -u)" = 0 ]; }
valid_invite() { printf '%s\n' "$1" | grep -Eq '^YODA-PEER-[A-Za-z0-9_-]{82}$' || die 'not a peer invite (YODA-PEER-…, as yoda-runner ssh invite printed it)'; }
as_root() {
  if is_root; then "$@"; else
    have sudo || die "$* needs root, and sudo is missing"
    sudo "$@"
  fi
}
# root_write FILE MODE TEXT: a root-owned file, in one step (someone may be running the old one). Root never reads a file from
# a folder this user can write (review of #289, M1): an agent with the same account would swap it first. The text goes
# from this shell's memory as an argument: no file in $tmp, no here-document (bash keeps those in a file of this user's),
# and no pipe (a process of the same user can write into one through /proc).
root_write() {
  # shellcheck disable=SC2016
  as_root sh -c 'umask 022; rm -f "$1.new" && printf "%s\n" "$3" >"$1.new" && chown 0:0 "$1.new" && chmod "$2" "$1.new" && mv "$1.new" "$1"' sh "$1" "$2" "$3" ||
    die "could not write $1"
}
# A program as root, with nothing of the caller's environment.
root_clean() { as_root env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin "$@"; }
# A command as the infra runner's user, without this terminal: what runs as that user must not be able to type into it.
as_infra() {
  set -- runuser -u "$infra_user" -- env HOME="$infra_home" YODA_RUNNER_CONFIG="$infra_home/.config/yoda-runner/config.json" "$@"
  if have setsid; then set -- setsid -w "$@"; fi
  as_root "$@"
}

# --- the system --------------------------------------------------------------------------------------------------
os_field() { sed -n "s/^$1=//p" "$os_release" 2>/dev/null | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/'; }
os_family() {
  [ "$uname_s" = Darwin ] && { echo macos; return 0; }
  [ -r "$os_release" ] || { echo unknown; return 0; }
  case "$(os_field ID)" in rhel | centos | rocky | almalinux | fedora | ol) echo rhel; return 0 ;; esac
  case " $(os_field ID) $(os_field ID_LIKE) " in
    *' debian '* | *' ubuntu '*) echo debian ;;
    *) echo unknown ;;
  esac
}
node_platform() {
  case "$uname_s" in Darwin) o=darwin ;; Linux) o=linux ;; *) return 1 ;; esac
  case "$uname_m" in x86_64 | amd64) a=x64 ;; aarch64 | arm64) a=arm64 ;; *) return 1 ;; esac
  echo "$o-$a"
}

# The Node.js to use: a node 22+ on PATH, else the private copy. Sets node (empty: none).
find_node() {
  node=''
  for n in "$lib/node/bin/node" "$(command -v node 2>/dev/null || :)"; do
    [ -n "$n" ] && [ -x "$n" ] || continue
    v=$("$n" -p 'process.versions.node' 2>/dev/null) || continue
    if [ "${v%%.*}" -ge "$NODE_MIN" ] 2>/dev/null; then
      node=$n
      return 0
    fi
    node_found=$v
  done
}
# Whether the runner is configured: its config file holds at least one instance (a version 1 file: a coreUrl or a
# token at the top level). Needs node (find_node).
CONFIG_INSTANCES='
const fs = require("fs");
let c;
try { c = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(1); }
if (!c || typeof c !== "object") process.exit(1);
const n = Array.isArray(c.instances) ? c.instances.length : c.version === undefined && (c.coreUrl || c.token) ? 1 : 0;
process.exit(n > 0 ? 0 : 1);
'
configured() {
  [ -n "$node" ] && [ -f "$config" ] && "$node" -e "$CONFIG_INSTANCES" "$config" 2>/dev/null
}
agent_cli() { case "$executor" in claude) echo claude ;; codex) echo codex ;; opencode) echo opencode ;; *) echo '' ;; esac; }

check_deps() {
  missing=''
  report=''
  have curl || die 'curl is needed (it downloads the release): install it, then run this again'
  have sha256sum || have shasum || die 'sha256sum or shasum is needed (it checks the download)'
  node_found=''
  find_node
  # 1.116.3: a machine that only runs server operations needs none of what follows (the infra runner brings its own
  # Node.js, root's, under /opt/yoda-runner).
  [ "$tasks_here" = yes ] || return 0
  if [ -z "$node" ]; then
    missing="$missing node"
    report="$report
  - Node.js: ${node_found:+found $node_found, }needs $NODE_MIN or later"
  fi
  if ! have git; then
    missing="$missing git"
    report="$report
  - git: not found"
  fi
  cli=$(agent_cli)
  # An upgrade leaves the agent CLI alone (yoda-runner doctor reports it).
  [ "$upgrade" = no ] || cli=''
  if [ -n "$cli" ] && ! have "$cli" && ! [ -x "$HOME/.local/bin/$cli" ]; then
    missing="$missing $cli"
    report="$report
  - $cli: not found (the coding agent the runner starts)"
  fi
}

install_git() {
  case "$(os_family)" in
    macos)
      if have brew; then brew install git; else
        say 'installing the Xcode command line tools (they bring git): finish the dialog, then run this again'
        xcode-select --install || :
        exit 1
      fi
      ;;
    debian) as_root apt-get update && as_root apt-get install -y --no-install-recommends git ca-certificates ;;
    rhel) as_root dnf install -y git ;;
    *) die 'cannot install git on this system: install it with your package manager, then run this again' ;;
  esac
}

# A private Node.js from nodejs.org, checked against its SHASUMS256.txt (over https).
install_node() {
  plat=$(node_platform) || die "no Node.js build for $uname_s $uname_m: install Node.js $NODE_MIN or later yourself"
  name="node-v$NODE_VERSION-$plat"
  base="$node_dist/v$NODE_VERSION"
  fetch "$base/SHASUMS256.txt" "$tmp/SHASUMS256.txt"
  fetch "$base/$name.tar.gz" "$tmp/$name.tar.gz"
  want=$(awk -v f="$name.tar.gz" '$2 == f { print $1 }' "$tmp/SHASUMS256.txt")
  [ -n "$want" ] && [ "$want" = "$(sha256 "$tmp/$name.tar.gz")" ] || die "checksum mismatch for $name.tar.gz: not installed"
  rm -rf "$lib/node.new"
  mkdir -p "$lib/node.new"
  tar -xzf "$tmp/$name.tar.gz" -C "$lib/node.new" --strip-components 1 || die 'could not unpack Node.js'
  rm -rf "$lib/node"
  mv "$lib/node.new" "$lib/node"
  # So the agent CLIs (#!/usr/bin/env node) find it.
  mkdir -p "$HOME/.local/bin"
  [ -e "$HOME/.local/bin/node" ] || ln -s "$lib/node/bin/node" "$HOME/.local/bin/node"
  say "Node.js $NODE_VERSION installed in $lib/node"
}

install_cli() {
  case "$1" in claude) pkg=$CLAUDE_PACKAGE ;; codex) pkg=$CODEX_PACKAGE ;; opencode) pkg=$OPENCODE_PACKAGE ;; *) return 0 ;; esac
  npm_bin="$(dirname "$node")/npm"
  [ -x "$npm_bin" ] || npm_bin=$(command -v npm) || die "npm is missing next to $node: install $pkg yourself"
  PATH="$(dirname "$node"):$PATH" "$npm_bin" install -g --prefix "$HOME/.local" "$pkg" || die "npm install $pkg failed"
  say "$1 installed in $HOME/.local/bin"
}

ensure_deps() {
  check_deps
  [ -n "$missing" ] || return 0
  say "missing:$report"
  [ "$check_only" = no ] || exit 1
  for m in $missing; do
    case "$m" in
      git) ask 'install git now (with the package manager, sudo)?' 'install git yourself' || die 'git is needed'; install_git ;;
      node) ask "install Node.js $NODE_VERSION now (from nodejs.org into $lib/node, no sudo)?" "install Node.js $NODE_MIN+ yourself" || die "Node.js $NODE_MIN or later is needed"; install_node ;;
    esac
  done
  find_node
  [ -n "$node" ] || die "Node.js $NODE_MIN or later is still missing"
  for m in $missing; do
    case "$m" in
      claude | codex | opencode)
        if ask "install the $m CLI now (npm into ~/.local, no sudo)?" "install it yourself, or --executor none"; then install_cli "$m"; else say "skipped: install $m before the runner works tasks"; fi
        ;;
    esac
  done
  have git || die 'git is still missing'
}

# --- the release -------------------------------------------------------------------------------------------------
fetch() {
  case "$1" in
    https://*) curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 -o "$2" "$1" ;;
    *) curl -fsSL --retry 2 -o "$2" "$1" ;;
  esac || die "download failed: $1"
}
sha256() {
  if have sha256sum; then sha256sum "$1" | awk '{ print $1 }'; else shasum -a 256 "$1" | awk '{ print $1 }'; fi
}

# Verifies a minisign signature (Ed25519; prehashed "ED" with BLAKE2b-512, or legacy "Ed") and its trusted comment
# with Node's crypto, and prints the trusted comment. Exit 1 on any mismatch.
MINISIGN_VERIFY='
const fs = require("fs"), crypto = require("crypto");
const [pub, file, sigFile] = process.argv.slice(1);
const fail = (m) => { process.stderr.write(m + "\n"); process.exit(1); };
const pk = Buffer.from(pub, "base64");
if (pk.length !== 42 || pk.subarray(0, 2).toString() !== "Ed") fail("not a minisign public key");
const lines = fs.readFileSync(sigFile, "utf8").split(/\r?\n/);
if (lines.length < 4 || !lines[2].startsWith("trusted comment: ")) fail("not a minisign signature");
const sig = Buffer.from(lines[1], "base64");
if (sig.length !== 74) fail("not a minisign signature");
const alg = sig.subarray(0, 2).toString();
if (alg !== "Ed" && alg !== "ED") fail("unknown signature algorithm");
if (!sig.subarray(2, 10).equals(pk.subarray(2, 10))) fail("signed with another key");
const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pk.subarray(10)]), format: "der", type: "spki" });
let msg = fs.readFileSync(file);
if (alg === "ED") msg = crypto.createHash("blake2b512").update(msg).digest();
if (!crypto.verify(null, msg, key, sig.subarray(10))) fail("bad signature");
const comment = lines[2].slice("trusted comment: ".length);
const global = Buffer.from(lines[3], "base64");
if (global.length !== 64 || !crypto.verify(null, Buffer.concat([sig.subarray(10), Buffer.from(comment)]), key, global)) fail("bad trusted comment signature");
process.stdout.write(comment + "\n");
'

latest_version() {
  [ "$base_given" = no ] || die 'an internal mirror (--base-url) has no "latest": pass --version <x.y.z>'
  loc=$(curl -fsSI --retry 2 -o /dev/null -w '%{redirect_url}' "$latest_url" 2>/dev/null) || loc=''
  v=${loc##*/releases/tag/}
  v=${v#v}
  printf '%s\n' "$v" | grep -Eq "$VERSION_RE" || die "cannot find the latest release ($latest_url): pass --version <x.y.z>"
  echo "$v"
}

install_release() {
  base=$(printf '%s' "$base_url" | sed "s/{version}/$version/g")
  case "$base" in */) ;; *) base="$base/" ;; esac
  case "$base" in https://*) ;; *) say "warning: $base is not https" ;; esac
  asset="yoda-runner-$version.mjs"
  say "downloading Yoda runner $version from $base"
  fetch "${base}SHA256SUMS" "$tmp/SHA256SUMS"
  fetch "${base}SHA256SUMS.minisig" "$tmp/SHA256SUMS.minisig"
  comment=$("$node" -e "$MINISIGN_VERIFY" "$pubkey" "$tmp/SHA256SUMS" "$tmp/SHA256SUMS.minisig") ||
    die 'signature check FAILED for SHA256SUMS: refusing to install (wrong key, or the files were changed)'
  [ "$comment" = "yoda release $version" ] || die "signature check FAILED: SHA256SUMS was not signed for release $version ($comment)"
  want=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1 }' "$tmp/SHA256SUMS")
  [ -n "$want" ] || die "SHA256SUMS of $version lists no $asset (a release before the runner was published?)"
  fetch "$base$asset" "$tmp/$asset"
  [ "$want" = "$(sha256 "$tmp/$asset")" ] || die "checksum mismatch for $asset: refusing to install"
  say "signature and checksum OK"
  # Before anything is replaced: the new runner must start with this Node.js (a release may need a newer one).
  got=$("$node" "$tmp/$asset" version 2>&1 </dev/null | head -n 1 || :)
  [ "$got" = "$version" ] ||
    die "yoda-runner $version does not start with Node.js $("$node" -p 'process.versions.node') ($node): nothing was replaced${got:+ ($got)}"
  mkdir -p "$lib"
  cp "$tmp/$asset" "$lib/yoda-runner.mjs.new"
  chmod 0644 "$lib/yoda-runner.mjs.new"
  mv "$lib/yoda-runner.mjs.new" "$lib/yoda-runner.mjs"
  # The command: this node (a private one first on PATH for the agent CLIs), this file.
  mkdir -p "$HOME/.local/bin"
  wrapper="$HOME/.local/bin/yoda-runner"
  # The wrapper expands $PATH when it runs, not here.
  # shellcheck disable=SC2016
  {
    echo '#!/bin/sh'
    echo '# Written by install-runner.sh: runs the Yoda runner with the Node.js it was installed with.'
    case "$node" in "$lib"/*) printf 'PATH=%s:"$PATH"\nexport PATH\n' "$(dirname "$node")" ;; esac
    printf 'PATH="$PATH:%s"\nexport PATH\n' "$HOME/.local/bin"
    printf 'exec %s %s "$@"\n' "'$node'" "'$lib/yoda-runner.mjs'"
  } >"$wrapper.new"
  chmod 0755 "$wrapper.new"
  mv "$wrapper.new" "$wrapper"
  cmd=$wrapper
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) cmd=yoda-runner ;;
    *)
      if [ "$check_only" = no ] && [ "$upgrade" = no ] && ! is_root && tty_ok && [ "$assume_yes" = no ] &&
        ask "$HOME/.local/bin is not on your PATH: link yoda-runner into /usr/local/bin (sudo)?" "add ~/.local/bin to PATH"; then
        as_root ln -sf "$wrapper" /usr/local/bin/yoda-runner && cmd=yoda-runner
      else
        say "add ~/.local/bin to your PATH (e.g. echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.profile)"
      fi
      ;;
  esac
  installed=$("$wrapper" version) || die 'the installed runner does not start'
  # Where it came from, so `yoda-runner upgrade` uses the same mirror (none: the GitHub releases).
  if [ "$base_given" = yes ]; then printf '%s\n' "$base_url" >"$lib/release-base-url"; else rm -f "$lib/release-base-url"; fi
  say "yoda-runner $installed installed ($wrapper)"
}

# Exit 0 when release $1 is older than release $2 (x.y.z; a pre-release before its release).
OLDER='
const p = (v) => { const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(v); return m && [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : 0]; };
const a = p(process.argv[1]), b = p(process.argv[2]);
if (!a || !b) process.exit(1);
for (let i = 0; i < 4; i++) if (a[i] !== b[i]) process.exit(a[i] < b[i] ? 0 : 1);
process.exit(1);
'
# The service yoda-runner service install writes (service.ts: unitPath, plistPath).
service_installed() {
  case "$uname_s" in
    Darwin) [ -f "$HOME/Library/LaunchAgents/org.yoda.runner.plist" ] ;;
    Linux) [ -f "$HOME/.config/systemd/user/yoda-runner.service" ] ;;
    *) return 1 ;;
  esac
}

# The rest of an upgrade: no setup, no questions. Restarts the service when there is one, then reports.
# --unattended (the runner's auto-update, from inside the service): the service restarts itself after this, and the infra
# runner's system service may be working, so neither is touched.
finish_upgrade() {
  if [ "$tasks_here" = no ]; then
    upgrade_infra
    return 0
  fi
  if [ "$previous" = "$installed" ]; then say "yoda-runner $installed was already installed: reinstalled it"
  elif [ -n "$previous" ] && "$node" -e "$OLDER" "$installed" "$previous" 2>/dev/null; then say "downgraded yoda-runner $previous → $installed"
  else say "upgraded yoda-runner ${previous:-(unknown)} → $installed"
  fi
  if [ "$unattended" = yes ]; then
    if infra_installed; then
      if infra_updater; then say "the infra runner in $infra_dir has its own updates: sudo yoda-runner-infra auto-update"
      else say "the infra runner in $infra_dir was not upgraded: run this installer once from an admin account that runs no AI agent"
      fi
    fi
    if configured; then detect_tools; fi
    return 0
  fi
  [ "$no_infra" = yes ] || upgrade_infra
  configured || return 0
  detect_tools
  if service_installed; then
    if "$wrapper" service restart </dev/null; then say 'the background service was restarted'
    else say "the background service did not restart: $cmd service status"
    fi
  fi
  say 'instances:'
  "$wrapper" instance list </dev/null 2>&1 | cut -f1,2 | sed 's/^/  /' || :
  say 'yoda-runner doctor:'
  doctor_out=$("$wrapper" doctor </dev/null 2>&1) && doctor_ok=yes || doctor_ok=no
  # The problems and the verdict only; `yoda-runner doctor` shows every check.
  printf '%s\n' "$doctor_out" | grep -E '^(FAIL|warn) ' | sed 's/^/  /' || :
  printf '%s\n' "$doctor_out" | tail -n 1 | sed 's/^/  /'
  [ "$doctor_ok" = yes ] || say "fix what doctor reports: $cmd doctor"
}

# Runners from 1.99.0 detect their tool tags (`yoda-runner tools detect`); older ones have no such command.
TOOLS_SINCE='1.99.0'
tools_known() { ! "$node" -e "$OLDER" "$installed" "$TOOLS_SINCE" 2>/dev/null; }
# The upgrade's detection, before the service restarts (so it starts with the tags). Its failure stops nothing.
# Only a look (--quick): no image is downloaded and no container runs during an unattended upgrade.
detect_tools() {
  tools_known || return 0
  say 'tool tags (agentTools): looking at what this machine has (nothing is downloaded)'
  # shellcheck disable=SC2086
  if tools_out=$("$wrapper" tools detect --quick $no_tools </dev/null 2>&1); then
    printf '%s\n' "$tools_out" | sed 's/^yoda-runner: /  /'
    say "to test the sandboxed tools (downloads about 1 GB per image the first time): $cmd tools detect"
  else
    printf '%s\n' "$tools_out" | sed 's/^yoda-runner: /  /'
    say "tool detection failed: run $cmd tools detect"
  fi
}

# --- server operations over SSH (1.114.0) -------------------------------------------------------------------------
# What the pairing code is for (yoda-runner pair-info; a runner before 1.114.0 or a core that cannot say: unknown).
read_code() {
  [ "$code_read" = no ] || return 0
  code_kind='' code_infra=no code_apply=no
  [ -n "$pair_url" ] || return 0
  info=$("$wrapper" pair-info "$pair_url" "$pair_code" </dev/null 2>/dev/null) || info=''
  code_kind=$(printf '%s\n' "$info" | sed -n 's/^main_kind=//p' | head -n 1)
  code_infra=$(printf '%s\n' "$info" | sed -n 's/^infra_allowed=//p' | head -n 1)
  [ -n "$code_infra" ] || code_infra=no
  code_apply=$(printf '%s\n' "$info" | sed -n 's/^infra_apply=//p' | head -n 1)
  [ "$code_apply" = yes ] || code_apply=no
}
# The same, asked of core with curl before anything is installed (1.116.3): a code for an infra runner (or --abilities
# without tasks) needs no coding agent and no Node.js of this user's. Sets code_read=yes when core answered.
fetch_code_info() {
  code_read=no code_kind='' code_infra=no code_apply=no
  # A code is letters, digits and dashes (ABCD-2345); anything else is left to yoda-runner pair-info.
  case "$pair_code" in '' | *[!A-Za-z0-9-]*) return 1 ;; esac
  u=${pair_url%/}
  case "$u" in http://* | https://*) ;; *) u="https://$u" ;; esac
  case "$u" in */api) set -- "$u" ;; *) set -- "$u/api" "$u" ;; esac
  for b in "$@"; do
    j=$(curl -fsS --max-time 20 -X POST -H 'content-type: application/json' -H 'accept: application/json' \
      --data "{\"code\":\"$pair_code\"}" "$b/runner-pairing/info" 2>/dev/null) || continue
    k=$(printf '%s' "$j" | grep -o '"kind" *: *"[a-z-]*"' | head -n 1 | sed 's/.*"\([a-z-]*\)"$/\1/')
    [ -n "$k" ] || continue
    if [ "$k" = infra ]; then code_kind=infra; else code_kind=tasks; fi
    ! printf '%s' "$j" | grep -q '"allowed" *: *true' || code_infra=yes
    ! printf '%s' "$j" | grep -q '"apply" *: *true' || code_apply=yes
    code_read=yes
    return 0
  done
  return 1
}
has_ability() {
  case ",$abilities," in *",$1,"*) return 0 ;; esac
  return 1
}
# The address and the code first: they decide what else to ask (1.114.0). Enter for a runner token instead. Asked once.
ask_address() {
  [ "$asked_address" = no ] || return 0
  asked_address=yes
  if [ -z "$pair_url" ] && [ "$assume_yes" = no ] && tty_ok; then
    pair_url=$(ask_text 'Yoda address (the portal URL, e.g. https://yoda.example.org)')
    [ -z "$pair_url" ] || pair_code=$(ask_text 'Pairing code from the portal (Runners → Add runner), or Enter to use a runner token')
    [ -n "$pair_code" ] || pair_url=''
  fi
}
# Decides want_tasks, want_infra (with infra_role: main for an infra runner's code, infra for the one a task runner's
# code allows) and want_apply, from --abilities, the code and the answers.
plan_abilities() {
  want_tasks=yes want_infra=no want_apply=no infra_role=''
  read_code
  if [ "$code_kind" = infra ]; then
    ! has_ability tasks || die 'this pairing code is for an infra runner: a task runner on this machine needs its own code'
    want_tasks=no want_infra=yes infra_role=main
    return 0
  fi
  if [ -n "$abilities" ]; then
    has_ability tasks || want_tasks=no
    if has_ability infra-ssh || has_ability infra-apply; then
      [ -n "$pair_url" ] || die '--abilities infra-ssh needs --pair URL CODE (a code that allows an infra runner)'
      [ "$code_infra" = yes ] || die 'the pairing code does not allow an infra runner: an admin ticks "also server operations over SSH" when making it (Runners → Add runner)'
      want_infra=yes infra_role=infra
      if has_ability infra-apply; then
        [ "$code_apply" = yes ] || die 'the pairing code does not allow infra-apply: an admin ticks "it may also run approved changes" when making it, or leave infra-apply out'
        want_apply=yes
      fi
    fi
    [ "$want_tasks" = yes ] || [ "$want_infra" = yes ] || die '--abilities: nothing to set up'
    return 0
  fi
  [ "$code_infra" = yes ] || return 0
  say "this code also allows a runner for server operations over SSH (infra) on this machine, as its own OS user ($infra_user)"
  if ask_explicit 'set up server operations over SSH here too (a separate OS user and a system service; Linux, sudo)?'; then
    want_infra=yes infra_role=infra
    if [ "$code_apply" = yes ]; then ! ask_explicit 'may it also run approved infra changes (infra-apply)?' || want_apply=yes; fi
    ask_explicit 'and work on tasks (code, tests, agent) as you, too?' || want_tasks=no
  fi
}
infra_platform_ok() {
  [ "$uname_s" = Linux ] || return 1
  case "$uname_r" in *[Mm]icrosoft* | *WSL*) return 1 ;; esac
  return 0
}
NOT_LINUX="server operations over SSH run on Linux only (not macOS or WSL): install the infra runner on a Linux machine or VM in the servers' network"
# The test hooks move what root installs and runs (re-review of #231, L6): from the caller's environment they are
# refused unless --allow-test-hooks says this is a test machine. The release key and base URL too (review of #233,
# L4): together they decide what root verifies and installs; a --base-url on the command line is a person's choice.
infra_hooks_ok() {
  hooks=''
  [ -z "$infra_root" ] || hooks="$hooks YODA_INFRA_ROOT"
  [ "$node_dist" = "$NODE_DIST" ] || hooks="$hooks YODA_NODE_DIST"
  [ -z "${YODA_RELEASE_PUBKEY:-}" ] || hooks="$hooks YODA_RELEASE_PUBKEY"
  [ "$base_from_env" = no ] || hooks="$hooks YODA_RELEASE_BASE_URL"
  # An older signed release may have a known hole, and one before 1.124.0 cannot update itself (review of #289, S5).
  [ "$version_from_env" = no ] || hooks="$hooks YODA_VERSION"
  [ "$latest_url" = "$LATEST_URL" ] || hooks="$hooks YODA_LATEST_URL"
  # Where a person's answers come from; empty leaves out the question about a new release address (re-check of #289, R2).
  [ "$tty" = /dev/tty ] || hooks="$hooks YODA_TTY"
  [ -n "$hooks" ] || return 0
  [ "$allow_hooks" = yes ] ||
    die "refusing the test settings${hooks} from your environment: the infra runner is installed and run as root (unset them, or pass --allow-test-hooks on a test machine)"
}
# Never back to an older release, unless a person typed which one.
infra_not_older() {
  { [ "$version_given" = no ] && [ -n "$infra_before" ]; } || return 0
  ! env -i "$infra_dir/node/bin/node" -e "$OLDER" "$version" "$infra_before" 2>/dev/null ||
    die "$version is older than the infra runner here ($infra_before): it was left as it is (to go back on purpose: --version $version)"
}
# Where root takes the infra runner's releases from, now and at each update: a --base-url typed here, else the mirror in
# root's own update.json, else GitHub. Never the mirror of this user's runner: that file is this user's (review of #289,
# S1), and a mirror that stands still keeps the infra runner on an old release. Fails when a person says no to a change.
infra_source() {
  had=''
  if infra_updater; then had=$(sed -n 's/.*"baseUrl":"\([^"]*\)".*/\1/p' "$infra_dir/update.json" | head -n 1); fi
  infra_mirror=$had
  if [ "$base_given" = yes ]; then
    infra_mirror=''
    [ "$base_url" = "$DEFAULT_BASE_URL" ] || infra_mirror=$(json_url "$base_url") || exit 1
  fi
  infra_base=${infra_mirror:-$DEFAULT_BASE_URL}
  [ "$infra_mirror" != "$had" ] || return 0
  say "the infra runner takes its releases from $infra_base from now on (until now: ${had:-GitHub, or not set})"
  { [ -f "$infra_dir/yoda-runner.mjs" ] && [ "$base_from_env" = no ] && [ "$assume_yes" = no ] && tty_ok; } || return 0
  ask_explicit "is that right (whoever runs that address decides which release this machine sees)?"
}
infra_paths() {
  [ -z "$infra_root" ] || plain_path "$infra_root" 'YODA_INFRA_ROOT'
  infra_dir="$infra_root/opt/yoda-runner"
  infra_units="$infra_root/etc/systemd/system"
  infra_unit="$infra_units/yoda-runner-infra.service"
  infra_home="$infra_root/var/lib/$infra_user"
  infra_wrapper="$infra_root/usr/local/bin/yoda-runner-infra"
}
# sudo yoda-runner-infra …: yoda-runner as the infra runner's own user (1.116.0: ssh invite, ssh join, ssh peers).
# 1.124.0: without sudo on a terminal it asks sudo itself; what needs root (update, auto-update on|off, restart, logs) is
# done by root here, by its own files and with an empty environment. Nothing the infra user prints or returns starts it.
write_wrapper() {
  text="#!/bin/sh
# Written by install-runner.sh: run yoda-runner as the infra runner's own OS user ($infra_user), e.g.
# sudo yoda-runner-infra ssh invite
[ \"\$(id -u)\" = 0 ] || {
  if [ -t 0 ] && command -v sudo >/dev/null 2>&1; then exec sudo $infra_wrapper \"\$@\"; fi
  echo 'yoda-runner-infra: run it with sudo' >&2
  exit 1
}
cd /
as_updater() { exec env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin $infra_dir/node/bin/node $infra_dir/yoda-runner.mjs infra-update \"\$@\"; }
case \"\${1:-}\" in
  update | upgrade)
    [ \$# = 1 ] || { echo 'usage: sudo yoda-runner-infra update (another version: install-runner.sh --version X.Y.Z)' >&2; exit 1; }
    as_updater now
    ;;
  auto-update) case \"\${2:-}\" in on | off) as_updater \"\$2\" ;; esac ;;
  restart) exec systemctl restart yoda-runner-infra.service ;;
  logs)
    shift
    exec journalctl -u yoda-runner-infra -n 200 --no-pager \"\$@\"
    ;;
esac
export YODA_RUNNER_INFRA=1
set -- env HOME=$infra_home YODA_RUNNER_CONFIG=$infra_home/.config/yoda-runner/config.json $infra_dir/node/bin/node $infra_dir/yoda-runner.mjs \"\$@\"
# On a terminal, one of its own: what runs as $infra_user must not be able to type into yours (TIOCSTI). With a pipe or a
# file on one side, none at all (a session without a controlling terminal).
if [ -t 0 ] && [ -t 1 ] && runuser --help 2>/dev/null | grep -q -e --pty; then exec runuser --pty -u $infra_user -- \"\$@\"; fi
if setsid -w true 2>/dev/null; then exec setsid -w runuser -u $infra_user -- \"\$@\"; fi
exec runuser -u $infra_user -- \"\$@\""
  as_root mkdir -p "$(dirname "$infra_wrapper")"
  root_write "$infra_wrapper" 0755 "$text"
}

# --- the infra runner's updates (1.124.0) ---------------------------------------------------------------------------
infra_updater() { [ -f "$infra_dir/update.json" ]; }
# What the updater (apps/runner/src/infra-update.ts) may do: write /opt/yoda-runner, speak to systemd, and run the checks as
# the infra user. It reads no file of that user's; ProtectSystem=strict leaves it no other place to write.
write_updater() {
  json="{\"user\":\"$infra_user\",\"home\":\"$infra_home\""
  [ -z "$infra_mirror" ] || json="$json,\"baseUrl\":\"$infra_mirror\""
  # A test machine only (infra_hooks_ok let these through): they would otherwise be the release's own.
  t=''
  [ -z "${YODA_RELEASE_PUBKEY:-}" ] || t="\"pubkey\":\"$(printf '%s' "$pubkey" | tr -dc 'A-Za-z0-9+/=')\""
  [ "$node_dist" = "$NODE_DIST" ] || t="${t:+$t,}\"nodeDist\":\"$(json_url "$node_dist")\""
  [ "$latest_url" = "$LATEST_URL" ] || [ "$allow_hooks" = no ] || t="${t:+$t,}\"latestUrl\":\"$(json_url "$latest_url")\""
  [ -z "$t" ] || json="$json,\"test\":{$t}"
  service_unit="# Written by install-runner.sh: checks for a new Yoda release and installs it for the infra runner, as root.
[Unit]
Description=Yoda infra runner: install a new release when no job runs
ConditionPathExists=$infra_unit
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStartPre=/bin/sh \"$infra_dir/update-recover.sh\"
ExecStart=\"$infra_dir/node/bin/node\" \"$infra_dir/yoda-runner.mjs\" infra-update run
# It waits for a running job (3 hours at most) and has its own limits for every other step.
TimeoutStartSec=8h
UMask=0022
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$infra_dir
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_KILL
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service"
  timer_unit="# Written by install-runner.sh: sudo yoda-runner-infra auto-update on|off turns it on or off.
[Unit]
Description=Yoda infra runner: look for a new release about every 6 hours

[Timer]
OnActiveSec=10min
OnUnitInactiveSec=6h
RandomizedDelaySec=1h

[Install]
WantedBy=timers.target"
  as_root mkdir -p "$infra_units"
  # The way back when power was lost in an update and the program (or its Node.js) does not even start: that program is what
  # would otherwise repair it (review of #289, S2). Plain sh, and only files in root's own folder.
  recover="#!/bin/sh
# Written by install-runner.sh: runs before each update check, as root.
d=$infra_dir
[ -e \"\$d/update-journal.json\" ] || exit 0
v=\$(\"\$d/node/bin/node\" \"\$d/yoda-runner.mjs\" version 2>/dev/null </dev/null) || v=''
case \"\$v\" in [0-9]*.[0-9]*.[0-9]*) exit 0 ;; esac
echo 'yoda-runner-infra update: an update was cut off and its program does not start: putting the previous one back'
for f in yoda-runner.mjs node/bin/node node/.yoda-node; do
  [ ! -s \"\$d/\$f.previous\" ] || mv -f \"\$d/\$f.previous\" \"\$d/\$f\"
done
sync"
  root_write "$infra_dir/update.json" 0644 "$json}"
  root_write "$infra_dir/update-recover.sh" 0644 "$recover"
  root_write "$infra_units/yoda-runner-infra-update.service" 0644 "$service_unit"
  root_write "$infra_units/yoda-runner-infra-update.timer" 0644 "$timer_unit"
  as_root sync || :
}
# A URL inside JSON: nothing that could end the string.
json_url() {
  case "$1" in *[!A-Za-z0-9:/._~?=\&%{}@+,-]*) die "not a plain URL: $1" ;; esac
  printf '%s' "$1"
}
# Sets the timer on or off, after the service runs. infra_auto: on, off, or keep (what it was).
set_infra_auto() {
  as_root systemctl daemon-reload || say 'systemctl daemon-reload failed: run it, or restart this machine'
  case "$infra_auto" in
    on)
      if as_root systemctl enable --now yoda-runner-infra-update.timer; then
        say 'the infra runner installs new releases by itself, when no job runs (sudo yoda-runner-infra auto-update off turns that off)'
      else say 'the update timer did not start: sudo yoda-runner-infra auto-update on'
      fi
      ;;
    off)
      as_root systemctl disable --now yoda-runner-infra-update.timer || :
      say 'the infra runner does not update itself. Turn it on: sudo yoda-runner-infra auto-update on. Update by hand: sudo yoda-runner-infra update'
      ;;
    keep) if [ "$timer_was_on" = yes ]; then as_root systemctl start yoda-runner-infra-update.timer || say 'the update timer did not start: sudo yoda-runner-infra auto-update on'; fi ;;
  esac
  timer_restart=no
}
# A person's upgrade wins over an automatic one that is under way: it is stopped. Only once everything new is downloaded and
# checked (infra_fetch), and the timer starts again however this script ends (review of #289, S4).
stop_updater() {
  infra_updater || return 0
  if as_root systemctl is-enabled --quiet yoda-runner-infra-update.timer 2>/dev/null; then timer_was_on=yes timer_restart=yes; fi
  as_root systemctl stop yoda-runner-infra-update.timer yoda-runner-infra-update.service || die 'could not stop the automatic update: try again'
}
# An upgrade keeps the user the runner was installed with: from its unit, which is root's.
installed_infra_user() {
  u=$(sed -n 's/^User=\([a-z_][a-z0-9_-]*\)$/\1/p' "$infra_unit" 2>/dev/null | head -n 1)
  [ -n "$u" ] || return 0
  h=$(sed -n 's/^Environment="HOME=\([A-Za-z0-9/._-]*\)"$/\1/p' "$infra_unit" | head -n 1)
  infra_user=$u
  infra_home=${h:-$infra_root/var/lib/$u}
}
# Whether an SSH operation runs: ssh and its helpers are processes beside the runner's own (systemd's list of them).
infra_busy() {
  cg=$(systemctl show yoda-runner-infra.service -p ControlGroup 2>/dev/null | sed -n 's/^ControlGroup=//p')
  [ -n "$cg" ] || return 1
  for f in "/sys/fs/cgroup$cg/cgroup.procs" "/sys/fs/cgroup/systemd$cg/cgroup.procs"; do
    if [ -r "$f" ] && [ "$(grep -c . "$f")" -gt 1 ]; then return 0; fi
  done
  return 1
}
# Before the service restarts, an hour at most: asks it to finish its job, take no other and end, as the updater does
# (1.124.0; review of #289, N5). A runner from before that, or one that does not reach Yoda, knows no such request: then
# until no operation is seen (quiet for 3 seconds counts as done).
drains() { [ -n "$1" ] && ! env -i "$infra_node" -e "$OLDER" "$1" 1.124.0 2>/dev/null; }
infra_wait() {
  if drains "$infra_before" && drains "$version"; then
    code=0
    root_clean "$infra_node" "$infra_dir/yoda-runner.mjs" infra-update drain "$infra_before" || code=$?
    case "$code" in 0) return 0 ;; 3) return 1 ;; esac
  fi
  quiet=0 waited=0
  while [ "$quiet" -lt 3 ]; do
    if infra_busy; then
      [ "$waited" -gt 0 ] || say 'a server operation runs on the infra runner: waiting for it, up to an hour, before the service restarts'
      [ "$waited" -lt 3600 ] || return 1
      quiet=0
    elif [ "$waited" = 0 ]; then return 0
    else quiet=$((quiet + 1))
    fi
    sleep 1
    waited=$((waited + 1))
  done
}
infra_version() { env -i "$infra_dir/node/bin/node" "$infra_dir/yoda-runner.mjs" version 2>/dev/null </dev/null | head -n 1; }
remove_infra() {
  infra_paths
  infra_hooks_ok
  { infra_installed || [ -f "$infra_unit" ] || [ -f "$infra_wrapper" ]; } || die "no infra runner here ($infra_dir)"
  installed_infra_user
  ask "remove the infra runner of this machine (its services, update timer, program and command; sudo)?" || die 'nothing was removed'
  as_root systemctl disable --now yoda-runner-infra-update.timer yoda-runner-infra-update.service 2>/dev/null || :
  as_root systemctl disable --now yoda-runner-infra.service 2>/dev/null || :
  as_root rm -f "$infra_units/yoda-runner-infra-update.timer" "$infra_units/yoda-runner-infra-update.service" "$infra_unit" "$infra_wrapper"
  as_root systemctl daemon-reload || :
  as_root rm -rf "$infra_dir"
  say "the infra runner was removed. Its user $infra_user and $infra_home (config and sealing key) are kept"
  say "to remove them too: sudo userdel -r $infra_user. Then revoke the runner in Yoda (Runners)"
}
# Root's own downloads: into a directory only root can write (stage), so nothing this user runs can swap a file
# between the check and its use. -q: not this user's ~/.curlrc, where sudo keeps HOME.
root_fetch() {
  case "$1" in
    https://*) as_root curl -q -fsSL --proto '=https' --proto-redir '=https' --retry 2 -o "$2" "$1" ;;
    *) as_root curl -q -fsSL --retry 2 -o "$2" "$1" ;;
  esac || die "download failed: $1"
}
root_sha256() {
  if have sha256sum; then as_root sha256sum "$1" | awk '{ print $1 }'; else as_root shasum -a 256 "$1" | awk '{ print $1 }'; fi
}
# Paths written into the unit and passed to root: plain characters only (no spaces, quotes or systemd's %).
plain_path() {
  case "$1" in *[!A-Za-z0-9/._-]* | '') die "$2 ($1): only letters, digits, /, ., _ and - are allowed" ;; esac
}
# The infra runner's Node.js and runner in /opt/yoda-runner, root's: Node.js from nodejs.org checked against its
# SHASUMS256.txt, the runner from the release checked against the signed SHA256SUMS (with that Node.js), both
# downloaded and checked by root on every install and upgrade. Nothing comes from this user's home, PATH or downloads:
# an agent task running as this user could have changed any of them, and the infra user holds the sealing key.
# No symlinks are kept (Node.js's npm, npx and corepack links: the infra runner needs node only).
# infra_fetch: everything downloaded, checked and unpacked beside the old copy, which it does not touch.
infra_fetch() {
  plat=$(node_platform) || die "no Node.js build for $uname_s $uname_m: the infra runner cannot be installed here"
  as_root mkdir -p "$infra_dir"
  as_root chown 0:0 "$infra_dir"
  as_root chmod 0755 "$infra_dir"
  stage=$(as_root mktemp -d "$infra_dir/.install.XXXXXX") || die 'could not make a temporary directory as root'
  infra_node="$infra_dir/node/bin/node"
  check_node=$infra_node
  nname="node-v$NODE_VERSION-$plat"
  new_node=no
  # The same Node.js release stays (root's, unchanged since it was checked); a new one is downloaded and checked.
  if [ "$(as_root cat "$infra_dir/node/.yoda-node" 2>/dev/null || :)" != "$nname" ]; then
    nbase="$node_dist/v$NODE_VERSION"
    root_fetch "$nbase/SHASUMS256.txt" "$stage/SHASUMS256.txt"
    root_fetch "$nbase/$nname.tar.gz" "$stage/$nname.tar.gz"
    nwant=$(as_root cat "$stage/SHASUMS256.txt" | awk -v f="$nname.tar.gz" '$2 == f { print $1 }')
    # nodejs.org's own file must also say what this (signed) script says.
    if [ "$node_dist" = "$NODE_DIST" ]; then
      case "$plat" in linux-x64) npin=$NODE_SHA256_X64 ;; *) npin=$NODE_SHA256_ARM64 ;; esac
      [ "$nwant" = "$npin" ] || die "checksum mismatch for $nname.tar.gz (nodejs.org and this release differ): the infra runner was not installed"
    fi
    [ -n "$nwant" ] && [ "$nwant" = "$(root_sha256 "$stage/$nname.tar.gz")" ] ||
      die "checksum mismatch for $nname.tar.gz: the infra runner was not installed"
    as_root mkdir "$stage/node"
    as_root tar -xzf "$stage/$nname.tar.gz" -C "$stage/node" --strip-components 1 --no-same-owner || die 'could not unpack Node.js'
    as_root find "$stage/node" -type l -exec rm -f {} +
    # shellcheck disable=SC2016
    as_root sh -c '[ -f "$1/bin/node" ] && [ ! -L "$1/bin/node" ] && printf "%s\n" "$2" >"$1/.yoda-node"' sh "$stage/node" "$nname" ||
      die "$nname.tar.gz holds no bin/node: the infra runner was not installed"
    as_root chown -R 0:0 "$stage/node"
    as_root chmod -R go-w "$stage/node"
    as_root chmod 0755 "$stage/node"
    new_node=yes
    check_node="$stage/node/bin/node"
  fi
  rbase=$(printf '%s' "$infra_base" | sed "s/{version}/$version/g")
  case "$rbase" in */) ;; *) rbase="$rbase/" ;; esac
  root_fetch "${rbase}SHA256SUMS" "$stage/SHA256SUMS"
  root_fetch "${rbase}SHA256SUMS.minisig" "$stage/SHA256SUMS.minisig"
  rcomment=$(root_clean "$check_node" -e "$MINISIGN_VERIFY" "$pubkey" "$stage/SHA256SUMS" "$stage/SHA256SUMS.minisig") ||
    die 'signature check FAILED for SHA256SUMS (the infra runner): refusing to install it'
  [ "$rcomment" = "yoda release $version" ] || die "signature check FAILED: SHA256SUMS was not signed for release $version ($rcomment)"
  rwant=$(as_root cat "$stage/SHA256SUMS" | awk -v f="$asset" '$2 == f || $2 == "*" f { print $1 }')
  [ -n "$rwant" ] || die "SHA256SUMS of $version lists no $asset"
  root_fetch "$rbase$asset" "$stage/yoda-runner.mjs"
  [ "$rwant" = "$(root_sha256 "$stage/yoda-runner.mjs")" ] || die "checksum mismatch for $asset (the infra runner): refusing to install it"
  as_root chown 0:0 "$stage/yoda-runner.mjs"
  as_root chmod 0644 "$stage/yoda-runner.mjs"
  # On the disk before it replaces anything: a power cut must not leave an empty program.
  as_root sync || :
  say "the infra runner's $version: signature and checksum checked again as root"
}
# infra_place: puts it in place, by renames within root's folder, and clears what an update that was stopped left.
infra_place() {
  if [ "$new_node" = yes ]; then
    [ ! -d "$infra_dir/node" ] || as_root mv "$infra_dir/node" "$stage/node.old"
    as_root mv "$stage/node" "$infra_dir/node"
    say "Node.js $NODE_VERSION for the infra runner: checked against nodejs.org's SHASUMS256.txt and installed in $infra_dir/node (root's)"
  fi
  as_root mv "$stage/yoda-runner.mjs" "$infra_dir/yoda-runner.mjs"
  as_root rm -rf "$infra_dir/update-journal.json" "$infra_dir/update" "$infra_dir/update-now" "$infra_dir/node-path" "$infra_dir/node.new" \
    "$infra_dir/yoda-runner.mjs.new" "$infra_dir/yoda-runner.mjs.previous" \
    "$infra_dir/node/bin/node.new" "$infra_dir/node/bin/node.previous" "$infra_dir/node/.yoda-node.previous" "$stage"
  stage=''
  as_root sync || :
}
# The infra runner's user: a new one (made later), or an existing system account with no login shell and its home
# under /var/lib. Never root, this user, or a person's account: the sealing key would be theirs (review L1).
check_infra_user() {
  [ "$infra_user" != root ] || die '--infra-user: not root: the infra runner needs its own unprivileged user'
  [ "$infra_user" != "$(id -un)" ] || die "--infra-user: not $infra_user, the user running this: the infra runner needs its own user"
  have getent || die 'getent is needed to look up the infra runner user'
  infra_exists=no
  entry=$(getent passwd "$infra_user" 2>/dev/null) || entry=''
  [ -n "$entry" ] || return 0
  infra_exists=yes
  u_uid=$(printf '%s\n' "$entry" | cut -d: -f3)
  u_home=$(printf '%s\n' "$entry" | cut -d: -f6)
  u_shell=$(printf '%s\n' "$entry" | cut -d: -f7)
  [ "$u_uid" != 0 ] || die "--infra-user: $infra_user has uid 0 (root)"
  uid_min=$(sed -n 's/^[[:space:]]*UID_MIN[[:space:]][[:space:]]*\([0-9][0-9]*\).*/\1/p' /etc/login.defs 2>/dev/null | head -n 1)
  [ -n "$uid_min" ] || uid_min=1000
  [ "$u_uid" -lt "$uid_min" ] 2>/dev/null ||
    die "--infra-user: $infra_user is a person's account (uid $u_uid): name a new user (the installer makes it) or a system account"
  case "$u_shell" in */nologin | */false) ;; *) die "--infra-user: $infra_user has a login shell ($u_shell): the infra runner's user has none" ;; esac
  case "$u_home" in */../* | */.. | */./* | */.) die "--infra-user: the home of $infra_user ($u_home) has . or .. in it" ;; esac
  case "$u_home" in /var/lib/?*) ;; *) die "--infra-user: the home of $infra_user ($u_home) is not under /var/lib: name a new user (the installer makes it)" ;; esac
  plain_path "$u_home" "--infra-user: the home of $infra_user"
  infra_home="$infra_root$u_home"
}
write_unit() {
  # The home is under /var/lib (check_infra_user), so ProtectHome=yes hides every person's home. The paths are plain
  # (plain_path): nothing in them is a systemd specifier or needs quoting.
  text="# Written by install-runner.sh: the Yoda infra runner (server operations over SSH) as its own OS user.
[Unit]
Description=Yoda infra runner (server operations over SSH)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$infra_user
Group=$infra_user
Environment=\"HOME=$infra_home\"
Environment=\"YODA_RUNNER_INFRA=1\"
WorkingDirectory=$infra_home
ExecStart=\"$infra_node\" \"$infra_dir/yoda-runner.mjs\" start
Restart=on-failure
RestartSec=30
RestartPreventExitStatus=1 2
TimeoutStopSec=60
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$infra_home
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
ProcSubset=pid
CapabilityBoundingSet=
AmbientCapabilities=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
RemoveIPC=yes

[Install]
WantedBy=multi-user.target"
  as_root mkdir -p "$(dirname "$infra_unit")"
  root_write "$infra_unit" 0644 "$text"
}
install_infra() {
  infra_platform_ok || die "$NOT_LINUX"
  infra_hooks_ok
  infra_paths
  check_infra_user
  { have ssh && have ssh-keyscan; } || say 'warning: openssh-client (ssh, ssh-keyscan) is missing: install it before server operations run'
  have runuser || die 'runuser (util-linux) is needed to pair the infra runner as its own user'
  ask "create the OS user $infra_user (if missing) and the system service yoda-runner-infra for the infra runner (sudo)?" 'or leave infra-ssh out of --abilities' ||
    die 'the infra runner needs its own OS user: nothing was set up for it'
  infra_before=''
  if infra_installed; then infra_before=$(infra_version) || infra_before=''; fi
  infra_not_older
  infra_source || die 'nothing was changed: run it again without --base-url to keep the address it has'
  # Its Node.js and runner first: a failed check leaves no user behind.
  infra_fetch
  stop_updater
  infra_place
  if [ "$infra_exists" = no ]; then
    as_root useradd --system --user-group --create-home --home-dir "$infra_home" --shell /usr/sbin/nologin "$infra_user" ||
      die "could not create the user $infra_user"
    say "created the OS user $infra_user (home $infra_home, no login shell, no sudo)"
  else
    say "the OS user $infra_user exists (a system account, home $infra_home)"
  fi
  as_root mkdir -p "$infra_home"
  as_root chown "$infra_user:$infra_user" "$infra_home"
  as_root chmod 0700 "$infra_home"
  set -- pair "$pair_url" "$pair_code"
  [ "$infra_role" != infra ] || set -- "$@" --infra
  [ "$want_apply" = no ] || set -- "$@" --apply
  say "pairing the infra runner as $infra_user (its SSH sealing key is made first; the pairing code confirms it)"
  as_infra "$infra_node" "$infra_dir/yoda-runner.mjs" "$@" </dev/null ||
    die 'pairing the infra runner failed (run this again with a new code)'
  write_unit
  write_wrapper
  write_updater
  [ -n "$infra_auto" ] || infra_auto=on
  # 1.116.0: a site that already has SSH runners: the invite made on one of them (never on the command line of the
  # runner: it goes on stdin).
  if [ -z "$peer_invite" ] && { [ "$assume_yes" = no ] || [ "$peer_invite_ask" = yes ]; } && tty_ok; then
    peer_invite=$(ask_text 'Does this site already have SSH runners? Paste an invite made on one of them (sudo yoda-runner-infra ssh invite there), or Enter to skip')
    [ -z "$peer_invite" ] || valid_invite "$peer_invite"
  fi
  if [ -n "$peer_invite" ]; then
    printf '%s\n' "$peer_invite" | as_infra "$infra_node" "$infra_dir/yoda-runner.mjs" ssh join - ||
      say 'the invite was not taken: once the service runs, sudo yoda-runner-infra ssh join - (and paste a new invite)'
  fi
  if [ "$service" = no ]; then
    say "the system service is written ($infra_unit), not started: sudo systemctl enable --now yoda-runner-infra"
    say 'automatic updates start with: sudo yoda-runner-infra auto-update on'
    return 0
  fi
  { as_root systemctl daemon-reload && as_root systemctl enable --now yoda-runner-infra.service; } ||
    die 'the system service did not start: sudo systemctl status yoda-runner-infra'
  say 'the infra runner runs as a system service: sudo systemctl status yoda-runner-infra, sudo journalctl -u yoda-runner-infra'
  set_infra_auto
}
infra_installed() {
  infra_paths
  [ -f "$infra_dir/yoda-runner.mjs" ]
}
# An upgrade also replaces the infra runner's copy and restarts its service. sudo asks for its password on a terminal
# (1.124.0: also with --upgrade); without one, and with no password-free sudo, it is left behind (infra_behind).
upgrade_infra() {
  infra_installed || return 0
  if ! is_root && ! { have sudo && { sudo -n true 2>/dev/null || tty_ok; }; }; then
    infra_behind=yes
    if infra_updater; then how='sudo yoda-runner-infra update'; else how='run this installer once'; fi
    say "the infra runner in $infra_dir was NOT upgraded (it needs sudo). On a terminal, from an admin account that runs no AI agent: $how"
    return 0
  fi
  infra_hooks_ok
  installed_infra_user
  infra_before=$(infra_version) || infra_before=''
  infra_not_older
  say "upgrading the infra runner in $infra_dir (sudo)"
  if ! infra_source; then
    infra_behind=yes
    say 'the infra runner was left as it is. Without --base-url it keeps the address it has: sudo yoda-runner-infra update'
    return 0
  fi
  infra_fetch
  if infra_updater; then [ -n "$infra_auto" ] || infra_auto=keep; fi
  stop_updater
  infra_place
  write_wrapper
  write_updater
  if ! infra_wait; then
    infra_behind=yes
    say 'the infra runner was upgraded, but its service still runs the old version: a server operation is running. It restarts when that is done; if not: sudo yoda-runner-infra restart'
  elif [ -f "$infra_unit" ] && as_root systemctl restart yoda-runner-infra.service; then
    say 'the infra runner (yoda-runner-infra) was upgraded and restarted'
  else
    say 'the infra runner was upgraded; restart it: sudo systemctl restart yoda-runner-infra'
  fi
  # Installed before 1.124.0: automatic updates are new here, so a person decides.
  if [ -z "$infra_auto" ]; then
    if ask_explicit 'may the infra runner install new Yoda releases by itself from now on (signature checked, only when no job runs, the old version back if the new one does not work)?'; then infra_auto=on; else infra_auto=off; fi
  fi
  set_infra_auto
  say "infra runner: ${infra_before:-(unknown)} → $version"
}

# However it ends (also Ctrl+C and a failed download): nothing half-made is left, and the update timer runs if it did.
finish() {
  code=$?
  trap - EXIT
  [ "$timer_restart" = no ] || as_root systemctl start yoda-runner-infra-update.timer || say 'the update timer did not start again: sudo yoda-runner-infra auto-update on'
  rm -rf "$tmp"
  [ -z "$stage" ] || as_root rm -rf "$stage" || :
  exit "$code"
}
main() {
  constants
  tty=${YODA_TTY-/dev/tty}
  os_release=${YODA_OS_RELEASE:-/etc/os-release}
  uname_s=${YODA_UNAME_S:-$(uname -s)}
  uname_m=${YODA_UNAME_M:-$(uname -m)}
  uname_r=${YODA_UNAME_R:-$(uname -r 2>/dev/null || :)}
  infra_root=${YODA_INFRA_ROOT:-}
  node_dist=${YODA_NODE_DIST:-$NODE_DIST}
  latest_url=${YODA_LATEST_URL:-$LATEST_URL}
  lib="$HOME/.local/lib/yoda-runner"
  version=${YODA_VERSION:-}
  version_given=no version_from_env=no
  [ -z "$version" ] || version_from_env=yes
  base_url=${YODA_RELEASE_BASE_URL:-}
  base_given=no base_from_env=no
  [ -z "$base_url" ] || { base_given=yes; base_from_env=yes; }
  config=${YODA_RUNNER_CONFIG:-$HOME/.config/yoda-runner/config.json}
  assume_yes=no setup=yes setup_given=no service=ask check_only=no executor='' pair_url='' pair_code=''
  upgrade=no upgrade_only=no unattended=no no_tools='' abilities='' infra_user=yoda-infra allow_hooks=no peer_invite='' peer_invite_ask=no
  no_infra=no infra_only=no infra_auto='' infra_behind=no remove=no timer_was_on=no timer_restart=no stage=''
  while [ $# -gt 0 ]; do
    case "$1" in
      --pair) [ $# -ge 3 ] || usage 2; pair_url=$2; pair_code=$3; shift 3; continue ;;
      --executor) [ $# -ge 2 ] || usage 2; executor=$2; shift ;;
      --version) [ $# -ge 2 ] || usage 2; version=$2; version_given=yes; version_from_env=no; shift ;;
      --base-url) [ $# -ge 2 ] || usage 2; base_url=$2; base_given=yes; base_from_env=no; shift ;;
      --yes | -y) assume_yes=yes ;;
      --setup) setup=yes; setup_given=yes ;;
      --no-setup) setup=no ;;
      --upgrade) upgrade_only=yes ;;
      --unattended) unattended=yes ;;
      --no-service) service=no ;;
      --no-infra) no_infra=yes ;;
      --infra-only) infra_only=yes ;;
      --infra-auto-update)
        [ $# -ge 2 ] || usage 2
        case "$2" in on | off) infra_auto=$2 ;; *) die '--infra-auto-update: on or off' ;; esac
        shift
        ;;
      --remove-infra) remove=yes ;;
      --no-tool)
        [ $# -ge 2 ] || usage 2
        printf '%s\n' "$2" | grep -Eq '^[a-z][a-z0-9-]{0,39}$' || die "--no-tool: not a tool tag: $2"
        no_tools="$no_tools --no-tool $2"
        shift
        ;;
      --abilities)
        [ $# -ge 2 ] || usage 2
        abilities=$(printf '%s' "$2" | tr -d '[:space:]')
        for a in $(printf '%s' "$abilities" | tr ',' ' '); do
          case "$a" in tasks | infra-ssh | infra-apply) ;; *) die "--abilities: tasks, infra-ssh or infra-apply, not: $a" ;; esac
        done
        shift
        ;;
      --infra-user)
        [ $# -ge 2 ] || usage 2
        printf '%s\n' "$2" | grep -Eq '^[a-z_][a-z0-9_-]{0,31}$' || die "--infra-user: not a user name: $2"
        infra_user=$2
        shift
        ;;
      --peer-invite)
        [ $# -ge 2 ] || usage 2
        # Security review of #234, L1: a file or the terminal, never the invite on the command line.
        case "$2" in
          YODA-PEER-*) die '--peer-invite takes a file holding the invite (or - to be asked), never the invite: it is in your shell history now; make a new invite on the other runner' ;;
          -) peer_invite_ask=yes ;;
          *)
            [ -f "$2" ] && [ -r "$2" ] || die "--peer-invite: no such file: $2"
            peer_invite=$(head -n 1 "$2" | tr -d '[:space:]')
            valid_invite "$peer_invite"
            ;;
        esac
        shift
        ;;
      --check) check_only=yes ;;
      --allow-test-hooks) allow_hooks=yes ;;
      -h | --help) usage 0 ;;
      *) say "unknown option: $1"; usage 2 ;;
    esac
    shift
  done
  case "$executor" in '' | claude | codex | opencode | none) ;; *) die "--executor: claude, codex, opencode or none" ;; esac
  # Only server operations here: no coding agent to install.
  if [ -n "$abilities" ] && ! has_ability tasks && [ -z "$executor" ]; then executor=none; fi
  if [ -z "$executor" ]; then
    if have claude; then executor=claude; elif have codex; then executor=codex; elif have opencode; then executor=opencode; else executor=claude; fi
  fi
  is_root && say 'warning: running as root: the runner, its config and the agent login will belong to root'
  pubkey=${YODA_RELEASE_PUBKEY:-$RELEASE_PUBKEY_EMBEDDED}
  [ -z "${YODA_RELEASE_PUBKEY:-}" ] || say 'warning: YODA_RELEASE_PUBKEY replaces the embedded release key'
  [ -z "$infra_root" ] || say "warning: YODA_INFRA_ROOT ($infra_root) moves the infra runner's files (a test setting)"
  [ "$node_dist" = "$NODE_DIST" ] || say "warning: YODA_NODE_DIST ($node_dist) replaces nodejs.org (a test setting)"
  case "$pubkey" in '' | *REPLACE-WITH*) die 'no release public key embedded' ;; esac
  [ -n "$version" ] || version=$RELEASE_VERSION
  [ -n "$base_url" ] || base_url=$DEFAULT_BASE_URL

  if [ "$upgrade_only" = yes ] && { [ -n "$pair_url" ] || [ "$setup_given" = yes ]; }; then die '--upgrade does not go with --pair or --setup'; fi
  [ "$unattended" = no ] || [ "$upgrade_only" = yes ] || die '--unattended goes with --upgrade'
  { [ "$no_infra" = no ] && [ "$infra_only" = no ]; } || [ "$upgrade_only" = yes ] || die '--no-infra and --infra-only go with --upgrade'
  [ "$no_infra" = no ] || [ "$infra_only" = no ] || die '--no-infra and --infra-only exclude each other'
  if [ "$remove" = yes ]; then
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    remove_infra
    exit 0
  fi
  # A rerun on a configured runner is an upgrade (unless --pair or --setup asks for setup again).
  node_found=''
  find_node
  if [ "$check_only" = no ] && [ -z "$pair_url" ] && [ "$setup_given" = no ] && { configured || infra_installed; }; then upgrade=yes; fi
  [ "$upgrade_only" = no ] || [ "$upgrade" = yes ] || die "--upgrade: no configured runner here ($config has no instance): install with install-runner.sh first"
  previous=''
  [ "$upgrade" = no ] || [ ! -x "$HOME/.local/bin/yoda-runner" ] || previous=$("$HOME/.local/bin/yoda-runner" version 2>/dev/null </dev/null) || previous=''
  if [ "$upgrade" = yes ]; then
    if configured; then say "the runner is configured ($config): upgrading in place (setup again: --setup)"
    else say "the infra runner is installed ($infra_dir): upgrading in place (setup again: --setup)"
    fi
  fi

  # Before anything is installed (re-review of #234, R3): --peer-invite - with no terminal to ask on (stdin may be this
  # script itself, under curl | sh).
  [ "$peer_invite_ask" = no ] || tty_ok || die '--peer-invite -: there is no terminal to ask on: put the invite in a file and pass --peer-invite FILE'
  # Before anything is installed: server operations asked for on a system that cannot have them.
  if has_ability infra-ssh || has_ability infra-apply; then infra_platform_ok || die "$NOT_LINUX"; fi
  tmp=$(mktemp -d)
  trap finish EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  # 1.116.3: the address and the code first, and what the code is for (asked of core with curl), before anything is
  # checked or installed: a machine that only runs server operations gets no coding agent, git or Node.js of this
  # user's, and no task runner. When core cannot say, the runner asks it after it is installed, as before.
  code_read=no planned=no tasks_here=yes asked_address=no
  if [ "$infra_only" = yes ]; then
    infra_installed || die "--infra-only: no infra runner here ($infra_dir)"
    tasks_here=no executor=none
  fi
  # A machine with only the infra runner gets no task runner from an upgrade (1.124.0).
  if [ "$upgrade" = yes ] && ! configured && [ ! -e "$config" ] && [ ! -e "$lib/yoda-runner.mjs" ]; then tasks_here=no executor=none; fi
  if [ "$upgrade" = no ] && [ "$check_only" = no ] && [ "$setup" = yes ]; then
    ask_address
    if [ -n "$pair_url" ] && fetch_code_info; then
      plan_abilities
      planned=yes
      [ "$want_tasks" = yes ] || { tasks_here=no; executor=none; }
      [ "$want_infra" = no ] || infra_platform_ok || die "$NOT_LINUX"
    fi
  fi
  ensure_deps
  if [ "$check_only" = yes ]; then
    say "everything the runner needs is here (node $node)"
    exit 0
  fi
  [ -n "$version" ] || version=$(latest_version)
  printf '%s\n' "$version" | grep -Eq "$VERSION_RE" || die "not a release version: $version"
  asset="yoda-runner-$version.mjs"
  if [ "$tasks_here" = yes ]; then install_release
  elif [ "$upgrade" = no ]; then say "no task runner on this machine (the code is for server operations only): the infra runner brings its own Node.js"
  fi
  if [ "$upgrade" = yes ]; then
    finish_upgrade
    # `yoda-runner upgrade` of a runner before 1.124.0 passes this on: a runner left behind is not a success.
    [ "$infra_behind" = no ] || [ "$upgrade_only" = no ] || exit 3
    exit 0
  fi

  [ "$planned" = yes ] || want_tasks=yes want_infra=no
  if [ "$setup" = yes ] && [ "$planned" = no ]; then
    ask_address
    plan_abilities
    [ "$want_infra" = no ] || infra_platform_ok || die "$NOT_LINUX"
  fi
  if [ "$setup" = yes ] && [ "$want_tasks" = yes ]; then
    if [ -n "$pair_url" ]; then
      set -- pair "$pair_url" "$pair_code"
    else
      set -- setup
    fi
    [ "$assume_yes" = no ] || set -- "$@" --yes
    # shellcheck disable=SC2086
    if [ -n "$no_tools" ] && tools_known; then set -- "$@" $no_tools; fi
    if tty_ok; then "$wrapper" "$@" <"$tty" || die "yoda-runner $1 failed: run it again ($cmd $*)"
    elif [ -n "$pair_url" ]; then "$wrapper" "$@" </dev/null || die "yoda-runner pair failed"
    else say "no terminal: run $cmd setup to connect it to Yoda"; setup=no
    fi
  fi
  { [ -z "$peer_invite" ] && [ "$peer_invite_ask" = no ]; } || [ "$want_infra" = yes ] || die '--peer-invite is for the infra runner (infra-ssh)'
  [ "$want_infra" = no ] || install_infra
  if [ "$setup" = yes ] && [ "$want_tasks" = yes ] && [ "$service" = ask ]; then
    case "$uname_s" in
      Darwin | Linux)
        if { tty_ok || [ "$assume_yes" = yes ]; } && ask 'install the background service (works tasks after login and restarts; yoda-runner service install)?' "$cmd service install later"; then
          "$wrapper" service install || say "the service did not install: $cmd start runs it in this terminal"
        fi
        ;;
    esac
  fi
  if [ "$want_tasks" = yes ]; then
    say "done. Check everything with: $cmd doctor"
    cli=$(agent_cli)
    [ -z "$cli" ] || say "sign the agent in once if you have not: $cli (or set its API key for the service)"
  else
    say 'done.'
  fi
}

main "$@"
