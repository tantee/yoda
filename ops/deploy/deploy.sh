#!/bin/sh
# Deploys one release on the deploy host, from the directory holding docker-compose.yml, docker-compose.prod.yml
# and the host's .env. The GitLab `deploy` job copies this file there and runs it (YODA_DEPLOY_FILES_AS_IS=1);
# install.sh runs it for the first install and for an upgrade (YODA_UPGRADING=1); by hand, to deploy again:
# cd <deploy path> && YODA_VERSION=<tag> sh ops/deploy/deploy.sh. A YODA_VERSION other than the release of the
# unpacked bundle (bundle.env) is an upgrade: it hands over to the bundle's ops/install/install.sh --upgrade, which
# fetches that release's signed bundle first (the documented upgrade is install.sh's one-liner; operations.md, 5).
#
# 0. create an empty .env (0600) when there is none: nothing in it is required (the `init` service generates the
#    bootstrap values, the setup wizard sets the rest); an existing .env is never changed;
# 1. pull the release's images (nothing is built on the host), then pin the release in release.env
#    (YODA_VERSION=<tag>, plus YODA_IMAGE_PREFIX when given or already pinned there; with no prefix in the
#    environment, release.env or .env it uses the public release images, ghcr.io/tantee/yoda, never Docker Hub;
#    plus the image digests, YODA_<NAME>_DIGEST, when the bundle.env next to it is the same release's: the signed
#    bundle's pins, whatever the prefix; YODA_IGNORE_BUNDLE_DIGESTS=1 runs the tags instead), so every later
#    `docker compose --env-file .env --env-file release.env ...` on the host (backups, restores, restarts) runs
#    the same images; exit 3 when the images cannot be pulled (registry login?);
# 2. fill the bootstrap volume (one-shot `init`: generated Postgres password, RustFS keys and master key, or the
#    .env values when set; it refuses an existing database whose password is unknown), then run the database
#    migrations once, in the one-shot `migrate` container; a failure stops here, before any running container is
#    replaced;
# 3. start or replace the services;
# 4. wait up to READY_TIMEOUT seconds (120) for the portal's /api/ready (portal -> core: database, storage,
#    job queue); exit 1 otherwise;
# 5. when core's /public-config says setup is still required, print where the setup wizard is and how to get
#    the setup token.
# The built-in HTTPS proxy (docs/operations.md, section 4b) is on by default since 1.4.0: off with
# YODA_PROXY_ENABLED=false in .env (an organisation's own reverse proxy; that always wins). An install deployed
# before without it (release.env said so) turns it on when this host's ports 80 and 443 are free and nothing
# publishes the portal or core beyond it, and says so; else it stays off and says why (an upgrade never takes the
# ports from a reverse proxy already on them), and asks again at the next deploy. COMPOSE_PROFILES=proxy in .env
# (install.sh --with-proxy before 1.4.0) means on. It pins the profiles in effect (COMPOSE_PROFILES, with `proxy` added or removed) and
# YODA_PROXY_ENABLED (`true` or empty: compose gives core and the portal YODA_TRUSTED_PROXY_HOPS=2 only for `true`,
# unless .env sets the hops) in release.env, which every later compose command reads after .env; any other value
# of YODA_PROXY_ENABLED stops it (exit 2). With the proxy it also, before pulling: refuses a portal or core
# published on another address than loopback (anyone reaching the portal directly could then choose their own
# client address); refuses ports 80 and 443 (or YODA_PROXY_HTTP_PORT / _HTTPS_PORT) taken by something else on
# this host, unless the proxy already holds them; pins the server's address (YODA_PROXY_ADDRESS from .env, else the
# default route's), its host names (YODA_HOST_NAMES) and the internal CA's name (YODA_PROXY_CA_LABEL); and checks
# the proxy settings an install from before 1.4.0 has in .env (YODA_PROXY_DOMAIN, YODA_PROXY_CERT_MODE, ACME's
# email and ports, proxy/certs; exit 2), which core imports into Network/HTTPS. Then it checks the Caddyfile and
# the site file core last wrote with `caddy validate` before release.env or any running container is replaced
# (exit 2); after the start reloads the proxy's configuration (`caddy reload --force` of /etc/caddy/yoda/Caddyfile,
# the mounted ops/proxy directory, so the unpacked bundle's new Caddyfile or a changed proxy/sites file applies even
# when compose kept the container); and copies the public root certificate of Caddy's internal CA to proxy/root.crt
# (never a private key). While setup is not finished it prints https://<server address>/setup.
# The built-in Keycloak (docs/operations.md, section 4c; install.sh --with-keycloak) is on with
# YODA_KEYCLOAK_ENABLED=true in .env (or `keycloak` in COMPOSE_PROFILES): it pins the `keycloak` profile and
# YODA_KEYCLOAK_ENABLED=true in release.env, so init, migrate, core, the proxy and the backups follow,
# and refuses it without the built-in proxy (it is served at https://<public name>/auth) or with an external
# DATABASE_URL (its database lives in the bundled Postgres). After the start it waits for Keycloak to be ready and
# prints where its admin console is and how to read the generated admin password (never the password itself).
# It also pins YODA_KEYCLOAK_THEME_REV, a checksum of the Yoda themes (infra/keycloak/themes): a release whose themes
# changed gives Keycloak a new value, so compose recreates the container (production Keycloak keeps themes and
# templates in memory until it restarts) and the pages link their CSS with the new value (browsers keep the old
# files for 30 days otherwise).
# It never removes or recreates a volume (the bootstrap volume holds the master key).
set -eu

: "${YODA_VERSION:?YODA_VERSION (the release tag) is required}"
case "$YODA_VERSION" in
  '' | -* | *[!A-Za-z0-9._-]*)
    echo "deploy: invalid YODA_VERSION" >&2
    exit 2
    ;;
esac
# The files here are the release a signed bundle unpacked (bundle.env names it). Another release needs its own
# compose files, Caddyfile and deploy.sh, not only its images: the bundle's install.sh fetches and checks that
# release's signed bundle, backs up these files and unpacks it over them (.env and the volumes kept), then runs
# the new deploy.sh (with YODA_UPGRADING=1, so it does not come back here). YODA_DEPLOY_FILES_AS_IS=1 deploys the
# release with the files as they are (the GitLab deploy job, which copies the tag's files itself).
if [ -f bundle.env ] && [ -z "${YODA_UPGRADING:-}" ] && [ "${YODA_DEPLOY_FILES_AS_IS:-}" != 1 ]; then
  files_version=$(sed -n 's/^YODA_VERSION=\([A-Za-z0-9._-]*\)$/\1/p' bundle.env | tail -n 1)
  if [ -n "$files_version" ] && [ "$files_version" != "$YODA_VERSION" ]; then
    [ -f ops/install/install.sh ] || {
      echo "deploy: the files here are release $files_version's (bundle.env), not $YODA_VERSION's, and ops/install/install.sh is missing: upgrade with curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh -s -- --dir $(pwd) --version $YODA_VERSION (or YODA_DEPLOY_FILES_AS_IS=1 to deploy these files)" >&2
      exit 2
    }
    echo "deploy: the files here are release $files_version's: fetching the signed bundle of $YODA_VERSION first (ops/install/install.sh --upgrade; docs/operations.md, section 5)"
    exec sh ops/install/install.sh --upgrade --dir "$(pwd)" --version "$YODA_VERSION"
  fi
fi
# Optional: the registry path of the images; pinned in release.env with the version.
prefix="${YODA_IMAGE_PREFIX:-}"
case "$prefix" in
  -* | *[!A-Za-z0-9._:/-]*)
    echo "deploy: invalid YODA_IMAGE_PREFIX" >&2
    exit 2
    ;;
esac
if [ -z "$prefix" ] && [ -f release.env ]; then
  prefix=$(sed -n 's/^YODA_IMAGE_PREFIX=\([A-Za-z0-9._:/-]*\)$/\1/p' release.env | tail -n 1)
fi
# The prod compose has no default prefix: without one it would pull `yoda/...` from Docker Hub. An install from
# before install.sh keeps its prefix in .env (release.env, when it holds one, wins over .env).
# As compose reads .env: the last line wins, surrounding quotes go, and an unquoted value ends at ' #'.
env_value() {
  [ -f .env ] || return 0
  sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" .env | tail -n 1 | sed \
    -e 's/^"\([^"]*\)".*$/\1/' -e "s/^'\\([^']*\\)'.*\$/\\1/" -e 's/[[:space:]]#.*$//' -e 's/[[:space:]]*$//'
}
legacy=$(env_value YODA_IMAGE_PREFIX)
case "$legacy" in
  '' | -* | *[!A-Za-z0-9._:/-]*) legacy='' ;;
esac
# The public release images (docs/releasing.md); a mirror passes or pins its own prefix.
DEFAULT_IMAGE_PREFIX='ghcr.io/tantee/yoda'
if [ -z "$prefix" ] && [ -z "$legacy" ]; then
  prefix=$DEFAULT_IMAGE_PREFIX
  echo "deploy: YODA_IMAGE_PREFIX is not set: using the public release images, $prefix (pinned in release.env)"
fi

# The signed bundle's image digests (bundle.env, unpacked with the compose files), for its own release only.
# Digests name content, not a registry: a mirror that copied the images serves the same ones, and a registry that
# rebuilt them fails the pull (closed) unless YODA_IGNORE_BUNDLE_DIGESTS=1 says to run its tags. A deploy of
# another version runs the tags: the variables are then pinned empty (compose before v2.25 warns about unset ones).
pins='YODA_CORE_DIGEST=
YODA_PORTAL_DIGEST=
YODA_RUNNER_DIGEST=
YODA_BACKUP_DIGEST=
'
if [ -f bundle.env ]; then
  bversion=$(sed -n 's/^YODA_VERSION=\([A-Za-z0-9._-]*\)$/\1/p' bundle.env | tail -n 1)
  if [ "$bversion" = "$YODA_VERSION" ] && grep -q '^YODA_[A-Z]*_DIGEST=' bundle.env; then
    if [ "${YODA_IGNORE_BUNDLE_DIGESTS:-}" = 1 ]; then
      echo "deploy: warning: YODA_IGNORE_BUNDLE_DIGESTS=1: running the $YODA_VERSION tags, not the digests the signed bundle pins" >&2
    else
      pins=''
      for name in CORE PORTAL RUNNER BACKUP; do
        d=$(sed -n "s/^YODA_${name}_DIGEST=//p" bundle.env | tail -n 1)
        printf '%s\n' "$d" | grep -Eqx 'sha256:[0-9a-f]{64}' || {
          echo "deploy: bundle.env has no valid YODA_${name}_DIGEST" >&2
          exit 2
        }
        pins="${pins}YODA_${name}_DIGEST=$d
"
      done
      echo "deploy: images pinned by digest (bundle.env of $YODA_VERSION)"
    fi
  fi
fi
READY_TIMEOUT="${READY_TIMEOUT:-120}"

if [ ! -e .env ]; then
  (umask 077 && : > .env)
  echo "deploy: created an empty .env (nothing in it is required; see docs/operations.md, section 3)"
fi
# The prod compose mounts ./extension into core (the signed extension package, when the bundle has one): made here,
# by this user, so Docker never creates it as root and a later bundle can still unpack into it.
mkdir -p extension

# The release under way; it replaces release.env only once its images are on the host.
release=release.env.next
printf 'YODA_VERSION=%s\n' "$YODA_VERSION" > "$release"
[ -z "$prefix" ] || printf 'YODA_IMAGE_PREFIX=%s\n' "$prefix" >> "$release"
printf '%s' "$pins" >> "$release"

dc() {
  docker compose --env-file .env --env-file "$release" -f docker-compose.yml -f docker-compose.prod.yml "$@"
}

# A setting as compose sees it: the environment wins over .env (set but empty included).
setting() {
  if eval "[ -n \"\${$1+x}\" ]"; then
    eval "printf '%s\n' \"\${$1}\""
  else
    env_value "$1"
  fi
}
# Whether a PEM certificate names a host as a browser checks it: its subject alternative names only (DNS, with a
# wildcard for one label, or IP), never the subject's CN; LibreSSL has no `openssl x509 -checkhost`.
cert_names_host() {
  h=$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')
  w=$h
  case "$h" in *.*) w="*.${h#*.}" ;; esac
  openssl x509 -in "$1" -noout -text 2>/dev/null | grep -Eo '(DNS|IP Address):[^, ]+' |
    sed -e 's/^DNS://' -e 's/^IP Address://' | tr '[:upper:]' '[:lower:]' | grep -Fxq -e "$h" -e "$w"
}
refuse() {
  echo "deploy: $1" >&2
  rm -f "$release"
  exit 2
}

# The compose command as written in messages: `dc` is an alias only in docs/operations.md, never in the user's shell.
compose_cmd='docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml'
docker_note="(docker says permission denied? Prefix sudo, or log out and back in first: the docker group install.sh adds you to applies to new logins only)"

# x86-64-v2 on this CPU: the built-in Keycloak's image (Red Hat UBI 9, whose glibc is built for x86-64-v2) stops at
# once on an older CPU model ("Fatal glibc error: CPU does not support x86-64-v2", exit 127, a restart loop). Virtual
# machines often show one (Proxmox/KVM's kvm64 or qemu64, an old VMware EVC mode). The other images (Alpine, Debian,
# Caddy) run on any x86-64. Sets cpu_missing to the absent flags; true when some are absent. Unknown (another
# architecture, no /proc/cpuinfo, no flags line): false. YODA_CPUINFO and YODA_CPU_ARCH replace /proc/cpuinfo and `uname -m` (tests).
cpu_lacks_v2() {
  cpu_missing=''
  case "${YODA_CPU_ARCH:-$(uname -m 2> /dev/null)}" in x86_64 | amd64) ;; *) return 1 ;; esac
  cpuinfo=${YODA_CPUINFO:-/proc/cpuinfo}
  [ -r "$cpuinfo" ] || return 1
  cpu_flags=$(sed -n 's/^flags[[:space:]]*:[[:space:]]*//p' "$cpuinfo" | head -n 1)
  [ -n "$cpu_flags" ] || return 1
  for flag in cx16 lahf_lm popcnt sse4_1 sse4_2 ssse3; do
    case " $cpu_flags " in *" $flag "*) ;; *) cpu_missing="${cpu_missing:+$cpu_missing }$flag" ;; esac
  done
  [ -n "$cpu_missing" ]
}

# The built-in HTTPS proxy (docs/operations.md, section 4b): on by default since 1.4.0. Off when .env (or the
# environment) says YODA_PROXY_ENABLED=false (the organisation's own reverse proxy; that always wins). An install
# deployed before without it (release.env pinned it off) turns it on when ports 80 and 443 are free on this host and
# no PORTAL_BIND / CORE_BIND publishes beyond it; else it stays off, saying why (an upgrade never takes the ports
# from a reverse proxy). COMPOSE_PROFILES=proxy in .env (`install.sh --with-proxy` before 1.4.0) still means on.
profiles=$(setting COMPOSE_PROFILES | tr -d '[:space:]')
legacy_profile=no
case ",$profiles," in
  *,proxy,*) legacy_profile=yes ;;
esac
# The built-in Keycloak is on with YODA_KEYCLOAK_ENABLED=true in .env (install.sh --with-keycloak) or its profile.
keycloak=no
kc_want=$(setting YODA_KEYCLOAK_ENABLED)
case "$kc_want" in
  true) keycloak=yes ;;
  '' | false) ;;
  *) refuse "YODA_KEYCLOAK_ENABLED must be true or false (or not set: off), not: $kc_want" ;;
esac
case ",$profiles," in
  *,keycloak,*)
    [ "$kc_want" != false ] || refuse 'YODA_KEYCLOAK_ENABLED=false, but COMPOSE_PROFILES in .env names the built-in Keycloak (keycloak): remove one of the two'
    keycloak=yes
    ;;
esac
want=$(setting YODA_PROXY_ENABLED)
previous=''
existing=no
if [ -f release.env ] && grep -q '^YODA_VERSION=' release.env; then
  existing=yes
  previous=$(sed -n 's/^YODA_PROXY_ENABLED=//p' release.env | tail -n 1)
fi
# Whether a TCP port is taken on this host (a listening socket in /proc/net; elsewhere: not known, so free).
proc_net=${YODA_PROC_NET:-/proc/net}
port_busy() {
  hex=$(printf ':%04X' "$1")
  for f in "$proc_net/tcp" "$proc_net/tcp6"; do
    [ -r "$f" ] || continue
    PORT_HEX=$hex awk 'NR > 1 && $4 == "0A" && substr($2, length($2) - 4) == ENVIRON["PORT_HEX"] { found = 1 } END { exit found ? 0 : 1 }' "$f" && return 0
  done
  return 1
}
# The proxy's ports as configured (checked as numbers below, once it is on).
http_port=$(setting YODA_PROXY_HTTP_PORT)
http_port=${http_port:-80}
https_port=$(setting YODA_PROXY_HTTPS_PORT)
https_port=${https_port:-443}
loopback_binds() {
  for name in PORTAL_BIND CORE_BIND; do
    case "$(setting "$name")" in
      '' | 127.* | localhost | ::1 | '[::1]') ;;
      *) return 1 ;;
    esac
  done
}
kept_off=''
auto_on=no
case "$want" in
  true) proxy=yes ;;
  false)
    [ "$legacy_profile" = no ] ||
      refuse 'YODA_PROXY_ENABLED=false, but COMPOSE_PROFILES in .env names the built-in HTTPS proxy (proxy): remove one of the two (docs/operations.md, section 4b)'
    proxy=no
    ;;
  '')
    if [ "$legacy_profile" = yes ] || [ "$existing" = no ] || [ "$previous" = true ]; then
      proxy=yes
    else
      # An install deployed without it (an upgrade from before 1.4.0, or ports taken at the last deploy): on when
      # this host's ports are free and nothing publishes the portal or core beyond it; else it stays off, saying
      # why. Asked again on every deploy until it is on or .env says false.
      busy=''
      # Held by this install's own proxy container (turned off, not removed): not taken by anything else.
      if [ -z "$(dc ps -q --status running proxy 2> /dev/null)" ]; then
        for port in "$http_port" "$https_port"; do
          ! port_busy "$port" || busy="${busy:+$busy and }$port"
        done
      fi
      if [ -n "$busy" ]; then
        proxy=no
        kept_off="port $busy is already in use on this host (your own web server or reverse proxy?)"
      elif ! loopback_binds; then
        proxy=no
        kept_off="PORTAL_BIND or CORE_BIND in .env publishes the portal or core beyond this host (a reverse proxy on another machine)"
      else
        proxy=yes
        auto_on=yes
      fi
    fi
    ;;
  *) refuse "YODA_PROXY_ENABLED must be true or false (or not set: on), not: $want" ;;
esac
# The release's compose files must have the service (every release since 1.1.0).
# A compose error is not "no proxy service": stop with compose's own message.
services=$(COMPOSE_PROFILES=proxy dc config --services 2>&1) || {
  printf '%s\n' "$services" | tail -n 5 >&2
  refuse "docker compose cannot read the compose files and .env (the lines above); nothing was changed"
}
if [ "$proxy" = yes ] && ! printf '%s\n' "$services" | grep -qx proxy; then
  refuse "the built-in HTTPS proxy is on, but the compose files of $YODA_VERSION have no proxy service: it came with release 1.1.0. Deploy 1.1.0 or later (unpack its bundle first), or set YODA_PROXY_ENABLED=false in .env (docs/operations.md, section 4b)"
fi
if [ "$keycloak" = yes ]; then
  [ "$proxy" = yes ] ||
    refuse "the built-in Keycloak (YODA_KEYCLOAK_ENABLED=true) is served by the built-in HTTPS proxy at https://<public name>/auth, which is off on this install${kept_off:+ ($kept_off)}: turn the proxy on (docs/operations.md, section 4b), or sign in with your organisation's Keycloak instead (remove YODA_KEYCLOAK_ENABLED from .env)"
  [ -z "$(setting DATABASE_URL)" ] ||
    refuse 'the built-in Keycloak keeps its database in the bundled Postgres, but DATABASE_URL in .env points Yoda at another database server: remove YODA_KEYCLOAK_ENABLED, or DATABASE_URL (docs/operations.md, section 4c)'
  ! cpu_lacks_v2 ||
    refuse "the built-in Keycloak needs an x86-64-v2 CPU, and this server's CPU model lacks $cpu_missing (/proc/cpuinfo): Keycloak's image would stop at once (\"Fatal glibc error: CPU does not support x86-64-v2\") and restart forever. A virtual machine usually shows an old generic CPU model: in Proxmox/KVM set the VM's CPU type to 'host' or 'x86-64-v2-AES' (libvirt: host-passthrough), in VMware raise the EVC mode, then restart the VM and deploy again. Or sign in with your organisation's Keycloak instead: remove YODA_KEYCLOAK_ENABLED from .env (docs/operations.md, section 4c). Nothing was changed"
fi
# The profiles in effect, pinned (release.env is read after .env): those of .env, with `proxy` and `keycloak` added
# or removed.
pinned=$(printf '%s' "$profiles" | tr ',' '\n' | sed -e '/^proxy$/d' -e '/^keycloak$/d' -e '/^$/d' | tr '\n' ',' | sed 's/,$//')
[ "$proxy" = no ] || pinned=${pinned:+$pinned,}proxy
[ "$keycloak" = no ] || pinned=${pinned:+$pinned,}keycloak
COMPOSE_PROFILES=$pinned
export COMPOSE_PROFILES
printf 'COMPOSE_PROFILES=%s\n' "$pinned" >> "$release"
# Pinned every time: compose gives core and the portal YODA_TRUSTED_PROXY_HOPS=2 for `true` only.
enabled=''
[ "$proxy" = no ] || enabled=true
printf 'YODA_PROXY_ENABLED=%s\n' "$enabled" >> "$release"
# Only when on (anything but `true` is off everywhere): a profile in .env without the variable still turns it on.
[ "$keycloak" = no ] || printf 'YODA_KEYCLOAK_ENABLED=true\n' >> "$release"
if [ "$keycloak" = yes ] && [ -d infra/keycloak/themes ]; then
  # Names and contents, in a stable order (cksum: POSIX, on every host).
  theme_rev=$(cd infra/keycloak/themes && find . -type f ! -name '.*' | LC_ALL=C sort | while IFS= read -r f; do printf '%s\n' "$f"; cat "$f"; done | cksum | awk '{ print $1 }')
  printf 'YODA_KEYCLOAK_THEME_REV=%s\n' "$theme_rev" >> "$release"
fi
if [ -n "$kept_off" ]; then
  echo "deploy: the built-in HTTPS proxy (the default since 1.4.0) stays off on this install: $kept_off. To use it: free ports $http_port and $https_port (or move the proxy: YODA_PROXY_HTTP_PORT / YODA_PROXY_HTTPS_PORT) and remove PORTAL_BIND / CORE_BIND, then deploy again; it turns on by itself. To keep your own reverse proxy and silence this note: YODA_PROXY_ENABLED=false in .env (docs/operations.md, section 4b)"
fi

# This server's address for the proxy's certificate: YODA_PROXY_ADDRESS in .env, else the address of the default
# route, else the first non-loopback one, else 127.0.0.1.
detect_address() {
  # No packet is sent: `ip route get` only names the route (no ip command: nothing).
  a=$(ip -4 route get 1.1.1.1 2> /dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1) || a=''
  [ -n "$a" ] || a=$(hostname -I 2> /dev/null | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | sed '/^127\./d' | head -n 1) || :
  printf '%s\n' "${a:-127.0.0.1}"
}
NAME_RE='([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?'

if [ "$proxy" = yes ]; then
  # With it, core and the portal believe one more X-Forwarded-For entry: the portal must be reachable only through
  # the proxy (and core only from this host), or a client could choose its own address and host.
  for name in PORTAL_BIND CORE_BIND; do
    bind=$(setting "$name")
    case "$bind" in
      '' | 127.* | localhost | ::1 | '[::1]') ;;
      *) refuse "$name=$bind publishes it beyond this host while the built-in HTTPS proxy is on: remove it from .env (the proxy reaches the portal inside compose; docs/operations.md, section 4b)" ;;
    esac
  done
  hops=$(setting YODA_TRUSTED_PROXY_HOPS)
  [ -z "$hops" ] || [ "$hops" = 2 ] ||
    echo "deploy: warning: YODA_TRUSTED_PROXY_HOPS=$hops while the built-in HTTPS proxy is on (it needs 2, which it sets when the line is not there): remove it from .env unless another proxy stands in front of this one (docs/operations.md, section 4b)" >&2
  for name in YODA_PROXY_HTTP_PORT YODA_PROXY_HTTPS_PORT; do
    port=$(setting "$name")
    case "$port" in
      '') ;;
      *[!0-9]* | 0*) refuse "$name is not a port number: $port" ;;
      *) [ "$port" -le 65535 ] || refuse "$name is not a port number: $port" ;;
    esac
  done
  # The ports, unless the proxy already holds them: another web server or reverse proxy on them would make the
  # proxy fail to start, after the other containers were replaced.
  if [ -z "$(dc ps -q --status running proxy 2> /dev/null)" ]; then
    for port in "$http_port" "$https_port"; do
      ! port_busy "$port" ||
        refuse "port $port is already in use on this host (another web server or reverse proxy?), and the built-in HTTPS proxy needs it: free it, or keep your own reverse proxy with YODA_PROXY_ENABLED=false in .env (or move the proxy: YODA_PROXY_HTTP_PORT / YODA_PROXY_HTTPS_PORT; docs/operations.md, section 4b)"
    done
  fi
  # The server's address (the certificate a browser gets for an address) and host names, pinned in release.env.
  paddress=$(setting YODA_PROXY_ADDRESS | tr '[:upper:]' '[:lower:]')
  [ -n "$paddress" ] || paddress=$(detect_address)
  printf '%s\n' "$paddress" | grep -Eqx '[0-9]{1,3}(\.[0-9]{1,3}){3}|'"$NAME_RE" ||
    refuse "YODA_PROXY_ADDRESS must be this server's IPv4 address or host name: $paddress"
  hnames=$(setting YODA_HOST_NAMES | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')
  if [ -z "$hnames" ]; then
    hnames=$( { hostname 2> /dev/null; hostname -f 2> /dev/null; } | tr '[:upper:]' '[:lower:]' | grep -Ex "$NAME_RE" | sed -e '/^localhost$/d' -e '/^localhost\.localdomain$/d' | awk '!seen[$0]++' | tr '\n' ',' | sed 's/,$//') || :
  fi
  label=$(setting YODA_PROXY_CA_LABEL)
  [ -n "$label" ] || label=$(setting YODA_PROXY_DOMAIN)
  [ -n "$label" ] || label=${hnames%%,*}
  [ -n "$label" ] || label=$paddress
  printf '%s\n' "$label" | grep -Eqx '[A-Za-z0-9._ -]{1,64}' || label=$paddress
  {
    printf 'YODA_PROXY_ADDRESS=%s\n' "$paddress"
    printf 'YODA_HOST_NAMES=%s\n' "$hnames"
    printf 'YODA_PROXY_CA_LABEL=%s\n' "$label"
  } >> "$release"
  # Values set in .env (an install made with `install.sh --with-proxy` before 1.4.0) are imported into the app's
  # settings by core and stay locked there while the line is in .env; checked here as core and the proxy take them.
  pdomain=$(setting YODA_PROXY_DOMAIN)
  [ -z "$pdomain" ] || printf '%s\n' "$pdomain" | grep -Eqx "$NAME_RE" ||
    refuse "YODA_PROXY_DOMAIN must be one host name such as portal.example.org (no scheme, port, path or wildcard): $pdomain"
  pmode=$(setting YODA_PROXY_CERT_MODE)
  case "$pmode" in
    '' | internal | files | acme) ;;
    *) refuse "YODA_PROXY_CERT_MODE must be internal, files or acme: $pmode" ;;
  esac
  if [ "$pmode" = acme ]; then
    [ "$http_port:$https_port" = 80:443 ] ||
      refuse 'YODA_PROXY_CERT_MODE=acme needs the proxy on ports 80 and 443 (Let'"'"'s Encrypt checks the name there): remove YODA_PROXY_HTTP_PORT and YODA_PROXY_HTTPS_PORT from .env, or use internal or files'
    pemail=$(setting YODA_PROXY_ACME_EMAIL)
    [ -n "$pemail" ] || refuse 'YODA_PROXY_CERT_MODE=acme needs YODA_PROXY_ACME_EMAIL in .env (the address Let'"'"'s Encrypt writes to)'
    printf '%s\n' "$pemail" | grep -Eqx '[^[:space:]{}"@]+@[^[:space:]{}"@]+\.[^[:space:]{}"@]+' ||
      refuse "YODA_PROXY_ACME_EMAIL is not an email address (no spaces, quotes or braces): $pemail"
  fi
  pca=$(setting YODA_PROXY_ACME_CA)
  [ -z "$pca" ] || printf '%s\n' "$pca" | grep -Eqx 'https://[^[:space:]{}]+' ||
    refuse "YODA_PROXY_ACME_CA must be an https:// ACME directory URL (no spaces or braces), or not set for Let's Encrypt: $pca"
  mkdir -p proxy/certs proxy/sites
  # files mode from .env: the organisation's certificate on this host, proxy/certs (a certificate uploaded in the
  # app since 1.4.0 replaces it). The proxy cannot start with a missing or mismatched pair.
  if [ "$pmode" = files ] && { [ -f proxy/certs/cert.pem ] || [ -f proxy/certs/key.pem ]; }; then
    { [ -f proxy/certs/cert.pem ] && [ -f proxy/certs/key.pem ]; } ||
      refuse 'YODA_PROXY_CERT_MODE=files: proxy/certs needs both cert.pem and key.pem (or upload the certificate in Admin > System settings > Network/HTTPS and remove YODA_PROXY_CERT_MODE from .env)'
    if openssl version > /dev/null 2>&1; then
      c=$(openssl x509 -in proxy/certs/cert.pem -noout -pubkey 2> /dev/null | openssl sha256 2> /dev/null) || c=''
      k=$(openssl pkey -in proxy/certs/key.pem -pubout 2> /dev/null | openssl sha256 2> /dev/null) || k=''
      { [ -n "$c" ] && [ "$c" = "$k" ]; } || refuse 'proxy/certs/key.pem is not the key of proxy/certs/cert.pem (or one of them is not PEM): the proxy would not start'
      if ! openssl x509 -in proxy/certs/cert.pem -noout -checkend 0 > /dev/null 2>&1; then
        echo "deploy: warning: proxy/certs/cert.pem has expired: browsers refuse the public name until you put the renewed certificate in place (docs/operations.md, section 4b)" >&2
      elif ! openssl x509 -in proxy/certs/cert.pem -noout -checkend 2592000 > /dev/null 2>&1; then
        echo "deploy: warning: proxy/certs/cert.pem expires within 30 days ($(openssl x509 -in proxy/certs/cert.pem -noout -enddate 2> /dev/null | sed 's/^notAfter=//')): put the renewed certificate in place before then" >&2
      fi
      [ -z "$pdomain" ] || cert_names_host proxy/certs/cert.pem "$pdomain" ||
        echo "deploy: warning: proxy/certs/cert.pem does not name $pdomain in its subject alternative names: browsers will refuse it for that name" >&2
    fi
  fi
  for name in YODA_PROXY_DOMAIN YODA_PROXY_CERT_MODE YODA_PROXY_ACME_EMAIL; do
    [ -z "$(env_value "$name")" ] ||
      echo "deploy: note: $name is set in .env: it is imported into Network/HTTPS (System settings) and locked there; remove the line to manage it in the app"
  done
fi

echo "deploy: $YODA_VERSION"
pull_failed() {
  echo "deploy: $1 (registry login on this host? the release $YODA_VERSION published? for ghcr.io packages that are not public: docker login ghcr.io with a GitHub token that may read packages; a mirror that rebuilt the images has other digests than the signed bundle: YODA_IGNORE_BUNDLE_DIGESTS=1 runs its tags)" >&2
  exit 3
}
dc pull --quiet || pull_failed "pulling the images of $YODA_VERSION failed"
# `pull` only warns when an image that could be built is missing; never fall back to building on the host.
for image in $(dc config --images); do
  docker image inspect "$image" >/dev/null 2>&1 || pull_failed "image $image is missing"
done
# The proxy's settings, before release.env or any running container is replaced: a wrong domain, mode or
# certificate fails here (with the new release's files and images).
if [ "$proxy" = yes ]; then
  out=$(dc run --rm --no-deps -T proxy caddy validate --config /etc/caddy/yoda/Caddyfile --adapter caddyfile 2>&1) || {
    printf '%s\n' "$out" | tail -n 3 >&2
    rm -f "$release"
    echo "deploy: the built-in HTTPS proxy's configuration is invalid: check YODA_PROXY_ADDRESS, YODA_PROXY_CERT_MODE and proxy/certs (an install from before 1.4.0) in .env and $(pwd)/proxy, and the *.caddy files in proxy/sites (docs/operations.md, section 4b); release.env and the running containers are unchanged" >&2
    exit 2
  }
  echo "deploy: built-in HTTPS proxy settings checked (caddy validate)"
fi
mv "$release" release.env
release=release.env

dc run --rm init
dc run --rm migrate
dc up -d --no-build --remove-orphans

# The services that are restarting or stopped (a crash at start, a restart loop): the last 30 lines of each one's
# log, and the full command for more (`dc` is no alias in the user's shell). $1: a service to show anyway.
show_failing() {
  failing=$( { dc ps -a --status restarting --services; dc ps -a --status exited --services; dc ps -a --status dead --services; } 2> /dev/null | sed '/^$/d' | sort -u)
  for svc in $(printf '%s\n%s\n' "$failing" "${1:-}" | sed '/^$/d' | sort -u); do
    state=$(dc ps -a --format '{{.State}}' "$svc" 2> /dev/null | head -n 1)
    echo "deploy: $svc is ${state:-not running}; the last 30 lines of its log:" >&2
    dc logs --no-color --tail 30 "$svc" 2>&1 | sed 's/^/  | /' >&2 || true
    echo "deploy: more of $svc's log, in $(pwd): $compose_cmd logs --tail 200 $svc" >&2
  done
  echo "deploy: the state of every service: $compose_cmd ps -a $docker_note" >&2
}

waited=0
until dc exec -T portal node -e "fetch('http://127.0.0.1:3000/api/ready').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2>/dev/null; do
  if [ "$waited" -ge "$READY_TIMEOUT" ]; then
    echo "deploy: not ready after ${READY_TIMEOUT}s; see docs/operations.md, Troubleshooting" >&2
    dc ps -a >&2
    show_failing
    exit 1
  fi
  sleep 5
  waited=$((waited + 5))
done
echo "deploy: $YODA_VERSION ready"

# The proxy's public address, and in internal mode the public root certificate of its CA for the staff PCs.
public=''
if [ "$proxy" = yes ]; then
  # Compose recreates the proxy only when its own settings change, not when the Caddyfile, a proxy/sites file or a
  # certificate file does: reload them now (validated above; Caddy keeps the running configuration on an error).
  tries=0
  until out=$(dc exec -T proxy caddy reload --config /etc/caddy/yoda/Caddyfile --adapter caddyfile --force 2>&1); do
    tries=$((tries + 1))
    if [ "$tries" -ge 6 ]; then
      printf '%s\n' "$out" | tail -n 3 >&2
      echo "deploy: the built-in HTTPS proxy did not reload its configuration: it may be stopped or restarting, or still run the previous configuration (then, in $(pwd): $compose_cmd restart proxy; docs/operations.md, section 4b)" >&2
      show_failing proxy
      exit 1
    fi
    sleep 5
  done
  echo "deploy: built-in HTTPS proxy configuration reloaded"
  host=$paddress
  case "$host" in *:*) host="[$host]" ;; esac
  public="https://$host"
  [ "$https_port" = 443 ] || public="$public:$https_port"
  echo "deploy: built-in HTTPS proxy on: $public (and every other address and name of this host, on ports $http_port and $https_port); the public name and its certificate: the setup wizard, then Admin > System settings > Network/HTTPS"
  if [ "$auto_on" = yes ]; then
    purl=$(setting PORTAL_URL)
    pdom=$(setting YODA_PROXY_DOMAIN)
    [ -n "$purl" ] || [ -z "$pdom" ] || purl="https://$pdom"
    echo "deploy: the built-in HTTPS proxy is now ENABLED on this install (the default since 1.4.0; ports $http_port and $https_port were free): $public${purl:+, public URL $purl}. Set the public name and certificate in Admin > System settings > Network/HTTPS (or $public/setup while setup is not finished). To turn it off again: YODA_PROXY_ENABLED=false in .env, then deploy again (docs/operations.md, section 4b)"
  fi
  # The internal CA's public root (never a key): the server address always has its certificate.
  tries=0
  until dc cp proxy:/data/caddy/pki/authorities/local/root.crt proxy/root.crt.next >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -ge 6 ]; then
      echo "deploy: warning: the proxy's internal CA root is not there yet; copy it later, in $(pwd), with: $compose_cmd cp proxy:/data/caddy/pki/authorities/local/root.crt proxy/root.crt" >&2
      break
    fi
    sleep 5
  done
  if [ -f proxy/root.crt.next ]; then
    chmod 644 proxy/root.crt.next
    mv proxy/root.crt.next proxy/root.crt
    echo "deploy: the internal CA's root certificate (public, no key) is $(pwd)/proxy/root.crt, also at $public/api/proxy/root.crt: install it on the staff PCs (docs/operations.md, section 4b)"
  fi
fi

# The built-in Keycloak: its first start in a new container applies the build options (about a minute).
if [ "$keycloak" = yes ]; then
  kc_timeout="${KEYCLOAK_READY_TIMEOUT:-300}"
  waited=0
  until [ "$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q keycloak 2> /dev/null | head -n 1)" 2> /dev/null)" = healthy ]; do
    if [ "$waited" -ge "$kc_timeout" ]; then
      echo "deploy: the built-in Keycloak is not ready after ${kc_timeout}s (docs/operations.md, section 4c)" >&2
      show_failing keycloak
      exit 1
    fi
    sleep 5
    waited=$((waited + 5))
  done
  kc_host=${public:-https://<public name>}
  echo "deploy: built-in Keycloak ready: sign-in at <public URL>/auth (realm yoda); admin console $kc_host/auth/admin/ (from the addresses in YODA_KEYCLOAK_ADMIN_ALLOW, the local network unless set). The master realm's first admin is yoda-admin; read its generated password (this output never shows it), in $(pwd), with: $compose_cmd exec -T keycloak cat /var/lib/yoda-keycloak/admin-password $docker_note"
fi

# Setup state only (public, no secrets); an older core without /public-config prints nothing.
setup=$(dc exec -T core node -e "fetch('http://127.0.0.1:4000/public-config').then((r) => r.json()).then((c) => console.log(c.setup === 'required' ? 'required' : 'done'), () => console.log('unknown'))" 2>/dev/null || true)
if [ "$setup" = required ]; then
  port=$(sed -n 's/^PORTAL_PORT=\([0-9][0-9]*\)$/\1/p' .env | tail -n 1)
  if [ -n "$public" ]; then
    cat <<EOF
deploy: setup is not finished. Open the setup wizard: $public/setup
  The browser warns about the certificate (this server's own CA, which no PC trusts yet): continue past the warning,
  or first install proxy/root.crt ($public/api/proxy/root.crt) on that PC. The wizard explains both.
  Not reachable? Open the ports in the firewall (ufw: sudo ufw allow 80,443/tcp).
EOF
  else
    cat <<EOF
deploy: setup is not finished. Open the setup wizard:
  http://127.0.0.1:${port:-3000}/setup   (through your reverse proxy: https://<public host>/setup)
  From another machine: ssh -L ${port:-3000}:127.0.0.1:${port:-3000} <this host>, then open the address above.
EOF
  fi
  cat <<EOF
Get the setup token (this output never shows it), in $(pwd):
  docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml exec core yoda-admin setup-token
It is also in core's log, in the "Yoda setup" banner (same command with: logs core).
EOF
fi
