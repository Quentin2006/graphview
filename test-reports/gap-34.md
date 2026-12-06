# Coverage gaps 3–4

Added focused client settings API tests covering documented route wrappers, request method/body/headers, abort signals, refresh query, encoded identifiers, success decoding, API error decoding/fallbacks, and network errors. Fixtures are local deterministic `Response` values; fetch is stubbed, with no live service or timing dependency. No product code changed.

## Focused commands

- `cd app && npm ci` (dependency setup; passed)
- `cd app && npm test -- --run src/qa-gap-34.test.ts` (passed: 1 file, 4 tests)

## Per-file before/after

| File | Before | After |
|---|---|---|
| `app/src/qa-gap-34.test.ts` | Absent; no direct focused suite for `src/client/settingsApi.ts` identified in the ranked gap report. | Added four deterministic tests exercising GET/PUT/POST/DELETE wrappers, URL encoding and request construction, success paths, structured/fallback HTTP errors, and thrown network errors. |
| `test-reports/gap-34.md` | Absent. | Added this test and verification report. |

The ranked gap 4 (`src/server/index.ts`) is process bootstrap code with module-evaluation side effects and no documented injectable bootstrap interface. Rather than introduce product edits, mock internals, or start a real server with ambient process configuration, no server-index tests were added; test coverage targets gap 3 through its public interfaces. This is a limitation, not a claim that gap 4 is covered.
