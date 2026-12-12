# External runtime CLI spike

This note records the CLI contract needed before implementing Graphview's
external runtime adapters. Runtime behaviour and command-line flags change
frequently; pin a CLI version in the image and verify every item below against
that exact binary with the stub-CLI contract before release.

## Candidate invocation surfaces

| Runtime | Non-interactive entry point | Events | Resume | MCP configuration |
|---|---|---|---|---|
| Claude Code | `claude -p` | `--output-format stream-json --verbose`; stream input is available with `--input-format stream-json` | `--resume <session-id>` | `--mcp-config <file> --strict-mcp-config` |
| Codex | `codex exec` | `--json` emits JSONL events | `codex exec resume <session-id>` | `mcp_servers` in isolated `config.toml` |
| OpenCode | `opencode run` | `--format json` emits JSON events | CLI continuation/session options need pin verification | generated isolated `opencode.json` |
| Pi CLI | `pi` in print/non-interactive mode | JSON/stream output options need pin verification | session options need pin verification | user-level `mcp.json`; project `.pi/mcp.json` may require trust |

The table is a probe plan, not a compatibility promise. In particular, do not
infer a shared event schema from the word JSON. Each adapter must ignore unknown
events, preserve raw lines in the per-attempt transcript, and treat malformed
events as diagnostics rather than successful completion. Only an accepted
`submit_output` ends a graph node successfully.

## Stub-CLI contract

The adapter tests and later fake-CLI integration should exercise each pinned
binary (or a compatible stub) with these behaviours:

1. Accept cwd, prompt/instructions, model, isolated config, and optional session
   id without reading user-level configuration or plugins.
2. Write newline-delimited events to stdout and diagnostics to stderr. Emit a
   stable session identifier before or with the first response event.
3. Expose only the configured Graphview MCP server. Verify whether startup asks
   for tool approval; unattended mode must not wait for an interactive prompt.
4. Support a first turn and a resumed turn. Record the exact resume command and
   verify that a resumed prompt is appended rather than replaying the first
   message as a new session.
5. Report model/token usage when available, including whether values are
   per-turn or cumulative. Missing or untrustworthy usage maps to `known:false`.
6. Exercise tool call success, tool error, process exit without a submit,
   authentication failure, malformed event, and SIGTERM/kill behaviour.
7. For Claude, separately verify that stream-json stdin can accept steering
   during a turn. Other adapters may queue steering until the next turn.

Capture sanitized fixtures for event parsing and record the exact binary
version, command, exit code, and observed fields. Never include credentials or
user configuration in fixtures.

## Release gate

Before an adapter is considered supported, run its probes against the exact
image-pinned version and record results here or in adapter-specific fixture
notes. A missing MCP tool, unexpected interactive approval, unparseable stream,
or non-resumable session blocks that adapter. Do not silently fall back to Pi.

Until an adapter lands, every external runtime selection runs on the built-in
Pi agent (nothing reads `node.runtime` at execution time yet); the node editor
and settings say so. The adapter work is tracked by issue #365.

## References

- [Claude Code CLI reference](https://docs.anthropic.com/en/docs/claude-code/cli-reference)
- [Claude Code MCP configuration](https://docs.anthropic.com/en/docs/claude-code/mcp)
- [Codex CLI reference](https://developers.openai.com/codex/cli/reference/)
- [Codex non-interactive mode](https://developers.openai.com/codex/non-interactive/)
- [OpenCode CLI commands](https://opencode.ai/docs/cli/)
- [Pi MCP documentation](https://docs.pi.dev/latest/mcp)
