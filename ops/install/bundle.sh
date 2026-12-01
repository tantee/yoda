#!/bin/sh
# Builds the release bundle (installer proposal §3.4, D1), from the repository root. The GitHub release workflow
# (.github/workflows/release.yml) uploads these files as the GitHub Release's assets; the GitLab release-bundle job
# uploads the same directory to an internal mirror:
#
#   sh ops/install/bundle.sh <version> <image prefix> <out dir> [<digests file> [<extension crx>]]
#
# writes <out dir>/releases/<version>/:
#   yoda-<version>.tar.gz  the compose files, ops/deploy/deploy.sh, ops/install/install.sh, ops/proxy/Caddyfile
#                          (the optional built-in HTTPS proxy; its Caddy image is pinned by digest in
#                          docker-compose.prod.yml), ops/keycloak/ and infra/keycloak/themes/ (the optional built-in
#                          Keycloak's start script and login theme; its image is pinned there too), .env.example, CHANGELOG.md, docs/operations.md and bundle.env (YODA_IMAGE_PREFIX, YODA_VERSION, and
#                          with a digests file YODA_<NAME>_DIGEST for core, portal, runner and backup), and with
#                          an extension CRX, extension/yoda-reporter-<version>.crx (the signed Yoda Reporter package
#                          core serves to managed browsers: deploy directory ./extension, mounted read-only)
#   install.sh             the installer, also on its own (download it, check it, then run it), with
#                          RELEASE_VERSION='<version>' set, so it installs this release by default
#   install-runner.sh      the runner installer (ops/install/install-runner.sh), RELEASE_VERSION set the same way
#   yoda-runner-<version>.mjs  with RUNNER_MJS=<file> in the environment: the runner as one bundled file
#                          (pnpm --filter @yoda/runner build:standalone), which install-runner.sh installs
#   SHA256SUMS             all of the above
# The digests file has one line per image, "<name> sha256:<64 hex>", for all four: the manifest digests the release
# workflow pushed. They are signed with the bundle, and deploy.sh pins them in release.env, so a host runs exactly
# the images that were built for the release, whatever a registry tag later points to.
# The CRX is optional (a release without EXTENSION_CRX_KEY ships none; pass '' as the digests file to give a CRX
# without digests); it travels inside the tarball, so it is checksummed and signed with the rest. The release
# workflow verifies its signature (apps/extension/scripts/crx3.ts) before; here only its CRX3 magic is checked.
# The file names are the asset names install.sh downloads. Signing is a separate step (the release job):
# minisign -S -s <key> -m SHA256SUMS -t "yoda release <version>" writes SHA256SUMS.minisig, which install.sh
# verifies. No secret is read here.
# Reproducible with GNU tar (CI): sorted names, owner 0:0, fixed modes, every mtime = SOURCE_DATE_EPOCH (default:
# the last commit's time), gzip -n. Other tars (macOS) give the same contents, not the same bytes.
set -eu

[ $# -ge 3 ] && [ $# -le 5 ] || { echo 'usage: bundle.sh <version> <image prefix> <out dir> [<digests file> [<extension crx>]]' >&2; exit 2; }
version=$1
prefix=$2
out=$3
digests=${4:-}
crx=${5:-}
printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$' ||
  { echo "bundle: not a release version: $version" >&2; exit 2; }
case "$prefix" in
  '' | -* | *[!A-Za-z0-9._:/-]*) echo 'bundle: invalid image prefix' >&2; exit 2 ;;
esac

pins=''
if [ -n "$digests" ]; then
  [ -f "$digests" ] || { echo "bundle: $digests is missing" >&2; exit 1; }
  for name in core portal runner backup; do
    d=$(awk -v n="$name" '$1 == n { c++; d = $2 } END { if (c == 1) print d }' "$digests")
    printf '%s\n' "$d" | grep -Eqx 'sha256:[0-9a-f]{64}' ||
      { echo "bundle: $digests has no valid digest for $name (want: $name sha256:<64 hex>)" >&2; exit 2; }
    upper=$(printf '%s' "$name" | tr '[:lower:]' '[:upper:]')
    pins="${pins}YODA_${upper}_DIGEST=$d
"
  done
fi

runner=${RUNNER_MJS:-}
if [ -n "$runner" ]; then
  [ -f "$runner" ] || { echo "bundle: RUNNER_MJS: $runner is missing" >&2; exit 1; }
  [ "$(head -n 1 "$runner")" = '#!/usr/bin/env node' ] || { echo "bundle: $runner is not the bundled runner" >&2; exit 2; }
fi

if [ -n "$crx" ]; then
  [ -f "$crx" ] || { echo "bundle: $crx is missing" >&2; exit 1; }
  # "Cr24" then version 3 (u32 little-endian).
  [ "$(od -An -tx1 -N8 "$crx" | tr -d ' \n')" = 4372323403000000 ] ||
    { echo "bundle: $crx is not a CRX3 file" >&2; exit 2; }
fi

files='docker-compose.yml docker-compose.prod.yml ops/deploy/deploy.sh ops/install/install.sh ops/proxy/Caddyfile ops/keycloak/start.sh ops/keycloak/healthcheck.sh .env.example CHANGELOG.md docs/operations.md'
# The Yoda themes the built-in Keycloak mounts (infra/keycloak/themes, plain files; sorted for a stable tar).
themes=$(find infra/keycloak/themes -type f ! -name '.*' | LC_ALL=C sort | tr '\n' ' ')
[ -n "$themes" ] || { echo 'bundle: infra/keycloak/themes is missing (run from the repository root)' >&2; exit 1; }
files="$files $themes"
for f in $files; do
  [ -f "$f" ] || { echo "bundle: $f is missing (run from the repository root)" >&2; exit 1; }
done

dest="$out/releases/$version"
mkdir -p "$dest"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
for f in $files; do
  mkdir -p "$stage/$(dirname "$f")"
  cp "$f" "$stage/$f"
done
printf 'YODA_IMAGE_PREFIX=%s\nYODA_VERSION=%s\n%s' "$prefix" "$version" "$pins" > "$stage/bundle.env"
if [ -n "$crx" ]; then
  mkdir -p "$stage/extension"
  cp "$crx" "$stage/extension/yoda-reporter-$version.crx"
  files="$files extension/yoda-reporter-$version.crx"
fi
# The published install.sh (in the bundle and on its own) names its release: it installs that one by default, so
# the one-liner of release N never resolves N+1 (the version is checked above: safe in sed).
sed "s/^RELEASE_VERSION=''\$/RELEASE_VERSION='$version'/" ops/install/install.sh > "$stage/ops/install/install.sh"
grep -qx "RELEASE_VERSION='$version'" "$stage/ops/install/install.sh" ||
  { echo "bundle: ops/install/install.sh has no RELEASE_VERSION='' line to set" >&2; exit 1; }
find "$stage" -type d -exec chmod 0755 {} +
find "$stage" -type f -exec chmod 0644 {} +
chmod 0755 "$stage/ops/deploy/deploy.sh" "$stage/ops/install/install.sh" "$stage/ops/keycloak/start.sh" "$stage/ops/keycloak/healthcheck.sh"

epoch=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct 2>/dev/null || date +%s)}
case "$epoch" in
  '' | *[!0-9]*) echo 'bundle: SOURCE_DATE_EPOCH must be a Unix time' >&2; exit 2 ;;
esac
# Plain files only (no macOS metadata). No pipe: a failed tar must fail the build.
# shellcheck disable=SC2086 # $files is a fixed list of plain paths
if tar --version 2>/dev/null | grep -q 'GNU tar'; then
  (cd "$stage" && tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$epoch" --format=gnu \
    -cf bundle.tar bundle.env $files)
else
  (cd "$stage" && COPYFILE_DISABLE=1 tar -cf bundle.tar bundle.env $files)
fi
gzip -n -9 "$stage/bundle.tar"
mv "$stage/bundle.tar.gz" "$dest/yoda-$version.tar.gz"
cp "$stage/ops/install/install.sh" "$dest/install.sh"
sed "s/^RELEASE_VERSION=''\$/RELEASE_VERSION='$version'/" ops/install/install-runner.sh > "$dest/install-runner.sh"
grep -qx "RELEASE_VERSION='$version'" "$dest/install-runner.sh" ||
  { echo "bundle: ops/install/install-runner.sh has no RELEASE_VERSION='' line to set" >&2; exit 1; }
chmod 0755 "$dest/install-runner.sh"
assets="yoda-$version.tar.gz install.sh install-runner.sh"
if [ -n "$runner" ]; then
  cp "$runner" "$dest/yoda-runner-$version.mjs"
  chmod 0644 "$dest/yoda-runner-$version.mjs"
  assets="$assets yoda-runner-$version.mjs"
fi

cd "$dest"
# shellcheck disable=SC2086 # $assets is a fixed list of plain names
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum $assets > SHA256SUMS
else
  shasum -a 256 $assets > SHA256SUMS
fi
echo "bundle: $dest"
cat SHA256SUMS
