import { describe, expect, it } from "vitest";
import {
  COOLDOWN_BASE_MS, COOLDOWN_MAX_MS, accountHealth, cooldownMs, newAccountState, observeAccount,
  parseRetryAfterMs, pickAccount, rememberSession, resetAccount, type AccountPoolState,
} from "./pool.ts";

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

  it("parses Retry-After hints from error text", () => {
    expect(parseRetryAfterMs("HTTP 429 (retry-after: 30)")).toBe(30_000);
    expect(parseRetryAfterMs("Retry-After: 1.5")).toBe(1_500);
    expect(parseRetryAfterMs("rate limited, retry in 2 minutes")).toBe(120_000);
    expect(parseRetryAfterMs("retry in 250 ms")).toBe(250);
    expect(parseRetryAfterMs("retry-after: 99999")).toBe(COOLDOWN_MAX_MS);
    expect(parseRetryAfterMs("service unavailable")).toBeUndefined();
    expect(parseRetryAfterMs(undefined)).toBeUndefined();
  });
});

describe("rememberSession", () => {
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
