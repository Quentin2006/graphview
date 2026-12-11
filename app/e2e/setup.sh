#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
npm ci
# --with-deps installs the OS libraries Chromium needs; without it the browser
# downloads but fails to launch on a fresh Linux machine. It uses the system
# package manager, so it needs sudo/root on Linux.
npx playwright install --with-deps chromium
npm run build
