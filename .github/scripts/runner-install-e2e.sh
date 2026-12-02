#!/bin/sh
# The runner's one-line install on a fresh Ubuntu, end to end, against a dry run's signed release directory and a stub
# core (.github/workflows/release.yml, job runner-install; dry runs only):
#
#   sh .github/scripts/runner-install-e2e.sh <version> <release dir>
#
# with UBUNTU_IMAGE (ubuntu:24.04, pinned by digest) and YODA_RELEASE_PUBKEY (the dry run's throwaway public key).
# .github/scripts/runner-stub-core.mjs serves the release files and stands in for Yoda (pairing code ABCD-2345,
# /api/runner/info, core's MCP tools with one analyze-repo task). A container of that image on the host network
# starts with only curl, ca-certificates and sudo, and a user `dev` with sudo; as `dev` it runs the one-liner:
#
#   curl -fsSL <stub>/releases/<v>/install-runner.sh | sh -s -- --yes --executor none --base-url <stub>/releases/{version}/ --pair <stub> ABCD-2345
#
# which must report Node.js and git missing, install git (apt, sudo) and Node.js (nodejs.org, private copy), verify
# the signature and checksum, install `yoda-runner`, pair (the token stored 0600, never printed), and try the
# service (no systemd in a container: it says so and goes on). Then the plain one-liner again (no --yes, no --pair,
# no terminal), over an installed runner made to look older, must upgrade in place: no question, no setup or pairing,
# the config byte for byte the same, `yoda-runner version` the release's, and "upgraded yoda-runner X → Y" with the
# instances and a doctor summary. Then, with the dev-only fake executor in place of an agent CLI, `yoda-runner start`
# must claim the stub task, work it in a clone of the stub's repo and submit it.
# Needs docker and node on the runner.
set -eu

[ $# -eq 2 ] || { echo 'usage: runner-install-e2e.sh <version> <release dir>' >&2; exit 2; }
version=$1
rel=$2
image=${UBUNTU_IMAGE:?UBUNTU_IMAGE (ubuntu:24.04@sha256:...) is required}
: "${YODA_RELEASE_PUBKEY:?YODA_RELEASE_PUBKEY (the dry run public key) is required}"
for f in install-runner.sh "yoda-runner-$version.mjs" SHA256SUMS SHA256SUMS.minisig; do
  [ -f "$rel/$f" ] || { echo "runner-install: $rel/$f is missing" >&2; exit 1; }
done

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
name="yoda-runner-install-$$"
port=18090
pid=''
cleanup() {
  docker rm -f -v "$name" >/dev/null 2>&1 || true
  [ -z "$pid" ] || kill "$pid" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
fail() {
  echo "runner-install: FAILED: $*" >&2
  [ ! -f "$work/state" ] || { echo '--- stub core calls:' >&2; cat "$work/state" >&2; }
  exit 1
}
say() { printf '\n=== %s\n' "$*"; }

mkdir -p "$work/www/$version"
cp "$rel/install-runner.sh" "$rel/yoda-runner-$version.mjs" "$rel/SHA256SUMS" "$rel/SHA256SUMS.minisig" "$work/www/$version/"
: > "$work/state"
node "$here/runner-stub-core.mjs" "$port" "$work/www" "$work/state" 'file:///srv/git/demo/app.git' > "$work/stub.log" 2>&1 &
pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  curl -fsS -o /dev/null "http://127.0.0.1:$port/releases/$version/SHA256SUMS" 2>/dev/null && break
  sleep 1
done
stub="http://127.0.0.1:$port"

say 'a fresh Ubuntu with curl and sudo, a user dev, and a git repository for the stub task'
docker run -d --name "$name" --network host -e YODA_RELEASE_PUBKEY "$image" sleep infinity > /dev/null
docker exec "$name" sh -euc '
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends curl ca-certificates sudo > /dev/null
  useradd -m -s /bin/bash dev
  echo "dev ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/dev
'

say 'the one-liner, as dev'
docker exec -u dev -e YODA_RELEASE_PUBKEY -e YODA_TTY= -w /home/dev "$name" sh -c \
  "curl -fsSL '$stub/releases/$version/install-runner.sh' | sh -s -- --yes --executor none --base-url '$stub/releases/{version}/' --pair '$stub' ABCD-2345" \
  > "$work/install.log" 2>&1 || { cat "$work/install.log" >&2; fail 'install-runner.sh failed'; }
cat "$work/install.log"
for line in \
  'install-runner: missing:' \
  'install-runner: signature and checksum OK' \
  "yoda-runner $version installed" \
  'yoda-runner: paired with the runner "e2e runner"' \
  'yoda-runner: connected to http://127.0.0.1:18090/api as "e2e runner"' \
  'systemd --user is not available here'; do
  grep -qF "$line" "$work/install.log" || fail "the install log lacks: $line"
done
grep -q 'Node.js: needs 22 or later' "$work/install.log" || fail 'Node.js was not reported missing'
grep -q '  - git: not found' "$work/install.log" || fail 'git was not reported missing'
! grep -q 'yoda_rt_e2e' "$work/install.log" || fail 'the install printed the runner token'
grep -qx 'paired' "$work/state" || fail 'the stub saw no pairing'

say 'the config: private, the stub repo picked from /runner/info'
mode=$(docker exec -u dev "$name" stat -c %a /home/dev/.config/yoda-runner/config.json)
[ "$mode" = 600 ] || fail "config.json is $mode, not 600"
docker exec -u dev "$name" /home/dev/.local/bin/yoda-runner config show | tee "$work/config.json"
grep -q '"git.example.invalid/demo/app"' "$work/config.json" || fail 'setup did not configure the stub repo'
! grep -q 'yoda_rt_e2e' "$work/config.json" || fail 'config show printed the token'

say 'the plain one-liner again upgrades in place: no question, no setup, the config kept'
# The installed runner is made to report an older version (the dry run has one signed release), so the rerun must
# replace it with the release's. A dry run is 0.0.0-dryrun.<n>: only another 0.0.0 pre-release is not newer.
docker exec -u dev "$name" sh -euc "
  f=\$HOME/.local/lib/yoda-runner/yoda-runner.mjs
  sed -i 's/\"$version\"/\"0.0.0-old\"/' \"\$f\"
  [ \"\$(\$HOME/.local/bin/yoda-runner version)\" = 0.0.0-old ]
"
before=$(docker exec -u dev "$name" sha256sum /home/dev/.config/yoda-runner/config.json)
pairs_before=$(grep -cx 'paired' "$work/state")
docker exec -u dev -e YODA_RELEASE_PUBKEY -e YODA_TTY= -w /home/dev "$name" sh -c \
  "curl -fsSL '$stub/releases/$version/install-runner.sh' | sh -s -- --base-url '$stub/releases/{version}/'" \
  > "$work/upgrade.log" 2>&1 || { cat "$work/upgrade.log" >&2; fail 'the rerun of install-runner.sh failed'; }
cat "$work/upgrade.log"
for line in \
  'upgrading in place' \
  'install-runner: signature and checksum OK' \
  "install-runner: upgraded yoda-runner 0.0.0-old → $version" \
  'install-runner: instances:' \
  'default	http://127.0.0.1:18090/api' \
  'install-runner: yoda-runner doctor:'; do
  grep -qF "$line" "$work/upgrade.log" || fail "the upgrade log lacks: $line"
done
! grep -qE '\[y/N\]|no terminal|paired with|connected to|background service \(|There is no terminal' "$work/upgrade.log" ||
  fail 'the rerun asked a question, or ran setup or pairing'
! grep -q 'yoda_rt_e2e' "$work/upgrade.log" || fail 'the upgrade printed the runner token'
[ "$(docker exec -u dev "$name" sha256sum /home/dev/.config/yoda-runner/config.json)" = "$before" ] || fail 'the upgrade changed the config'
[ "$(grep -cx 'paired' "$work/state")" = "$pairs_before" ] || fail 'the upgrade paired again'
got=$(docker exec -u dev "$name" /home/dev/.local/bin/yoda-runner version)
[ "$got" = "$version" ] || fail "after the upgrade, yoda-runner version is $got, not $version"

say 'a bare repository for demo/app, and the fake executor in place of an agent CLI (dev only)'
docker exec "$name" sh -euc '
  mkdir -p /srv/git/demo && git init -q --bare -b main /srv/git/demo/app.git
  git init -q -b main /tmp/seed && cd /tmp/seed && echo "# Demo" > README.md
  git -c user.name=seed -c user.email=seed@example.invalid add README.md
  git -c user.name=seed -c user.email=seed@example.invalid commit -q -m init
  git push -q /srv/git/demo/app.git main && chown -R dev /srv/git
'
docker exec -u dev "$name" sh -euc '
  git config --global user.name "e2e runner" && git config --global user.email runner@example.invalid
  c=$HOME/.config/yoda-runner/config.json
  ~/.local/lib/yoda-runner/node/bin/node -e "const fs=require(\"fs\");const c=JSON.parse(fs.readFileSync(process.argv[1]));c.executor=\"fake\";fs.writeFileSync(process.argv[1],JSON.stringify(c,null,2))" "$c"
'
docker exec -u dev "$name" /home/dev/.local/bin/yoda-runner doctor > "$work/doctor.log" 2>&1 || :
cat "$work/doctor.log"
grep -qF '[default] token: http://127.0.0.1:18090/api: runner "e2e runner"' "$work/doctor.log" || fail 'doctor did not accept the token'
grep -qF 'demo/app: file:///srv/git/demo/app.git reachable' "$work/doctor.log" || fail 'doctor could not reach the repo'

say 'yoda-runner start claims the stub task, works it and submits'
docker exec -u dev -d "$name" sh -c '"$HOME"/.local/bin/yoda-runner start > /tmp/runner.log 2>&1'
for _ in $(seq 1 60); do
  grep -qx 'tool submit_result' "$work/state" && break
  sleep 1
done
docker exec "$name" cat /tmp/runner.log || :
grep -qx 'tool claim_task' "$work/state" || fail 'the runner claimed no task'
grep -qx 'tool get_context_pack' "$work/state" || fail 'the runner did not read the context pack'
grep -qx 'tool submit_result' "$work/state" || fail 'the runner did not submit the stub task'
! grep -q '^not acceptable' "$work/state" || fail 'the runner sent an MCP request without Accept: application/json, text/event-stream'
say 'runner-install: OK'
