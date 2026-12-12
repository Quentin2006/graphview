import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxProvider, type Provider } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { ProviderAccountMeta } from "../../shared/settings.ts";
import { FileCredentialStore } from "./credentials.ts";
import { createGraphviewModels } from "./models.ts";
import {
  COOLDOWN_BASE_MS, COOLDOWN_MAX_MS, PooledModels, PoolRegistry, accountHealth, cooldownMs, newAccountState, observeAccount,
  pickAccount, rememberSession, resetAccount, resetSlotHealth, stickyKey, type AccountPoolState,
} from "./pool.ts";
import { SettingsService, checkAccountLabel, parseProviderAccounts } from "./settings.ts";

const all = (slots: string[], hasCredential: (slot: string) => boolean = () => true) => (slot: string) =>
  ({ enabled: slots.includes(slot), hasCredential: hasCredential(slot) });

function states(...slots: string[]): AccountPoolState[] {
  return slots.map((slot) => newAccountState(slot));
}

describe("pickAccount", () => {
  it("reuses the sticky slot of the session while it is eligible", () => {
    const [a, b, c] = states("p", "p~b", "p~c");
    a.lastUsedAt = 3; b.lastUsedAt = 1; c.lastUsedAt = 2;
    const sticky = new Map([["s1", "p~c"]]);
    expect(pickAccount([a, b, c], all(["p", "p~b", "p~c"]), { now: 10, sessionId: "s1", sticky })?.slot).toBe("p~c");
  });

  it("falls back to LRU when the sticky slot is no longer eligible", () => {
    const [a, b] = states("p", "p~b");
    a.lastUsedAt = 5; b.lastUsedAt = 1;
    a.authFailed = true;
    const sticky = new Map([["s1", "p"]]);
    expect(pickAccount([a, b], all(["p", "p~b"]), { now: 10, sessionId: "s1", sticky })?.slot).toBe("p~b");
  });

  it("picks the least recently used and records the use before returning", () => {
    const [a, b] = states("p", "p~b");
    a.lastUsedAt = 1; b.lastUsedAt = 2;
    const picked = pickAccount([a, b], all(["p", "p~b"]), { now: 10 })!;
    expect(picked.slot).toBe("p");
    expect(picked.lastUsedAt).toBe(10);
    expect(picked.inFlight).toBe(1);
  });

  it("gives parallel picks distinct accounts", () => {
    const [a, b] = states("p", "p~b");
    const avail = all(["p", "p~b"]);
    expect(pickAccount([a, b], avail, { now: 10 })?.slot).toBe("p");
    expect(pickAccount([a, b], avail, { now: 10 })?.slot).toBe("p~b");
  });

  it("excludes a cooling account until its cooldown expires", () => {
    const [a, b] = states("p", "p~b");
    a.lastUsedAt = 1; b.lastUsedAt = 0;
    b.cooldownUntil = 1_000;
    expect(pickAccount([a, b], all(["p", "p~b"]), { now: 500 })?.slot).toBe("p");
    expect(pickAccount([a, b], all(["p", "p~b"]), { now: 1_000 })?.slot).toBe("p~b");
  });

  it("retries the earliest-cooling account when all are cooling", () => {
    const [a, b, c] = states("p", "p~b", "p~c");
    a.cooldownUntil = 5_000; b.cooldownUntil = 2_000; c.cooldownUntil = 3_000;
    expect(pickAccount([a, b, c], all(["p", "p~b", "p~c"]), { now: 10 })?.slot).toBe("p~b");
  });

  it("retries the primary once when every account failed auth or quota", () => {
    const [a, b] = states("p", "p~b");
    a.quotaExhausted = true; b.authFailed = true;
    expect(pickAccount([a, b], all(["p", "p~b"]), { now: 10 })?.slot).toBe("p");
    resetAccount(a); resetAccount(b);
    a.lastUsedAt = 5;
    expect(pickAccount([a, b], all(["p", "p~b"]), { now: 10 })?.slot).toBe("p~b");
  });

  it("returns undefined when no account has a credential", () => {
    const [a, b] = states("p", "p~b");
    expect(pickAccount([a, b], all(["p", "p~b"], () => false), { now: 10 })).toBeUndefined();
    expect(pickAccount([], all([]), { now: 10 })).toBeUndefined();
  });

  it("never falls back to a disabled account", () => {
    const [a, b] = states("p", "p~b");
    const available = (slot: string) => ({ enabled: slot === "p~b", hasCredential: slot === "p" });
    expect(pickAccount([a, b], available, { now: 10 })).toBeUndefined();
  });
});

describe("health", () => {
  it("maps state to the reported health", () => {
    const s = newAccountState("p");
    expect(accountHealth(s, 0)).toBe("ok");
    s.cooldownUntil = 100;
    expect(accountHealth(s, 50)).toBe("cooling");
    expect(accountHealth(s, 100)).toBe("ok");
    s.authFailed = true;
    expect(accountHealth(s, 0)).toBe("auth");
    s.authFailed = false; s.quotaExhausted = true;
    expect(accountHealth(s, 0)).toBe("quota");
    resetAccount(s);
    expect(accountHealth(s, 0)).toBe("ok");
  });

  it("cools rate failures with exponential backoff capped at 15 minutes", () => {
    const s = newAccountState("p");
    s.inFlight = 1;
    observeAccount(s, "rate", 1_000);
    expect(s.cooldownUntil).toBe(1_000 + COOLDOWN_BASE_MS);
    observeAccount(s, "rate", 2_000);
    expect(s.cooldownUntil).toBe(2_000 + COOLDOWN_BASE_MS * 2);
    for (let i = 0; i < 20; i++) observeAccount(s, "rate", 3_000);
    expect(s.cooldownUntil).toBe(3_000 + COOLDOWN_MAX_MS);
    expect(s.inFlight).toBe(0);
  });

  it("honours a Retry-After hint but never above the cap", () => {
    const s = newAccountState("p");
    observeAccount(s, "rate", 1_000, 30_000);
    expect(s.cooldownUntil).toBe(31_000);
    // The shared parser flattens null (absent) and a date hint into epoch ms before it reaches the pool.
    observeAccount(s, "rate", 1_000, null);
    expect(s.cooldownUntil).toBe(1_000 + COOLDOWN_BASE_MS * 2);
    expect(cooldownMs(1, 60 * 60_000)).toBe(COOLDOWN_MAX_MS);
  });

  it("excludes auth and quota failures until reset, and success clears everything", () => {
    const s = newAccountState("p");
    observeAccount(s, "auth", 0);
    expect(s.authFailed).toBe(true);
    expect(s.lastErrorKind).toBe("auth");
    observeAccount(s, "quota", 0);
    expect(s.quotaExhausted).toBe(true);
    expect(s.lastErrorKind).toBe("quota");
    s.consecutiveFailures = 3; s.cooldownUntil = 9_999;
    observeAccount(s, null, 0);
    expect(s).toMatchObject({ authFailed: false, quotaExhausted: false, consecutiveFailures: 0, cooldownUntil: 0, lastErrorKind: undefined });
  });
});

describe("rememberSession", () => {
  it("keys stickiness by provider so one session id cannot cross providers", () => {
    expect(stickyKey("p", "s1")).not.toBe(stickyKey("q", "s1"));
    const sticky = new Map<string, string>();
    rememberSession(sticky, stickyKey("p", "s1"), "p~a");
    rememberSession(sticky, stickyKey("q", "s1"), "q");
    const [a] = states("p~a");
    const [b] = states("q");
    expect(pickAccount([a], all(["p~a"]), { now: 1, sessionId: stickyKey("p", "s1"), sticky })?.slot).toBe("p~a");
    expect(pickAccount([b], all(["q"]), { now: 1, sessionId: stickyKey("q", "s1"), sticky })?.slot).toBe("q");
  });

  it("keeps the map bounded and refreshes a reused session", () => {
    const sticky = new Map<string, string>();
    rememberSession(sticky, "s1", "p", 2);
    rememberSession(sticky, "s2", "p~b", 2);
    rememberSession(sticky, "s1", "p~c", 2);
    expect([...sticky.keys()]).toEqual(["s2", "s1"]);
    rememberSession(sticky, "s3", "p", 2);
    expect([...sticky.keys()]).toEqual(["s1", "s3"]);
    expect(sticky.get("s1")).toBe("p~c");
    rememberSession(sticky, "", "p", 2);
    expect(sticky.size).toBe(2);
  });
});

// ---------------------------------------------------------------- registry + facade

const EXTRA = "faux~aaaaaaaaaaaa";
const CREATED = "2024-01-01T00:00:00.000Z";

async function poolFixture(options: { ambientKey?: string } = {}) {
  const store = new FileCredentialStore(join(mkdtempSync(join(tmpdir(), "gv-pool-")), "credentials.json"));
  const faux = fauxProvider({ provider: "faux" });
  // A provider whose auth reports the stored key (or an ambient one), so each synthetic can be checked independently.
  const base: Provider = {
    ...faux.provider,
    auth: {
      apiKey: {
        name: "Test",
        resolve: async ({ credential }) => {
          const key = credential?.key ?? options.ambientKey;
          return key ? { auth: { apiKey: key } } : undefined;
        },
      },
    },
  };
  const accounts: Record<string, ProviderAccountMeta[]> = {
    faux: [
      { slot: "faux", label: "Primary", enabled: true, createdAt: CREATED },
      { slot: EXTRA, label: "Extra", enabled: true, createdAt: CREATED },
    ],
  };
  let now = 1_000;
  const inner = createModels({ credentials: store });
  const registry = new PoolRegistry({
    inner, store,
    settings: { accounts: () => structuredClone(accounts), saveAccounts: async (provider, list) => { accounts[provider] = list; } },
    now: () => now,
  });
  const pooled = new PooledModels(registry);
  pooled.setProvider(base);
  await store.modify("faux", async () => ({ type: "api_key", key: "A" }));
  await store.modify(EXTRA, async () => ({ type: "api_key", key: "B" }));
  await registry.sync();
  return { store, inner, registry, pooled, accounts, fauxModels: faux.models, advance: (ms: number) => { now += ms; } };
}

describe("PoolRegistry", () => {
  it("registers one synthetic per slot and each resolves its own credential", async () => {
    const { registry, inner } = await poolFixture();
    expect(registry.slots("faux").map((s) => s.slot)).toEqual(["faux", EXTRA]);
    expect((await inner.getAuth("faux"))?.auth.apiKey).toBe("A");
    expect((await inner.getAuth(EXTRA))?.auth.apiKey).toBe("B");
  });

  it("exposes one public provider and deduped models with the public id", async () => {
    const { pooled, fauxModels } = await poolFixture();
    expect(pooled.getProviders().map((p) => p.id)).toEqual(["faux"]);
    const available = await pooled.getAvailable("faux");
    expect(available).toHaveLength(fauxModels.length);
    expect(available.every((m) => m.provider === "faux")).toBe(true);
  });

  it("moves a session to another account after an auth failure", async () => {
    const { registry } = await poolFixture();
    const first = registry.pick("faux", "s1");
    registry.observeMessage(first, fauxAssistantMessage("x", { stopReason: "error", errorMessage: "401 unauthorized" }));
    expect(registry.state(first)?.authFailed).toBe(true);
    expect(registry.pick("faux", "s1")).not.toBe(first);
  });

  it("promotes the most recently used extra when the primary is deleted", async () => {
    const { registry, store, accounts } = await poolFixture();
    registry.state(EXTRA)!.lastUsedAt = 5_000;
    await registry.removeAccount("faux");
    expect((await store.read("faux"))?.key).toBe("B");
    expect(await store.read(EXTRA)).toBeUndefined();
    expect(accounts.faux).toHaveLength(1);
    expect(accounts.faux[0]).toMatchObject({ slot: "faux", label: "Extra" });
  });

  it("never promotes a metadata-only extra over one with a credential", async () => {
    const META = "faux~bbbbbbbbbbbb";
    const { registry, store, accounts } = await poolFixture();
    accounts.faux!.push({ slot: META, label: "No key", enabled: true, createdAt: CREATED });
    await registry.sync();
    registry.state(EXTRA)!.lastUsedAt = 1;
    registry.state(META)!.lastUsedAt = 9_999;
    await registry.removeAccount("faux");
    expect((await store.read("faux"))?.key).toBe("B");
    expect(await store.read(META)).toBeUndefined();
    expect(accounts.faux![0]).toMatchObject({ slot: "faux", label: "Extra" });
  });

  it("leaves no primary credential when no extra has one", async () => {
    const { registry, store } = await poolFixture();
    await store.delete(EXTRA);
    await registry.sync();
    await registry.removeAccount("faux");
    expect(await store.read("faux")).toBeUndefined();
  });

  it("resets a slot's health after promotion or an explicit reset", async () => {
    const { registry } = await poolFixture();
    registry.state(EXTRA)!.authFailed = true;
    registry.reset(EXTRA);
    expect(registry.state(EXTRA)?.authFailed).toBe(false);
    registry.state("faux")!.authFailed = true;
    registry.state(EXTRA)!.lastUsedAt = 5_000;
    await registry.removeAccount("faux");
    expect(registry.state("faux")?.authFailed).toBe(false);
  });

  it("does not treat a deferred submission as success", async () => {
    const { registry } = await poolFixture();
    const slot = registry.pick("faux");
    const state = registry.state(slot)!;
    Object.assign(state, { authFailed: true, quotaExhausted: true, consecutiveFailures: 3, cooldownUntil: 9_999 });
    registry.observeMessage(slot, fauxAssistantMessage("x", { stopReason: "deferred" }));
    expect(state).toMatchObject({ authFailed: true, quotaExhausted: true, consecutiveFailures: 3, cooldownUntil: 9_999, inFlight: 0 });
  });

  it("routes deferred fetch and cancel back to the slot the handle was submitted on", async () => {
    const { registry, pooled, fauxModels } = await poolFixture();
    const model = fauxModels[0]!;
    const handle = { provider: "faux", modelId: model.id, api: model.api, id: "deferred-1" };
    registry.bindDeferred(handle, EXTRA);
    registry.state(EXTRA)!.inFlight = 1;
    registry.state("faux")!.lastUsedAt = 0;
    registry.state(EXTRA)!.lastUsedAt = 9_000;
    await pooled.cancelDeferred(model, handle);
    expect(registry.state(EXTRA)!.inFlight).toBe(0);
    expect(registry.state("faux")!.lastUsedAt).toBe(0);
    // An extra slot id carried by the handle resolves without a binding.
    expect(registry.deferredSlot({ ...handle, provider: EXTRA, id: "deferred-2" })).toBe(EXTRA);
  });

  it("labels a promoted credential-only extra as Primary instead of its slot id", async () => {
    const { registry, accounts } = await poolFixture();
    accounts.faux = accounts.faux!.filter((m) => m.slot !== EXTRA);
    await registry.sync();
    registry.state(EXTRA)!.lastUsedAt = 5_000;
    await registry.removeAccount("faux");
    expect(accounts.faux![0]).toMatchObject({ slot: "faux", label: "Primary" });
  });

  it("rescopes primary ambient auth once any slot has a stored credential", async () => {
    const { registry, store } = await poolFixture();
    expect(registry.slotConfigured(EXTRA)).toBe(true);
    expect(registry.slotConfigured("faux~cccccccccccc")).toBe(false);
    await store.delete("faux");
    await store.delete(EXTRA);
    await registry.sync();
    expect(registry.slotConfigured("faux")).toBe(true); // no stored account: ambient env is allowed
    await store.modify(EXTRA, async () => ({ type: "api_key", key: "B" }));
    await registry.sync();
    expect(registry.slotConfigured("faux")).toBe(false); // another account exists: no env fallback
    expect(registry.slotConfigured(EXTRA)).toBe(true);
  });

  it("never resolves ambient env for an extra slot", async () => {
    const { inner, store } = await poolFixture({ ambientKey: "ENV" });
    await store.delete(EXTRA);
    expect(await inner.getAuth(EXTRA)).toBeUndefined();
    await store.delete("faux");
    expect((await inner.getAuth("faux"))?.auth.apiKey).toBe("ENV");
  });

  it("resets a slot's health when its key is replaced, and is a no-op with the pool off", async () => {
    const { registry, pooled } = await poolFixture();
    registry.state("faux")!.authFailed = true;
    resetSlotHealth(pooled, "faux");
    expect(registry.state("faux")?.authFailed).toBe(false);
    const plain = createModels();
    expect(() => resetSlotHealth(plain, "faux")).not.toThrow();
  });

  it("counts a key in any account slot and removes every slot's credential", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gv-settings-slots-"));
    const store = new FileCredentialStore(join(dir, "credentials.json"));
    const settings = new SettingsService({ models: createModels({ credentials: store }), store, path: join(dir, "settings.json") });
    await store.modify("ep", async () => ({ type: "api_key", key: "A" }));
    expect(await settings.hasKey("ep")).toBe(true);
    await store.delete("ep");
    await store.modify("ep~aaaaaaaaaaaa", async () => ({ type: "api_key", key: "B" }));
    expect(await settings.hasKey("ep")).toBe(true); // an extra slot counts
    await settings.addEndpoint({ id: "ep", name: "EP", baseUrl: "http://127.0.0.1:8080/v1", api: "openai-completions", models: [{ id: "m" }] });
    await settings.removeEndpoint("ep");
    expect(await settings.hasKey("ep")).toBe(false);
    expect(await store.read("ep~aaaaaaaaaaaa")).toBeUndefined();
  });
  it("keeps a cooldown on an unclassified model error but clears it on success", async () => {
    const { registry } = await poolFixture();
    const slot = registry.pick("faux");
    const state = registry.state(slot)!;
    state.consecutiveFailures = 2;
    state.cooldownUntil = 5_000;
    registry.observeMessage(slot, fauxAssistantMessage("x", { stopReason: "error", errorMessage: "context window exceeded" }));
    expect(state.cooldownUntil).toBe(5_000);
    expect(state.inFlight).toBe(0);
    registry.observeMessage(slot, fauxAssistantMessage("ok"));
    expect(state.cooldownUntil).toBe(0);
    expect(state.consecutiveFailures).toBe(0);
  });

  it("releases the in-flight count of a pick without a message", async () => {
    const { registry } = await poolFixture();
    const slot = registry.pick("faux");
    expect(registry.state(slot)?.inFlight).toBe(1);
    registry.release(slot);
    expect(registry.state(slot)?.inFlight).toBe(0);
  });

  it("never uses a disabled account, even when it is the only one with a credential", async () => {
    const { registry, store, accounts } = await poolFixture();
    accounts.faux![0]!.enabled = false;
    await store.delete(EXTRA);
    await registry.sync();
    // One rule everywhere: a disabled slot is never picked (the enabled extra has no credential either).
    expect(() => registry.pick("faux")).toThrow(/no enabled account/);
    accounts.faux![0]!.enabled = true;
    accounts.faux![1]!.enabled = false;
    expect(registry.pick("faux")).toBe("faux");
  });

  it("throws rather than using a disabled primary when every account is disabled", async () => {
    const { registry, accounts } = await poolFixture();
    for (const m of accounts.faux!) m.enabled = false;
    expect(() => registry.pick("faux")).toThrow(/no enabled account/);
  });

  it("isolates account health", async () => {
    const { registry } = await poolFixture();
    const first = registry.pick("faux", "s1");
    registry.observeMessage(first, fauxAssistantMessage("x", { stopReason: "error", errorMessage: "401 unauthorized" }));
    const other = first === "faux" ? EXTRA : "faux";
    expect(registry.state(first)?.authFailed).toBe(true);
    expect(registry.state(other)?.authFailed).toBe(false);
  });
});

describe("pool wiring", () => {
  it("is opt-in behind GRAPHVIEW_PROVIDER_POOL", () => {
    const dir = mkdtempSync(join(tmpdir(), "gv-pool-flag-"));
    const make = () => createGraphviewModels(new FileCredentialStore(join(dir, "credentials.json")), join(dir, "settings.json")).models;
    const previous = process.env.GRAPHVIEW_PROVIDER_POOL;
    try {
      delete process.env.GRAPHVIEW_PROVIDER_POOL;
      expect(make()).not.toBeInstanceOf(PooledModels);
      process.env.GRAPHVIEW_PROVIDER_POOL = "1";
      expect(make()).toBeInstanceOf(PooledModels);
    } finally {
      if (previous === undefined) delete process.env.GRAPHVIEW_PROVIDER_POOL; else process.env.GRAPHVIEW_PROVIDER_POOL = previous;
    }
  });
});

describe("provider account metadata", () => {
  it("drops invalid entries and keeps the first of duplicate slots", () => {
    const parsed = parseProviderAccounts({
      faux: [
        { slot: "faux", label: " Primary ", enabled: true, createdAt: CREATED },
        { slot: EXTRA, label: "bad\u0000label", enabled: true, createdAt: CREATED },
        { slot: "other~bbbbbbbbbbbb", label: "Wrong provider", enabled: true, createdAt: CREATED },
        { slot: "faux", label: "Duplicate", enabled: true, createdAt: CREATED },
      ],
      "bad~provider": [{ slot: "bad~provider~cccccccccccc", label: "x", enabled: true, createdAt: CREATED }],
    });
    expect(Object.keys(parsed)).toEqual(["faux"]);
    expect(parsed.faux).toHaveLength(1);
    expect(parsed.faux![0]!.label).toBe("Primary");
  });

  it("validates labels", () => {
    expect(checkAccountLabel(" Work ")).toBe("Work");
    expect(checkAccountLabel("x".repeat(41))).toBeUndefined();
    expect(checkAccountLabel("two\nlines")).toBeUndefined();
    expect(checkAccountLabel("")).toBeUndefined();
  });
});
