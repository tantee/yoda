#!/bin/sh
# The built-in Keycloak's directory end to end (System settings → Sign-in → Directory, docs/operations.md section 4c):
# the pinned Keycloak image started by the shipped ops/keycloak/start.sh, with the keycloak-truststore folder as in
# docker-compose.prod.yml, and a throwaway OpenLDAP (.github/scripts/keycloak-ldap/) with TLS from a test CA made
# here. Then apps/core/test/keycloak-ldap.e2e.test.ts drives core's own code (keycloak/directory.ts, truststore.ts)
# against them: tests and their errors, save, the users DN check, staff by group, employee ID, syncs, the CA upload
# and the restart Yoda asks for, a sign-in with a directory password, and turning it off. Then
# apps/core/test/accounts.e2e.test.ts: Admin → People's accounts (keycloak/accounts.ts) against the same Keycloak.
#
# AD's other bind names (a UPN, DOMAIN\name) go through keycloak-ldap/bind-proxy.mjs, which binds them as AD does.
#
# Local test containers only, on their own Docker network; every password is generated here, every name a
# placeholder. Needs docker, openssl, node and the workspace's dependencies (pnpm install).
#
#   sh .github/scripts/keycloak-ldap-e2e.sh
set -eu

root=$(cd "$(dirname "$0")/../.." && pwd)
here="$root/.github/scripts"
image=$(sed -n 's/^    image: \(quay.io\/keycloak\/keycloak:[^ ]*\)$/\1/p' "$root/docker-compose.prod.yml" | head -n 1)
[ -n "$image" ] || { echo "keycloak-ldap-e2e: no Keycloak image in docker-compose.prod.yml" >&2; exit 1; }
port=${KEYCLOAK_LDAP_E2E_PORT:-18089}
net=yoda-kc-ldap-e2e
kc=yoda-kc-ldap-e2e-keycloak
ldap=yoda-kc-ldap-e2e-ldap
proxy=yoda-kc-ldap-e2e-adproxy
work=$(mktemp -d)
gen() { openssl rand -hex 16; }

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- keycloak log (tail)" >&2
    docker logs --tail 80 "$kc" >&2 2>&1 || true
    echo "--- ldap log (tail)" >&2
    docker logs --tail 30 "$ldap" >&2 2>&1 || true
  fi
  docker rm -f "$kc" "$ldap" "$proxy" > /dev/null 2>&1 || true
  docker network rm "$net" > /dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT INT TERM

# A test CA and the directory's certificate (ldap.test), valid for two days; the keys stay in the temp folder.
mkdir -p "$work/certs" "$work/kcboot" "$work/trust/certs"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/certs/ca.key" -out "$work/certs/ca.pem" -days 2 \
  -subj '/CN=Yoda e2e Directory CA' -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' 2> /dev/null
openssl req -newkey rsa:2048 -nodes -keyout "$work/certs/server.key" -out "$work/certs/server.csr" -subj '/CN=ldap.test' 2> /dev/null
printf 'subjectAltName=DNS:ldap.test\nextendedKeyUsage=serverAuth\n' > "$work/certs/ext.cnf"
openssl x509 -req -in "$work/certs/server.csr" -CA "$work/certs/ca.pem" -CAkey "$work/certs/ca.key" -CAcreateserial \
  -out "$work/certs/server.pem" -days 2 -extfile "$work/certs/ext.cnf" 2> /dev/null
chmod 644 "$work/certs/"*

root_pw=$(gen)
bind_pw=$(gen)
user_pw=$(gen)
secret=$(gen)
admin_pw=$(gen)

# The realm import init would write (core's own function), and the bootstrap values start.sh reads.
"$root/apps/core/node_modules/.bin/tsx" -e "import('$root/apps/core/src/init.ts').then((m) => process.stdout.write(m.keycloakRealmImport(process.argv[1])))" "$secret" > "$work/kcboot/yoda-realm.json"
printf '%s' "$(gen)" > "$work/kcboot/db-password"
printf '%s' "$admin_pw" > "$work/kcboot/admin-password"
# As in the volumes: Keycloak (uid 1000) reads them; core (here: this runner) writes the truststore.
chmod 755 "$work" "$work/kcboot" "$work/trust" "$work/trust/certs"
chmod 644 "$work/kcboot/"*

docker build -q -t yoda-e2e-ldap "$here/keycloak-ldap" > /dev/null
docker network create "$net" > /dev/null
docker run -d --name "$ldap" --network "$net" --network-alias ldap.test -v "$work/certs:/certs:ro" \
  -e LDAP_ROOT_PASSWORD="$root_pw" -e LDAP_BIND_PASSWORD="$bind_pw" -e LDAP_USER_PASSWORD="$user_pw" yoda-e2e-ldap > /dev/null

# AD's other bind names (a UPN, DOMAIN\name) in front of the same directory, as ad.test (bind-proxy.mjs).
thai_dn='cn=สมชาย ใจดี,ou=New User,dc=example,dc=org'
docker run -d --name "$proxy" --network "$net" --network-alias ad.test -v "$here/keycloak-ldap/bind-proxy.mjs:/bind-proxy.mjs:ro" \
  -e UPSTREAM=ldap.test:389 \
  -e "BIND_NAMES=yoda-bind@example.org=cn=yoda-bind,ou=Services,dc=example,dc=org;EXAMPLE\\yoda-bind=cn=yoda-bind,ou=Services,dc=example,dc=org;014281@example.org=$thai_dn;EXAMPLE\\014281=$thai_dn" \
  node:22-bookworm-slim node /bind-proxy.mjs > /dev/null

# The keycloak service of docker-compose.prod.yml, but on the dev-file database (no Postgres) and a published port.
docker run -d --name "$kc" --network "$net" --restart unless-stopped -p "127.0.0.1:$port:8080" \
  -e KC_DB=dev-file -e KC_HTTP_ENABLED=true -e KC_HTTP_PORT=8080 -e KC_HTTP_RELATIVE_PATH=/auth -e KC_HEALTH_ENABLED=true \
  -e KC_HOSTNAME_STRICT=false -e KC_BOOTSTRAP_ADMIN_USERNAME=yoda-admin -e YODA_KEYCLOAK_STATE_DIR=/var/lib/yoda-keycloak \
  -e KC_TRUSTSTORE_PATHS=/opt/yoda-truststore/certs -e YODA_KEYCLOAK_TRUSTSTORE_DIR=/opt/yoda-truststore \
  -v "$work/kcboot:/var/lib/yoda-keycloak:ro" -v "$work/trust:/opt/yoda-truststore:ro" -v "$root/ops/keycloak:/opt/yoda:ro" \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --entrypoint /bin/bash "$image" /opt/yoda/start.sh > /dev/null

i=0
until curl -fsS "http://127.0.0.1:$port/auth/realms/yoda" > /dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -lt 100 ] || { echo "keycloak-ldap-e2e: Keycloak did not start" >&2; exit 1; }
  sleep 3
done
echo "ok: Keycloak and the test directory are up"

cd "$root/apps/core"
KEYCLOAK_LDAP_E2E=1 \
  E2E_KC_URL="http://127.0.0.1:$port/auth" \
  E2E_KC_SECRET="$secret" \
  E2E_KC_CONTAINER="$kc" \
  E2E_LDAP_CONTAINER="$ldap" \
  E2E_TRUST_DIR="$work/trust" \
  E2E_CA_PEM="$work/certs/ca.pem" \
  E2E_BIND_PW="$bind_pw" \
  E2E_ROOT_PW="$root_pw" \
  E2E_USER_PW="$user_pw" \
  ../../node_modules/.bin/vitest run --project core test/keycloak-ldap.e2e.test.ts
# Admin → People's accounts (1.104.0) against the same Keycloak, after the directory test (never at the same time).
KEYCLOAK_LDAP_E2E=1 \
  E2E_KC_URL="http://127.0.0.1:$port/auth" \
  E2E_KC_SECRET="$secret" \
  ../../node_modules/.bin/vitest run --project core test/accounts.e2e.test.ts
