#!/usr/bin/env bash
# Keep the current Portal image, one explicit rollback image, the newest
# PostgreSQL dump, and the newest production .env backup.
set -euo pipefail
umask 077

ROLLBACK_TAG=${1:-}
CONTAINER=silkroadai-portal
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ENV_DIR=/opt/silkroadai-portal
DB_DIR=/opt/backups/silkroadai-portal

if [[ -z "$ROLLBACK_TAG" ]]; then
    echo "usage: $0 silkroadai-portal-portal:rollback-<timestamp>" >&2
    exit 2
fi

CURRENT_REF=$(docker inspect -f '{{.Config.Image}}' "$CONTAINER")
CURRENT_ID=$(docker inspect -f '{{.Image}}' "$CONTAINER")
ROLLBACK_ID=$(docker image inspect -f '{{.Id}}' "$ROLLBACK_TAG")
[[ -n "$CURRENT_REF" && -n "$CURRENT_ID" && -n "$ROLLBACK_ID" ]]
test "$(docker inspect -f '{{.State.Running}}' "$CONTAINER")" = true
test -r "$SCRIPT_DIR/check-production-root-space.sh"
CONTAINER_IDS=$(docker ps -aq)
test -n "$CONTAINER_IDS"
REFERENCED_IMAGES=$(printf '%s\n' "$CONTAINER_IDS" | xargs docker inspect -f '{{.Image}}')
images=$(docker image ls --no-trunc --format $'{{.Repository}}\t{{.Tag}}\t{{.ID}}')

prune_oldest() {
    local directory=$1
    local pattern=$2
    local label=$3
    local pruned=0
    local old_files
    old_files=$(find "$directory" -maxdepth 1 -type f -name "$pattern" -printf '%T@ %p\n' \
        | sort -nr \
        | sed '1d; s/^[^ ]* //')
    while IFS= read -r old_file; do
        [ -n "$old_file" ] || continue
        rm -f -- "$old_file"
        pruned=$((pruned + 1))
    done <<< "$old_files"
    echo "pruned $pruned old $label backup(s); retention=1"
}

prune_oldest "$DB_DIR" 'portal-*.sql.gz' 'database'
prune_oldest "$ENV_DIR" '.env.bak*' 'environment'

# Keep the running and rollback versions and images referenced by other containers.
removed=0
while IFS=$'\t' read -r repository tag image_id; do
    [ -n "$repository" ] || continue
    ref="$repository:$tag"
    case "$repository" in
        silkroadai-portal-*|llmroute-portal*) ;;
        *) continue ;;
    esac
    if [[ "$image_id" == "$CURRENT_ID" || "$image_id" == "$ROLLBACK_ID" || "$tag" == "<none>" ]]; then
        continue
    fi
    if printf '%s\n' "$REFERENCED_IMAGES" | grep -Fxq -- "$image_id"; then
        echo "kept $ref because a container still references it"
        continue
    fi
    docker image rm --no-prune "$ref" >/dev/null
    removed=$((removed + 1))
done <<< "$images"

echo "removed $removed old Portal image tag(s); kept current=$CURRENT_REF rollback=$ROLLBACK_TAG"
echo "running image=$CURRENT_ID rollback image=$ROLLBACK_ID"
bash "$SCRIPT_DIR/check-production-root-space.sh"
