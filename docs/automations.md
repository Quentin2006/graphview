# Automations

An automation is a named rule that starts a graph run (an existing graph, or a fresh instance of a
library template) in one project. It can be driven by a schedule, by an event, or by both. Records
live in `<config dir>/automations.json` (see `GRAPHVIEW_CONFIG_DIR`), written atomically.

The create/list/edit HTTP routes are project-scoped (`/api/projects/<id>/automations`, and the
default project's `/api/automations`). The Settings → Automations tab edits the schedule side; event
triggers are created through the API.

## Triggers

| Trigger | Fields | Fires when |
| --- | --- | --- |
| `schedule` | `interval: {everyMinutes}` (15 min – 30 days) or `daily: {time, weekdays?}` | the clock reaches the slot |
| `webhook` | `hmacSecret?` | an authenticated HTTP POST arrives |
| `graph-finished` | `graphName`, `status: "done" \| "finished" \| "attention" \| "any"` | the watched graph transitions into that status |
| `git-ref` | `branch`, `everyMinutes` (1 min – 30 days) | the local branch's commit changes between polls |

`graph-finished` and `git-ref` poll locally: the watched graph's run view every minute, the branch
ref on its own interval (`git rev-parse refs/heads/<branch>` in the project directory). A poll only
records the current value the first time; it never fires for a state that was already there. Each
later change fires once.

### Webhook

Creating a `webhook` trigger generates a 256-bit URL token. Send a POST to:

```
/api/automations/webhook/<token>
```

The token is the credential, so the route is not project-scoped and takes no bearer token (the
usual host/origin checks and the 1 MB server body limit still apply; the webhook itself is capped
at 64 KiB). A disabled automation answers 404, like an unknown token.

With `hmacSecret` set, the request must also carry the HMAC-SHA256 of the **raw body** as hex:

```
x-graphview-signature: sha256=<hex digest>
```

(the `sha256=` prefix is optional). Tokens and signatures are compared in constant time. A missing or
wrong signature is 401, an oversized body 413, an unknown token 404.

```bash
body='{"event":"push"}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -X POST "http://127.0.0.1:4317/api/automations/webhook/$TOKEN" \
  -H "x-graphview-signature: sha256=$sig" --data-raw "$body"
```

## Overlap and debounce

Both are per event trigger (`overlap`, `debounceSeconds`).

- `skip` (default): if the target's previous run is still running, the fire is recorded as
  `skipped-running` and nothing starts.
- `queue-one`: remember at most one fire; a drain timer runs it once the target is no longer
  running (a graph target that has already finished needs a reset before it can start again).
- `cancel-running`: pause the running target (`pauseRun`), then start the new fire.

`debounceSeconds` (0 – 24h) collapses a burst: an event inside the window of the last accepted event
is recorded as `debounced` and does not fire. The overlap/queue policy applies after debounce.

## Firing records

Every fire updates `lastOutcome` (`kind`, `at`, `trigger`, `graphName?`, `message?`) and appends to a
bounded `history` (20 entries). Kinds: `started`, `skipped-running`, `skipped-cap`, `queued`,
`debounced`, `error`. The per-automation daily cap (`automationMaxRunsPerDay`, default 20) applies to
event fires too, and each fire is also recorded as an action on the graph's run when the engine
allows it.

## Limits / follow-ups

- File-watch and GitHub-app event triggers are not implemented yet.
- There is no client editor for event triggers yet; they are API-only.
- A `queue-one` fire for a graph target that finished while queued reports an error (reset first);
  template targets create a new instance instead.
