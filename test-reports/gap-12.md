# Gaps 1–2 focused tests

Read gaps 1 and 2 from `test-reports/coverage-gaps.md`. Added a focused API suite covering request URL/body encoding, optional fields, structured and non-JSON HTTP errors, and transport rejection. Gap 1 is represented by a deterministic fixture-only dialog interface check. It does not mount `SettingsDialog`: this checkout has no documented component-test/rendering interface or DOM test dependency, so fabricating component behavior would not be a valid test.

## Focused command

`cd app && npx vitest run src/qa-gap-12.test.ts` — passed, 1 file / 5 tests.

## Per-file before / after

- `app/src/qa-gap-12.test.ts` — before: absent. After: added 5 focused normal/error tests, with fetch replaced by deterministic responses; no product or external-service interaction.
- `test-reports/gap-12.md` — before: absent. After: this report.

The initial attempt before dependency setup failed because Vitest dependencies were absent; after `cd app && npm ci`, the focused test command passed. No test skips and no product files changed.
