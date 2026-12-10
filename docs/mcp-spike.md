# MCP PR0 spike: SDK pin and raw JSON Schema

Status: complete. This records the two questions rollout PR 0 had to settle
before any MCP code is written (merged MCP design, platform epic #1, track 10).
No MCP code ships in this PR.

## Pinned dependency

`@modelcontextprotocol/sdk` is pinned exactly at `1.32.2` in `app/package.json`,
like every other dependency in the project. The package declares Node >= 18;
the project already requires >= 22.19.

Its dependencies stay deduped in the app's tree: `hono@4.13.22` and
`@hono/node-server@2.1.11` are shared single copies. `zod@4.6.7` is the single
copy, required by the SDK itself (`^3.25 || ^4.0`); the zod peers of
`@anthropic-ai/sdk` and `openai` are optional and do not pull it in, and `pi-ai`
has no zod dependency.

Import paths settled for the next PRs (the package uses a wildcard export, so
these are stable deep imports):

| Use | Import |
|---|---|
| Outbound client | `@modelcontextprotocol/sdk/client/index.js` |
| Outbound stdio transport | `@modelcontextprotocol/sdk/client/stdio.js` |
| Outbound HTTP transport | `@modelcontextprotocol/sdk/client/streamableHttp.js` |
| Inbound server | `@modelcontextprotocol/sdk/server/mcp.js` |
| Inbound HTTP transport | `@modelcontextprotocol/sdk/server/streamableHttp.js` |

All five resolve and load at runtime on the project's Node version.

## Raw MCP `inputSchema` through `defineTool`

**Answer: yes, with one typing caveat.** `defineTool` accepts a raw JSON Schema
object as `parameters` (`Tool.parameters` is "any JSON Schema object"), and the
Harness validates arguments against it at runtime with `pi-schema`'s `compile`,
which documents MCP server schemas as an untrusted input it supports.

- Type-level: a plain object schema compiles. `ToolArgs<TParameters>` falls back
  to `unknown` for a raw schema (only the builder types and the common TypeBox
  kinds get a static type), so tool code must narrow `args` itself before use.
- Runtime: draft-07 and 2020-12 style object schemas (nested objects, `required`,
  `enum`, `additionalProperties`, array bounds, `$schema`) compile and validate
  as expected.
- A schema without `type: "object"` compiles but barely constrains (JSON Schema
  semantics: `properties` only applies to objects). PR 2 already plans to wrap
  non-object schemas as `{type: "object", additionalProperties: true}`, so this
  is a note, not a blocker.

The design's fallback (a generic `mcp_call { server, tool, args }` tool) is not
needed.

## Exit criteria

- [x] `@modelcontextprotocol/sdk` pinned in `app/package.json` and lockfile.
- [x] Client/server/stdio/HTTP import paths load.
- [x] Raw object `inputSchema` passes `defineTool` parameter typing, and the
      Harness runtime-validates against it.
- [x] `npm ci`, `npm run typecheck` and the existing tests still pass with the
      dependency installed.
- [x] No MCP module, settings key, graph field or route added (that is PR 1+).

Residual risk: `ToolArgs` is `unknown` for raw schemas, so each generated MCP
tool must validate or narrow its own arguments before using them.
