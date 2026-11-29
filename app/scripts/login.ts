// npm run login -- <provider> [oauth|api_key]   e.g. anthropic, openai-codex, openai, or a custom endpoint id.
// Saved to Graphview's own credential store (never ~/.pi).
import { createInterface } from "node:readline/promises";
import { createGraphviewModels } from "../src/server/engine/models.ts";
import { credentialsPath } from "../src/server/engine/paths.ts";
import { loginOptions } from "../src/server/engine/providers.ts";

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
const { models, store } = createGraphviewModels();
const known = models.getProviders();
const target = models.getProvider(provider);
if (!target) {
  console.error(`Unknown provider "${provider}". Available: ${known.map((p) => p.id).join(", ")}`);
  process.exit(2);
}
// Default: subscription OAuth when the provider offers it, otherwise an API key.
const requested = process.argv[3];
if (requested !== undefined && requested !== "oauth" && requested !== "api_key") {
  console.error(`Login type must be "oauth" or "api_key" (got "${requested}")`);
  process.exit(2);
}
const type: "oauth" | "api_key" = requested ?? (target.auth.oauth ? "oauth" : "api_key");
if (type === "oauth" ? !target.auth.oauth : !target.auth.apiKey?.login) {
  const offers = [target.auth.oauth ? "oauth" : "", target.auth.apiKey?.login ? "api_key" : ""].filter(Boolean).join(", ");
  console.error(`${target.name} does not support ${type} login (it supports: ${offers || "nothing interactive"})`);
  process.exit(2);
}
await store.ensureDir();
const rl = createInterface({ input: process.stdin, output: process.stdout });
try {
  await models.login(provider, type, {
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
  }, loginOptions());
  console.log(`Logged in. Saved to ${credentialsPath()}`);
} finally {
  rl.close();
}
process.exit(0);
