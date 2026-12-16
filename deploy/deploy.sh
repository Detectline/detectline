#!/usr/bin/env bash
# Detectline deploy script, the same on staging and production; runs on the server from
# /opt/detectline (docs/ARCHITECTURE.md, "Deployment").
#
#   deploy/deploy.sh deploy <sha>   # images CI pushed to GHCR: schema, start, health check
#   deploy/deploy.sh rollback       # back to the previous successful release
#   deploy/deploy.sh status         # current and previous release
#
# GitHub Actions calls it over SSH as a separate "deploy" user. authorized_keys restricts the key
# with command="/opt/detectline/deploy/deploy.sh": it can only run this script, and the requested
# command is read from SSH_ORIGINAL_COMMAND. A short-lived token for pulling from GHCR arrives on
# the first line of stdin and is removed when done.
#
# Order: is the sha on main → images → schema (drizzle-kit push) → up → health check.
# If a step fails, the old release keeps running or is restored.
set -Eeuo pipefail

ROOT="${DETECTLINE_DIR:-/opt/detectline}"
STATE="$ROOT/.deploy"
COMPOSE=(docker compose -f docker-compose.prod.yml)

log() { printf '[deploy %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() {
  log "ERROR: $*"
  exit 1
}

cd "$ROOT"
mkdir -p "$STATE"

# One deploy at a time
exec 9>"$STATE/lock"
flock -n 9 || die "another deploy is running"

# Command: SSH_ORIGINAL_COMMAND over SSH, otherwise the arguments
if [[ -n "${SSH_ORIGINAL_COMMAND:-}" ]]; then
  read -r -a ARGS <<<"$SSH_ORIGINAL_COMMAND"
else
  ARGS=("$@")
fi
CMD="${ARGS[0]:-}"

# If the SSH connection drops (runner timeout, network) the deploy still finishes: hangup (HUP)
# and broken pipe (PIPE) are ignored. Output also goes to .deploy/last.log; tee -p keeps writing
# the file even if the terminal side is gone.
if [[ "$CMD" == deploy || "$CMD" == rollback ]]; then
  trap '' HUP PIPE
  : >"$STATE/last.log"
  exec > >(tee -p -a "$STATE/last.log") 2>&1
fi

# GHCR login: token from stdin (Actions). When run by hand from a terminal stdin is empty and
# the server's existing "docker login" is used.
LOGGED_IN=0
ghcr_login() {
  local token=""
  if [[ ! -t 0 ]]; then
    IFS= read -r token || true
  fi
  if [[ -n "$token" ]]; then
    printf '%s' "$token" | docker login ghcr.io -u detectline-deploy --password-stdin >/dev/null
    LOGGED_IN=1
  fi
}
ghcr_logout() {
  if [[ "$LOGGED_IN" == 1 ]]; then docker logout ghcr.io >/dev/null 2>&1 || true; fi
}
trap ghcr_logout EXIT

read_state() { cat "$STATE/$1" 2>/dev/null || true; }

# Writes IMAGE_TAG into .env so compose commands run by hand use the same image
set_image_tag() {
  local tag="$1"
  if grep -q '^IMAGE_TAG=' .env; then
    sed -i "s/^IMAGE_TAG=.*/IMAGE_TAG=$tag/" .env
  else
    printf '\n# written by deploy/deploy.sh, do not edit\nIMAGE_TAG=%s\n' "$tag" >>.env
  fi
}

env_value() { grep -E "^$1=" .env | tail -n1 | cut -d= -f2- || true; }

# drizzle-kit push exits 0 even on failure, so the result is read from its output. A data-loss or
# rename prompt needs a terminal: here it counts as a failure and nothing is applied.
# Such a change is applied by hand on the server (docs/ARCHITECTURE.md). Never use --force.
push_schema() {
  local out
  out="$("${COMPOSE[@]}" run --rm -T api npx drizzle-kit push 2>&1 </dev/null)" || true
  if grep -qE 'Changes applied|No changes detected' <<<"$out" && ! grep -qE '^Error|Error:' <<<"$out"; then
    grep -E 'Changes applied|No changes detected' <<<"$out" | tail -n1 | sed 's/^/  /' >&2
    return 0
  fi
  log "schema not applied, output:"
  printf '%s\n' "$out" | tail -n 30 >&2
  return 1
}

# Retries the command (at most ~60 s)
retry() {
  local _
  for _ in $(seq 1 30); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

http_ok() {
  "${COMPOSE[@]}" exec -T "$1" node -e \
    'fetch(process.argv[1]).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' "$2"
}

# Through Caddy: the home page opens and the webhook path reaches the api (not Next.js)
caddy_ok() {
  local domain body
  domain="$(env_value DOMAIN)"
  curl -fsSk --resolve "$domain:443:127.0.0.1" "https://$domain/" -o /dev/null || return 1
  body="$(curl -sSk --resolve "$domain:443:127.0.0.1" -X POST "https://$domain/api/webhooks/github")"
  [[ "$body" == \{* ]]
}

# Worker state: "running, restart count, created (epoch)". Empty if this server has no worker.
worker_state() {
  local id running restarts created
  id="$("${COMPOSE[@]}" ps -q worker)"
  [[ -n "$id" ]] || return 0
  read -r running restarts created < <(docker inspect -f '{{.State.Running}} {{.RestartCount}} {{.Created}}' "$id")
  printf '%s %s %s\n' "$running" "$restarts" "$(date -d "$created" +%s 2>/dev/null || echo 0)"
}

# Containers created after this point belong to this run (activate recreates them): they must not have restarted
STARTED_AT="$(date +%s)"

health() {
  log "health check"
  retry http_ok api http://localhost:4000/health || { log "api /health not responding"; return 1; }
  retry http_ok web http://localhost:3000/ || { log "web home page not loading"; return 1; }
  retry http_ok web http://localhost:3000/sign-in || { log "web /sign-in not loading"; return 1; }
  retry caddy_ok || { log "site or webhook path not working through Caddy"; return 1; }
  # A worker that crashes on start restarts within seconds. The counter isn't absolute: we check
  # whether it grows during the check, so restarts from an earlier check of the same release (the
  # container wasn't recreated, so the counter isn't reset) don't count. A worker created by this
  # release must not have restarted at all.
  local before after running restarts created
  before="$(worker_state)"
  sleep 10
  after="$(worker_state)"
  if [[ -n "$after" ]]; then
    read -r running restarts created <<<"$after"
    if [[ "$running" != true || "$after" != "$before" ]] ||
      ((created >= STARTED_AT && restarts > 0)); then
      log "worker is restarting (logs worker)"
      return 1
    fi
  fi
}

# Starts a release: code (compose, Caddyfile), images, schema, services.
# mode=new: pull images, apply the schema. mode=revert: skip the schema step (pushing the old
# schema would try to drop new columns) and use the local images.
# Note: called inside "f || ...", so set -e doesn't apply here; every step is checked.
# Returns: 0 ok, 2 schema not applied (services unchanged), 1 other failures.
activate() {
  local sha="$1" mode="$2" tag="sha-$1"
  STARTED_AT="$(date +%s)"
  # The running script keeps reading the old file: git writes a new file instead of editing in place
  git checkout --quiet --detach "$sha" || return 1
  set_image_tag "$tag" || return 1
  if [[ "$mode" == new ]]; then
    log "pulling images ($tag)"
    "${COMPOSE[@]}" pull --quiet web api worker || return 1
    log "schema"
    push_schema || return 2
  fi
  log "starting services"
  # Pulls a missing image (if it was pruned)
  "${COMPOSE[@]}" up -d --no-build --remove-orphans || return 1
  # The Caddyfile is a mounted file: if it changed, reload instead of recreating the container
  "${COMPOSE[@]}" exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null || return 1
  health
}

deploy() {
  local sha="$1" current previous
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "invalid sha: '$sha' (expected 40 characters)"
  git fetch --quiet origin main
  # Only commits on main: even a leaked key can't deploy another branch
  git merge-base --is-ancestor "$sha" origin/main || die "$sha is not on origin/main"
  [[ -z "$(git status --porcelain --untracked-files=no)" ]] || die "the working copy on the server has changes (git status)"

  current="$(read_state current)"
  if [[ "$sha" == "$current" ]]; then
    log "$sha is already running; health check only"
    health
    return
  fi
  # First deploy with the script: no previous release recorded; the running release is the "local"
  # images built on the server. On failure, return to it (git branch, no IMAGE_TAG in .env).
  local before_ref
  before_ref="$(git symbolic-ref -q --short HEAD || git rev-parse HEAD)"
  ghcr_login
  log "deploy: ${current:-none} → $sha"
  local rc=0
  activate "$sha" new || rc=$?
  if [[ "$rc" == 0 ]]; then
    [[ -n "$current" ]] && printf '%s\n' "$current" >"$STATE/previous"
    printf '%s\n' "$sha" >"$STATE/current"
    printf '%s %s\n' "$(date -u +%FT%TZ)" "$sha" >>"$STATE/history"
    docker image prune -f >/dev/null || true
    log "done: $sha"
    return
  fi

  if [[ -z "$current" ]]; then
    git checkout --quiet "$before_ref" || die "couldn't check out $before_ref: check the server"
    sed -i '/^# written by deploy\/deploy.sh/d;/^IMAGE_TAG=/d' .env
    [[ "$rc" == 2 ]] && die "schema not applied; the release on the server keeps running"
    log "deploy failed, returning to the release built on the server (local)"
    if ! { "${COMPOSE[@]}" up -d --no-build --remove-orphans &&
      "${COMPOSE[@]}" exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null &&
      health; }; then
      die "rollback failed too: check the server (docker compose ps, logs)"
    fi
    die "deploy failed; returned to the release built on the server"
  fi
  if [[ "$rc" == 2 ]]; then
    # Schema not applied and services untouched: only restore the code and the tag
    git checkout --quiet --detach "$current"
    set_image_tag "sha-$current"
    die "schema not applied; $current keeps running"
  fi
  log "deploy failed, returning to $current"
  activate "$current" revert || die "rollback failed too: check the server (docker compose ps, logs)"
  die "deploy failed; returned to $current"
}

case "$CMD" in
  deploy)
    deploy "${ARGS[1]:-}"
    ;;
  rollback)
    previous="$(read_state previous)"
    [[ -n "$previous" ]] || die "no previous release recorded"
    ghcr_login
    log "rollback → $previous"
    # The schema isn't rolled back: push only applies additions, and old code works with the new schema
    activate "$previous" revert || die "rollback failed: check the server (docker compose ps, logs)"
    printf '%s\n' "$(read_state current)" >"$STATE/previous"
    printf '%s\n' "$previous" >"$STATE/current"
    printf '%s %s rollback\n' "$(date -u +%FT%TZ)" "$previous" >>"$STATE/history"
    log "done: $previous"
    ;;
  status)
    printf 'current=%s\nprevious=%s\n' "$(read_state current)" "$(read_state previous)"
    ;;
  *)
    die "usage: deploy.sh deploy <sha> | rollback | status"
    ;;
esac
