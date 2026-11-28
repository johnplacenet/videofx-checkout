#!/bin/bash
cd "$(dirname "$0")" || exit 1
export LICENSE_API="https://videofx.thecre8iveplace.com"
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

if [ ! -d "/Applications/Google Chrome.app" ] && [ ! -d "$HOME/Applications/Google Chrome.app" ]; then
  osascript -e 'display dialog "Install Google Chrome, then open MAC - Start VideoFX again." buttons {"OK"} default button "OK"'
  open "https://www.google.com/chrome/"
  exit 1
fi

EXPECTED="$(tr -d '[:space:]' < "$PWD/version.txt")"
if curl -fsS -o /dev/null --max-time 2 "http://127.0.0.1:4177/"; then
  RUNNING="$(curl -fsS --max-time 2 "http://127.0.0.1:4177/api/version" || true)"
  RUNNING="$(printf '%s' "$RUNNING" | tr -d '[:space:]')"
  if [ -n "$EXPECTED" ] && [ "$RUNNING" = "$EXPECTED" ]; then
    open "http://127.0.0.1:4177/"
    exit 0
  fi
  if curl -fsS --max-time 2 "http://127.0.0.1:4177/api/status" | grep -q '"running":true'; then
    osascript -e 'display dialog "VideoFX is still updating templates. Let that finish, then open MAC - Start VideoFX again." buttons {"OK"} default button "OK"'
    exit 1
  fi
  OLD_PID="$(lsof -nP -t -iTCP:4177 -sTCP:LISTEN 2>/dev/null | head -1)"
  OLD_CMD="$(ps -p "$OLD_PID" -o command= 2>/dev/null || true)"
  case "$OLD_CMD" in
    *src/server.js*)
      kill "$OLD_PID" 2>/dev/null || true
      for _ in 1 2 3 4 5 6 7 8 9 10; do
        if ! curl -fsS -o /dev/null --max-time 1 "http://127.0.0.1:4177/"; then
          break
        fi
        sleep 0.3
      done
      ;;
  esac
  if curl -fsS -o /dev/null --max-time 1 "http://127.0.0.1:4177/"; then
    open "http://127.0.0.1:4177/"
    exit 0
  fi
fi

NODE_DIR="$PWD/.node"
NODE="$NODE_DIR/bin/node"
if [ ! -x "$NODE" ]; then
  echo "Setting up VideoFX. This first open can take a few minutes."
  case "$(uname -m)" in
    arm64) NODE_ARCH="arm64" ;;
    x86_64) NODE_ARCH="x64" ;;
    *)
      echo "This Mac type is not supported."
      exit 1
      ;;
  esac
  mkdir -p "$NODE_DIR"
  curl -fL "https://nodejs.org/dist/v22.23.5/node-v22.23.5-darwin-${NODE_ARCH}.tar.gz" | tar -xz -C "$NODE_DIR" --strip-components=1
fi

if [ ! -d "$PWD/node_modules/playwright" ]; then
  echo "Installing the app pieces."
  "$NODE_DIR/bin/npm" install --omit=dev --cache "$PWD/.npm-cache"
fi

(sleep 1; open "http://127.0.0.1:4177/") &
exec "$NODE" src/server.js
