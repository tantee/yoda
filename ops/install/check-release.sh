#!/bin/sh
# End-to-end check of a built and signed release directory, the way a host installs it. It serves the directory
# from a local HTTP server and runs the directory's own install.sh against it with --base-url
# http://127.0.0.1:<port>/releases/{version}/, with a stub `docker` first on PATH (nothing is pulled or started).
# It checks that install.sh verified the signature and the checksum, unpacked the bundle (with its signed extension
# package, extension/yoda-reporter-<version>.crx, when the bundle has one) and pinned the release
# in release.env: the version, the image prefix and, given a digests file, exactly those image digests (also when
# installed with a mirror's prefix: digests name content, not a registry). With a
# real `docker compose` on the machine it also resolves the prod compose files with that release.env and checks
# every image is <prefix>/<name>:<version>@<digest>, that the built-in HTTPS proxy (on by default) runs a Caddy image
# pinned by version and digest, and that the bundle's ops/proxy/Caddyfile passes `caddy validate` in that image on
# its own (a first start: no site file from core yet) and with a site file for each certificate mode of a public
# name (internal, acme, and files with a throwaway certificate made here; docs/operations.md, section 4b), run with
# the environment compose gives the proxy service, empty values included. The install runs as on a host with the
# server address 192.0.2.10 and the host name yoda-01 (YODA_PROXY_ADDRESS, YODA_HOST_NAMES) and its ports free
# (an empty YODA_PROC_NET), so release.env is the same on every machine. It also runs the
# one-line install the way the README gives it, piped (`cat install.sh | sh -s -- ...`: no SHA256SUMS next to the
# script, so it downloads SHA256SUMS and its signature): without --version (the release install.sh names,
# RELEASE_VERSION, which bundle.sh set), and with --version latest (from a releases/latest redirect the local
# server answers like GitHub's). Then it checks that a signature from another key is refused.
# The release workflow (.github/workflows/release.yml) runs it on every dry run and on a real release, before the
# bundle is kept for the release and before any image is tagged:
#
#   sh ops/install/check-release.sh <version> <release dir> <image prefix> [<digests file>]
#
# <release dir> holds install.sh, yoda-<version>.tar.gz, SHA256SUMS and SHA256SUMS.minisig. The digests file is
# bundle.sh's ("<name> sha256:<hex>" per image). The signature is checked with YODA_RELEASE_PUBKEY when set (a dry
# run's throwaway key), else with the key embedded in install.sh.
# Needs python3 (the HTTP server), curl or wget, minisign, tar (and openssl for the proxy check with docker).
set -eu

[ $# -eq 3 ] || [ $# -eq 4 ] || { echo 'usage: check-release.sh <version> <release dir> <image prefix> [<digests file>]' >&2; exit 2; }
version=$1
rel=$2
prefix=$3
digests=${4:-}
[ -z "$digests" ] || [ -f "$digests" ] || { echo "check-release: $digests is missing" >&2; exit 1; }
# The machine's own docker, if any, for the compose check (the install below runs with a stub first on PATH).
real_docker=$(command -v docker || true)
for f in install.sh "yoda-$version.tar.gz" SHA256SUMS SHA256SUMS.minisig; do
  [ -f "$rel/$f" ] || { echo "check-release: $rel/$f is missing" >&2; exit 1; }
done
grep -qx "RELEASE_VERSION='$version'" "$rel/install.sh" ||
  { echo "check-release: $rel/install.sh does not name its release (RELEASE_VERSION='$version')" >&2; exit 1; }

work=$(mktemp -d)
pid=''
cleanup() {
  [ -z "$pid" ] || kill "$pid" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mkdir -p "$work/www/releases/$version" "$work/bin"
cp "$rel/install.sh" "$rel/yoda-$version.tar.gz" "$rel/SHA256SUMS" "$rel/SHA256SUMS.minisig" "$work/www/releases/$version/"

# A stub docker: the versions install.sh checks, and success for every compose call deploy.sh makes.
cat > "$work/bin/docker" <<'STUB'
#!/bin/sh
echo "$*" >> "$STUB_DOCKER_LOG"
case "$1" in
  version) echo 27.5.1 ;;
  compose)
    case " $* " in
      *" version --short "*) echo 2.29.1 ;;
      *" config --services "*) printf '%s\n' init migrate postgres rustfs core portal backup proxy ;;
      *" cp proxy:"*) for a; do last=$a; done; echo 'PUBLIC ROOT' > "$last" ;;
      *" exec -T core "*) echo done ;;
    esac
    ;;
esac
exit 0
STUB
chmod 755 "$work/bin/docker"

python3 -c '
import functools, http.server, sys
class Handler(http.server.SimpleHTTPRequestHandler):
    # GitHub answers releases/latest with a redirect to releases/tag/v<version>.
    def latest(self):
        if self.path != "/releases/latest":
            return False
        self.send_response(302)
        self.send_header("Location", "/releases/tag/v" + sys.argv[3])
        self.end_headers()
        return True
    def do_HEAD(self):
        self.latest() or super().do_HEAD()
    def do_GET(self):
        self.latest() or super().do_GET()
handler = functools.partial(Handler, directory=sys.argv[1])
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
with open(sys.argv[2] + ".tmp", "w") as f:
    f.write(str(server.server_address[1]))
__import__("os").rename(sys.argv[2] + ".tmp", sys.argv[2])
server.serve_forever()
' "$work/www" "$work/port" "$version" 2> "$work/http.log" &
pid=$!
i=0
until [ -s "$work/port" ]; do
  i=$((i + 1))
  [ "$i" -le 50 ] || { cat "$work/http.log" >&2; echo 'check-release: the HTTP server did not start' >&2; exit 1; }
  sleep 0.2
done
origin="http://127.0.0.1:$(cat "$work/port")"
base="$origin/releases/{version}/"

# install.sh in a clean environment: the stub docker first on PATH, a fresh HOME (no saved registry logins).
# No terminal (YODA_TTY empty): a question would stop it, never be answered yes.
host_env="YODA_PROXY_ADDRESS=192.0.2.10 YODA_HOST_NAMES=yoda-01 YODA_PROC_NET=$work/no-proc-net"
install() {
  # shellcheck disable=SC2086 # three plain words
  env -i PATH="$work/bin:$PATH" HOME="$work/home" STUB_DOCKER_LOG="$work/docker.log" YODA_TTY= $host_env \
    ${YODA_RELEASE_PUBKEY:+YODA_RELEASE_PUBKEY="$YODA_RELEASE_PUBKEY"} \
    sh "$work/www/releases/$version/install.sh" --version "$version" --base-url "$base" "$@"
}
# The one-liner: the script on stdin, the latest release looked up, everything downloaded.
install_piped() {
  # shellcheck disable=SC2002 # the pipe is the point: install.sh as curl ... | sh gets it
  # shellcheck disable=SC2086 # three plain words
  cat "$work/www/releases/$version/install.sh" |
    env -i PATH="$work/bin:$PATH" HOME="$work/home" STUB_DOCKER_LOG="$work/docker.log" YODA_TTY= $host_env \
      YODA_LATEST_URL="$origin/releases/latest" \
      ${YODA_RELEASE_PUBKEY:+YODA_RELEASE_PUBKEY="$YODA_RELEASE_PUBKEY"} \
      sh -s -- --base-url "$base" "$@"
}
mkdir -p "$work/home"
: > "$work/docker.log"

echo "check-release: installing $version from $base"
install --dir "$work/srv/yoda" > "$work/install.log" 2>&1 || {
  cat "$work/install.log" >&2
  echo 'check-release: FAILED: install.sh refused the release' >&2
  exit 1
}
cat "$work/install.log"
fail() {
  echo "check-release: FAILED: $*" >&2
  exit 1
}
grep -qF 'signature and checksum verified' "$work/install.log" || fail 'install.sh did not verify the release'
want=$(printf 'YODA_VERSION=%s\nYODA_IMAGE_PREFIX=%s' "$version" "$prefix")
if [ -n "$digests" ]; then
  for name in core portal runner backup; do
    d=$(awk -v n="$name" '$1 == n { print $2 }' "$digests")
    upper=$(printf '%s' "$name" | tr '[:lower:]' '[:upper:]')
    grep -qx "YODA_${upper}_DIGEST=$d" "$work/srv/yoda/bundle.env" || fail "bundle.env does not pin $name at $d"
    want=$(printf '%s\nYODA_%s_DIGEST=%s' "$want" "$upper" "$d")
  done
elif grep -q '_DIGEST=' "$work/srv/yoda/bundle.env"; then
  fail 'bundle.env pins digests that were not given to check'
else
  want=$(printf '%s\nYODA_CORE_DIGEST=\nYODA_PORTAL_DIGEST=\nYODA_RUNNER_DIGEST=\nYODA_BACKUP_DIGEST=' "$want")
fi
# deploy.sh pins the built-in proxy on (a new install), with this "host"'s address and name.
want=$(printf '%s\nCOMPOSE_PROFILES=proxy\nYODA_PROXY_ENABLED=true\nYODA_PROXY_ADDRESS=192.0.2.10\nYODA_HOST_NAMES=yoda-01\nYODA_PROXY_CA_LABEL=yoda-01' "$want")
[ "$(cat "$work/srv/yoda/release.env")" = "$want" ] || fail "release.env is not: $want"
for f in docker-compose.yml docker-compose.prod.yml ops/deploy/deploy.sh ops/proxy/Caddyfile .env.example bundle.env; do
  [ -f "$work/srv/yoda/$f" ] || fail "the bundle has no $f"
done
grep -qx "YODA_IMAGE_PREFIX=$prefix" "$work/srv/yoda/bundle.env" || fail "bundle.env does not name $prefix"
# The signed extension package, when the bundle has one (a release without EXTENSION_CRX_KEY has none): unpacked
# where the prod compose mounts it into core (./extension), named for this release, a CRX3 file.
list=$(tar -tzf "$rel/yoda-$version.tar.gz") || fail "cannot list yoda-$version.tar.gz"
crxs=$(printf '%s\n' "$list" | sed -n 's#^\(\./\)\{0,1\}\(extension/.*\.crx\)$#\2#p')
if [ -n "$crxs" ]; then
  [ "$crxs" = "extension/yoda-reporter-$version.crx" ] || fail "the bundle's extension package is not extension/yoda-reporter-$version.crx alone: $crxs"
  [ -f "$work/srv/yoda/$crxs" ] || fail "install.sh did not unpack $crxs"
  [ "$(od -An -tx1 -N8 "$work/srv/yoda/$crxs" | tr -d ' \n')" = 4372323403000000 ] || fail "$crxs is not a CRX3 file"
  echo "check-release: the signed extension package is unpacked ($crxs)"
else
  echo 'check-release: no signed extension package (CRX) in this bundle'
fi
grep -q '^compose .* run --rm migrate$' "$work/docker.log" || fail 'deploy.sh did not run'
grep -q '^compose .* run --rm --no-deps -T proxy caddy validate' "$work/docker.log" || fail 'deploy.sh did not validate the proxy configuration'
grep -qF 'Open the setup wizard from a PC on this network: https://192.0.2.10/setup' "$work/install.log" || fail 'install.sh did not print https://<server address>/setup'
case "$prefix" in
  ghcr.io/*) ! grep -q '^login' "$work/docker.log" || fail 'install.sh logged in to ghcr.io (its images are public)' ;;
esac

# The compose files resolve to the pinned images (a real docker compose only; the stub cannot interpolate).
if [ -n "$real_docker" ] && "$real_docker" compose version > /dev/null 2>&1; then
  images=$(cd "$work/srv/yoda" && env -u YODA_VERSION -u YODA_IMAGE_PREFIX "$real_docker" compose --env-file .env --env-file release.env \
    -f docker-compose.yml -f docker-compose.prod.yml --profile runner config --images 2>&1) ||
    { printf '%s\n' "$images" >&2; fail 'docker compose config failed with this release.env'; }
  for name in core portal runner backup; do
    ref="$prefix/$name:$version"
    if [ -n "$digests" ]; then ref="$ref@$(awk -v n="$name" '$1 == n { print $2 }' "$digests")"; fi
    printf '%s\n' "$images" | grep -qxF "$ref" || { printf '%s\n' "$images" >&2; fail "the compose files do not run $ref"; }
  done
  echo "check-release: compose runs the pinned images"

  # The built-in proxy (profile `proxy`): Caddy pinned by version and digest, and its Caddyfile valid in it.
  proxy_image=$(cd "$work/srv/yoda" && env -u YODA_VERSION -u YODA_IMAGE_PREFIX "$real_docker" compose --env-file .env --env-file release.env \
    -f docker-compose.yml -f docker-compose.prod.yml --profile proxy config --images 2>&1 | grep '^caddy:') ||
    fail 'the compose files have no Caddy image for the proxy profile'
  printf '%s\n' "$proxy_image" | grep -Eqx 'caddy:[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}' ||
    fail "the proxy image is not pinned by version and digest: $proxy_image"
  mkdir -p "$work/proxy/certs" "$work/proxy/sites" "$work/proxy/state/certs"
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=portal.example.org' -addext 'subjectAltName=DNS:portal.example.org' \
    -keyout "$work/proxy/state/certs/test.key" -out "$work/proxy/state/certs/test.crt" > /dev/null 2>&1 ||
    fail 'openssl could not make the throwaway certificate for the proxy check'
  # With exactly the environment compose gives the proxy (its defaults, and the empty values it passes: Caddy's
  # {$NAME:default} ignores the default of a set but empty variable), the mounted ops/proxy directory, the command's
  # Caddyfile path, and the site file core writes (none: a first start; else one per certificate mode).
  penv=$(cd "$work/srv/yoda" && env -u YODA_VERSION -u YODA_IMAGE_PREFIX "$real_docker" compose --env-file .env --env-file release.env \
    -f docker-compose.yml -f docker-compose.prod.yml --profile proxy config --format json proxy 2>"$work/compose-proxy.err" |
    python3 -c 'import json, sys
for k, v in sorted((json.load(sys.stdin)["services"]["proxy"].get("environment") or {}).items()):
    print("%s=%s" % (k, "" if v is None else v))') || { cat "$work/compose-proxy.err" >&2; fail 'docker compose config gives no proxy environment'; }
  proxy_validate() {
    rm -f "$work/proxy/state/site.caddy"
    [ -z "$1" ] || printf 'https://yoda-01:443 {\n\timport tls-internal\n\timport yoda-app\n}\n\nhttps://portal.example.org:443 {\n\t%s\n\timport yoda-app\n}\n' "$1" > "$work/proxy/state/site.caddy"
    set --
    while IFS= read -r kv; do
      [ -z "$kv" ] || set -- "$@" -e "$kv"
    done <<ENV
$penv
ENV
    "$real_docker" run --rm --network none -v "$work/srv/yoda/ops/proxy:/etc/caddy/yoda:ro" -v "$work/proxy/state:/etc/caddy/state:ro" \
      -v "$work/proxy/certs:/etc/caddy/certs:ro" -v "$work/proxy/sites:/etc/caddy/sites:ro" "$@" \
      "$proxy_image" caddy validate --config /etc/caddy/yoda/Caddyfile --adapter caddyfile 2>&1
  }
  for tls in '' 'import tls-internal' 'import tls-acme it@example.org' 'import tls-files /etc/caddy/state/certs/test.crt /etc/caddy/state/certs/test.key'; do
    out=$(proxy_validate "$tls") ||
      { printf '%s\n' "$out" | tail -n 3 >&2; fail "the bundle's Caddyfile does not validate in $proxy_image (${tls:-no site file}, with compose's environment)"; }
  done
  echo "check-release: the built-in proxy runs $proxy_image and its Caddyfile validates (first start; internal, acme, files)"
else
  echo 'check-release: no docker compose here: skipped the compose image check'
fi

# Piped, as the one-line install runs it: SHA256SUMS and its signature downloaded; the release install.sh names,
# then the latest one looked up.
for how in named latest; do
  if [ "$how" = named ]; then
    install_piped --dir "$work/srv/piped-$how" > "$work/piped.log" 2>&1 || { cat "$work/piped.log" >&2; fail 'the piped install (cat install.sh | sh -s -- ...) refused the release'; }
    grep -qFx "install: release $version (the one this install.sh belongs to; --version picks another)" "$work/piped.log" ||
      { cat "$work/piped.log" >&2; fail 'the piped install did not take the release install.sh names'; }
    ! grep -qF 'finding the latest release' "$work/piped.log" || fail 'the piped install looked up the latest release although install.sh names its own'
  else
    install_piped --version latest --dir "$work/srv/piped-$how" > "$work/piped.log" 2>&1 || { cat "$work/piped.log" >&2; fail 'the piped install --version latest refused the release'; }
    grep -qFx "install: latest release: $version" "$work/piped.log" || { cat "$work/piped.log" >&2; fail 'the piped install did not resolve the latest release'; }
  fi
  grep -qF "install: downloading Yoda $version from $origin/releases/$version/" "$work/piped.log" || fail 'the piped install did not download SHA256SUMS'
  grep -qF 'signature and checksum verified' "$work/piped.log" || fail 'the piped install did not verify the release'
  grep -qx "YODA_VERSION=$version" "$work/srv/piped-$how/release.env" || fail 'the piped install did not pin the release'
done
echo "check-release: the piped install ($version, named by install.sh, and as the latest) verified, unpacked and deployed"

# Digests name content, not a registry: installed with a mirror's prefix, the same digests stay pinned.
if [ -n "$digests" ]; then
  install --dir "$work/srv/mirror" --image-prefix registry.example.org/mirror/yoda > "$work/mirror.log" 2>&1 ||
    { cat "$work/mirror.log" >&2; fail 'install.sh refused the release with a mirror prefix'; }
  for name in CORE PORTAL RUNNER BACKUP; do
    grep -qx "YODA_${name}_DIGEST=sha256:[0-9a-f]\{64\}" "$work/srv/mirror/release.env" ||
      fail "with a mirror prefix, release.env does not pin YODA_${name}_DIGEST"
  done
fi

# A signature from any other key must be refused.
minisign -G -W -p "$work/other.pub" -s "$work/other.key" > /dev/null
other=$(sed -n 2p "$work/other.pub")
if YODA_RELEASE_PUBKEY=$other install --dir "$work/srv/other" > "$work/other.log" 2>&1; then
  fail 'install.sh accepted a signature check with another key'
fi
grep -qF 'signature check FAILED' "$work/other.log" || { cat "$work/other.log" >&2; fail 'install.sh failed for another reason than the signature'; }
[ ! -e "$work/srv/other/docker-compose.yml" ] || fail 'install.sh unpacked a release it refused'

echo "check-release: $version verified end to end (signature, checksum, unpack, release.env, deploy; as a file and piped)"
