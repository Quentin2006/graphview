# Project knowledge and the constitution

Knowledge is a small set of approved entries that Graphview adds to every Architect prompt
and every node's instructions: **constitution** rules (binding) and **facts** (context).
Write a convention once instead of repeating it in every node prompt.

## Where it lives

Knowledge is project data, stored outside the repository in the per-project data dir
(`~/.local/share/graphview/<project id>/knowledge.json`, `GRAPHVIEW_DATA_DIR` overrides the
root). It is machine state, like lessons and the database, never part of the synced repo.
Pending proposals from the Architect live per graph in
`<project data dir>/graphs/<graph>/knowledge-proposals.json`.

## Entries

An entry is `{ kind, title, body }`; `title` is its identity (the id is the title's slug, so
saving a title again replaces that entry) and `body` is markdown that must stand on its own.

- `kind: "constitution"` — a rule the project must follow ("every API change updates
  `docs/openapi.yaml`"). Rules are binding: an agent that cannot follow one must flag the
  conflict instead of silently breaking it.
- `kind: "fact"` — background context ("tests run with `npx vitest`; the DB lives outside
  the repo").

Limits: 100 entries per project, title 120 characters, body 16 KB. Up to 40 entries / 12,000
characters are injected per prompt (rules first), so keep entries short and specific.

## Managing entries

**Settings → Knowledge** lists the entries of the selected project, and creates, edits or
deletes them. Over HTTP they are on the project routes: `GET /api/projects/:pid/knowledge`,
`PUT /api/projects/:pid/knowledge/:id`, `DELETE /api/projects/:pid/knowledge/:id` (the legacy
un-prefixed `/api/knowledge` routes are the default project's, like skills).

## Architect proposals

`propose_knowledge` never saves an entry directly: it creates a pending proposal, shown as a
card in the Architect panel with its kind, title and (for updates) a line diff. **Approve**
writes it to the project knowledge; **Reject** discards it. Either way the Architect is
notified so it can continue. A newer proposal for the same title replaces an older one.

## Importing AGENTS.md / CLAUDE.md

The Knowledge tab can send a project's `AGENTS.md` and `CLAUDE.md` to a graph's Architect
(`POST /api/projects/:pid/knowledge/import` with `{ "graph": "<name>" }`). The Architect reads
them and proposes entries (rules for durable conventions, facts for context), which still need
your approval. The file text is treated as data, never as instructions Graphview follows, and
nothing is saved without approval. Only regular files inside the project are read (symlinks are
refused), each capped at 64 KB, and the text reaches the Architect inside an explicit
untrusted-data fence with Graphview/tool-looking markers escaped.

## Injection

- The Architect's system prompt gets a "Project knowledge (approved by the user)" section
  after the library section.
- Every node conversation (agent, join, condition, milestone) gets the same section appended
  to its instructions when it is created, like skills. A later change does not rewrite an
  existing conversation.
