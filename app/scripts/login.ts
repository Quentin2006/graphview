// npm run login -- anthropic   (subscription OAuth, saved to Graphview's own credential store)
import { createInterface } from "node:readline/promises";
import { createGraphviewModels } from "../src/server/engine/models.ts";
import { credentialsPath } from "../src/server/engine/paths.ts";

/** Read a secret without echoing it (raw mode on a TTY; piped stdin falls back to a plain line). */
async function readSecret(message: string): Promise<string> {
  if (!process.stdin.isTTY) return rl.question(`${message} `);
  rl.pause();
  process.stdout.write(`${message} `);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return await new Promise<string>((resolve, reject) => {
    let value = "";
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return done(() => resolve(value));
        if (ch === "\u0003") return done(() => reject(new Error("cancelled")));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    const done = (finish: () => void) => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdout.write("\n");
      rl.resume();
      finish();
    };
    process.stdin.on("data", onData);
  });
}

const provider = process.argv[2] ?? "anthropic";
if (provider !== "anthropic") {
  console.error(`Graphview login only wires the anthropic provider (got "${provider}")`);
  process.exit(2);
}
const { models, store } = createGraphviewModels();
await store.ensureDir();
const rl = createInterface({ input: process.stdin, output: process.stdout });
try {
  await models.login(provider, "oauth", {
    prompt: async (p) => {
      const opts = p.signal ? { signal: p.signal } : {};
      if (p.type === "select") {
        console.log(p.message);
        p.options.forEach((o, i) => console.log(`  ${i + 1}) ${o.label}${o.description ? ` - ${o.description}` : ""}`));
        const n = Number.parseInt(await rl.question("Choose a number: ", opts), 10);
        const picked = p.options[n - 1];
        if (!picked) throw new Error("invalid choice");
        return picked.id;
      }
      if (p.type === "secret") return await readSecret(p.message);
      return await rl.question(`${p.message} `, opts);
    },
    notify: (event) => {
      if (event.type === "auth_url") console.log(`Open this URL to sign in:\n${event.url}`);
      else if (event.type === "info") {
        console.log(event.message);
        for (const link of event.links ?? []) console.log(`${link.label ?? "More information"}: ${link.url}`);
      } else if (event.type === "device_code") console.log(`Code: ${event.userCode} at ${event.verificationUri}`);
      else if (event.type === "progress") console.log(event.message);
    },
  });
  console.log(`Logged in. Saved to ${credentialsPath()}`);
} finally {
  rl.close();
}
process.exit(0);
