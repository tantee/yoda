#!/bin/sh
# The built-in Keycloak on a fresh Ubuntu, end to end (.github/workflows/release.yml, job keycloak-install; dry runs
# only): the README's one-liner with --with-keycloak installs the dry run's signed release all the way (its images
# from a registry on the runner, by the digests the signed bundle pins), and then:
#
#   - Keycloak runs in production mode behind the built-in proxy at https://<name>/auth, publishes no port, and its
#     admin console answers from this host (the default allowlist is the private ranges);
#   - setup finishes through the wizard's API with "Built-in Keycloak": the public name, the break-glass admin, the
#     realm configured by core, the first administrator created in Keycloak (and refused a password the realm's
#     policy refuses), the recovery kit, Finish (.github/scripts/keycloak-setup-e2e.py);
#   - a user added with the documented kcadm command signs in through Keycloak (a scripted browser: authorization
#     code + PKCE, .github/scripts/oidc-login.py); the token carries groups with full paths (the staff group, its
#     default group) and auth_time, and the Yoda API accepts it (staff); the first administrator is a Yoda admin;
#   - the Yoda theme: the sign-in page through the proxy is Yoda's (Thai first), its CSS is served with the theme
#     revision deploy.sh pinned, and the account console links Yoda's CSS (docs/design/keycloak-theme.md);
#   - the daily backup dumps Keycloak's database too;
#   - a new public name applied by that administrator updates Keycloak (issuer, redirect URIs) by itself: sign-in
#     works on the new name, a token of the old one is refused;
#   - upgrading (the one-liner again) keeps it.
#
#   sh .github/scripts/keycloak-install-e2e.sh <version> <release dir> <image prefix>
#
# with UBUNTU_IMAGE (ubuntu:24.04, pinned by digest) and YODA_RELEASE_PUBKEY (the dry run's throwaway public key), as
# proxy-install-e2e.sh. A privileged container of that image, on its own network, starts as an Ubuntu server does;
# run 1 installs the dependencies and stops at the daemon, dockerd is started by hand, run 2 installs and deploys.
# Its ports 80 and 443 are not the runner's (host-ports.py); the runner needs docker, python3 and sudo. Placeholder names only
# (portal.example.org); every password is generated here and never printed.
set -eu

[ $# -eq 3 ] || { echo 'usage: keycloak-install-e2e.sh <version> <release dir> <image prefix>' >&2; exit 2; }
version=$1
rel=$2
prefix=$3
registry_port=${prefix#localhost:}
registry_port=${registry_port%%/*}
image=${UBUNTU_IMAGE:?UBUNTU_IMAGE (ubuntu:24.04@sha256:...) is required}
: "${YODA_RELEASE_PUBKEY:?YODA_RELEASE_PUBKEY (the dry run public key) is required}"
export YODA_RELEASE_PUBKEY
for f in install.sh "yoda-$version.tar.gz" SHA256SUMS SHA256SUMS.minisig; do
  [ -f "$rel/$f" ] || { echo "keycloak-install: $rel/$f is missing" >&2; exit 1; }
done
here=$(cd "$(dirname "$0")" && pwd)

work=$(mktemp -d)
name="yoda-keycloak-install-$$"
pid=''
cleanup() {
  if [ "${keep_logs:-no}" = yes ]; then
    docker exec "$name" sh -c 'cd /srv/yoda 2>/dev/null && docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml ps -a; for s in keycloak proxy core; do echo "--- $s"; docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml logs --tail 80 "$s"; done' 2>&1 | tail -n 300 || true
  fi
  docker rm -f -v "$name" > /dev/null 2>&1 || true
  [ -z "$pid" ] || kill "$pid" 2> /dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
fail() {
  echo "keycloak-install: FAILED: $*" >&2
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
py() { python3 -I "$@"; }

# --- the release server (as GitHub's layout) --------------------------------------------------------------------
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

# --- a fresh Ubuntu server ----------------------------------------------------------------------------------------
say "a fresh $image: curl, ca-certificates, sudo and the user deploy"
docker run -d --privileged -v /var/lib/docker --name "$name" "$image" sleep infinity > /dev/null
sudo python3 -I "$here/host-ports.py" "$(docker inspect -f '{{.State.Pid}}' "$name")" "${origin##*:}" "$registry_port" ||
  fail 'the container cannot reach the ports of the runner'
in_box 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends curl ca-certificates sudo openssl > /dev/null' ||
  fail 'cannot prepare the container'
in_box 'useradd -m -s /bin/bash deploy && echo "deploy ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/deploy && chmod 440 /etc/sudoers.d/deploy'

oneliner="curl -fsSL $origin/releases/latest/download/install.sh | sh -s -- --yes --no-login --with-keycloak --base-url '$origin/releases/{version}/' --image-prefix $prefix"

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

# 1.7.0 restarted Keycloak forever on a VM whose CPU model lacks x86-64-v2 (Proxmox's kvm64): its UBI 9 glibc stops
# at once. This runner's CPU has it, so the run below could never show that; the same one-liner on that CPU's flags
# (YODA_CPUINFO, read in place of /proc/cpuinfo) must stop before anything is unpacked or deployed.
say 'run 1b, as deploy, on a kvm64 CPU (no x86-64-v2): the one-liner refuses the built-in Keycloak before installing'
in_box 'printf "processor\t: 0\nmodel name\t: Common KVM processor\nflags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov pat pse36 clflush mmx fxsr sse sse2 syscall nx lm rep_good nopl cpuid pni cx16 hypervisor\n" > /tmp/kvm64-cpuinfo'
kvm64="curl -fsSL $origin/releases/latest/download/install.sh | YODA_CPUINFO=/tmp/kvm64-cpuinfo sh -s -- --yes --no-login --with-keycloak --base-url '$origin/releases/{version}/' --image-prefix $prefix"
rc=0
as_deploy "$kvm64" > "$work/run1b.log" 2>&1 || rc=$?
grep -E '^(install:|deploy:)' "$work/run1b.log" || true
[ "$rc" -ne 0 ] || fail 'the one-liner installed the built-in Keycloak on a CPU without x86-64-v2'
expect "$work/run1b.log" \
  "install: the built-in Keycloak needs an x86-64-v2 CPU, and this server's CPU model lacks lahf_lm popcnt sse4_1 sse4_2 ssse3" \
  "set the VM's CPU type to 'host' or 'x86-64-v2-AES'"
! in_box 'test -e /srv/yoda/docker-compose.yml' || fail 'run 1b unpacked the release on a CPU without x86-64-v2'
echo 'ok: nothing installed on that CPU'

say "run 2, as deploy (install and deploy with the built-in Keycloak): $oneliner"
rc=0
as_deploy "$oneliner" > "$work/run2.log" 2>&1 || rc=$?
grep -vE '^ *(Pulling|Pulled|[0-9a-f]{12} )' "$work/run2.log" | tail -n 80
echo "(run 2 exit $rc)"
[ "$rc" -eq 0 ] || fail "the install failed (exit $rc)"
expect "$work/run2.log" \
  'install: signature and checksum verified' \
  'install: the built-in Keycloak is on (YODA_KEYCLOAK_ENABLED=true in .env)' \
  "deploy: images pinned by digest (bundle.env of $version)" \
  "deploy: $version ready" \
  'deploy: built-in Keycloak ready' \
  'docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml exec -T keycloak cat /var/lib/yoda-keycloak/admin-password' \
  "install: Yoda $version is running in /srv/yoda." \
  '  The built-in Keycloak is on: at the wizard'
# `dc` is the runbook's alias, not a command in the user's shell: no message tells anyone to run it (1.7.1).
if grep -En "(^|[^[:alnum:]_=-])dc [a-z]" "$work/run2.log"; then fail "the install output tells the user to run dc (the runbook's alias, no command in their shell)"; fi
echo 'ok: every command in the output is the full docker compose command'
in_box 'grep -qx "YODA_KEYCLOAK_ENABLED=true" /srv/yoda/.env' || fail '.env does not say YODA_KEYCLOAK_ENABLED=true'
in_box 'grep -qx "COMPOSE_PROFILES=proxy,keycloak" /srv/yoda/release.env && grep -qx "YODA_KEYCLOAK_ENABLED=true" /srv/yoda/release.env' ||
  { in_box 'cat /srv/yoda/release.env'; fail 'release.env does not pin the keycloak profile'; }
echo 'ok: .env and release.env turn the built-in Keycloak on'
# Nothing the admin password: never in the output.
pwd_kc=$(in_box 'cd /srv/yoda && docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml exec -T keycloak cat /var/lib/yoda-keycloak/admin-password')
[ ${#pwd_kc} -ge 20 ] || fail 'no generated Keycloak admin password'
! grep -qF "$pwd_kc" "$work/run2.log" || fail 'the install output shows the Keycloak admin password'
echo 'ok: the master realm admin password is generated, and not in the output'

dc='cd /srv/yoda && docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml'
addr=$(in_box 'sed -n "s/^YODA_PROXY_ADDRESS=//p" /srv/yoda/release.env | tail -n 1')
[ -n "$addr" ] || fail 'release.env pins no YODA_PROXY_ADDRESS'
in_box 'cat /srv/yoda/proxy/root.crt' > "$work/root.crt"

say 'Keycloak: production mode behind the proxy, no port of its own'
in_box "$dc ps keycloak" | tail -n 1
in_box "$dc logs keycloak" > "$work/keycloak.log" 2>&1 || true
grep -q 'start-dev\|development mode' "$work/keycloak.log" && fail 'Keycloak runs in development mode'
[ -z "$(in_box "docker port \$(cd /srv/yoda && docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml ps -q keycloak)")" ] || fail 'Keycloak publishes a port'
in_box 'cat /proc/net/tcp /proc/net/tcp6' > "$work/tcp.txt"
for port in 1F90 2328; do
  ! awk -v p=":$port" '$4 == "0A" && substr($2, length($2) - 4) == p { found = 1 } END { exit found ? 0 : 1 }' "$work/tcp.txt" ||
    fail "port $((0x$port)) listens on the host (Keycloak must not be published)"
done
echo 'ok: Keycloak publishes nothing (8080, 9000 free on the host)'
code=$(curl -sS -o "$work/disc.json" -w '%{http_code}' --cacert "$work/root.crt" "https://$addr/auth/realms/master/.well-known/openid-configuration")
[ "$code" = 200 ] || fail "https://$addr/auth/realms/master answered $code"
grep -qF "\"issuer\":\"https://$addr/auth/realms/master\"" "$work/disc.json" || fail 'Keycloak does not see the proxy'"'"'s scheme and host'
code=$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$work/root.crt" "https://$addr/auth/admin/")
case "$code" in 200 | 302) ;; *) fail "the admin console answered $code from this host" ;; esac
echo "ok: https://$addr/auth through the proxy (issuer from X-Forwarded-*), admin console from this host"

say 'setup through the wizard API: public name, break-glass admin, Built-in Keycloak, first administrator, Finish'
token=$(as_deploy "$dc exec -T core yoda-admin setup-token" | grep -Eo '[A-Z0-9]{4}(-[A-Z0-9]{4}){4}' | head -n 1)
[ -n "$token" ] || fail 'yoda-admin setup-token printed no token'
umask 077
openssl rand -base64 24 | tr -d '/+=' > "$work/admin-pw"
openssl rand -base64 24 | tr -d '/+=' > "$work/nurse-pw"
py "$here/keycloak-setup-e2e.py" setup --base "https://$addr" --cacert "$work/root.crt" --token "$token" --domain portal.example.org --admin somchai --admin-password-file "$work/admin-pw" ||
  fail 'the setup through the wizard API failed'

say 'the Yoda theme through the proxy: sign-in page, its CSS, the account console'
# check_theme <host>: the realm core configured shows Yoda's pages, and the CSS they link is served (not a 404).
check_theme() {
  h=$1
  rev=$(in_box 'sed -n "s/^YODA_KEYCLOAK_THEME_REV=//p" /srv/yoda/release.env | tail -n 1')
  [ -n "$rev" ] || fail 'release.env pins no YODA_KEYCLOAK_THEME_REV'
  q='client_id=yoda-portal&response_type=code&scope=openid&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256'
  code=$(curl -sS -o "$work/login.html" -w '%{http_code}' --cacert "$work/root.crt" --resolve "$h:443:$addr" "https://$h/auth/realms/yoda/protocol/openid-connect/auth?$q&redirect_uri=https%3A%2F%2F$h%2F")
  [ "$code" = 200 ] || fail "the sign-in page answered $code"
  grep -q 'class="yoda-html" lang="th"' "$work/login.html" || fail 'the sign-in page is not the Yoda theme in Thai'
  grep -q 'id="yoda-tagline"' "$work/login.html" || fail 'the sign-in page has no Yoda brand panel'
  css=$(grep -o 'href="/auth/resources/[^"]*/login/yoda/css/yoda\.css?v=[^"]*"' "$work/login.html" | head -n 1 | sed 's/^href="//; s/"$//')
  [ -n "$css" ] || fail 'the sign-in page links no Yoda CSS'
  case "$css" in *"?v=$rev") ;; *) fail "the Yoda CSS link does not carry the pinned theme revision $rev: $css" ;; esac
  code=$(curl -sS -o "$work/yoda.css" -w '%{http_code} %{content_type}' --cacert "$work/root.crt" --resolve "$h:443:$addr" "https://$h$css")
  case "$code" in '200 text/css'*) ;; *) fail "the Yoda CSS answered $code" ;; esac
  grep -q 'Yoda login theme' "$work/yoda.css" && grep -q -- '--yoda-nav: #0B2545' "$work/yoda.css" || fail 'the CSS served is not the Yoda theme'
  code=$(curl -sS -o "$work/account.html" -w '%{http_code}' --cacert "$work/root.crt" --resolve "$h:443:$addr" "https://$h/auth/realms/yoda/account/")
  [ "$code" = 200 ] || fail "the account console answered $code"
  acss=$(grep -o 'href="[^"]*/account/yoda/css/account\.css?v=[^"]*"' "$work/account.html" | head -n 1 | sed 's/^href="//; s/"$//')
  [ -n "$acss" ] || fail 'the account console does not link the Yoda CSS'
  code=$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$work/root.crt" --resolve "$h:443:$addr" "https://$h${acss#https://$h}")
  [ "$code" = 200 ] || fail "the account console's Yoda CSS answered $code"
  echo "ok: https://$h/auth serves the Yoda sign-in page (th), its CSS ($css) and the account console's"
}
check_theme portal.example.org

say 'a user added with kcadm (operations.md, section 4c) signs in through Keycloak'
nurse_pw=$(cat "$work/nurse-pw")
in_box "$dc exec -T keycloak sh -c '/opt/keycloak/bin/kcadm.sh config credentials --server http://127.0.0.1:8080/auth --realm master --user yoda-admin --password \"\$(cat /var/lib/yoda-keycloak/admin-password)\" > /dev/null && /opt/keycloak/bin/kcadm.sh create users -r yoda -s username=nurse1 -s enabled=true && /opt/keycloak/bin/kcadm.sh set-password -r yoda --username nurse1 --new-password $nurse_pw'" ||
  fail 'kcadm could not add nurse1'
issuer=https://portal.example.org/auth/realms/yoda
login() { # user password-file host
  py "$here/oidc-login.py" --issuer "https://$3/auth/realms/yoda" --client-id yoda-portal --redirect-uri "https://$3/" \
    --username "$1" --password-file "$2" --cacert "$work/root.crt" --resolve "$3:$addr"
}
login nurse1 "$work/nurse-pw" portal.example.org > "$work/nurse.json" || fail 'nurse1 could not sign in through Keycloak'
py "$here/keycloak-setup-e2e.py" claims --token-file "$work/nurse.json" --issuer "$issuer" --group /yoda-staff || fail 'the token claims are wrong'
py "$here/keycloak-setup-e2e.py" api --url https://portal.example.org/api/me --token-file "$work/nurse.json" --cacert "$work/root.crt" --resolve "portal.example.org:$addr" ||
  fail 'the Yoda API does not accept nurse1'
login somchai "$work/admin-pw" portal.example.org > "$work/admin.json" || fail 'the first administrator could not sign in'
py "$here/keycloak-setup-e2e.py" api --url https://portal.example.org/api/me --token-file "$work/admin.json" --cacert "$work/root.crt" --resolve "portal.example.org:$addr" --expect-admin ||
  fail 'the first administrator is not a Yoda admin'

say 'the daily backup dumps the Keycloak database too'
as_deploy "$dc run --rm backup --now" > "$work/backup.log" 2>&1 || { cat "$work/backup.log"; fail 'the backup failed'; }
expect "$work/backup.log" 'backup: keycloak database dumped'
in_box "$dc run --rm --entrypoint sh backup -c 'ls /backups'" | grep -q '^keycloak-[0-9]\{8\}-[0-9]\{4\}\.dump$' || fail 'no keycloak-<stamp>.dump in the backups'

say 'a new public name: Keycloak follows by itself'
py "$here/keycloak-setup-e2e.py" api --url https://portal.example.org/api/me --token-file "$work/admin.json" --cacert "$work/root.crt" --resolve "portal.example.org:$addr" --resolve "portal2.example.org:$addr" --apply-domain portal2.example.org ||
  fail 'the new public name was not applied'
i=0
until login nurse1 "$work/nurse-pw" portal2.example.org > "$work/nurse2.json" 2> "$work/login2.err"; do
  i=$((i + 1))
  [ "$i" -le 12 ] || { cat "$work/login2.err" >&2; fail 'no sign-in on portal2.example.org after the change'; }
  sleep 5
done
py "$here/keycloak-setup-e2e.py" claims --token-file "$work/nurse2.json" --issuer https://portal2.example.org/auth/realms/yoda --group /yoda-staff || fail 'the token on the new name is wrong'
i=0
until py "$here/keycloak-setup-e2e.py" api --url https://portal2.example.org/api/me --token-file "$work/nurse2.json" --cacert "$work/root.crt" --resolve "portal2.example.org:$addr" > /dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -le 12 ] || fail 'the Yoda API does not accept a token of the new name'
  sleep 5
done
echo 'ok: the Yoda API accepts a token of portal2.example.org'
! py "$here/keycloak-setup-e2e.py" api --url https://portal2.example.org/api/me --token-file "$work/nurse.json" --cacert "$work/root.crt" --resolve "portal2.example.org:$addr" > /dev/null 2>&1 ||
  fail 'a token of the old name is still accepted'
echo 'ok: a token of the old name is refused'

say 'upgrading keeps it (the one-liner again)'
rc=0
as_deploy "curl -fsSL $origin/releases/latest/download/install.sh | sh -s -- --yes --no-login --base-url '$origin/releases/{version}/' --image-prefix $prefix --dir /srv/yoda" > "$work/run3.log" 2>&1 || rc=$?
grep -E '^(install:|deploy:)' "$work/run3.log" | tail -n 20 || true
[ "$rc" -eq 0 ] || fail "the upgrade (repair) failed (exit $rc)"
expect "$work/run3.log" 'deploy: built-in Keycloak ready'
in_box 'grep -qx "COMPOSE_PROFILES=proxy,keycloak" /srv/yoda/release.env' || fail 'the upgrade dropped the keycloak profile'
login nurse1 "$work/nurse-pw" portal2.example.org > /dev/null || fail 'no sign-in after the upgrade'
echo 'ok: after the upgrade the built-in Keycloak runs and nurse1 still signs in'
check_theme portal2.example.org

echo
echo "keycloak-install: release $version installed with --with-keycloak on a fresh Ubuntu: Keycloak in production mode at /auth behind the proxy, setup finished through the API, a Keycloak user signed in (groups /yoda-staff, auth_time) and accepted by the API, its database backed up, a new public name followed, and an upgrade kept it"
