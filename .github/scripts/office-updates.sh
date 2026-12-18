#!/bin/sh
# Lists the Debian security updates an office image lacks (security review of PR #198, M1; office-updates.yml).
# Runs the image as root, with the network, on the CI runner only (the runner's sandbox never gives it one), and asks
# apt what Debian's security archive has newer than what the image has installed. Prints one line per package
# ("<package> <installed> -> <available>") and nothing when the image is current.
#
# Usage: office-updates.sh <image>
set -eu
[ $# -eq 1 ] || { echo "usage: $0 <image>" >&2; exit 2; }
out=$(docker run --rm --user 0:0 --entrypoint sh "$1" -c 'apt-get update -qq > /dev/null && apt-get -s -o Debug::NoLocking=1 dist-upgrade')
printf '%s\n' "$out" | sed -n 's/^Inst \([^ ]*\) \[\([^]]*\)\] (\([^ ]*\) \(.*\)$/\1 \2 -> \3 \4/p' | grep -E -- '-[Ss]ecurity' |
  sed 's/ Debian-Security.*$//; s/ \[[^]]*\])$//; s/)$//' | LC_ALL=C sort -u || true
