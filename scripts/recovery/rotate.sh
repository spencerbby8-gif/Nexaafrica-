#!/usr/bin/env bash
# Install on a private host as a daily cron job. Requires a dedicated private
# rclone directory. Never use a shared prefix. Delete only exact archive names.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
: "${PRIVATE_REMOTE:?dedicated rclone remote:path required}"
[[ $PRIVATE_REMOTE =~ ^[a-zA-Z0-9_-]+:[a-zA-Z0-9_/-]+$ ]]
work=$(mktemp -d); trap 'rm -rf -- "$work"' EXIT
name=$(bash backup.sh "$work")
rclone copy "$work/$name" "$PRIVATE_REMOTE/$name" --immutable
rclone check --download "$work/$name" "$PRIVATE_REMOTE/$name"
# Pruning is opt-in and only after a successful off-host verification. Keep
# at least 7 generations and never delete an archive younger than 14 days.
if [[ ${PRUNE_VERIFIED:-no} == yes ]]; then
  cutoff=$(date -u -d '14 days ago' +%Y%m%dT%H%M%SZ)
  rclone lsf --dirs-only "$PRIVATE_REMOTE" | grep -E '^nexa-[0-9]{8}T[0-9]{6}Z-[[:alnum:]]{8}/$' | sort -r | tail -n +8 > "$work/old"
  while read -r dir; do
    if [[ ${dir:5:16} < $cutoff ]]; then
      rclone deletefile "$PRIVATE_REMOTE/${dir}database.age"
      rclone deletefile "$PRIVATE_REMOTE/${dir}SHA256SUMS"
      rclone rmdir "$PRIVATE_REMOTE/$dir"
    fi
  done < "$work/old"
fi
