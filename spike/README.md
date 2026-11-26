# Graphview Phase 1 spike: Pi Durable on SQLite

Verifies the engine assumptions in `docs/plan.md` before anything else is built. Node >= 22.19 (runs `.ts` directly with Node's type stripping, so no build step and no TS parameter properties/enums).

```
cd spike && npm install
npm run spike:all        # checks 1-5 (+ credential store self-test)
npm run spike:1 .. :5    # one check
npm run login -- anthropic   # subscription OAuth login, you run this
npm run typecheck
```

Pinned (exact): `@earendil-works/pi-durable`, `pi-ai`, `chord`, `pi-schema` all `1.6.1`.

## Isolation
- SQLite files: `~/.local/share/graphview-spike/<check>-<timestamp>/` (outside the repo/Syncthing). Removed on PASS, kept on FAIL for inspection.
- One process per DB: `graphview.lock` (atomic lock file, see `src/filelock.ts`: owner `pid:starttime`, taken over only when the owner is dead, stale temp files swept on the next acquire).
- Credentials: `~/.config/graphview/credentials.json` (0600, dir 0700), `FileCredentialStore` in `src/credentials.ts`. Nothing reads or writes `~/.pi`.

## Checks (checks 1-4 use pi-ai's `fauxProvider`, no credentials needed)
The faux model is scripted from the transcript, not a queue, so concurrent conversations and a restarted process answer identically. Each check spawns real worker processes (`src/worker.ts`) and SIGKILLs them.

| # | What | Result |
|---|------|--------|
| 1 | 3 conversations in one Harness, all finish, tools overlapped (peak concurrency 3) | PASS |
| 2 | `ask_user` (replay `safe`) parks on a signal, SIGKILL, new process: still `sleeping` after reopen, `harness.signal` -> `delivered`, run finishes with the answer | PASS |
| 3 | SIGKILL during a slow replay-safe tool; reopen + `resume()` reruns it and the run finishes | PASS |
| 4a | Two `npm test` (fake: 2 s) from two conversations never overlap | PASS |
| 4b | One running + one waiter (asleep per `watchTaskGraph()`), SIGKILL; queued call runs after restart, no overlap | PASS |
| 4c | Crash after release, before the holder's terminal commit (fault injection): replay must re-queue, not bypass | PASS (FAILED before the in-tool re-check) |
| 4d | Crash right after the holder commit: no wedge, no overlap | PASS |
| 4n | Negative control: lock disabled => same scenario overlaps | PASS (overlap shown) |
| 6 | Abort a queued call and abort the holder: lock freed, next waiter runs | PASS |
| 6b | Abort a holder whose tool finishes under an aborted context: release uses `withoutAbortSignal(context)` | PASS |
| 7 | Dead waiters (`closed`/`not_found` signal results) are dropped in the hand-over commit | PASS |
| 5 | Real Haiku call using only Graphview's store | SKIP until you run the login (expected) |

Check 5 (real Haiku via Graphview's own credential store) PASSES once you have run the login: it pins `claude-haiku-5-5`.

Login: `npm run login -- anthropic` offers "Browser login" or "Copy code login (headless)" (a `select` prompt), prints the auth URL, then waits for the callback or a pasted code. I only ran it far enough to see the URL, then killed it.

## Command lock design (as built, revision 2)
- **Holder and queue live in SQLite**: a Pi Durable session document (`app.command-lock`) in the same DB file. Every change (enqueue, release, hand-over, startup prune) is one `harness.commit()` that also calls `tx.signal()` to wake the next holder, so "holder changed" and "grant delivered" are atomic. No side journal file.
- Grants are per-acquire keys (`lock.<base64(cmd)>.<seq>`), and a call may run only if the DURABLE holder is its task id; an old signal value is never trusted.
- `acquire`/`release` are idempotent. A `signal` result of `closed`/`not_found`/`invalid` drops that waiter inside the commit and tries the next.
- `beforeTool` hook parks with `{ sleep: { signals } }`; `afterTool` releases (it also fires for aborts, so aborting a queued call or the holder frees the lock: check 6). The hook uses its own `context`; it never waits in-process, so there is nothing for `ctx.signal` to cancel.
- Startup: `reconcile()` (before `resume()`) prunes holder/waiters whose task is not live in `watchTaskGraph()` and hands over.
- **Surprise found by check 4c:** once a call has passed its `beforeTool` gate, Pi Durable never runs the gate again for that call. After a crash between our release and the call's terminal commit, a replayed `bash` therefore ran with its old grant while another call held the lock (overlap). Fix: the tool's own `execute()` (which does run on replay) re-checks the durable holder and parks on a fresh key. Phase 3 must apply the same to Pi's real `bash` (e.g. a same-named replacement tool that acquires, then delegates), since a `beforeTool` hook alone is not enough.
- Test-only options (`lockEnabled`, `crashAt`) are constructor args of `LockManager`, set from the worker's env in `src/worker.ts`; production code never reads env.
- `TODO(phase 3)` in `app.ts`: the shared-command regex is anchored and misses `cd x && npm test`, `npx`, `make test`, `bash -c ...`.

## Other findings
- WAL: `openNodeSqliteStorage` already sets `journal_mode = WAL` (+ `synchronous = NORMAL`); check 1 reads `PRAGMA journal_mode` from a second connection and asserts `wal`.
- DB/credential locks (`src/filelock.ts`): created atomically with content (temp file + `link()`), owner = `pid:starttime:uuid` (so a recycled pid is not mistaken for the owner), taken over only when the owner is dead (never by age), takeover serialized by an O_EXCL dir, release only removes a lock carrying our own token.
- Credential store: dir forced to 0700 even if it existed, temp file fsynced then renamed (+dir fsync), temp removed on failure. `login` reads secret prompts without echo on a TTY.
- Check 5 pins `claude-haiku-5-5`, the newest Haiku in the catalog.
- Replay-safe tools re-run from the top after a kill (a real second execution), `beforeTool` re-runs on every wake of a parked gate and after reopen, but NEVER again for a call that already passed it, even when that call is replayed after a crash (so enforcement must also live in `execute()`), parking from `execute` needs `as any` in `defineTool`, strip-only Node TS rejects parameter properties.
- `spike:all` exits 0 only when everything ran and passed; a skipped check5 prints "ALL RUNNABLE CHECKS PASSED; check5 UNVERIFIED (no credentials)" and exits 2.
