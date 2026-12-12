# UI overhaul — notes

## What changed

### Refreshing models

Use **Settings → Models → Refresh models** to check for catalog changes and see the results. Graphview also refreshes automatically on start (at most once every six hours) and after signing in. Catalogs are cached in `~/.config/graphview/models-cache.json`; OpenCode models removed by the provider are hidden from the picker. Image support is detected from provider metadata first, with models.dev as a fallback; when support is unknown the model is treated as text-only. For custom endpoints, fetched image support is pre-filled when detected and can be changed before saving.

**Providers and models**
- Settings dialog (**Settings -> Accounts / Models / Endpoints**): sign in with an Anthropic or OpenAI subscription, store an OpenAI key, or use the built-in OpenCode Go and OpenCode Zen cards (API-key only, no sign-in step; the key may also come from `OPENCODE_API_KEY`). Custom OpenAI-compatible endpoints are still available. `npm run login -- <provider>` still works.
- Model choices: `architectModel`, `defaultNodeModel` and `titleModel` in `~/.config/graphview/settings.json`, a per-Architect picker and a per-node picker in the UI. The Architect can also pick node models in its proposal.
- Keys and tokens live only in `~/.config/graphview/credentials.json` (0600); settings and API responses never carry them.

**Chat and agents**
- New graphs start from the chat; the graph name is generated from the goal.
- Screenshots: paste, drag or attach images (png/jpeg/webp/gif, up to 5 per message, 8 MB each). They are stored outside the repo in `~/.local/share/graphview/<project id>/uploads/`. The Architect's and the nodes' read tools can open image files in the project when the model has vision. On **Apply**, screenshots from the conversation are copied to `.graph/<graph>/refs/shot-<n>.<ext>`, so nodes can look at them. This is the one exception to "Apply writes graph.json only".
- Markdown chat renderer and a collapsible tool-call timeline (reasoning, shell, file edits with diffs, other tools).
- Steering: messages sent to a busy agent are queued and shown dimmed (see below).

**Layout and look**
- Canvas: no legend, full wrapped node names, edge contract labels only on the selected node's edges, red failed nodes, `!` on nodes that need input.
- Minimal top bar (`project / graph name` plus run controls); sidebar with full graph names and an Activity list (failed, running, done collapsed) that collapses to an icon rail with Cmd/Ctrl+B (remembered); right panel is draggable and resizable (width persisted, double-click resets).
- OpenCode Desktop-style restyle, with colors as CSS tokens in `styles.css`.
- Optional browser notifications (bell in the sidebar footer).

## Adding a custom endpoint

Settings -> Endpoints -> **Add endpoint**. OpenCode Go and OpenCode Zen are built in already — use the Accounts tab for them, do not add them here. Fields: name, base URL, API (OpenAI-compatible by default), an optional key (write-only, stored in `credentials.json`), "no key needed" for local servers, and a list of models. Each model has an id, an optional display name and an **images** checkbox. Tick it only if the model can read screenshots; otherwise the Architect and nodes get the written description only. After saving, the models appear in every model picker as `<endpoint id>/<model id>`.

The **Local server** buttons (Ollama, LM Studio, llama.cpp, vLLM) fill the name, base URL and "no key needed" for that server's default port; then press **Fetch models** to list what it has loaded. They only appear when adding a new endpoint, so they cannot overwrite an existing one, and they clear a typed API key.

| Server | Base URL | Model ids | Key |
| --- | --- | --- | --- |
| LM Studio | `http://localhost:1234/v1` | the model identifier shown in LM Studio, e.g. `qwen2.5-coder-32b-instruct` | none ("no key needed") |
| Ollama | `http://localhost:11434/v1` | the tag from `ollama list`, e.g. `qwen2.5-coder:32b` | none ("no key needed") |
| llama.cpp | `http://localhost:8080/v1` | the model name from `llama-server` (often `--alias`), e.g. `qwen2.5-coder` | none ("no key needed") |
| vLLM | `http://localhost:8000/v1` | the served model name, e.g. `Qwen/Qwen2.5-Coder-32B-Instruct` | none ("no key needed") |

Notes:
- OpenCode Go and OpenCode Zen are built-in providers on the Accounts tab (key-only; the key is also read from `OPENCODE_API_KEY` at startup). As a custom endpoint they fail with `400 MissingSessionID`, because only the built-in providers send OpenCode's `x-opencode-session` header.
- The id of an endpoint is a lowercase slug (`lm-studio`); it cannot reuse a built-in provider id such as `anthropic`, `openai` or `ollama`.
- Local models need a large enough context window configured on the server. The dialog has no context-window field: Graphview assumes 128k tokens and 16k output unless `contextWindow` / `maxTokens` are set on the model in `settings.json`.
- The same data can be written by hand in `settings.json` under `customEndpoints` (`id`, `name`, `baseUrl`, `api`, `keyless`, `models[]`). The key still goes through the dialog or `npm run login -- <endpoint id>`.

## Notifications

- Click the bell in the sidebar footer. The browser asks for permission once; if you deny it, the bell stays off until you allow notifications for the site in the browser settings.
- Events: a graph **needs you** (question or held command), a node **failed**, or a graph is **done**. The tab title is prefixed with `(n)` while something needs you, or `!` when only failures remain.
- The app polls graph summaries every 5 s. In a background tab it keeps polling (every 10 s) **only while the bell is on**; with the bell off, background tabs stop polling.
- Limits: browsers may throttle timers in background tabs (so a notification can arrive late, especially after a long idle), and the tab must stay open. Nothing is sent when the tab or the server is closed. Clicking a notification opens that graph.

## Steering and its limits

- What it does: a message sent to the Architect or to a running node while it is busy is queued and delivered at its next turn boundary (after the current tool round). Nodes see it as `[User steering message] <text>`.
- A node only accepts messages while it is **running**. A node that is not running, has no session yet, or has an open question gets a 409 (answer the question instead).
- How `queued` is determined: the chat backend (`buildItems` in `app/src/server/engine/items.ts`) reads the conversation's `pi.inbox` document. pi-durable removes an inbox item in the same commit that appends its entry, so any `steer` or `followUp` item still there is exactly "submitted, not yet consumed". Those with text become dimmed `user` items with `queued: true`, in submission order, after everything else.
- Limits: a queued message the agent never consumes (the run failed) stays queued until the next input places it. Notes queued the same way are not shown. There is no way yet to cancel or edit a queued message. Steering text is capped at a fixed length (`MAX_STEER_CHARS` in `app.ts`).

## Suggested follow-ups

Most useful first. Each is something I saw a reason for in this repo; none is implemented.

**UI**
1. **Cancel or edit a queued message.** Queued messages are shown dimmed but are final: there is no route to take one back, and a message queued behind a failed run just sits there.
2. **Server-push of run events instead of polling.** `App.tsx` polls every 5 s (10 s in hidden tabs with the bell on) while the open graph already uses `EventSource`; one project-wide stream would make notifications timely and remove the throttling caveat.
3. **Pruning old uploads.** `uploads/` in the project data dir is only ever written; applied screenshots are copied to `refs/`, so unapplied or abandoned ones accumulate.
4. **A toggle to show all edge labels.** Labels are hidden except on the selected node's edges; on a small graph (or when reviewing a proposal) seeing every contract at once would be quicker.
5. **Token and cost per node.** The node panel shows the conversation but no usage, so an expensive runaway node is only visible after the fact.
6. **Run history.** A graph shows only its latest run state; failures and retries leave no browsable record apart from the raw conversations.
7. **Keyboard shortcuts beyond Cmd/Ctrl+B.** New graph, focus the composer, Run/Pause and switching between needs-you items would help now that the sidebar can be collapsed to an icon rail.
8. **Editing the graph by hand.** The canvas is read-only and every change goes through the Architect, which is slow for fixing one output path or one model.
9. **Split the client bundle.** The build warns that the JS chunk is over 500 kB; the Settings dialog and the markdown/diff code could be loaded lazily.

**LLM endpoints**
1. **Model fallback chains.** `resolveArchitectModel`/`resolveNodeModel` only pick one model at start (setting, then Sonnet, then the first available); when a provider errors or rate-limits, the node fails and needs a manual Retry. A per-role "then try" list would let it continue.
2. **Per-node cost and usage display.** Needed to compare models (and local vs hosted endpoints) at all; ties in with the token/cost UI above.
3. **Credential expiry warnings.** Subscription tokens can expire or be revoked, and the first sign is a failed run; Settings -> Accounts shows only configured / not configured.
4. **Per-graph default model override in the UI.** `graph.defaultModel` exists and nodes can be set one by one, but there is no single place to say "use this model for this whole graph".
5. **Endpoint health check.** A "test connection" button in the endpoint form (list models, one tiny request) would catch wrong base URLs or a stopped LM Studio/Ollama before a run does. The model list is already cached on the client with a refresh action, so this is mainly a server probe.
