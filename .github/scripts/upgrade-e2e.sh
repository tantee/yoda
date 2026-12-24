#!/bin/sh
# Upgrading an install of an older release, end to end (.github/workflows/release.yml, job upgrade; dry runs only):
# an install made the way 1.2.0's install.sh made it (that release's own compose files, Caddyfile and deploy.sh,
# from the tag; its own images, from ghcr.io), without the built-in HTTPS proxy, is upgraded to the dry run's signed
# release with the README's one-liner and nothing else. The old deploy.sh must play no part. Then:
#
#   - the install's compose files, Caddyfile and deploy.sh are the new bundle's, and the old ones are in
#     .upgrade-backup/<old version>-<time>/;
#   - the built-in proxy runs (ports 80 and 443 were free: the 1.4.0 rule) and https://127.0.0.1/setup answers
#     through it;
#   - .env is byte for byte what it was, and the data survived (a row in the database, the bootstrap volume);
#   - deploy.sh of the new release refuses to go back to the old version (a downgrade) without --force.
#
#   sh .github/scripts/upgrade-e2e.sh <version> <release dir> <image prefix> <old files dir> <old label>
#
# with UBUNTU_IMAGE (ubuntu:24.04, pinned by digest) and YODA_RELEASE_PUBKEY (the dry run's throwaway public key).
# <old files dir> holds the old release's bundle files (docker-compose.yml, docker-compose.prod.yml,
# ops/deploy/deploy.sh, ...); <old label> is the version the old install pins, older than <version> (a dry run's
# version is 0.0.0-dryrun.<n>, so the old images are copied to <image prefix>/<name>:<old label> by the job). As in
# proxy-install-e2e.sh, the release directory is served from a local HTTP server laid out like GitHub's, the
# container has its own network (its ports 80 and 443 are not the runner's: host-ports.py), and its dockerd is started by
# hand after the one-liner installed Docker. Needs docker, python3 and sudo on the runner.
set -eu

[ $# -eq 5 ] || { echo 'usage: upgrade-e2e.sh <version> <release dir> <image prefix> <old files dir> <old label>' >&2; exit 2; }
version=$1
rel=$2
prefix=$3
registry_port=${prefix#localhost:}
registry_port=${registry_port%%/*}
old=$4
label=$5
image=${UBUNTU_IMAGE:?UBUNTU_IMAGE (ubuntu:24.04@sha256:...) is required}
: "${YODA_RELEASE_PUBKEY:?YODA_RELEASE_PUBKEY (the dry run public key) is required}"
export YODA_RELEASE_PUBKEY
for f in install.sh "yoda-$version.tar.gz" SHA256SUMS SHA256SUMS.minisig; do
  [ -f "$rel/$f" ] || { echo "upgrade: $rel/$f is missing" >&2; exit 1; }
done
for f in docker-compose.yml docker-compose.prod.yml ops/deploy/deploy.sh ops/proxy/Caddyfile; do
  [ -f "$old/$f" ] || { echo "upgrade: $old/$f is missing" >&2; exit 1; }
done

work=$(mktemp -d)
name="yoda-upgrade-$$"
pid=''
cleanup() {
  if [ "${keep_logs:-no}" = yes ]; then
    docker exec "$name" sh -c 'cd /srv/yoda 2>/dev/null && docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml ps -a; for s in proxy core portal; do echo "--- $s"; docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml logs --tail 80 "$s"; done' 2>&1 | tail -n 300 || true
  fi
  docker rm -f -v "$name" > /dev/null 2>&1 || true
  [ -z "$pid" ] || kill "$pid" 2> /dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
fail() {
  echo "upgrade: FAILED: $*" >&2
  keep_logs=yes
  exit 1
}
say() { printf '\n=== %s\n' "$*"; }
expect() {
  log=$1
  shift
  for line; do
    grep -qF -- "$line" "$log" || fail "$(basename "$log") does not say: $line"
    echo "ok: $line"
  done
}
in_box() { docker exec "$name" sh -c "$1"; }
as_deploy() {
  docker exec -u deploy -w /home/deploy -e YODA_RELEASE_PUBKEY -e YODA_LATEST_URL="$origin/releases/latest" "$name" sh -c "$1"
}
dc='cd /srv/yoda && docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml'

# --- the release server (as proxy-install-e2e.sh) --------------------------------------------------------------
mkdir -p "$work/www/releases/$version" "$work/www/releases/latest/download" "$work/new"
cp "$rel/install.sh" "$rel/yoda-$version.tar.gz" "$rel/SHA256SUMS" "$rel/SHA256SUMS.minisig" "$work/www/releases/$version/"
cp "$rel/install.sh" "$work/www/releases/latest/download/install.sh"
tar -xzf "$rel/yoda-$version.tar.gz" -C "$work/new"
python3 -c '
import functools, http.server, os, sys
class Handler(http.server.SimpleHTTPRequestHandler):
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
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=sys.argv[1]))
with open(sys.argv[2] + ".tmp", "w") as f:
    f.write(str(server.server_address[1]))
os.rename(sys.argv[2] + ".tmp", sys.argv[2])
server.serve_forever()
' "$work/www" "$work/port" "$version" 2> "$work/http.log" &
pid=$!
i=0
until [ -s "$work/port" ]; do
  i=$((i + 1))
  [ "$i" -le 50 ] || { cat "$work/http.log" >&2; fail 'the HTTP server did not start'; }
  sleep 0.2
done
origin="http://localhost:$(cat "$work/port")"
oneliner="curl -fsSL $origin/releases/latest/download/install.sh | sh -s -- --yes --no-login --base-url '$origin/releases/{version}/' --dir /srv/yoda"

# --- a server with Docker ---------------------------------------------------------------------------------------
say "a fresh $image, the user deploy, and Docker (installed by the one-liner)"
docker run -d --privileged -v /var/lib/docker --name "$name" "$image" sleep infinity > /dev/null
sudo python3 -I "$(dirname "$0")/host-ports.py" "$(docker inspect -f '{{.State.Pid}}' "$name")" "${origin##*:}" "$registry_port" ||
  fail 'the container cannot reach the ports of the runner'
in_box 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends curl ca-certificates sudo openssl > /dev/null' ||
  fail 'cannot prepare the container'
in_box 'useradd -m -s /bin/bash deploy && echo "deploy ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/deploy && chmod 440 /etc/sudoers.d/deploy'
# Run 1 installs minisign and Docker and stops at the daemon (no systemd in a container); /srv/yoda stays empty.
as_deploy "curl -fsSL $origin/releases/latest/download/install.sh | sh -s -- --yes --no-login --base-url '$origin/releases/{version}/' --dir /srv/yoda-unused" > "$work/deps.log" 2>&1 || :
grep -qF 'install: cannot talk to the Docker daemon' "$work/deps.log" || { cat "$work/deps.log"; fail 'the one-liner did not install Docker'; }
docker exec -d "$name" sh -c 'dockerd > /tmp/dockerd.log 2>&1'
i=0
until in_box 'docker info > /dev/null 2>&1'; do
  i=$((i + 1))
  [ "$i" -le 60 ] || { in_box 'tail -n 30 /tmp/dockerd.log' >&2 || true; fail 'dockerd did not start'; }
  sleep 1
done
in_box 'test ! -e /srv/yoda' || fail '/srv/yoda exists before the old install'

# --- the old install, as 1.2.0's install.sh left it -------------------------------------------------------------
say "the old install ($label: the old release's files and images), without the built-in proxy"
in_box 'mkdir -p /srv/yoda && chown deploy:deploy /srv/yoda'
tar -C "$old" -cf - . | docker exec -i -u deploy "$name" tar -xf - -C /srv/yoda --no-same-owner
in_box "cd /srv/yoda && printf 'YODA_IMAGE_PREFIX=%s\nYODA_VERSION=%s\n' '$prefix' '$label' > bundle.env && printf 'YODA_IMAGE_PREFIX=%s\n' '$prefix' > release.env && chown deploy:deploy bundle.env release.env"
# .env as an operator has it: a comment and a line (both must survive byte for byte), 0600.
as_deploy "cd /srv/yoda && (umask 077 && printf '# settings of this host, kept by the upgrade\\nYODA_E2E_KEPT=1\\n' > .env)"
as_deploy "cd /srv/yoda && YODA_VERSION=$label sh ops/deploy/deploy.sh" > "$work/old.log" 2>&1 || { tail -n 60 "$work/old.log"; fail 'the old install did not deploy'; }
grep -vE '^ *(Pulling|Pulled|[0-9a-f]{12} )' "$work/old.log" | tail -n 20
expect "$work/old.log" "deploy: $label ready"
[ -z "$(as_deploy "$dc ps -q --status running proxy" 2> /dev/null)" ] || fail 'the old install runs the built-in proxy'
! in_box 'curl -sk -o /dev/null https://127.0.0.1/setup' || fail 'https://127.0.0.1 answers before the upgrade'
echo 'ok: the old install runs without the built-in proxy'

say 'data to keep: a row in the database, the bootstrap volume, .env'
as_deploy "$dc exec -T postgres psql -v ON_ERROR_STOP=1 -U yoda -d yoda -c \"CREATE TABLE upgrade_e2e_marker (note text); INSERT INTO upgrade_e2e_marker VALUES ('kept across the upgrade');\"" ||
  fail 'cannot write the marker row'
env_before=$(in_box 'sha256sum < /srv/yoda/.env')
boot_files='cd /var/lib/docker/volumes/yoda_yoda-bootstrap/_data && find . -type f | sort | xargs sha256sum'
in_box "$boot_files" > "$work/boot-before.txt"
[ -s "$work/boot-before.txt" ] || fail 'no bootstrap volume'
awk '{ print $2 }' "$work/boot-before.txt" | tr '\n' ' '; echo

# --- the upgrade: the README's one-liner ---------------------------------------------------------------------------
say "the upgrade: $oneliner"
rc=0
as_deploy "$oneliner" > "$work/upgrade.log" 2>&1 || rc=$?
grep -vE '^ *(Pulling|Pulled|[0-9a-f]{12} )' "$work/upgrade.log" | tail -n 60
echo "(upgrade exit $rc)"
[ "$rc" -eq 0 ] || fail "the upgrade failed (exit $rc)"
expect "$work/upgrade.log" \
  "install: /srv/yoda holds Yoda $label (its files: release $label): upgrading it" \
  "install: upgrade: $label -> $version" \
  'install: signature and checksum verified' \
  'backed up in /srv/yoda/.upgrade-backup/' \
  "deploy: images pinned by digest (bundle.env of $version)" \
  'deploy: built-in HTTPS proxy settings checked (caddy validate)' \
  "deploy: $version ready" \
  'deploy: the built-in HTTPS proxy is now ENABLED on this install (the default since 1.4.0; ports 80 and 443 were free)' \
  "install: Yoda $version is running in /srv/yoda (upgraded from $label"
! grep -qF 'ssh -L' "$work/upgrade.log" || fail 'the upgrade still points at an SSH tunnel (the old deploy.sh ran?)'

say "the install's files are the new bundle's; the old ones are backed up"
for f in docker-compose.yml docker-compose.prod.yml ops/deploy/deploy.sh ops/install/install.sh ops/proxy/Caddyfile bundle.env; do
  docker exec "$name" cat "/srv/yoda/$f" | cmp -s - "$work/new/$f" || fail "/srv/yoda/$f is not the new bundle's"
done
echo 'ok: compose files, deploy.sh, install.sh, Caddyfile and bundle.env are the new release'"'"'s'
backup=$(in_box 'ls -d /srv/yoda/.upgrade-backup/*' | head -n 1)
case "$backup" in
  "/srv/yoda/.upgrade-backup/$label-"*) ;;
  *) fail "no backup named after $label: $backup" ;;
esac
for f in docker-compose.yml docker-compose.prod.yml ops/deploy/deploy.sh ops/proxy/Caddyfile; do
  docker exec "$name" cat "$backup/$f" | cmp -s - "$old/$f" || fail "$backup/$f is not the old file"
done
in_box "grep -qx 'YODA_VERSION=$label' '$backup/release.env' && test \"\$(stat -c %a '$backup')\" = 700" || fail "$backup misses the old release.env, or is not 0700"
echo "ok: the old files and release.env are in $backup (0700)"

say 'the built-in proxy runs and answers'
[ -n "$(as_deploy "$dc ps -q --status running proxy")" ] || fail 'the proxy is not running after the upgrade'
in_box 'grep -qx "COMPOSE_PROFILES=proxy" /srv/yoda/release.env && grep -qx "YODA_PROXY_ENABLED=true" /srv/yoda/release.env' ||
  fail 'release.env does not pin the proxy on'
code=$(in_box 'curl -sk -o /tmp/setup.html -w "%{http_code}" https://127.0.0.1/setup')
[ "$code" = 200 ] || fail "https://127.0.0.1/setup answered $code"
in_box 'grep -qi "<html" /tmp/setup.html' || fail 'https://127.0.0.1/setup is not the portal page'
in_box 'test -s /srv/yoda/proxy/root.crt' || fail 'no proxy/root.crt'
echo 'ok: https://127.0.0.1/setup answers 200 through the built-in proxy'

say '.env and the data are unchanged'
[ "$(in_box 'sha256sum < /srv/yoda/.env')" = "$env_before" ] || fail '.env changed'
# shellcheck disable=SC2016 # expanded in the container
in_box 'test "$(stat -c %a /srv/yoda/.env)" = 600' || fail '.env is not 0600 any more'
echo 'ok: .env byte for byte the same, 0600'
row=$(as_deploy "$dc exec -T postgres psql -U yoda -d yoda -At -c 'SELECT note FROM upgrade_e2e_marker'")
[ "$row" = 'kept across the upgrade' ] || fail "the marker row is gone: $row"
# Every value the old install generated (the master key, the database password, the storage keys) is kept; a newer
# release's init may add values of its own. The setup token is not data: while setup is not finished, core issues a
# new one when the old one expires or core starts again (yoda-admin setup-token prints the current one).
in_box "$boot_files" > "$work/boot-after.txt"
changed=$(grep -vxF -f "$work/boot-after.txt" "$work/boot-before.txt" | awk '$2 != "./core/setup-token" { print $2 }' | tr '\n' ' ') || changed=''
grep -q ' \./core/master-key$' "$work/boot-after.txt" || fail 'the bootstrap volume has no master key after the upgrade'
added=$(grep -vxF -f "$work/boot-before.txt" "$work/boot-after.txt" | awk '{ print $2 }' | tr '\n' ' ') || added=''
[ -z "$added" ] || echo "note: the new init added or rewrote: $added"
[ -z "$changed" ] || fail "the bootstrap volume lost or changed: $changed (the master key?)"
echo 'ok: the database row and every bootstrap value of the old install survived'

say "deploy.sh of the new release refuses a downgrade to $label without --force"
rc=0
as_deploy "cd /srv/yoda && YODA_VERSION=$label sh ops/deploy/deploy.sh" > "$work/down.log" 2>&1 || rc=$?
cat "$work/down.log"
[ "$rc" -ne 0 ] || fail 'the downgrade was not refused'
expect "$work/down.log" "release $label is older than the installed $version: refusing to downgrade"
in_box "grep -qx 'YODA_VERSION=$version' /srv/yoda/release.env" || fail 'the refused downgrade changed release.env'

echo
echo "upgrade: an install of $label without the proxy, upgraded to $version by the one-liner: the new files (the old ones backed up), the built-in proxy on, .env and the data kept"
