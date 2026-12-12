# Deterministic graph and agent fixtures

`graphs.ts` exports twelve validated templates via `VALID_SCENARIOS`; each fixture has stable graph/node IDs and every agent writes fixed, harmless Markdown. Inputs name upstream declared files. No action executes shell commands or derives a file path from chat. The two check commands are fixed internal lifecycle probes that create/check only their marker files.

## Scenario index

| Graph ID | Coverage / behavior |
|---|---|
| `qa-handoff` | `seed → draft → review → review-gate`, linear file handoffs and milestone. |
| `qa-stable-run` | Independent `stable` completion and `held` check failure/retry behavior converge at `review`. |
| `qa-question` | `asker` asks **“Which colour?”** with `blue` / `red` options and writes `ask.md`; `answer` writes Markdown. |
| `qa-retry` | Fixed marker output check fails once and passes after retry. |
| `qa-loop` | `gate` routes `again → build` (back edge) once, then `pass → finish`; the looped `build` plan replays on the second pass. |
| `qa-skip-convergence` | `gate` routes `pass → finish` or `skip → converge`; `seed` and the optional result converge. |
| `qa-merge-all` | Two seed-forked branches converge through `merge` (`merge-all`). |
| `qa-pick` | Two fork groups exercise `agent-pick` (criteria: prefer concise candidate) and `user-pick`; separate candidate files avoid cross-branch path collisions. |
| `qa-milestone` | `review-gate` sits before the later `finish` stage. |
| `qa-approval-gate` | Fixed routes `approved → review` and `changes → fix → review`; default is approved. |
| `qa-parallelism` | Alias scenario for two parallel workers merged with a merge-all join. |
| `qa-second-proposal` | Alias scenario for a valid condition-loop graph used in second-proposal flows. |

Condition nodes choose from declared route names; `default` is deterministic when no route is explicitly submitted. Milestones use the schema's empty options and output-file list and review on the main workspace. Join fixtures specify all branch inputs; `pick-one` agent joins include criteria and user joins omit it.

## Responders and action protocol

`models.ts` exposes `SCENARIO_MODELS`, `scenarioModel`, `responderFor`, `defaultModelRef`, and `scenarioPlans`. Agent-only scenarios use `directiveModels`; conditions and output-check retries use `nodeModels`. Plans are semicolon-separated directives. `WRITE path|content` writes only fixed relative `.md` outputs; `ASKOPT question|a,b` presents fixed choices; `SUBMIT_ROUTE name` selects a known route; `SUBMIT ON RETRY` waits for the check-retry prompt before submitting. No fixture asks the model to run a shell command.

## Non-runnable contracts

`qaLegacy` in `RAW_CONTRACTS` deliberately includes removed fields (`command`, `timeoutSec`, legacy condition route selectors, `parallelCap`, milestone options). Pass it through `loadGraph` only to test the read-only legacy warning; never start it or expect it to validate.

`qaInvalid` deliberately includes duplicate IDs, a dangling edge, a route from a non-condition, a milestone with files, and a pick-one join without `pickBy`. It should fail `validateGraph`; it is only for rejection behavior.

`validateScenarios()` returns validation status for every entry in `VALID_SCENARIOS`. These scenario templates are expected to pass `validateGraph`; raw contracts are intentionally excluded.
