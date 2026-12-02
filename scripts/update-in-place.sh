#!/usr/bin/env bash
# Update the running claude-box from inside the container — no host access, no image rebuild.
#
#   bash /workspace/claude-box/scripts/update-in-place.sh html   # page only: copy launcher.html,
#                                                                # then just refresh the browser (F5)
#   bash /workspace/claude-box/scripts/update-in-place.sh full   # page + server modules, then the
#                                                                # container restarts itself
#
# How it works: this repo (/workspace/claude-box) is the bind-mounted checkout with the latest
# committed code, and the running container can be reached through the docker socket (the box
# user is in the socket group when the box was started with --docker). The launcher page is read
# from disk on every request, so a copied file is live after a page refresh. Server code loads
# only at process start, so the 'full' mode stops the node server; docker-init exits and the
# container comes back on its own (compose: restart unless-stopped) with the new modules, and
# the sessions are restored from the registry (web-serve.js does registry.restore on start).
#
# Off unless the box's env file has UPDATE_IN_PLACE=1: it rewrites the running server's files as root
# through the host's Docker socket, so it is an owner's choice, never a default (and it needs the box
# started with Docker access, ./claude-box --docker). What it copies lives only in this container:
# a new image (./claude-box --restart on the host) replaces it, and a change that needs the image
# itself (Dockerfile, new binaries) still needs that.
#
# Safety: refuses to run while any session is 'working' (state from ~/.claude/web-sessions.json).
# Console (tmux) sessions are re-created from the same transcript on restore; chat sessions resume
# in place. The browser tab dies with the restart — just refresh the page afterwards.
set -eu

mode="${1:-html}"
force="${2:-}"
REPO="$(cd "$(dirname "$0")/.." && pwd -P)"

if [ "${UPDATE_IN_PLACE:-}" != 1 ]; then
  echo "✗ update-in-place is off for this box. To allow it, set UPDATE_IN_PLACE=1 in the box's env file"
  echo "  and start it with Docker access (./claude-box --docker). Otherwise update from the host:"
  echo "  ./claude-box --restart"
  exit 1
fi
command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 \
  || { echo "✗ no Docker access from this box: start it with ./claude-box --docker"; exit 1; }

# ---- this box's own container: by its id, never by a name or a path ----
# Docker bind-mounts /etc/hostname, /etc/hosts and /etc/resolv.conf from .../containers/<id>/, so
# the id of the container we run in is in /proc/self/mountinfo (Linux and Docker Desktop alike).
# Matching a name or the tail of a mount path could pick another box on the same host (another
# user's checkout with the same folder names) and restart its server.
SELF="$(grep -o 'containers/[0-9a-f]\{64\}' "${CB_MOUNTINFO:-/proc/self/mountinfo}" 2>/dev/null | head -n1 | cut -d/ -f2)"   # CB_MOUNTINFO: tests
[ -n "$SELF" ] || { echo "✗ cannot find this container's id in /proc/self/mountinfo"; exit 1; }
role="$(docker inspect -f '{{index .Config.Labels "claude-box.role"}}' "$SELF" 2>/dev/null || true)"
[ "$role" = web ] || { echo "✗ container ${SELF:0:12} is not a claude-box web container"; exit 1; }
echo "container: $(docker inspect -f '{{.Name}}' "$SELF" | sed 's|^/||') (${SELF:0:12})"

# ---- fresh code from main ----
if git -C "$REPO" fetch origin main 2>/dev/null; then
  ahead="$(git -C "$REPO" rev-list --count origin/main..HEAD 2>/dev/null || echo 0)"
  behind="$(git -C "$REPO" rev-list --count HEAD..origin/main 2>/dev/null || echo 0)"
  if [ "$behind" != "0" ] && [ "$ahead" = "0" ]; then git -C "$REPO" pull --ff-only origin main; fi
fi

# ---- refuse while a session is working (override: pass --force as the second argument) ----
if [ "$force" != "--force" ]; then
  REG="${HOME}/.claude/web-sessions.json"
  if [ -f "$REG" ]; then
    working="$(node -e 'try{const r=require(process.argv[1]);const now=Date.now();const n=Object.values(r).filter(s=>s.state==="working"&&now-(s.lastActivity||0)*1000<15*60000).length;console.log(n)}catch(e){console.log(0)}' "$REG")"
    if [ "$working" != "0" ]; then
      echo "✗ $working session(s) are still working — wait for them to stop, then run this again."
      echo "  (to update anyway: bash $0 $mode --force)"
      exit 1
    fi
  fi
fi

copy_in() {  # copy_in <local file> <absolute path in the container>
  docker exec -i "$SELF" sh -c "cat > '$2'" < "$1"
  echo "  installed: $2"
}

# ---- the launcher page: copied as SOURCE, then built in place (fonts inlined), like the
# image build does (node build-launcher.js <in> <out>). The built page is self-contained. ----
install_launcher() {
  docker exec "$SELF" rm -rf /tmp/brief-src
  docker exec "$SELF" mkdir -p /tmp/brief-src/fonts /tmp/brief-src/vendor
  for f in launcher.html build-launcher.js build-index.js self-contained.js; do
    copy_in "$REPO/html/$f" "/tmp/brief-src/$f"
  done
  for f in "$REPO"/html/fonts/*.woff2; do copy_in "$f" "/tmp/brief-src/fonts/$(basename "$f")"; done
  for f in "$REPO"/html/vendor/*; do copy_in "$f" "/tmp/brief-src/vendor/$(basename "$f")"; done
  docker exec "$SELF" node /tmp/brief-src/build-launcher.js /tmp/brief-src/launcher.html /usr/local/share/claude-web/launcher.html
  echo "  installed: /usr/local/share/claude-web/launcher.html (built)"
}

# ---- page only: the launcher is re-read on every request, a refresh picks it up ----
if [ "$mode" = "html" ]; then
  install_launcher
  echo "✓ done. Refresh the page (F5) to load it."
  exit 0
fi

# ---- full: page + server modules, then the container restarts itself ----
if [ "$mode" = "full" ]; then
  for f in "$REPO"/scripts/*.js; do copy_in "$f" "/usr/local/lib/claude-web/$(basename "$f")"; done
  install_launcher
  [ -f "$REPO/html/browser.html" ] && copy_in "$REPO/html/browser.html" /usr/local/share/claude-web/browser.html

  pid="$(docker exec "$SELF" pgrep -f 'claude-web-serve' | head -n1)"
  [ -n "$pid" ] || { echo "✗ web server process not found"; exit 1; }
  echo "stopping the web server (pid $pid) — the container restarts itself and restores the sessions…"
  docker exec "$SELF" kill "$pid" 2>/dev/null || true
  echo "✓ update installed. In ~20-30 s refresh the page (F5) and sign in again if asked."
  exit 0
fi

echo "usage: bash $0 html|full"
exit 2
