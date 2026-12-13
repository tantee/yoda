#!/bin/sh
# Security re-review 2 of PR #161, R1: bash 3.2 (macOS's /bin/bash, the shell a macOS runner's agent uses) ends
# `$( )` at the first `)` inside a heredoc's body, so a "commit message" heredoc can hide a command. The runner's
# reader therefore reads no heredoc (packages/shared readCommand, tested there). This is the control: in a real bash
# 3.2, both payloads run their hidden command. If they ever stop doing so, the test is wrong, not the fix.
set -eu
IMAGE='bash:3.2@sha256:c96e207d53f6a1cd1758e53319fb534940b0715547f0db50b498e36db743015a'
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
printf '%s\n' 'true -m "$(cat <<'"'"'EOF'"'"'' 'x' ')" ; touch /out/a ; echo "' 'EOF' ')"' > "$dir/p1.sh"
printf '%s\n' 'true -m "$(cat <<'"'"'EOF'"'"'' 'x)" ; touch /out/b ; echo "' 'EOF' ')"' > "$dir/p2.sh"
docker run --rm --network none -v "$dir:/out" "$IMAGE" bash -c 'bash --version | head -1; bash /out/p1.sh; bash /out/p2.sh; true'
for f in a b; do
  [ -e "$dir/$f" ] || { echo "heredoc-bash32: payload $f did not run its hidden command in bash 3.2" >&2; exit 1; }
done
echo 'heredoc-bash32: bash 3.2 runs both hidden commands (the reader refuses every heredoc)'
