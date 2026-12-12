# Protected paths

Some files are trusted project code or secrets, so a node is not allowed to change them silently. When a node submits work (`submit_output`) and its lane changes touch a protected path, Graphview holds the submission **before anything is committed or published**. This covers the whole diff from the merge-base with the graph branch (else the graph start) to the current tree, so a node that commits the change itself is still held, and it is inspected after the node's check has run, so files the check wrote are held too. The held card shows the changed protected files and a diff of just those files.

- **Allow once** lets this submission continue; the work is committed and published as usual.
- **Deny** records the rejection: the node is held with a `changes-requested` raise, and nothing is committed. Retry the node after changing the approach.

The approval belongs to one submission only. A later submission that touches a protected path is held again.

## Defaults

Protected by default (globs, matched against repo-relative paths):

| Path | Why |
| --- | --- |
| `.graph/hooks.json` | Project-owner shell/HTTP handlers the engine trusts. |
| `.graph/**/*.json` | Graph, meta and library configuration the engine reads. |
| `.graph/Dockerfile`, `.graph/container.env` | Container image and its environment. |
| `Dockerfile`, `Containerfile` (any directory) | Container image definitions. |
| `.env`, `.env.*` (any directory) | Secrets. |
| `.github/workflows/**`, `.gitlab-ci.yml`, `.circleci/**`, `Jenkinsfile`, `azure-pipelines.yml` | CI configuration that runs with repository credentials. |

## Per-project configuration

Add or relax patterns in `.graph/protected-paths.json`:

```json
{
  "$schema": "../docs/schemas/protected-paths.schema.json",
  "paths": ["deploy/**", "infra/*.tf"],
  "exclude": [".graph/library/**"]
}
```

- `paths`: extra globs to protect, on top of the defaults (picomatch syntax; dotfiles match).
- `exclude`: globs that suppress a hold even when a protected pattern matches.

A missing or malformed file means the defaults only. Like `hooks.json`, this file is project configuration: changing it is itself a protected change (it matches `.graph/**/*.json`).

Only changes a submission would commit are inspected, after the node's check, measured from the merge-base with the graph branch (else the graph start): committed and uncommitted changes alike, tracked edits and deletions, renames (both sides), and untracked files that git does not ignore. Protected patterns match case-insensitively, because on a case-insensitive filesystem `.GRAPH/hooks.json` is `.graph/hooks.json`; `exclude` patterns stay case-sensitive, so a case variant of an excluded path is still held. The same hold applies to a milestone merge resolver before it commits its resolution.
