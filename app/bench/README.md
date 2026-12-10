# Benchmark suite

A small, honest runner: each case imports a graph into a Graphview server, starts the run,
waits for it to finish, then scores it (run status, node statuses, output files, optional
command check). Results land in `results/<timestamp>.json` plus a human `SCOREBOARD.md`.

> **Cost warning:** real runs (`--server` / `--model`) spend real model tokens on every node.
> The 21 `repo-*` cases are Graphview's own large development graphs — a full pass can burn a
> lot of quota. Start with one case (`--case <id>`), not the whole suite.

## Run it

```sh
cd app
npm run bench:list     # 33 cases: id, mode (faux/real), graph source, title
npm run bench:smoke    # offline deterministic smoke: one faux case, ~10s, no credentials
npm run bench -- --faux            # all 10 faux cases against an isolated temp server
npm run bench -- --case smoke-linear --case fork-join-two   # subset (comma list works too)
npm run bench -- --server http://127.0.0.1:4317 --model anthropic/claude-sonnet-4-5 --case library-fork-join
```

- `--faux` (default without `--server`): spawns the isolated e2e fixture server
  (`e2e/support/server.ts`) — a fresh server and project dir per case, so files from one
  case can never satisfy another's checks — with the deterministic DIRECTIVE faux provider.
  Only cases marked `faux` run; no credentials, no network model calls. Selecting a real
  case with `--case` without `--server`/`--model` is refused, not silently run as faux.
  `--faux` combined with `--server` is also refused (rather than silently ignored, which
  would have run every case including the expensive repo graphs against that server).
- `--server URL`: uses an already-running server (this is how real models run — the model must
  be configured there). `--model provider/id` sets `defaultModel` on each imported graph.
  Without `--server`, `--model` is refused rather than silently ignored. Every request the
  runner makes is timeout-bounded by the per-case deadline.
- `--out DIR`: where `SCOREBOARD.md` and `results/` go (default: this directory). Generated
  output is git-ignored; run with `--out` to keep a result somewhere durable.
- Exit code: 0 = every selected case passed, 1 = a case failed, 2 = usage/server error.

## Cases

Defined in `cases.ts` (`loadCases()` resolves each graph and validates it with the shared
`validateGraph`, after the same `loadGraph` migration the server applies):

| Source | Cases | Runs against |
| --- | --- | --- |
| Inline deterministic graphs | 10 (`smoke-linear`, `linear-*`, `fork-join-*`, `condition-*`, `milestone-gate`, `parallel-roots`, `checked-output`) | faux provider (DIRECTIVE prompts) |
| Library templates (`library/templates/`) | 2 (`library-linear-handoff`, `library-fork-join`) | real model |
| Repo graphs (`.graph/*/graph.json`) | 21 (`repo-*`) | real model — large and expensive |

Checks per case (`checks` in `cases.ts`; at least one check is required — an empty `checks`
object fails validation and scoring): `runStatus` (default `done`/`finished`), `nodes`
(expected status per node id), `files` (must exist in the project or be recorded node outputs),
and optional `command` (run with `sh -c` in the workspace that holds the outputs; needs a local
project dir, so against `--server` it is reported as a failure reason instead of silently passing).
`timeoutMs` overrides the per-case deadline (default 60s faux, 10min real).

Note: three repo graphs are excluded — they no longer validate even after migration
(`graphview-self-bootstrap`, `waht-nodes-do-have`, `whole-graph-is-done`; milestone nodes with a
model). Add a graph to `REPO_GRAPHS` only once it validates; the tests fail otherwise.

## Add a case

1. Add an entry to `deterministicCases`, `libraryCases`, or `REPO_GRAPHS` in `cases.ts`
   (id: lowercase/digits/hyphens; goal defaults to the graph's goal).
2. Give it checks that mean something: expected node statuses, the files a pass must produce.
3. For a faux case, prompts must use the `DIRECTIVE: WRITE <file>|<content>; SUBMIT` protocol
   understood by `src/server/engine/directive-model.ts` (see `e2e/support/graphs.ts`).
4. `npm run bench:list` must show it with no validation errors; `npm run bench:smoke` stays green.

## Scoreboard

`SCOREBOARD.md` is rewritten on every run: overall counts plus one row per case — status,
wall-clock duration, total tokens when the run state recorded usage (`—` when unknown), and the
fail reasons. `results/<timestamp>.json` has the same data structured, for diffing runs.

## Tests

`bench.test.ts` covers case loading/validation, scoring, and scoreboard rendering, plus one
integration test that runs two faux cases end-to-end through fresh isolated servers.
Tests exclude the live repo `.graph/*` cases (`loadCases({ includeRepo: false })`) and cover
repo-graph resolution/legacy rejection against committed copies in `fixtures/` instead, so
they do not depend on anyone's mutable `.graph` state.
