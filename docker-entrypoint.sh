#!/bin/sh
set -eu

# Apply container defaults after honoring existing deployment overrides.
export AI_REMOTE_CACHE="${AI_REMOTE_CACHE-${CLAUDE_REMOTE_CACHE-/data/archive}}"
export AI_DISABLE_LOCAL="${AI_DISABLE_LOCAL-${CLAUDE_DISABLE_LOCAL-1}}"

# An operator can opt in on the persistent volume without changing auth settings.
if [ -d /data/wallet ]; then
  export AI_WALLET_DIR="${AI_WALLET_DIR-/data/wallet}"
fi

mkdir -p /data/archive /data/.ssh
chmod 700 /data/.ssh

# Bootstrap a dedicated deploy key into the persistent volume on first deploy.
# The bootstrap env can be removed after the volume has been verified.
if [ -n "${SESSION_SSH_PRIVATE_KEY_B64:-}" ]; then
  printf '%s' "$SESSION_SSH_PRIVATE_KEY_B64" | base64 -d > /data/.ssh/id_ed25519.new
  chmod 600 /data/.ssh/id_ed25519.new
  mv /data/.ssh/id_ed25519.new /data/.ssh/id_ed25519
fi

# Seed the durable Dokploy archive from the Mini's existing append-only archive
# exactly once. Interrupted copies remain resumable; the marker is written only
# after rsync succeeds. Subsequent app syncs pull new files from each live host.
if [ -n "${ARCHIVE_BOOTSTRAP_SOURCE:-}" ] && [ ! -f /data/.archive-bootstrapped ]; then
  rsync -az --partial --timeout=60 \
    -e 'ssh -i /data/.ssh/id_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/data/.ssh/known_hosts' \
    "$ARCHIVE_BOOTSTRAP_SOURCE" /data/archive/
  touch /data/.archive-bootstrapped
fi

exec "$@"
