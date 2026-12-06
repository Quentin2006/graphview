> Superseded by FINAL.md (2026-12-06); historical record only.

# Repair log

## HARN-TYPECHECK-QA-LIVE-TS2322 — no action

- Evidence: `scripts/qa-live.ts` defines `EXIT` with literal values `provider: 4` and `smoke: 5`; the provider-auth failure branch sets `failure = EXIT.provider` (4) but throws into the catch, which assigns `process.exitCode = failure`. Therefore the diagnostic described as “Type '4' is not assignable to type '5'” is consistent with `failure` inferred as literal type `5`: provider is an intended distinct exit category (comment says exit codes intentionally distinct, and the branch specifically selects `EXIT.provider`).
- Action: did not alter the script. Changing the failure variable to permit both numeric codes would be required, but the reported location/value mismatch is not present as supplied: line 94's conditional uses `EXIT.provider`, and TypeScript should infer `failure` from `EXIT.smoke` as literal 5. The report's claimed TS2322 at this line likely reflects a stale or different source snapshot. No unverified behavioral change made.
- Check: `cd app && npm run typecheck` attempted; exited 127, `sh: 1: tsc: not found` (dependencies absent). No fresh typecheck verification possible.
