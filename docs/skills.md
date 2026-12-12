# Skills — reusable instructions for agents and the Architect

A **skill** is a named folder containing a `SKILL.md`: a short description plus
markdown instructions. Graphview adds default skills to every agent and join
node, lets the Architect give individual nodes extra skills, and lets any node
or the Architect read a skill on demand. Skills are plain files: you can write
them by hand, edit them in **Settings → Skills**, or have the Architect propose
one for your approval. An Architect's skill proposal is never saved without
your approval.

## File format and location

```
~/.config/graphview/skills/review/SKILL.md        # global, Graphview-managed
~/.agents/skills/review/SKILL.md                 # global, read-only (cross-tool location)
app/skills/graphview-architect/SKILL.md          # built-in, read-only, shipped with Graphview
<project>/.graph/skills/review/SKILL.md           # project, Graphview-managed, overrides global
<project>/.agents/skills/review/SKILL.md          # project, read-only, overrides global
```

`.agents/skills` is the common cross-tool location used by tools such as Claude Code
and opencode. `~/.agents/skills` may itself be a symlink into a dotfiles folder, and
individual skill folders or `SKILL.md` files may be symlinks too: unlike Graphview's
own folders, symlinks in these read-only roots are followed. In a project,
`<project>/.agents/skills` comes from the repository, so its symlinks are followed
only when they resolve to a path inside that project. Graphview's managed folders
(`~/.config/graphview/skills` and `.graph/skills`) still refuse symlinks.
Like `library`, the name `skills` is reserved: a graph cannot be created with
that name (or `Dockerfile` and the other `.graph/` project-data entries), so a
graph folder can never shadow or delete the project skill store.
Set `GRAPHVIEW_AGENTS_SKILLS_DIR` to override the global `.agents` root (an empty
directory disables it).

Within a scope, the Graphview-managed folder wins over `.agents/skills` for the
same name. Across scopes, any project skill still overrides any global skill.
Graphview never writes to or deletes from `.agents/skills`: a `.agents` skill is
shown with an `.agents` badge in Settings → Skills and cannot be deleted there
(edit or delete the file yourself). Changing its description, body or "Use on
every node" flag saves a Graphview-managed copy in the same scope, which then
takes precedence. Removing a skill that exists only in `.agents/skills` fails with
a 409 error directing you to edit it there.

The folder name is the skill name: lowercase letters, digits and hyphens,
starting with a letter or digit, at most 64 characters (`^[a-z0-9][a-z0-9-]{0,63}$`).
Malformed `SKILL.md` files are ignored with a warning; the rest of the skills
still load. The body is kept byte-for-byte (max 64 KB); the description must be
one line of at most 300 characters.

```markdown
---
name: review
description: How to review a Graphview node's output before submitting it
default: false
---

# Review checklist

1. Run the node's declared check command; if it fails, fix the cause.
2. Confirm every declared output file exists.
3. Use `git diff` to verify the changes match the node's summary.
```

Frontmatter is tolerant: name, description, `default: true|false` and
`architect: true|false` are read from a `---` block; unknown keys (for example
`allowed-tools`, `license` or `metadata`) are ignored, scalars may be quoted,
and YAML block scalars (`description: >` or `description: |` followed by
indented lines) are folded into a single line. The content after the closing
`---` is the instructions. Both flags are optional and default to `false`; a
skill cannot have both `default: true` and `architect: true` (that is a
validation error, because an Architect skill is never applied to nodes). For
`.agents/skills` files,
whitespace in descriptions is collapsed and descriptions longer than 300
characters are truncated with `…` rather than rejecting the skill. Bodies over
64 KB and folder names that do not match the skill-name pattern are still
skipped with a warning.

## Global vs project scope, defaults

A **global** skill lives in the Graphview config folder and is available in
every project. A **project** skill lives in the current project's `.graph/skills`
folder and is available only there. When both scopes define the same name, the
project skill **overrides** the global one completely (description, default flag
and body) — the UI marks it "overrides global". This is also true for `default`:
an override with `default: false` is not a default skill in that project.

Over HTTP, global skills live at `/api/global/skills` (and the global library at
`/api/global/library`); project skills and library entries live on the project routes
(`/api/projects/:pid/skills`, `/api/projects/:pid/library`). The legacy un-prefixed
routes (`/api/skills`, `/api/library`) are the **default project's** routes: they list
the merged project-over-global view and write to that project (Q-117).

A skill with `default: true` is added to the instructions of **every agent and
join node** in its scope when that node's conversation is created (project
defaults and global defaults that were not overridden). Default skills do not
apply to condition or milestone nodes: skills are only allowed on agent and join
nodes.
Their full bodies are included once in the node's `# Skills` section; later
changes to a skill do not rewrite an existing conversation. Use the Settings
toggle "Use on every node" to flip this flag without editing the markdown.

## Architect skills

A skill with `architect: true` is listed by name and description in the system
prompt of the Architect of every graph conversation, under the heading "Architect
skills (for you only)"; its full instructions are loaded on demand with the
Architect's `load_skill` tool, so they do not weigh on every turn. It is never
applied to nodes: `withSkills` never adds it, it cannot be a default skill, and
putting its name in a node's `skills` field is a validation error when the
Architect proposes a graph. Settings marks it with an **Architect** pill.
Use the "Load for the Architect" toggle in Settings → Skills; it is mutually
exclusive with "Use on every node". Architect skills shipped by Graphview live
in `app/skills/<name>/SKILL.md`; the first one, `graphview-architect`, documents
how to design Graphview graphs.

## Built-in skills

Graphview ships read-only skills in `app/skills/<name>/SKILL.md`, resolved from
the module location (not the current working directory). They have the lowest
precedence: any global or project skill with the same name completely overrides
a built-in one. Like `.agents` skills, built-ins are listed in Settings → Skills
with a **Built-in** badge, cannot be deleted there (409), and editing or
toggling one saves a Graphview-managed **global** copy that takes precedence.
Removing that copy with **Reset to built-in** brings the shipped version back.
Set `GRAPHVIEW_BUILTIN_SKILLS_DIR` to override the folder for tests; set it to
an empty string to disable built-ins entirely.

## Per-node skills

The Architect may put `"skills": ["name", ...]` on an **agent** or **join** node
of a proposed graph to add extra skills on top of the defaults:

```json
{ "id": "reviewer", "title": "Review", "prompt": "review the diff",
  "input": { "files": ["plan.md"] },
  "output": { "files": ["review.md"], "summary": true },
  "skills": ["review", "security-review"] }
```

At most 20 distinct, valid names are allowed; duplicates and skills on condition
or milestone nodes are validation errors (skills are only allowed on agent and join nodes). Unknown names are rejected when the
Architect proposes the graph, so a proposal cannot silently reference a skill
that does not exist. The node panel shows the extra skills as pills with a note
that defaults also apply.

## `load_skill`

Nodes and the Architect both have a read-only `load_skill` tool. Calling it
without arguments lists the project's effective skills (name, scope, default
flag, description); calling it with `{ "name": "review" }` returns the full
description and instructions. An unknown name returns an error listing the
available skills. Nodes can use it to re-read a skill after a resume or to load
a non-default skill mentioned in their prompt.

The Architect additionally has `list_skills()` (summaries, with Architect-only
skills marked as such) and
`propose_skill({ name, description, content, scope, default?, architect? })`. It uses these
to discover what a project already has and to suggest new or improved skills;
it cannot write skill files itself.

## @mentions in the Architect chat

Type `@` in the Architect composer to autocomplete the project's effective
skills; arrow keys and Enter/Tab accept a match. A sent `@skill-name` is shown
as a chip in the conversation, and the Architect receives that skill's full
content as a note before it answers. Mention a skill when you want that
convention used for the graph being designed; the Architect will normally add
it as a node skill or mention it in a node prompt.

## Architect-proposed skills and approval

`propose_skill` never saves a skill directly. It creates a pending proposal,
shown as a card in the Architect panel with the skill's scope, default flag,
description and (for updates) a line diff against the previous instructions.
The graph list shows the number of pending skills under "needs you" and the
sidebar Activity list links to them. **Approve** writes the skill to its scope;
**Reject** discards the proposal. Either way the Architect is notified in its
chat so it can continue. A proposal for the same name replaces an earlier
pending proposal for that name. You can also manage skills directly in
**Settings → Skills** at any time.

## Reviewing a proposal's diff

When the Architect proposes a graph, the canvas switches to **Proposed** and
shows added, removed and changed nodes/edges with colored outlines and tags;
the **Current | Proposed** toggle switches views. Click a node to open a diff
panel with its before/after fields (unchanged lines in prompts can be folded or
expanded), plus graph-level changes such as the goal and edges —
including added or removed `skills` fields. The proposal card shows change
counts and a **Review changes** shortcut. Approve (Apply) or Discard from the
Architect panel; only Apply writes `graph.json`. Approval of a skill proposal
is separate: it saves a `SKILL.md`, not a graph.
