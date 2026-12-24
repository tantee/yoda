#!/bin/sh
# The built-in HTTPS proxy on a fresh Ubuntu, end to end (.github/workflows/release.yml, job proxy-install; dry
# runs only): the README's one-liner installs the dry run's signed release all the way, with its images served from
# a registry on the runner (pushed there by the job, by the digests the signed bundle pins), and the proxy must:
#
#   - answer https://127.0.0.1/setup (and https://<server address>/setup) through Caddy with a certificate of its
#     internal CA (verified against the root deploy.sh copied to proxy/root.crt, and the one the portal serves);
#   - redirect http:// to https:// on port 80;
#   - leave the portal (3000) and core (4000) on loopback only;
#   - apply a public name from the setup wizard's API live (setup token, setup session, POST /api/setup/proxy/apply)
#     and present that name's certificate right after, with no restart.
#
#   sh .github/scripts/proxy-install-e2e.sh <version> <release dir> <image prefix>
#
# with UBUNTU_IMAGE (ubuntu:24.04, pinned by digest) and YODA_RELEASE_PUBKEY (the dry run's throwaway public key).
# The release directory is served from a local HTTP server, laid out like GitHub's (as one-line-install-e2e.sh
# does). A privileged container of that image, on its own network, starts as an Ubuntu server does (curl,
# ca-certificates, sudo, a user `deploy` with sudo); run 1 of the one-liner installs minisign and Docker and stops
# at the daemon (no systemd in a container), dockerd is started by hand, and run 2 installs and deploys. Its
# ports 80 and 443 are its own: some GitHub runners listen on 443 (host-ports.py). Needs docker, python3 and sudo on
# the runner.
set -eu

[ $# -eq 3 ] || { echo 'usage: proxy-install-e2e.sh <version> <release dir> <image prefix>' >&2; exit 2; }
version=$1
rel=$2
prefix=$3
registry_port=${prefix#localhost:}
registry_port=${registry_port%%/*}
image=${UBUNTU_IMAGE:?UBUNTU_IMAGE (ubuntu:24.04@sha256:...) is required}
: "${YODA_RELEASE_PUBKEY:?YODA_RELEASE_PUBKEY (the dry run public key) is required}"
export YODA_RELEASE_PUBKEY
for f in install.sh "yoda-$version.tar.gz" SHA256SUMS SHA256SUMS.minisig; do
  [ -f "$rel/$f" ] || { echo "proxy-install: $rel/$f is missing" >&2; exit 1; }
done

work=$(mktemp -d)
name="yoda-proxy-install-$$"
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
  echo "proxy-install: FAILED: $*" >&2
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
# In the container, as root (the checks) or as deploy (the installer, as a real host runs it).
in_box() { docker exec "$name" sh -c "$1"; }
as_deploy() {
  docker exec -u deploy -w /home/deploy -e YODA_RELEASE_PUBKEY -e YODA_LATEST_URL="$origin/releases/latest" "$name" sh -c "$1"
}

# --- the release server ---------------------------------------------------------------------------------------
mkdir -p "$work/www/releases/$version" "$work/www/releases/latest/download"
cp "$rel/install.sh" "$rel/yoda-$version.tar.gz" "$rel/SHA256SUMS" "$rel/SHA256SUMS.minisig" "$work/www/releases/$version/"
cp "$rel/install.sh" "$work/www/releases/latest/download/install.sh"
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

# --- a fresh Ubuntu server ------------------------------------------------------------------------------------
say "a fresh $image: curl, ca-certificates, sudo, openssl (the checks) and the user deploy"
docker run -d --privileged -v /var/lib/docker --name "$name" "$image" sleep infinity > /dev/null
sudo python3 -I "$(dirname "$0")/host-ports.py" "$(docker inspect -f '{{.State.Pid}}' "$name")" "${origin##*:}" "$registry_port" ||
  fail 'the container cannot reach the ports of the runner'
in_box 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends curl ca-certificates sudo openssl > /dev/null' ||
  fail 'cannot prepare the container'
in_box 'useradd -m -s /bin/bash deploy && echo "deploy ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/deploy && chmod 440 /etc/sudoers.d/deploy'

oneliner="curl -fsSL $origin/releases/latest/download/install.sh | sh -s -- --yes --no-login --base-url '$origin/releases/{version}/' --image-prefix $prefix"

say "run 1, as deploy (the dependencies; it stops at the daemon): $oneliner"
rc=0
as_deploy "$oneliner" > "$work/run1.log" 2>&1 || rc=$?
grep -E '^(install:|deploy:)' "$work/run1.log" || true
[ "$rc" -ne 0 ] || fail 'run 1 succeeded without a Docker daemon'
expect "$work/run1.log" 'install: cannot talk to the Docker daemon'

say 'start dockerd inside the container (no systemd)'
docker exec -d "$name" sh -c 'dockerd > /tmp/dockerd.log 2>&1'
i=0
until in_box 'docker info > /dev/null 2>&1'; do
  i=$((i + 1))
  [ "$i" -le 60 ] || { in_box 'tail -n 30 /tmp/dockerd.log' >&2 || true; fail 'dockerd did not start'; }
  sleep 1
done

say "run 2, as deploy (install and deploy): $oneliner"
rc=0
as_deploy "$oneliner" > "$work/run2.log" 2>&1 || rc=$?
grep -vE '^ *(Pulling|Pulled|[0-9a-f]{12} )' "$work/run2.log" | tail -n 80
echo "(run 2 exit $rc)"
[ "$rc" -eq 0 ] || fail "the install failed (exit $rc)"
expect "$work/run2.log" \
  'install: signature and checksum verified' \
  "deploy: images pinned by digest (bundle.env of $version)" \
  'deploy: built-in HTTPS proxy settings checked (caddy validate)' \
  "deploy: $version ready" \
  'deploy: built-in HTTPS proxy configuration reloaded' \
  'deploy: setup is not finished. Open the setup wizard: https://' \
  "install: Yoda $version is running in /srv/yoda." \
  '  Open the setup wizard from a PC on this network: https://' \
  'yoda-admin setup-token'
! grep -qF 'ssh -L' "$work/run2.log" || fail 'the install still points at an SSH tunnel'

addr=$(in_box 'sed -n "s/^YODA_PROXY_ADDRESS=//p" /srv/yoda/release.env | tail -n 1')
[ -n "$addr" ] || fail 'release.env pins no YODA_PROXY_ADDRESS'
in_box 'cat /srv/yoda/release.env'
grep -qF "Open the setup wizard from a PC on this network: https://$addr/setup" "$work/run2.log" || fail "install.sh did not print https://$addr/setup"
in_box 'grep -qx "COMPOSE_PROFILES=proxy" /srv/yoda/release.env && grep -qx "YODA_PROXY_ENABLED=true" /srv/yoda/release.env' ||
  fail 'release.env does not pin the proxy on'
echo "ok: release.env pins the proxy on, server address $addr"

say 'the internal CA root and HTTPS on the server address through the proxy'
in_box 'test -s /srv/yoda/proxy/root.crt && openssl x509 -in /srv/yoda/proxy/root.crt -noout -subject -fingerprint -sha256' || fail 'no proxy/root.crt'
# The certificate chain of https://127.0.0.1 against the root: Caddy's internal CA, whatever name it carries.
in_box 'openssl s_client -connect 127.0.0.1:443 -CAfile /srv/yoda/proxy/root.crt -verify_return_error < /dev/null > /tmp/sclient.txt 2>&1' ||
  { in_box 'tail -n 20 /tmp/sclient.txt' >&2; fail 'https://127.0.0.1 does not present a certificate of the internal CA'; }
in_box 'grep -E "^(subject|issuer)=|Verify return code" /tmp/sclient.txt'
in_box 'grep -q "Verify return code: 0 (ok)" /tmp/sclient.txt' || fail 'the chain does not verify against proxy/root.crt'
code=$(in_box 'curl -sk -o /tmp/setup.html -w "%{http_code}" https://127.0.0.1/setup')
[ "$code" = 200 ] || fail "https://127.0.0.1/setup answered $code"
in_box 'grep -qi "<html" /tmp/setup.html' || fail 'https://127.0.0.1/setup is not the portal page'
echo 'ok: https://127.0.0.1/setup answers 200 through the proxy, internal CA'
# The server address: its own certificate (an IP SAN), verified by name against the root.
code=$(in_box "curl -sS -o /dev/null -w '%{http_code}' --cacert /srv/yoda/proxy/root.crt https://$addr/setup")
[ "$code" = 200 ] || fail "https://$addr/setup answered $code with the root as the only CA"
echo "ok: https://$addr/setup answers 200 with a certificate for $addr from the internal CA"
in_box "curl -sS --cacert /srv/yoda/proxy/root.crt https://$addr/api/proxy/root.crt > /tmp/served-root.crt && cmp /tmp/served-root.crt /srv/yoda/proxy/root.crt" ||
  fail '/api/proxy/root.crt is not proxy/root.crt'
echo 'ok: the portal serves the same root at /api/proxy/root.crt'

say 'http:// redirects to https://'
in_box 'curl -sS -o /dev/null -D - http://127.0.0.1/setup?x=1' | tee "$work/redirect.txt"
grep -q '^HTTP/1.1 308' "$work/redirect.txt" || fail 'http://127.0.0.1/setup is not a 308'
grep -qi '^location: https://127\.0\.0\.1\(:443\)\{0,1\}/setup?x=1' "$work/redirect.txt" || fail 'the redirect does not go to https://127.0.0.1/setup?x=1'
echo 'ok: port 80 redirects to https'

say 'the portal and core listen on loopback only'
in_box 'cat /proc/net/tcp /proc/net/tcp6' > "$work/tcp.txt"
for port in 0BB8 0FA0; do
  awk -v p=":$port" '$4 == "0A" && substr($2, length($2) - 4) == p { print $2 }' "$work/tcp.txt" > "$work/listen-$port.txt"
  [ -s "$work/listen-$port.txt" ] || fail "nothing listens on port $((0x$port))"
  ! grep -qv '^0100007F:\|^00000000000000000000000001000000:' "$work/listen-$port.txt" || { cat "$work/listen-$port.txt" >&2; fail "port $((0x$port)) listens beyond loopback"; }
  echo "ok: port $((0x$port)) on loopback only"
done
for port in 0050 01BB; do
  awk -v p=":$port" '$4 == "0A" && substr($2, length($2) - 4) == p { print $2 }' "$work/tcp.txt" | grep -q '^00000000:\|^00000000000000000000000000000000:' ||
    fail "the proxy does not listen on every address on port $((0x$port))"
done
echo 'ok: the proxy listens on 80 and 443 of every address'

say 'a public name, applied live from the setup wizard API'
dc='cd /srv/yoda && docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml'
token=$(as_deploy "$dc exec -T core yoda-admin setup-token" | grep -Eo '[A-Z0-9]{4}(-[A-Z0-9]{4}){4}' | head -n 1)
[ -n "$token" ] || fail 'yoda-admin setup-token printed no token'
base="https://$addr"
curl_box() { in_box "curl -sS --cacert /srv/yoda/proxy/root.crt -c /tmp/jar -b /tmp/jar -A proxy-install-e2e $*"; }
# The token still guards /setup: no session without it.
code=$(in_box "curl -sS -o /dev/null -w '%{http_code}' --cacert /srv/yoda/proxy/root.crt -H 'content-type: application/json' -d '{\"token\":\"not-the-token\"}' $base/api/setup/session")
[ "$code" = 401 ] || fail "a wrong setup token got $code"
csrf=$(curl_box "-H 'content-type: application/json' -d '{\"token\":\"$token\"}' $base/api/setup/session" | sed -n 's/.*"csrf":"\([^"]*\)".*/\1/p')
[ -n "$csrf" ] || fail 'no setup session with the token'
echo 'ok: setup session with the token (a wrong one: 401)'
curl_box "$base/api/setup/proxy" > "$work/status.json"
cat "$work/status.json"; echo
{ grep -q '"enabled":true' "$work/status.json" && grep -qF "\"serverUrl\":\"https://$addr\"" "$work/status.json"; } || fail 'GET /api/setup/proxy does not report the proxy on the server address'
curl_box "-H 'content-type: application/json' -H 'x-yoda-csrf: $csrf' -d '{\"domain\":\"portal.example.org\",\"certMode\":\"internal\"}' $base/api/setup/proxy/apply" > "$work/apply.json"
cat "$work/apply.json"; echo
{ grep -q '"ok":true' "$work/apply.json" && grep -q '"applied":true' "$work/apply.json"; } || fail 'the apply of portal.example.org failed'
code=$(in_box "curl -sS -o /dev/null -w '%{http_code}' --cacert /srv/yoda/proxy/root.crt --resolve portal.example.org:443:127.0.0.1 https://portal.example.org/setup")
[ "$code" = 200 ] || fail "https://portal.example.org/setup answered $code after the apply"
in_box 'test -s /var/lib/docker/volumes/yoda_proxy-state/_data/site.caddy && cat /var/lib/docker/volumes/yoda_proxy-state/_data/site.caddy' || true
# The server address keeps working.
code=$(in_box "curl -sS -o /dev/null -w '%{http_code}' --cacert /srv/yoda/proxy/root.crt https://$addr/recovery")
[ "$code" = 200 ] || fail "https://$addr/recovery answered $code after the apply"
echo 'ok: portal.example.org applied live (its own certificate from the internal CA); the server address and /recovery still answer'

say 'a refused name changes nothing'
curl_box "-H 'content-type: application/json' -H 'x-yoda-csrf: $csrf' -d '{\"domain\":\"portal.example.org\",\"certMode\":\"files\"}' $base/api/setup/proxy/apply" > "$work/refused.json"
cat "$work/refused.json"; echo
{ grep -q '"ok":false' "$work/refused.json" && grep -q '"no_certificate"' "$work/refused.json"; } || fail 'files mode without a certificate was not refused'
code=$(in_box "curl -sS -o /dev/null -w '%{http_code}' --cacert /srv/yoda/proxy/root.crt --resolve portal.example.org:443:127.0.0.1 https://portal.example.org/setup")
[ "$code" = 200 ] || fail "https://portal.example.org/setup answered $code after a refused apply"
echo 'ok: the refused apply left the running configuration as it was'

say 'an install without the built-in proxy, upgraded: it turns on by itself when 80 and 443 are free'
# Off as an install from before 1.4.0 (or with --no-proxy) has it: the line in .env, the container removed.
as_deploy "cd /srv/yoda && echo YODA_PROXY_ENABLED=false >> .env && YODA_VERSION=$version sh ops/deploy/deploy.sh" > "$work/off.log" 2>&1 || { cat "$work/off.log"; fail 'the deploy with YODA_PROXY_ENABLED=false failed'; }
as_deploy "$dc stop proxy && $dc rm -f proxy" > /dev/null 2>&1 || fail 'cannot remove the proxy container'
in_box 'grep -qx "YODA_PROXY_ENABLED=" /srv/yoda/release.env' || fail 'release.env does not pin the proxy off'
! in_box 'curl -sk -o /dev/null https://127.0.0.1/setup' || fail 'https://127.0.0.1 still answers with the proxy off'
! grep -qE 'stays off|now ENABLED' "$work/off.log" || fail 'YODA_PROXY_ENABLED=false did not keep it off silently'
echo 'ok: YODA_PROXY_ENABLED=false keeps it off, silently'
# The upgrade: the line gone (as on an install that never had it), the ports free.
as_deploy "cd /srv/yoda && sed -i '/^YODA_PROXY_ENABLED=false$/d' .env && YODA_VERSION=$version sh ops/deploy/deploy.sh" > "$work/upgrade.log" 2>&1 || { cat "$work/upgrade.log"; fail 'the upgrade deploy failed'; }
grep -E '^deploy: (the built-in|built-in)' "$work/upgrade.log" || true
expect "$work/upgrade.log" "deploy: the built-in HTTPS proxy is now ENABLED on this install (the default since 1.4.0; ports 80 and 443 were free): https://$addr"
in_box 'grep -qx "YODA_PROXY_ENABLED=true" /srv/yoda/release.env' || fail 'release.env does not pin the proxy on after the upgrade'
code=$(in_box "curl -sS -o /dev/null -w '%{http_code}' --cacert /srv/yoda/proxy/root.crt https://$addr/setup")
[ "$code" = 200 ] || fail "https://$addr/setup answered $code after the upgrade turned the proxy on"
echo 'ok: the upgrade turned the proxy on and said so; the internal CA (same root) answers again'

echo
echo "proxy-install: release $version installed with the built-in proxy on a fresh Ubuntu: https://127.0.0.1/setup and https://$addr/setup through Caddy's internal CA, http redirected, the portal and core on loopback, a public name applied live"
