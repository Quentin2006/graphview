# Live model smoke report

## Public catalog smoke — PASS

- **Check:** fetched the public models.dev catalog at `https://models.dev/api.json` using `curl` with a 15-second request timeout and a 20-second outer timeout.
- **Isolation:** used a temporary directory for `HOME`/`XDG_CONFIG_HOME`, Graphview config/data, and project variables; removed the temporary directory after the check.
- **Result:** HTTP fetch and JSON parsing succeeded; catalog contained 327 top-level provider entries. Sample provider IDs: `hpc-ai`, `uplinkswitch`, `nvidia`, `stepfun`, `apiko`, `tenstorrent`, `lyceum`, `upstage`.

## Signed-in provider smoke — BLOCKED (not passed)

- **Preflight:** `GV_QA_LIVE_CONFIG_DIR` is unset. No separately provisioned isolated signed-in config was provided.
- **Exact missing prerequisite:** explicitly provision an isolated config directory outside the normal Graphview/Pi/home provider configuration, containing Graphview-compatible `settings.json` with `prBackend: "local"` and `credentials.json`, and set `GV_QA_LIVE_CONFIG_DIR` to its absolute path. Do not copy or fall back to personal credentials.
- **Execution:** `app/scripts/qa-live.ts` was not run because its fail-closed opt-in preflight cannot pass. No provider outcomes are available.
- **Create / run / edit / delete:** BLOCKED / NOT RUN. No graph creation, model call, live Architect edit, run, or output-file deletion was exercised.
- **Classification:** not evidence of an outage, model failure, or app defect; the signed-in check was blocked solely by the absent explicit isolated-config prerequisite.

No credentials, credential paths, provider errors, or model transcripts were collected or reported.
