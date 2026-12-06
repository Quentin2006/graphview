# Typecheck & Build Report (node: typecheck-build, run 1)

Environment: app/ workspace, dependencies installed via `npm install` (node_modules was absent; TypeScript 7.0.2 resolved from devDependencies).

## Typecheck

- Command: `npm run typecheck` (`tsc -p .`)
- Result: **PASSED** — exit code 0, no error output (the only output was the script header `> typecheck` / `> tsc -p .`).
- No errors to quote.

## Build

- Command: `npm run build` (`tsc -p . && vite build`)
- Result: **PASSED** — exit code 0, vite v8.3.8 built 88 modules.
- Output sizes:
  - `dist/index.html` — 2.86 kB (gzip: 1.07 kB)
  - `dist/assets/index-c1n_Q8SN.css` — 89.61 kB (gzip: 15.69 kB)
  - `dist/assets/index-BSNREVdQ.js` — 719.58 kB (gzip: 229.89 kB)
- Non-blocking warnings present (chunk >500 kB size warning; `use no memo` module-level directive note from `react-compiler-runtime`), but they did not fail the build.

## Last line of the build output

```
✓ built in 218ms
```

No code was changed during this node; only the report file was written.