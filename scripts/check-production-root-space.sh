#!/usr/bin/env bash
set -euo pipefail

available_kib=$(LC_ALL=C df -Pk / | awk 'NR == 2 {print $4}')
test -n "$available_kib"
threshold_kib=$((10 * 1024 * 1024))
if (( available_kib < threshold_kib )); then
    message=$(awk -v kib="$available_kib" 'BEGIN {
        printf "System disk / has %.1f GiB available (threshold 10 GiB)", kib / (1024 * 1024)
    }')
    if [[ "${1:-}" == "--journal" ]]; then
        logger -p daemon.warning -t llmroute-root-space -- "$message"
    else
        printf 'WARNING: %s\n' "$message" >&2
    fi
elif [[ "${1:-}" != "--journal" ]]; then
    df -h /
fi
