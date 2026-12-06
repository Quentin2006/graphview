# Graphview — one-command entry points. Run from the repository root.
#   make run   -> build, make sure tailscale serve proxies to the app, start it
#                 in tailnet mode (reachable from your phone). Ctrl+C stops it.

PORT ?= 4317
export PORT

APP := app
ENSURE_SERVE := scripts/ensure-serve.sh

.DEFAULT_GOAL := run
.PHONY: run run-local dev test typecheck build serve-off help

run: ## Build, ensure tailscale serve, start for the phone (Ctrl+C stops)
	@cd $(APP) && { [ -d node_modules ] || npm ci; } && npm run build
	@cd $(APP) && sh $(ENSURE_SERVE) $(PORT)
	@cd $(APP) && exec npm run start:tailnet

run-local: ## Build and start on 127.0.0.1 only (no tailnet)
	@cd $(APP) && { [ -d node_modules ] || npm ci; } && npm run build
	@cd $(APP) && exec npm start

dev: ## Start the dev server (server --watch + vite)
	@cd $(APP) && exec npm run dev

test: typecheck ## Typecheck, then run the test suite
	@cd $(APP) && npm test

typecheck: ## Typecheck only (tsc)
	@cd $(APP) && npm run typecheck

build: ## Build the server and client
	@cd $(APP) && npm run build

serve-off: ## Remove the tailscale serve proxy (phone access off)
	tailscale serve reset

help: ## List targets
	@grep -E '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | \
	  awk 'BEGIN {FS = ":.*## "} {printf "  %-12s %s\n", $$1, $$2}'
