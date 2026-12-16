#!/usr/bin/env bash
# Calls deploy/deploy.sh on the server over SSH from GitHub Actions (deploy.yml, promote.yml).
#
#   .github/scripts/remote-deploy.sh deploy <commit> | rollback | status
#
# Environment: SSH_KEY (private key), SSH_HOST, SSH_KNOWN_HOSTS (ssh-keyscan output; the server's
# key is pinned, unknown servers are refused), optional SSH_PORT and GHCR_TOKEN.
# The server's authorized_keys command= restriction only runs deploy.sh; the command here reaches
# it as SSH_ORIGINAL_COMMAND. GHCR_TOKEN is the first line of stdin, so it never appears on a
# command line or on the server's disk.
set -euo pipefail

: "${SSH_KEY:?SSH_KEY secret is not set}"
: "${SSH_HOST:?SSH_HOST secret is not set}"
: "${SSH_KNOWN_HOSTS:?SSH_KNOWN_HOSTS secret is not set}"

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
printf '%s\n' "$SSH_KEY" >"$dir/key"
chmod 600 "$dir/key"
printf '%s\n' "$SSH_KNOWN_HOSTS" >"$dir/known_hosts"

printf '%s\n' "${GHCR_TOKEN:-}" | ssh \
  -i "$dir/key" \
  -p "${SSH_PORT:-22}" \
  -o IdentitiesOnly=yes \
  -o BatchMode=yes \
  -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile="$dir/known_hosts" \
  -o ConnectTimeout=20 \
  -o ServerAliveInterval=30 \
  "deploy@$SSH_HOST" "$*"
