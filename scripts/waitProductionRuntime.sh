#!/usr/bin/env bash
# Wait for Docker, the exit-node tunnel, and the signed-in Riot API at boot.
set -euo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
LAB="${ROTATIONS_LAB_ROOT:-$(cd -- "$ROOT/../.." && pwd)}"
for ((attempt = 0; attempt < 36; attempt++)); do
    # Refresh group membership even when the user manager predates the grant.
    health=$(sg docker -c 'docker inspect --format "{{.State.Health.Status}}" rotations-ingestion-production' 2>/dev/null) || health=unavailable
    if [[ "$health" == healthy ]]; then
        echo 'Production Riot runtime is healthy; starting collection.'
        exit 0
    fi
    if (( attempt == 6 )) && [[ -x "$LAB/tools/venv/bin/python" ]]; then
        # Only repairs the observed missing-marker + Wine updater path failure.
        # Downloads remain inside the isolated container; ordinary boot is a no-op.
        if ! timeout --kill-after=30s 6m "$LAB/tools/venv/bin/python" "$ROOT/scripts/repairRiotUpdate.py"; then
            echo 'Riot update recovery failed; preserving ordinary readiness retries.' >&2
        fi
    fi
    if (( attempt % 6 == 0 )); then
        echo "Waiting for production Riot runtime (health: $health)."
    fi
    sleep 5
done
echo 'Production Riot runtime did not become healthy within 3 minutes.' >&2
exit 1
