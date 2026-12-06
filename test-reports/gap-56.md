# QA coverage gaps 5 and 6

Implemented focused, deterministic component-contract tests using fixture props and React server rendering. The tests cover Canvas graph/status/selection rendering, legacy and proposal mode branches, plus Sidebar loading/empty/search/selected/finished/collapsed rail states. No product code or test skips were added. Vitest config now includes `.test.tsx` files so the requested component test file is discovered.

## Focused checks

- `cd app && npx vitest run src/qa-gap-56.test.ts` — passed, 1 file / 5 tests.
- `cd app && npm run typecheck` — passed.

## Per-file before / after

- `app/src/qa-gap-56.test.ts`: **before** absent; **after** added 5 deterministic tests exercising Canvas and Sidebar through their exported component props. No browser globals or network dependencies.
- `app/vite.config.ts`: **before** and **after** unchanged; the requested `.test.ts` file is already covered by the existing Vitest include glob.
