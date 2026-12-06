# Live rootless Podman test report

- **Run:** 13
- **Environment:** Podman is installed and `podman info --format '{{.Host.Security.Rootless}}'` returned `true`.
- **Command:** `cd app && GV_PODMAN_TESTS=1 npx vitest run src/server/engine/podman.test.ts`
- **Result:** Passed. Vitest reported **1 test file passed; 22 tests passed, 0 failed** (11.13 s total).
- **Gated live tests:** The output explicitly listed `podman integration (GV_PODMAN_TESTS=1) (2)`, and both ran and passed: simultaneous reachability of two lane containers through fresh host ports, and confirmation that background processes are gone after container removal.
- **Fixture cleanup:** The live tests passed their container-removal/process-cleanup assertion. A post-run `podman ps -a` showed no transient test containers; it did show four unrelated, running Graphview lane fixture containers (`qa-fixtures`, `qa-catalog`, `qa-flakes`, `qa-live-script`). These were not created by this test run and were left untouched. No global setup or prune was run.
