// Offline self-test of the credential store (temp dir, fake credential). Run: npm run test:credentials
import { chmod, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCredentialStore } from "./credentials.ts";

const base = await mkdtemp(join(tmpdir(), "gv-cred-"));
await mkdir(join(base, "cfg"), { mode: 0o755 }); // pre-existing, too-open dir must be tightened
await chmod(join(base, "cfg"), 0o755);
const store = new FileCredentialStore(join(base, "cfg", "credentials.json"));
await store.modify("x", async () => ({ type: "api_key", key: "fake" }));
await Promise.all([1, 2, 3, 4, 5].map((i) => store.modify("y", async (c) => ({ type: "api_key", key: `${(c as any)?.key ?? ""}${i}` }))));
const dirMode = (await stat(join(base, "cfg"))).mode & 0o777;
const fileMode = (await stat(join(base, "cfg", "credentials.json"))).mode & 0o777;
const list = await store.list();
const leftovers = (await readdir(join(base, "cfg"))).filter((f) => f.endsWith(".tmp") || f.endsWith(".lock"));
await store.delete("x");
const ok = dirMode === 0o700 && fileMode === 0o600 && list.length === 2 && leftovers.length === 0 && (await store.read("x")) === undefined && ((await store.read("y")) as any).key.length === 5;
console.log(`${ok ? "PASS" : "FAIL"} credentials: dir=${dirMode.toString(8)} file=${fileMode.toString(8)} entries=${list.length}`);
await rm(base, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
