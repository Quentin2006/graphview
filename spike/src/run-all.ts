import { spawnSync } from "node:child_process";

const checks = ["test:credentials", "spike:1", "spike:2", "spike:3", "spike:4", "spike:4n", "spike:6", "spike:7", "spike:5"];
let failed = 0;
let skipped = 0;
for (const c of checks) {
	const r = spawnSync("npm", ["run", "--silent", c], { encoding: "utf8" });
	process.stdout.write(r.stdout);
	process.stderr.write(r.stderr);
	if (r.status !== 0) failed++;
	else if (/^SKIP /m.test(r.stdout)) skipped++;
}
if (failed > 0) console.log(`${failed} CHECK(S) FAILED`);
else if (skipped > 0) console.log("ALL RUNNABLE CHECKS PASSED; check5 UNVERIFIED (no credentials)");
else console.log("ALL CHECKS PASSED");
// 0 = everything ran and passed, 1 = a failure, 2 = nothing failed but a check was skipped (not fully verified).
process.exit(failed > 0 ? 1 : skipped > 0 ? 2 : 0);
