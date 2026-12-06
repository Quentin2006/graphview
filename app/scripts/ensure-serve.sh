#!/bin/sh
# Ensure `tailscale serve` proxies https://<tailnet> to the local Graphview server.
# Idempotent and non-destructive: it never replaces a serve config it did not create.
# Usage: ensure-serve.sh <port>
set -eu

PORT="${1:-4317}"
TARGET="http://127.0.0.1:${PORT}"

if ! command -v tailscale >/dev/null 2>&1; then
  echo "note: tailscale not found on PATH; starting local-only (no phone access)."
  exit 0
fi

# Print the phone URL when it can be determined (never fatal).
status_json=$(tailscale status --json 2>/dev/null | tr -d '\n' || true)
dns=$(printf '%s' "$status_json" \
  | sed -n 's/.*"Self":{[^}]*"DNSName":"\([^"]*\)".*/\1/p' || true)
dns=${dns%.}
if [ -n "$dns" ]; then
  echo "phone URL: https://${dns}/"
fi

status=$(tailscale serve status 2>/dev/null || true)

if [ -z "$status" ]; then
  echo "warning: could not read 'tailscale serve status'; leaving serve unchanged."
  exit 0
fi

if printf '%s\n' "$status" | grep -q "proxy ${TARGET}"; then
  echo "tailscale serve already proxies to ${TARGET}."
  exit 0
fi

if printf '%s\n' "$status" | grep -qi "no serve config"; then
  if tailscale serve --bg "$TARGET" >/dev/null 2>&1; then
    echo "tailscale serve configured: ${TARGET}"
  else
    echo "warning: failed to configure tailscale serve; starting local-only."
  fi
  exit 0
fi

echo "warning: a different tailscale serve config exists; leaving it untouched."
echo "         (run 'make serve-off' to reset it, then 'make run' again)"
exit 0
