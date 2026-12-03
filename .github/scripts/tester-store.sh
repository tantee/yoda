#!/bin/sh
# Sends a release's Yoda Tester store zip to the Chrome Web Store and Edge Add-ons, each only when the package changed
# since the version last sent to that store (docs/releasing.md, "Only when the extension changed"). Run by the
# release workflow's stores job and by the Stores workflow, in the `release` environment.
#
# Usage: tester-store.sh <tag> <store zip> <out dir> [--force]
#   Env: GH_TOKEN (contents: write: it uploads a release asset), GITHUB_REPOSITORY, the stores' secrets.
#
# The record of what was sent is extension-store-state.json, a GitHub Release asset (never a secret). This reads the
# one on the newest final release that has it (none: every store gets the package), runs `store.ts send`, and
# uploads the new record to the newest of that release and <tag> (replacing it there), even when a store failed.
# Leaves <out dir>/summary.md (appended to the job summary) and <out dir>/notes.md (for the release notes), and
# exits 1 when a store failed.
set -eu

[ $# -eq 3 ] || { [ $# -eq 4 ] && [ "$4" = --force ]; } || { echo "usage: $0 <tag> <store zip> <out dir> [--force]" >&2; exit 2; }
tag=$1
zip=$2
out=$3
force=${4:-}
repo=$GITHUB_REPOSITORY
asset=extension-store-state.json
final='v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
printf '%s\n' "$tag" | grep -Eqx "$final" || { echo "::error::Not a final release tag: $tag" >&2; exit 1; }
[ -s "$zip" ] || { echo "::error::No store zip: $zip" >&2; exit 1; }
mkdir -p "$out/prev"

# The newest final release carrying the record. A failing API call fails the run: an unread record is never "none"
# (that would send an unchanged package to review).
tags=$(gh api "repos/$repo/releases?per_page=100" --paginate \
  --jq ".[] | select(.draft == false and .prerelease == false) | select(any(.assets[]; .name == \"$asset\")) | .tag_name")
source=$(printf '%s\n' "$tags" | grep -Ex "$final" | sort -V | tail -n 1 || true)
prev=-
if [ -n "$source" ]; then
  gh release download "$source" --repo "$repo" --pattern "$asset" --dir "$out/prev" --clobber
  prev="$out/prev/$asset"
  echo "Last record: $asset on $source"
else
  echo "No $asset on any final release yet: every store gets this package."
fi
# Where the new record goes: the newest of the two, so the next run finds it.
target=$(printf '%s\n' "$tag" ${source:+"$source"} | sort -V | tail -n 1)

status=0
apps/extension/node_modules/.bin/tsx apps/extension/scripts/store.ts send "$zip" "${tag#v}" "$prev" "$out" ${force:+"$force"} || status=$?
if [ -f "$out/$asset" ]; then
  gh release upload "$target" --repo "$repo" --clobber "$out/$asset"
  echo "Recorded $asset on $target"
fi
if [ -f "$out/summary.md" ] && [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  { printf '### Yoda Tester in the stores (%s)\n\n' "$tag"; cat "$out/summary.md"; } >> "$GITHUB_STEP_SUMMARY"
fi
exit "$status"
