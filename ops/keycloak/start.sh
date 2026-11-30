#!/bin/bash
# Starts the built-in Keycloak (the `keycloak` service of docker-compose.prod.yml, profile `keycloak`;
# docs/operations.md, section 4c). The release bundle ships this file (mounted read-only at /opt/yoda); nothing on
# the host edits it.
#
# The `init` service wrote the values into the keycloak-bootstrap volume (/var/lib/yoda-keycloak, read-only here):
# the database password, the master realm's first admin password, and the realm import that creates the `yoda`
# realm with core's service-account client. Keycloak reads no *_FILE variables, so they are exported here (never
# printed), and the import is copied to where `--import-realm` reads it (a realm that exists is never imported
# again). Production mode: `start`, with the build options (database, the /auth path, health) in the compose
# environment; Keycloak applies them on its first start in a new container.
set -euo pipefail
dir=${YODA_KEYCLOAK_STATE_DIR:-/var/lib/yoda-keycloak}
for f in db-password admin-password yoda-realm.json; do
  [[ -r $dir/$f ]] || { echo "keycloak: $dir/$f is missing: did the init service run with YODA_KEYCLOAK_ENABLED=true?" >&2; exit 1; }
done
KC_DB_PASSWORD=$(<"$dir/db-password")
KC_BOOTSTRAP_ADMIN_PASSWORD=$(<"$dir/admin-password")
export KC_DB_PASSWORD KC_BOOTSTRAP_ADMIN_PASSWORD
mkdir -p /opt/keycloak/data/import
cp "$dir/yoda-realm.json" /opt/keycloak/data/import/yoda-realm.json
chmod 600 /opt/keycloak/data/import/yoda-realm.json
exec /opt/keycloak/bin/kc.sh start --import-realm "$@"
