#!/usr/bin/env bash
# Keeps the release bucket small: removes installers of old MendKit versions.
#   prune-r2.sh            removes versioned files of all but the newest $KEEP versions (default 2)
#   DRY_RUN=true prune-r2.sh   only says what it would remove
# Never touches the fixed "latest" files the website links to, the update feeds (latest*.yml),
# version.json, the signing keys, or the apt/ and rpm/ repository folders. Every version an update
# feed or version.json currently offers, and the version being published ($VERSION), is always kept,
# whatever KEEP says. If one of those files cannot be read, nothing is removed.
# Needs R2_ACCOUNT_ID, R2_BUCKET, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.
set -euo pipefail
: "${R2_ACCOUNT_ID:?}" "${R2_BUCKET:?}"
KEEP="${KEEP:-2}"
endpoint="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"

list=$(aws s3 ls "s3://$R2_BUCKET" --recursive --endpoint-url "$endpoint")
total() { awk 'NF>=4{s+=$3; n++} END{printf "%.2f GB (%d files)", s/1e9, n}'; }
echo "Bucket before: $(echo "$list" | total)"

# The versions installed copies and the website are pointed at now: each update feed (Windows, Mac and Linux
# can differ after a publish that stopped part-way) and version.json. One that is there but cannot be read
# means nothing is removed this time.
published=""
for f in $(echo "$list" | awk 'NF>=4{print $4}' | grep -E '^(latest[^/]*\.yml|version\.json)$' || true); do
  v=$(aws s3 cp "s3://$R2_BUCKET/$f" - --endpoint-url "$endpoint" 2>/dev/null | tr -d '\r' | sed -nE 's/^version: *["'"'"']?([0-9][^"'"'"' ]*).*/\1/p; s/^ *"version": *"([^"]+)".*/\1/p' | head -n 1 || true)
  if [ -z "$v" ]; then
    echo "::warning::Could not read the version from $f, so no old versions are removed this time."
    exit 0
  fi
  published="$published $v"
done
# Versioned installers sit at the top level: MendKit-Setup-1.2.3.exe, MendKit-1.2.3-x64.dmg(.blockmap) and so on.
re='^MendKit-(Setup-|Portable-)?([0-9]+\.[0-9]+\.[0-9]+)[-.]'
versions=$(echo "$list" | awk 'NF>=4 && $4 !~ /\//{print $4}' | sed -nE "s/$re.*/\2/p" | sort -uV)
keep=$( { echo "$versions" | tail -n "$KEEP"; for v in $published ${VERSION:-}; do echo "$v"; done; } | sed '/^$/d' | sort -uV)
echo "Versions in the bucket: $(echo $versions)"
echo "Keeping: $(echo $keep) (newest $KEEP; offered by the update feeds and version.json:${published:- none}${VERSION:+; being published: $VERSION})"

doomed=$(echo "$list" | awk 'NF>=4{print $3" "$4}' | while read -r size key; do
  case "$key" in */*) continue ;; esac
  v=$(echo "$key" | sed -nE "s/$re.*/\2/p")
  [ -n "$v" ] || continue
  echo "$keep" | grep -qxF "$v" && continue
  echo "$size $key"
done)
if [ -z "$doomed" ]; then echo "Nothing to remove."; exit 0; fi
echo "Removing $(echo "$doomed" | wc -l) files, $(echo "$doomed" | awk '{s+=$1} END{printf "%.2f GB", s/1e9}'):"
echo "$doomed" | awk '{printf "  %8.1f MB  %s\n", $1/1e6, $2}'
if [ "${DRY_RUN:-false}" = true ]; then echo "Dry run: nothing removed."; exit 0; fi
echo "$doomed" | while read -r _ key; do aws s3 rm "s3://$R2_BUCKET/$key" --endpoint-url "$endpoint" --only-show-errors; done
echo "Bucket after: $(aws s3 ls "s3://$R2_BUCKET" --recursive --endpoint-url "$endpoint" | total)"
