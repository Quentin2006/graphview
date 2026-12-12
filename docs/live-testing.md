# Isolated signed-in QA live smoke

`app/scripts/qa-live.ts` is an opt-in live smoke test that uses real configured provider auth. It is intentionally not a general login/test utility and never prints, copies, or exports credential contents.

## Provisioning and safety

1. Create a dedicated directory outside your normal Graphview config/home provider directories. Set `GV_QA_LIVE_CONFIG_DIR` to its absolute path. It must already contain Graphview-compatible `settings.json` and `credentials.json`; provision credentials through an approved secure mechanism. Never copy your normal credentials into it.
2. Set `prBackend` to `"local"` in that directory's `settings.json`. The QA run creates a temporary scratch project, Git repository, and engine data directory under the OS temp directory. It never targets the current project.
3. Invoke from `app/`: `GV_QA_LIVE_CONFIG_DIR=/secure/isolated/graphview-qa node scripts/qa-live.ts`.
4. Set `run.tokenStopAt` in that directory's `settings.json` to a positive integer (e.g. `100000`). The script refuses to start (exit `3`) without it: this is the token budget the engine actually enforces, pausing a node run past the limit. A dollar-denominated limit also exists (`run.costStopAt`, catalog cost in USD), but the script only sets and enforces the token one; provider billing is external, so use a low-cost model and provider-side spend limits too. Note budget totals cover the whole graph (node conversations, subgraphs and the Architect turn) and take effect at settle boundaries (in-flight generation is not interrupted). The script also enforces a 12-minute wall-clock ceiling regardless.

The path is rejected if absent, not absolute, equal to home/the ordinary Graphview or Pi config, or not already provisioned. Settings must select the local PR backend. The smoke refreshes configured provider auth and reports only sanitized provider IDs with `refreshed`/`failed` outcomes. It then creates a graph, asks the Architect for a proposal, sends a live edit during its active turn, approves/applies the proposal, and starts the run using the local PR backend. It waits for the run to reach `done` — a run ending in `attention`, with a failed node, or still unfinished at the wall-clock ceiling fails the smoke (exit `5`) — then verifies the benign output file the run itself produced (it must not pre-exist, and the harness never writes it) and deletes that output. All scratch project/data is removed on exit.

No model output, auth errors, provider response bodies, credentials, or credential paths are logged. Avoid shell tracing and command logging in any wrapper that invokes this script.

## Exit codes

- `0`: smoke succeeded.
- `2`: missing explicit config opt-in / invocation error.
- `3`: unsafe or invalid isolation configuration.
- `4`: no configured provider credentials could be refreshed.
- `5`: provider-backed smoke failed or exceeded its execution deadline.
- `6`: cleanup failed (takes precedence over other failures).

## Network-free validation

Typecheck without setting `GV_QA_LIVE_CONFIG_DIR` or making provider requests:

```sh
cd app
npm run typecheck
```

The live script itself does not have a network-free execution mode; its explicit opt-in guard makes accidental network/provider activity fail closed.
