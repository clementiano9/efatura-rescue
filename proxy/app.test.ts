import { describe, expect, spyOn, test } from "bun:test";
import { EVENT_CALL_MAX, EVENT_KEYS, EVENT_MAX } from "./app.ts";
import { MemoryStorage } from "./memory.ts";
import { NifService, validNif } from "./nif.ts";
import { waitSeconds } from "./storage.ts";
import * as client from "../extension/lib/proxy.js";
import { loadConfig } from "./config.ts";
import { Guard, leadingZeroBits, signPass } from "./guard.ts";
import { EXT_ID, FLAGS, INSTALL_A, INSTALL_B, NIF_1, NIF_2, ORIGIN, TEST_PASS_SECRET, fakeUpstream, installId, nifWith, setup, solvePow } from "./testkit.ts";
import { createHash } from "node:crypto";

const mixed = { vatShares: { "6": 0.5, "23": 0.5 } };
const quiet = () => spyOn(console, "log").mockImplementation(() => {});

describe("request validation", () => {
  test("unknown fields at any level are rejected with 400 and flags", async () => {
    const t = setup(new MemoryStorage());
    for (const bad of [
      { ...t.payload(NIF_1), total: 1200 },
      { ...t.payload(NIF_1), taxpayerNif: "123456789" },
      t.payload(NIF_1, { history: { C11: 1, X1: 2 } }),
      t.payload(NIF_1, { vatShares: { "23": 0.4 } }),
      t.payload("12345"),
      [],
      "text",
    ]) {
      const res = await t.decide(bad);
      expect(res.status).toBe(400);
      const body: any = await res.json();
      expect(body.error).toBe("bad_request");
      expect(body.flags).toEqual(FLAGS);
    }
    expect(t.upstream.state.jevCalls).toHaveLength(0);
  });

  test("missing install ID, bad JSON and oversize bodies are 400", async () => {
    const t = setup(new MemoryStorage());
    expect((await t.decide(t.payload(NIF_1), null)).status).toBe(400);
    expect((await t.decide(t.payload(NIF_1), "not-a-uuid")).status).toBe(400);
    expect((await t.call("/v1/decide", { raw: "{nope" })).status).toBe(400);
    expect((await t.decide({ ...t.payload(NIF_1), pad: "x".repeat(2000) })).status).toBe(400);
  });

  test("only the extension origin is served; preflight answers it", async () => {
    const t = setup(new MemoryStorage());
    expect((await t.call("/v1/flags", { origin: "https://evil.example" })).status).toBe(403);
    expect((await t.call("/v1/flags", { origin: null })).status).toBe(200);
    expect((await t.call("/v1/decide", { body: t.payload(NIF_1), origin: null })).status).toBe(403);
    expect((await t.call("/v1/events", { body: { v: 1, day: "2026-10-26", counts: {} }, origin: null })).status).toBe(403);
    const ok = await t.call("/v1/flags");
    expect(ok.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    const pre = await t.call("/v1/decide", { method: "OPTIONS" });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-headers")).toContain("X-Install-Id");
    expect(pre.headers.get("access-control-allow-headers")).toContain("X-Install-Pass");
    const denied = await t.call("/v1/flags", { origin: "https://evil.example" });
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("decisions", () => {
  test("answer shape, flags, and nothing identifying is sent to Jev", async () => {
    const t = setup(new MemoryStorage());
    const res = await t.decide(t.payload(NIF_1, mixed));
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body).toMatchObject({ code: "C11", confidence: 0.95, action: "auto", caes: ["93130"], caeKnown: true, cached: false });
    expect(body.flags).toEqual(FLAGS);

    const sent = JSON.stringify(t.upstream.state.jevCalls[0].body);
    expect(sent).not.toContain(NIF_1);
    expect(sent).not.toContain(INSTALL_A);
    expect(sent).toContain("93130");
    expect(t.upstream.state.jevCalls[0].auth).toBe("Bearer sk-or-test");
  });

  test("the amount guard is applied on the server", async () => {
    const t = setup(new MemoryStorage());
    const body: any = await (await t.decide(t.payload(NIF_1))).json();
    expect(body).toMatchObject({ code: "C11", action: "ask", guarded: true });
  });

  test("a low-confidence answer asks", async () => {
    const t = setup(new MemoryStorage());
    t.upstream.state.confidence = 0.6;
    expect(((await (await t.decide(t.payload(NIF_1, mixed))).json()) as any).action).toBe("ask");
  });

  test("identical requests share one Jev call, across installs and in parallel", async () => {
    const t = setup(new MemoryStorage());
    t.upstream.state.jevDelayMs = 20;
    const [a, b] = await Promise.all([t.decide(t.payload(NIF_1, mixed), INSTALL_A), t.decide(t.payload(NIF_1, mixed), INSTALL_B)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const again: any = await (await t.decide(t.payload(NIF_1, mixed), INSTALL_B)).json();
    expect(again.cached).toBe(true);
    expect(t.upstream.state.jevCalls).toHaveLength(1);
  });
});

describe("caps", () => {
  test("per-install cap returns 429 install_cap until midnight UTC; other installs are unaffected", async () => {
    const t = setup(new MemoryStorage(), { INSTALL_DAILY_CAP: "2" });
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(200);
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(200);
    const third = await t.decide(t.payload(NIF_1, mixed));
    expect(third.status).toBe(429);
    expect(((await third.json()) as any).error).toBe("install_cap");
    expect(third.headers.get("retry-after")).toBe(String(14 * 3600));
    expect((await t.decide(t.payload(NIF_1, mixed), INSTALL_B)).status).toBe(200);

    t.clock.ms = Date.parse("2026-10-28T00:00:01Z");
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(200);
  });

  test("counters are keyed by an HMAC and the salt changes every day", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    await t.decide(t.payload(NIF_1, mixed));
    t.clock.ms = Date.parse("2026-10-28T10:00:00Z");
    await t.decide(t.payload(NIF_1, mixed));
    const keys = [...store.installs.keys()];
    expect(keys).toHaveLength(2);
    expect(keys.join()).not.toContain(INSTALL_A);
    expect(new Set(keys.map((k) => k.split("|")[1])).size).toBe(2);
    expect(store.salts.size).toBe(2);
    await store.cleanup("2026-10-28", new Date(t.clock.ms));
    expect(store.salts.size).toBe(1);
    expect(store.installs.size).toBe(1);
  });

  test("spend cap: decide answers 200 ask limited:budget, and cached answers are still served", async () => {
    const t = setup(new MemoryStorage(), { DAILY_SPEND_EUR: "0.05", JEV_CALL_COST_EUR: "0.01" });
    const shares = [0.2, 0.3, 0.4, 0.5, 0.6, 0.7].map((s) => ({ vatShares: { "6": s, "23": +(1 - s).toFixed(2) } }));
    for (const s of shares.slice(0, 5)) {
      const ok: any = await (await t.decide(t.payload(NIF_1, s))).json();
      expect(ok).not.toHaveProperty("limited");
    }
    const over = await t.decide(t.payload(NIF_1, shares[5]));
    expect(over.status).toBe(200);
    const body: any = await over.json();
    expect(body).toMatchObject({ action: "ask", limited: "budget", code: "C99", confidence: 0, caeKnown: true, flags: { decide: true } });
    expect(((await (await t.decide(t.payload(NIF_1, shares[0]))).json()) as any).cached).toBe(true);
    expect(t.upstream.state.jevCalls).toHaveLength(5);
  });
});

describe("off switch and flags", () => {
  test("flags row off: 503 disabled with flags, no upstream calls", async () => {
    const store = new MemoryStorage();
    store.flags = { decide: false, autofill: false, message: { pt: "Em manutenção", en: "Down for maintenance" } };
    const t = setup(store);
    const res = await t.decide(t.payload(NIF_1, mixed));
    expect(res.status).toBe(503);
    const body: any = await res.json();
    expect(body.error).toBe("disabled");
    expect(body.flags).toEqual({ ...FLAGS, decide: false, autofill: false, message: { pt: "Em manutenção", en: "Down for maintenance" } });
    expect(t.upstream.state.jevCalls).toHaveLength(0);
    expect(t.upstream.state.nifCalls).toHaveLength(0);
  });

  test("DISABLED env overrides the table", async () => {
    const t = setup(new MemoryStorage(), { DISABLED: "1" });
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(503);
    expect(((await (await t.call("/v1/flags")).json()) as any)).toEqual({ ...FLAGS, decide: false, autofill: false });
  });

  test("flags are booleans plus one message; anything else in the row is dropped", async () => {
    const store = new MemoryStorage();
    store.flags = { decide: true, autofill: false, message: { pt: "a", en: "b", selector: "#x" } as any };
    const t = setup(store);
    const flags: any = await (await t.call("/v1/flags")).json();
    expect(Object.keys(flags).sort()).toEqual(["autofill", "decide", "freeAuto", "message", "pay", "price", "season"]);
    expect(flags.autofill).toBe(false);
    const body: any = await (await t.decide(t.payload(NIF_1, mixed))).json();
    expect(body.action).toBe("ask");
  });

  test("a flag change reaches clients within seconds", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(200);
    store.flags.decide = false;
    t.clock.ms += 11_000;
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(503);
  });
});

describe("nif.pt", () => {
  test("one lookup per merchant, shared by every user", async () => {
    const t = setup(new MemoryStorage());
    for (const install of [INSTALL_A, INSTALL_B, INSTALL_A]) {
      const body: any = await (await t.decide(t.payload(NIF_1, mixed), install)).json();
      expect(body.caeKnown).toBe(true);
    }
    expect(t.upstream.state.nifCalls).toEqual([NIF_1]);
  });

  test("a second merchant inside the same minute is queued, answered without CAE and without a Jev call", async () => {
    const t = setup(new MemoryStorage());
    await t.decide(t.payload(NIF_1, mixed));
    const jevBefore = t.upstream.state.jevCalls.length;

    const queued: any = await (await t.decide(t.payload(NIF_2, mixed))).json();
    expect(queued).toMatchObject({ caeKnown: false, code: "C99", confidence: 0, action: "ask", caes: [] });
    expect(queued.retryAfter).toBeGreaterThanOrEqual(30);
    expect(queued.retryAfter).toBeLessThanOrEqual(90);
    expect(t.upstream.state.nifCalls).toEqual([NIF_1]);
    expect(t.upstream.state.jevCalls).toHaveLength(jevBefore);

    t.clock.ms += 61_000;
    const later: any = await (await t.decide(t.payload(NIF_2, mixed))).json();
    expect(later.caeKnown).toBe(true);
    expect(t.upstream.state.nifCalls).toEqual([NIF_1, NIF_2]);
  });

  test("the hourly limit holds and retryAfter points past it", async () => {
    const t = setup(new MemoryStorage(), { NIFPT_PER_HOUR: "2", NIFPT_GAP_SECONDS: "1" });
    const nifs = ["50000010", "50000011", "50000012"].map(nifWith);
    for (const nif of nifs.slice(0, 2)) {
      await t.decide(t.payload(nif, mixed));
      t.clock.ms += 2000;
    }
    const third: any = await (await t.decide(t.payload(nifs[2], mixed))).json();
    expect(third.caeKnown).toBe(false);
    expect(third.retryAfter).toBeGreaterThan(3000);
    t.clock.ms += 3_700_000;
    expect(((await (await t.decide(t.payload(nifs[2], mixed))).json()) as any).caeKnown).toBe(true);
    expect(t.upstream.state.nifCalls).toHaveLength(3);
  });

  test("a 'Key necessary' placeholder is not saved as the merchant and the lookup is retried", async () => {
    const t = setup(new MemoryStorage());
    t.upstream.state.nifNeedsKey = true;
    const spy = quiet();
    const first: any = await (await t.decide(t.payload(NIF_1, mixed))).json();
    spy.mockRestore();
    expect(first.caeKnown).toBe(false);
    expect(t.upstream.state.nifCalls).toEqual([NIF_1]);

    t.upstream.state.nifNeedsKey = false;
    t.clock.ms += 301_000;
    const later: any = await (await t.decide(t.payload(NIF_1, mixed))).json();
    expect(later).toMatchObject({ caeKnown: true, caes: ["93130"] });
  });

  test("an invalid NIF is never sent to nif.pt", async () => {
    const t = setup(new MemoryStorage());
    const body: any = await (await t.decide(t.payload("500000001", mixed))).json();
    expect(body.caeKnown).toBe(true);
    expect(t.upstream.state.nifCalls).toHaveLength(0);
  });

  test("checksum and wait helpers", () => {
    expect(validNif("596030827")).toBe(true);
    expect(validNif("596030828")).toBe(false);
    expect(validNif("012345678")).toBe(false);
    const limits = { gapSeconds: 60, perHour: 2, perDay: 3, knownShare: 0.7 };
    const now = 10_000_000_000;
    expect(waitSeconds([], now, limits)).toBe(0);
    expect(waitSeconds([now - 30_000], now, limits)).toBe(30);
    expect(waitSeconds([now - 120_000, now - 90_000], now, limits)).toBe(3600 - 120);
    expect(waitSeconds([now - 7_200_000, now - 5_400_000, now - 3_700_000], now, limits)).toBe(86_400 - 7_200 );
  });
});

describe("nif.pt inline lookup (NIFPT_PAID)", () => {
  const paid = (env: Record<string, string> = {}, store = new MemoryStorage()) => ({ store, t: setup(store, { NIFPT_PAID: "true", ...env }) });
  const body = async (t: ReturnType<typeof setup>, nif: string, install = INSTALL_A, opts: object = {}) => json(await t.decide(t.payload(nif, mixed), install, opts));

  test("is off by default, and the Jev timeout leaves room for the inline budget", () => {
    const cfg = loadConfig({ ALLOWED_EXTENSION_ID: EXT_ID, PASS_SECRET: TEST_PASS_SECRET });
    expect(cfg).toMatchObject({ nifptPaid: false, nifptInlineMs: 2500, nifptPaidPerHour: 300, nifptPaidPerDay: 1000, nifptConcurrency: 4, nifptBreakerFailures: 5, nifptBreakerMinutes: 15, jevTimeoutMs: 15_000 });
  });

  test("two new merchants back to back are both answered with their CAE, one nif.pt call each", async () => {
    const { t } = paid();
    expect(await body(t, NIF_1)).toMatchObject({ caeKnown: true, caes: ["93130"] });
    t.clock.ms += 1;
    expect(await body(t, NIF_2)).toMatchObject({ caeKnown: true, caes: ["93130"] });
    expect(t.upstream.state.nifCalls).toEqual([NIF_1, NIF_2]);
  });

  test("the same merchant asked by three decides at once costs one call", async () => {
    const { t } = paid();
    t.upstream.state.nifDelayMs = 30;
    const answers = await Promise.all([INSTALL_A, INSTALL_B, installId(3)].map((install) => body(t, NIF_1, install)));
    expect(answers.map((a) => a.caeKnown)).toEqual([true, true, true]);
    expect(t.upstream.state.nifCalls).toEqual([NIF_1]);
  });

  test("a slow nif.pt call is not aborted: the client gets retryAfter, the call saves the merchant, the retry finds it", async () => {
    const { store, t } = paid({ NIFPT_INLINE_MS: "50" });
    t.upstream.state.nifDelayMs = 200;
    const first = await body(t, NIF_1);
    expect(first).toMatchObject({ caeKnown: false, action: "ask", caes: [] });
    expect(first.retryAfter).toBeGreaterThanOrEqual(30);
    expect(store.merchants.size).toBe(0);

    await Bun.sleep(300);
    expect(await body(t, NIF_1)).toMatchObject({ caeKnown: true, caes: ["93130"] });
    expect(t.upstream.state.nifCalls).toEqual([NIF_1]);
    expect(store.queue.size).toBe(0);
  });

  test("when every call slot is taken the merchant waits in the queue until the pump picks it up", async () => {
    const { store, t } = paid({ NIFPT_INLINE_MS: "50", NIFPT_CONCURRENCY: "1" });
    t.upstream.state.nifDelayMs = 200;
    await body(t, NIF_1);
    const second = await body(t, NIF_2);
    expect(second.caeKnown).toBe(false);
    expect(t.upstream.state.nifCalls).toEqual([NIF_1]);
    expect(store.queue.has(NIF_2)).toBe(true);

    await Bun.sleep(300);
    t.upstream.state.nifDelayMs = 0;
    await t.app.nif.pump();
    expect(t.upstream.state.nifCalls).toEqual([NIF_1, NIF_2]);
    expect(store.queue.size).toBe(0);
    expect((await body(t, NIF_2)).caeKnown).toBe(true);
  });

  test("the circuit breaker stops inline lookups and the pump after repeated failures, and closes again after its pause", async () => {
    const spy = spyOn(console, "log").mockImplementation(() => {});
    try {
      const { t } = paid({ NIFPT_BREAKER_FAILURES: "2", NIFPT_BREAKER_MINUTES: "15" });
      t.upstream.state.nifDown = true;
      const nifs = ["50000020", "50000021", "50000022"].map(nifWith);
      await body(t, nifs[0]);
      await body(t, nifs[1]);
      expect(t.upstream.state.nifCalls).toHaveLength(2);
      expect(spy.mock.calls.filter((c) => String(c[0]).includes("paused"))).toHaveLength(1);

      expect((await body(t, nifs[2])).caeKnown).toBe(false);
      t.clock.ms += 301_000;
      t.upstream.state.nifDown = false;
      await t.app.nif.pump();
      expect(t.upstream.state.nifCalls).toHaveLength(2);

      t.clock.ms += 15 * 60_000;
      await t.app.nif.pump();
      expect(t.upstream.state.nifCalls).toHaveLength(5);
      expect((await body(t, nifs[0])).caeKnown).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  test("a reply without a records object is never cached; an empty records object is a merchant without CAE", async () => {
    const spy = quiet();
    const { store, t } = paid();
    t.upstream.state.nifReply = () => ({ result: "success" });
    expect((await body(t, NIF_1)).caeKnown).toBe(false);
    t.upstream.state.nifReply = () => ({ result: "success", records: [] });
    t.clock.ms += 301_000;
    expect((await body(t, NIF_1)).caeKnown).toBe(false);
    expect(store.merchants.size).toBe(0);

    t.upstream.state.nifReply = () => ({ result: "success", records: {} });
    t.clock.ms += 301_000;
    expect(await body(t, NIF_1)).toMatchObject({ caeKnown: true, caes: [] });
    expect(store.merchants.get(NIF_1)).toEqual({ name: "", caes: [], activity: "" });
    spy.mockRestore();
  });

  test("past the daily cap the merchant is queued and nif.pt is not called", async () => {
    const { store, t } = paid({ NIFPT_PAID_PER_DAY: "2" });
    const nifs = ["50000030", "50000031", "50000032"].map(nifWith);
    for (const nif of nifs) {
      t.clock.ms += 1;
      await body(t, nif);
    }
    expect(t.upstream.state.nifCalls).toEqual(nifs.slice(0, 2));
    expect(store.queue.has(nifs[2])).toBe(true);
    expect((await body(t, nifs[2])).retryAfter).toBeGreaterThan(3000);
  });

  test("the per-install queue allowance is charged once per new merchant, however often it is asked again", async () => {
    const { t } = paid({ NIFPT_INLINE_MS: "50", NIF_ENQ_NEW_INSTALL: "1" });
    t.upstream.state.nifDelayMs = 200;
    const opts = { passAgeDays: 0 };
    expect(await body(t, NIF_1, installId(1), opts)).toMatchObject({ caeKnown: false });
    expect((await body(t, NIF_1, installId(1), opts)).limited).toBeUndefined();
    expect(await body(t, NIF_2, installId(1), opts)).toMatchObject({ limited: "install" });
    await Bun.sleep(300);
    expect((await body(t, NIF_1, installId(1), opts)).caeKnown).toBe(true);
    expect(t.upstream.state.nifCalls).toEqual([NIF_1]);
  });

  test("a due backlog cannot take every call slot: a new merchant is still answered inline", async () => {
    const { store, t } = paid();
    t.upstream.state.nifDelayMs = 100;
    for (let i = 0; i < 6; i++) await store.enqueueNif(nifWith(String(50000100 + i)), new Date(t.clock.ms - 60_000), "known", 100);
    expect(await body(t, NIF_1)).toMatchObject({ caeKnown: true, caes: ["93130"] });
  });

  test("paid mode refuses to start without a nif.pt key, and the inline path makes no call without one", async () => {
    expect(() => loadConfig({ ALLOWED_EXTENSION_ID: EXT_ID, PASS_SECRET: TEST_PASS_SECRET, NIFPT_PAID: "true" })).toThrow(/NIFPT_KEY/);
    expect(() => loadConfig({ ALLOWED_EXTENSION_ID: EXT_ID, PASS_SECRET: TEST_PASS_SECRET, NIFPT_PAID: "true", NIFPT_KEY: "k" })).not.toThrow();

    const store = new MemoryStorage();
    const up = fakeUpstream();
    const cfg = { ...loadConfig({ ALLOWED_EXTENSION_ID: EXT_ID, PASS_SECRET: TEST_PASS_SECRET, NIFPT_PAID: "true", NIFPT_KEY: "k" }), nifptKey: undefined };
    const resolved = await new NifService(store, cfg, up.fetcher, () => 1).resolve(NIF_1, "known");
    expect(resolved).toHaveProperty("retryAfter");
    expect(up.state.nifCalls).toHaveLength(0);
  });

  test("retryAfter reaches the row's next attempt after a failure and the end of a breaker pause", async () => {
    const spy = quiet();
    try {
      const { t } = paid({ NIFPT_BREAKER_FAILURES: "2" });
      t.upstream.state.nifDown = true;
      await body(t, NIF_1);
      t.clock.ms += 1000;
      const again = await body(t, NIF_1);
      expect(again.retryAfter).toBeGreaterThanOrEqual(300);
      expect(again.retryAfter).toBeLessThan(400);

      await body(t, NIF_2);
      t.clock.ms += 1000;
      const paused = await body(t, nifWith("50000060"));
      expect(paused.retryAfter).toBeGreaterThanOrEqual(15 * 60 - 5);
      expect(paused.retryAfter).toBeLessThanOrEqual(3600);
    } finally {
      spy.mockRestore();
    }
  });

  test("a storage error is logged and retried later but does not count toward the breaker", async () => {
    class FlakySave extends MemoryStorage {
      failSaves = 1;
      async saveMerchant(...args: Parameters<MemoryStorage["saveMerchant"]>) {
        if (this.failSaves-- > 0) throw new Error("db down");
        return super.saveMerchant(...args);
      }
    }
    const spy = quiet();
    try {
      const store = new FlakySave();
      const { t } = paid({ NIFPT_BREAKER_FAILURES: "1" }, store);
      expect((await body(t, NIF_1)).caeKnown).toBe(false);
      expect(spy.mock.calls.at(-1)).toEqual(["nif.pt lookup failed:", "storage error"]);
      expect(store.queue.get(NIF_1)?.attempts).toBe(1);
      expect((await body(t, NIF_2)).caeKnown).toBe(true);
      expect(spy.mock.calls.some((c) => String(c[0]).includes("paused"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test("the breaker logs once when it opens, then lets one probe call through after the pause", async () => {
    const spy = quiet();
    try {
      const { t } = paid({ NIFPT_BREAKER_FAILURES: "2", NIFPT_BREAKER_MINUTES: "15" });
      const paused = () => spy.mock.calls.filter((c) => String(c[0]).includes("paused")).length;
      t.upstream.state.nifDown = true;
      t.upstream.state.nifDelayMs = 30;
      await Promise.all(["50000070", "50000071", "50000072", "50000073"].map((n) => body(t, nifWith(n), INSTALL_A)));
      expect(t.upstream.state.nifCalls).toHaveLength(4);
      expect(paused()).toBe(1);

      t.clock.ms += 15 * 60_000;
      const calls = () => t.upstream.state.nifCalls.length;
      const probes = await Promise.all(["50000080", "50000081", "50000082"].map((n) => body(t, nifWith(n))));
      expect(probes.every((p) => p.caeKnown === false)).toBe(true);
      expect(calls()).toBe(5);
      expect(paused()).toBe(2);
      expect((await body(t, nifWith("50000083"))).caeKnown).toBe(false);
      expect(calls()).toBe(5);

      t.clock.ms += 15 * 60_000;
      t.upstream.state.nifDown = false;
      t.upstream.state.nifDelayMs = 0;
      expect((await body(t, nifWith("50000084"))).caeKnown).toBe(true);
      expect((await body(t, nifWith("50000085"))).caeKnown).toBe(true);
      expect(calls()).toBeGreaterThan(5);
      expect(paused()).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  test("one pump run drains more than the concurrency, up to 20 jobs", async () => {
    const { store, t } = paid();
    t.upstream.state.nifDelayMs = 10;
    for (let i = 0; i < 25; i++) await store.enqueueNif(nifWith(String(50000200 + i)), new Date(t.clock.ms + i), "known", 100);
    t.clock.ms += 100;
    await t.app.nif.pump();
    expect(t.upstream.state.nifCalls).toHaveLength(20);
    expect(store.queue.size).toBe(5);
  });

  test("an anonymous caller never starts a lookup", async () => {
    const { t } = paid();
    expect(await body(t, NIF_1, INSTALL_A, { pass: null })).toMatchObject({ caeKnown: false, limited: "pass" });
    expect(t.upstream.state.nifCalls).toHaveLength(0);
  });
});

describe("nif.pt logging", () => {
  test("the credit balance is logged at most once an hour, never with a NIF", async () => {
    const spy = spyOn(console, "log").mockImplementation(() => {});
    try {
      const t = setup(new MemoryStorage(), { NIFPT_PAID: "true" });
      t.upstream.state.nifReply = (nif) => ({ result: "success", credits: { month: 41 }, records: { [nif]: { title: "Test Gym SA", cae: ["93130"] } } });
      const credits = () => spy.mock.calls.filter((c) => c[0] === "nif.pt credits");
      for (const nif of ["50000040", "50000041", "50000042"].map(nifWith)) {
        t.clock.ms += 1000;
        await t.decide(t.payload(nif, mixed));
      }
      expect(credits()).toHaveLength(1);
      expect(JSON.stringify(credits())).not.toMatch(/5000004/);
      t.clock.ms += 3_600_000;
      await t.decide(t.payload(nifWith("50000043"), mixed));
      expect(credits()).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  test("a failed lookup logs a fixed reason only, never the NIF or nif.pt's message", async () => {
    const spy = spyOn(console, "log").mockImplementation(() => {});
    try {
      const t = setup(new MemoryStorage());
      const replies: [unknown, string][] = [
        [{ result: "error", message: `limit reached for ${NIF_1}` }, "refused"],
        [{ result: "success", message: "Key necessary" }, "needs key"],
        [{ result: "success" }, "bad reply"],
      ];
      for (const [reply, reason] of replies) {
        t.upstream.state.nifReply = () => reply;
        t.clock.ms += 301_000;
        await t.decide(t.payload(NIF_1, mixed));
        expect(spy.mock.calls.at(-1)).toEqual(["nif.pt lookup failed:", reason]);
      }
      t.upstream.state.nifReply = null;
      t.upstream.state.nifDown = true;
      t.clock.ms += 301_000;
      await t.decide(t.payload(nifWith("50000050"), mixed));
      expect(spy.mock.calls.at(-1)).toEqual(["nif.pt lookup failed:", "http 500"]);
      expect(JSON.stringify(spy.mock.calls)).not.toMatch(new RegExp(`${NIF_1}|limit reached`));
    } finally {
      spy.mockRestore();
    }
  });
});

describe("failure handling", () => {
  test("Jev down: 503 upstream with flags, and the failure is not cached", async () => {
    const t = setup(new MemoryStorage());
    t.upstream.state.jevDown = true;
    const res = await t.decide(t.payload(NIF_1, mixed));
    expect(res.status).toBe(503);
    const body: any = await res.json();
    expect(body.error).toBe("upstream");
    expect(body.flags).toEqual(FLAGS);
    expect(body).not.toHaveProperty("code");

    t.upstream.state.jevDown = false;
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(200);
  });

  test("a malformed Jev answer is treated as upstream failure", async () => {
    const t = setup(new MemoryStorage());
    t.upstream.state.choice = "C42";
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(503);
  });

  test("a missing OpenRouter key fails closed", async () => {
    const t = setup(new MemoryStorage(), { OPENROUTER_KEY: "" });
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(503);
  });

  test("a storage failure is 503 upstream", async () => {
    const store = new MemoryStorage();
    store.bumpInstall = async () => {
      throw new Error("db down");
    };
    const t = setup(store);
    const res = await t.decide(t.payload(NIF_1, mixed));
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).flags).toBeDefined();
  });
});

describe("events", () => {
  const day = "2026-10-26";
  const send = (t: ReturnType<typeof setup>, body: unknown) => t.call("/v1/events", { body });

  test("fixed keys are added to the day's totals", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    const counts = { runs_started: 1, rows_shown: 50, rows_filled: 49, rows_answered: 1, rows_corrected: 2, second_pass: 0, submit_clicks: 1 };
    expect((await send(t, { v: 1, day, counts })).status).toBe(200);
    expect((await send(t, { v: 1, day, counts: { runs_started: 2 } })).status).toBe(200);
    expect(store.events.get(`${day}|runs_started`)).toBe(3);
    expect(store.events.get(`${day}|rows_filled`)).toBe(49);
    expect(store.events.has(`${day}|second_pass`)).toBe(false);
    expect(EVENT_KEYS).toHaveLength(31);
    await send(t, { v: 1, day, counts: { installs: 4, uninstalls: 1 } });
    expect(store.events.get(`${day}|installs`)).toBe(4);
  });

  test("anything outside the fixed keys is rejected", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    for (const bad of [
      { v: 1, day, counts: { runs_started: 1, installId: 1 } },
      { v: 1, day, counts: { rows: { shown: 1 } } },
      { v: 1, day, counts: { runs_started: -1 } },
      { v: 1, day, counts: { runs_started: 1.5 } },
      { v: 1, day, counts: { runs_started: 1_001 } },
      { v: 1, day, counts: { runs_started: "1" } },
      { v: 1, day, counts: { runs_started: 1 }, installId: INSTALL_A },
      { v: 2, day, counts: {} },
      { v: 1, day: "2026-13-40", counts: {} },
      { v: 1, day: "2019-01-01", counts: {} },
      { v: 1, counts: {} },
      { v: 1, day, counts: [] },
    ]) {
      const res = await send(t, bad);
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error).toBe("bad_request");
    }
    expect(store.events.size).toBe(0);
  });

  test("the proxy keeps no per-request trace of an events call", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    await t.call("/v1/events", { body: { v: 1, day, counts: { runs_started: 1 } } });
    expect([...store.events.keys()]).toEqual([`${day}|runs_started`]);
    expect(store.installs.size).toBe(0);
    expect(store.salts.size).toBe(0);
  });
});

describe("silence", () => {
  test("no request prints anything", async () => {
    const spies = [
      spyOn(console, "log"),
      spyOn(console, "info"),
      spyOn(console, "warn"),
      spyOn(console, "error"),
      spyOn(console, "debug"),
      spyOn(process.stdout, "write"),
      spyOn(process.stderr, "write"),
    ];
    try {
      const store = new MemoryStorage();
      const t = setup(store, { INSTALL_DAILY_CAP: "1" });
      await t.decide(t.payload(NIF_1, mixed));
      await t.decide(t.payload(NIF_1, mixed));
      await t.decide({ nope: 1 });
      await t.decide(t.payload(NIF_2, mixed));
      await t.call("/v1/flags");
      await t.call("/v1/flags", { origin: "https://evil.example" });
      await t.call("/v1/events", { body: { v: 1, day: "2026-10-26", counts: { runs_started: 1 } } });
      await t.call("/v1/nothing");
      t.upstream.state.jevDown = true;
      await t.decide(t.payload(NIF_1, { vatShares: { "6": 0.1, "23": 0.9 } }), INSTALL_B);
      store.flags.decide = false;
      t.clock.ms += 20_000;
      await t.decide(t.payload(NIF_1, mixed), INSTALL_B);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("registration, challenges, bad passes and rate limits print nothing either", async () => {
    const spies = [spyOn(console, "log"), spyOn(console, "info"), spyOn(console, "warn"), spyOn(console, "error"), spyOn(process.stdout, "write"), spyOn(process.stderr, "write")];
    try {
      const t = setup(new MemoryStorage());
      const body = await t.registrationBody(INSTALL_A);
      await t.call("/v1/register", { body, install: INSTALL_A });
      await t.call("/v1/register", { body, install: INSTALL_A });
      await t.decide(t.payload(NIF_1, mixed), INSTALL_A, { pass: "forged" });
      await t.decide(t.payload(NIF_1, mixed), INSTALL_A, { pass: null });
      for (let i = 0; i < 45; i++) await t.call("/v1/challenge");
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

const miss = (i: number) => ({ vatShares: { "6": i / 100, "23": +(1 - i / 100).toFixed(2) } });
const json = async (res: Response): Promise<any> => res.json();
const dumpOf = (store: MemoryStorage) => JSON.stringify(store, (_k, v) => (v instanceof Map ? [...v] : v));

describe("config", () => {
  const base = { ALLOWED_EXTENSION_ID: EXT_ID };

  test("PASS_SECRET is required while REQUIRE_PASS is on, so a deploy without it fails at startup", () => {
    expect(() => loadConfig(base)).toThrow(/PASS_SECRET/);
    expect(() => loadConfig({ ...base, PASS_SECRET: "short" })).toThrow(/PASS_SECRET/);
    expect(() => loadConfig({ ...base, REQUIRE_PASS: "maybe", PASS_SECRET: TEST_PASS_SECRET })).toThrow(/REQUIRE_PASS/);
    expect(loadConfig({ ...base, REQUIRE_PASS: "false" }).requirePass).toBe(false);
  });

  test("proof-of-work levels above what a device can solve are refused at startup", () => {
    expect(() => loadConfig({ ...base, PASS_SECRET: TEST_PASS_SECRET, POW_BITS_MAX: "23" })).toThrow(/POW_BITS_MAX/);
    expect(() => loadConfig({ ...base, PASS_SECRET: TEST_PASS_SECRET, POW_BITS: "23" })).toThrow(/POW_BITS/);
  });

  test("defaults match the abuse plan", () => {
    expect(loadConfig({ ...base, PASS_SECRET: TEST_PASS_SECRET })).toMatchObject({
      requirePass: true, passMaxAgeDays: 365, powBits: 20, powBitsMax: 22, regPerRange: 60, regAttemptsPerBucket: 20, challengeTtlS: 600, knownAfterDays: 3, knownPoolShare: 0.6,
      missesNewInstall: 40, missesKnownInstall: 120, missesPerBucket: 100, reqsPerBucketDay: 1500, ratePerBucket: 5, rateBurst: 40,
      regPerBucket: 3, regGlobalDay: 300, ipv4Prefix: 24, ipv6Prefix: 48, nifQueueKnown: 150, nifQueueNew: 50, nifKnownShare: 0.7,
      nifEnqNewInstall: 10, nifEnqKnownInstall: 30, nifEnqPerBucket: 30, eventsPerBucket: 20, installDailyCap: 300, dailySpendEur: 5,
    });
  });
});

describe("abuse: no pass", () => {
  test("a caller with the extension's Origin and no pass gets cache hits only; a miss spends nothing and queues nothing", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    await t.decide(t.payload(NIF_1, mixed));
    const spent = dumpOf(store);
    const jevCalls = t.upstream.state.jevCalls.length;

    const hit = await json(await t.decide(t.payload(NIF_1, mixed), installId(1), { pass: null }));
    expect(hit).toMatchObject({ code: "C11", cached: true, caeKnown: true });
    expect(hit).not.toHaveProperty("limited");

    const missRes = await t.decide(t.payload(NIF_1, miss(10)), installId(1), { pass: null });
    expect(missRes.status).toBe(200);
    expect(await json(missRes)).toMatchObject({ action: "ask", limited: "pass", code: "C99", confidence: 0, caeKnown: true });

    const unknown = await json(await t.decide(t.payload(NIF_2, mixed), installId(2), { pass: null }));
    expect(unknown).toMatchObject({ action: "ask", limited: "pass", caeKnown: false });

    expect(t.upstream.state.jevCalls).toHaveLength(jevCalls);
    expect(t.upstream.state.nifCalls).toEqual([NIF_1]);
    expect(store.queue.size).toBe(0);
    expect(dumpOf(store)).toBe(spent);
  });

  test("REQUIRE_PASS=false treats a missing pass as a new install instead", async () => {
    const store = new MemoryStorage();
    const t = setup(store, { REQUIRE_PASS: "false" });
    const body = await json(await t.decide(t.payload(NIF_1, mixed), INSTALL_A, { pass: null }));
    expect(body).toMatchObject({ code: "C11", cached: false });
    expect(store.spend.get("2026-10-27|open")?.calls).toBe(1);
  });
});

describe("abuse: registration and proof of work", () => {
  test("a valid proof returns a pass that decide accepts as a new install", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    const res = await t.register(INSTALL_B);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.since).toBe("2026-10-27");
    expect(body.pass).toMatch(/^2026-10-27\.[\w-]{43}$/);
    expect(body.flags).toEqual(FLAGS);
    expect(Object.keys(body).sort()).toEqual(["flags", "pass", "since"]);
    const decided = await t.decide(t.payload(NIF_1, mixed), INSTALL_B, { pass: body.pass });
    expect(decided.status).toBe(200);
    expect(store.spend.get("2026-10-27|open")?.calls).toBe(1);
    expect(store.spend.has("2026-10-27|known")).toBe(false);
  });

  test("a pass earns the known tier after KNOWN_AFTER_DAYS", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    await t.decide(t.payload(NIF_1, miss(11)), INSTALL_A, { passAgeDays: 2 });
    await t.decide(t.payload(NIF_1, miss(12)), INSTALL_A, { passAgeDays: 3 });
    expect(store.spend.get("2026-10-27|open")?.calls).toBe(1);
    expect(store.spend.get("2026-10-27|known")?.calls).toBe(1);
  });

  test("rotating install IDs from one bucket: registration 4 gets register_cap, and spend does not change", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    for (let i = 1; i <= 3; i++) expect((await t.register(installId(i))).status).toBe(200);
    const fourth = await t.register(installId(4));
    expect(fourth.status).toBe(429);
    expect((await json(fourth)).error).toBe("register_cap");
    expect(fourth.headers.get("retry-after")).toBe(String(14 * 3600));
    expect(store.spend.size).toBe(0);
    expect(t.upstream.state.jevCalls).toHaveLength(0);
    expect((await t.register(installId(5), "198.51.100.200")).status).toBe(429);
    expect((await t.register(installId(6), "192.0.2.9")).status).toBe(200);
  });

  test("past REG_GLOBAL_DAY registration is not refused, the proof of work just goes to the highest level", async () => {
    const t = setup(new MemoryStorage(), { POW_BITS: "4", POW_BITS_MAX: "6", REG_GLOBAL_DAY: "2", POW_STEP_REGS: "100" });
    expect((await t.challenge()).bits).toBe(4);
    expect((await t.register(installId(1), "192.0.2.1")).status).toBe(200);
    expect((await t.register(installId(2), "198.18.4.4")).status).toBe(200);
    expect((await t.challenge()).bits).toBe(6);
    expect((await t.register(installId(3), "203.0.113.9")).status).toBe(200);
    expect((await t.challenge()).bits).toBe(6);
  });

  test("a busy IPv4 /16 or IPv6 /40 is asked for 2 more bits, never refused, and cannot borrow an easy challenge from another range", async () => {
    const t = setup(new MemoryStorage(), { REG_PER_RANGE: "4", REG_PER_BUCKET: "3", POW_BITS: "6", POW_BITS_MAX: "9", POW_STEP_REGS: "1000" });
    let n = 0;
    const reg = async (ip: string) => (await t.register(installId(++n), ip)).status;
    expect((await t.challenge("10.7.1.1")).bits).toBe(6);
    expect([await reg("10.7.1.1"), await reg("10.7.1.1"), await reg("10.7.2.1"), await reg("10.7.3.1")]).toEqual([200, 200, 200, 200]);
    expect((await t.challenge("10.7.4.1")).bits).toBe(8);
    expect((await t.challenge("10.8.1.1")).bits).toBe(6);

    const easy = await t.challenge("10.8.1.1");
    const borrowed = await t.call("/v1/register", { body: { v: 1, challenge: easy.challenge, nonce: solvePow(easy.challenge, installId(90), easy.bits) }, install: installId(90), ip: "10.7.4.1" });
    expect([borrowed.status, (await json(borrowed)).error]).toEqual([400, "bad_pow"]);
    expect(await reg("10.7.4.1")).toBe(200);
    expect(await reg("10.8.1.1")).toBe(200);

    expect((await t.challenge("2001:db8:1::1")).bits).toBe(6);
    expect([await reg("2001:db8:1::1"), await reg("2001:db8:2::1"), await reg("2001:db8:3::1"), await reg("2001:db8:4::1")]).toEqual([200, 200, 200, 200]);
    expect((await t.challenge("2001:db8:5::1")).bits).toBe(8);
    expect((await t.challenge("2001:db8:100::1")).bits).toBe(6);
    expect((await t.challenge("2001:db9::1")).bits).toBe(6);
    t.clock.ms = Date.parse("2026-10-28T00:00:01Z");
    expect((await t.challenge("10.7.9.1")).bits).toBe(6);
  });

  test("the extra bits for a busy range stop at POW_BITS_MAX", async () => {
    const t = setup(new MemoryStorage(), { REG_PER_RANGE: "1", POW_BITS: "6", POW_BITS_MAX: "7", POW_STEP_REGS: "1000" });
    await t.register(installId(1), "10.7.1.1");
    expect((await t.challenge("10.7.2.1")).bits).toBe(7);
  });

  test("a replayed proof gets 409 and mints nothing", async () => {
    const t = setup(new MemoryStorage());
    const body = await t.registrationBody(INSTALL_A);
    expect((await t.call("/v1/register", { body, install: INSTALL_A })).status).toBe(200);
    const again = await t.call("/v1/register", { body, install: INSTALL_A });
    expect(again.status).toBe(409);
    expect((await json(again)).error).toBe("spent");
    expect((await t.call("/v1/register", { body, install: INSTALL_B })).status).toBe(409);
  });

  test("two parallel uses of one challenge: exactly one passes", async () => {
    const t = setup(new MemoryStorage());
    const body = await t.registrationBody(INSTALL_A);
    const results = await Promise.all([1, 2, 3].map(() => t.call("/v1/register", { body, install: INSTALL_A })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
  });

  test("a wrong proof, a proof made for another install and bad shapes are refused", async () => {
    const t = setup(new MemoryStorage());
    const ch = await t.challenge();
    const meets = (install: string, n: number) => leadingZeroBits(createHash("sha256").update(`${ch.challenge}:${install}:${n}`).digest()) >= ch.bits;
    const nonceWhere = (test: (n: number) => boolean) => {
      for (let n = 0; ; n++) if (test(n)) return String(n);
    };
    const refused = async (body: unknown, install = INSTALL_A) => t.call("/v1/register", { body, install });

    const wrong = await refused({ v: 1, challenge: ch.challenge, nonce: nonceWhere((n) => !meets(INSTALL_A, n)) });
    expect(wrong.status).toBe(400);
    expect((await json(wrong)).error).toBe("bad_pow");
    const forOther = await refused({ v: 1, challenge: ch.challenge, nonce: nonceWhere((n) => meets(INSTALL_B, n) && !meets(INSTALL_A, n)) });
    expect(forOther.status).toBe(400);
    expect((await json(forOther)).error).toBe("bad_pow");

    for (const bad of [{ v: 1, challenge: ch.challenge }, { v: 2, challenge: ch.challenge, nonce: "1" }, { v: 1, challenge: ch.challenge, nonce: "a b" }, { v: 1, challenge: 5, nonce: "1" }, { v: 1, challenge: ch.challenge, nonce: "1", extra: 1 }, []]) {
      const res = await refused(bad);
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe("bad_request");
    }
    expect((await t.call("/v1/register", { body: { v: 1, challenge: ch.challenge, nonce: "1" }, install: null })).status).toBe(400);
    expect((await refused({ v: 1, challenge: ch.challenge, nonce: solvePow(ch.challenge, INSTALL_A, ch.bits) })).status).toBe(200);
  });

  test("an expired challenge is refused", async () => {
    const t = setup(new MemoryStorage());
    const body = await t.registrationBody(INSTALL_A);
    t.clock.ms += 601_000;
    const res = await t.call("/v1/register", { body, install: INSTALL_A });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toBe("bad_pow");
  });

  test("a challenge cannot be edited: bits, exp, spliced parts and wrong sizes are all refused", async () => {
    const t = setup(new MemoryStorage());
    const a = await t.challenge();
    const b = await t.challenge();
    const edit = (challenge: string, change: (body: Buffer) => void) => {
      const body = Buffer.from(challenge.slice(0, 28), "base64url");
      change(body);
      return body.toString("base64url") + challenge.slice(28);
    };
    const tries: Record<string, string> = {
      "lower bits": edit(a.challenge, (body) => (body[20] = 1)),
      "later exp": edit(a.challenge, (body) => body.writeUInt32BE(body.readUInt32BE(16) + 86_400, 16)),
      "b's body with a's mac": b.challenge.slice(0, 28) + a.challenge.slice(28),
      "a's body with b's mac": a.challenge.slice(0, 28) + b.challenge.slice(28),
      "no mac": a.challenge.slice(0, 28),
      "body only, padded": a.challenge.slice(0, 28) + "A".repeat(43),
      "longer": a.challenge + "A",
      "empty": "",
    };
    for (const [name, challenge] of Object.entries(tries)) {
      const res = await t.call("/v1/register", { body: { v: 1, challenge, nonce: solvePow(challenge, INSTALL_A, 1) }, install: INSTALL_A });
      expect([name, res.status]).toEqual([name, 400]);
      expect([name, (await json(res)).error]).toEqual([name, "bad_pow"]);
    }
    expect((await t.call("/v1/register", { body: { v: 1, challenge: a.challenge, nonce: solvePow(a.challenge, INSTALL_A, a.bits) }, install: INSTALL_A })).status).toBe(200);
  });

  test("a challenge from before a restart is refused, and a new one works", async () => {
    const t = setup(new MemoryStorage());
    const body = await t.registrationBody(INSTALL_A);
    t.restart();
    const res = await t.call("/v1/register", { body, install: INSTALL_A });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toBe("bad_pow");
    expect((await t.register(INSTALL_A)).status).toBe(200);
  });

  test("a pass made before a restart still works, since the pass secret is configuration", async () => {
    const t = setup(new MemoryStorage());
    const { pass } = await json(await t.register(INSTALL_A));
    t.restart();
    expect((await t.decide(t.payload(NIF_1, mixed), INSTALL_A, { pass })).status).toBe(200);
  });
});

describe("abuse: passes", () => {
  test("forged, foreign, future, edited, stale and malformed passes all get 401 bad_pass and cost nothing", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    const real = t.passFor(INSTALL_A, 0);
    const [, mac] = real.split(".");
    const cases: Record<string, string> = {
      "signed with another secret": signPass("another-secret-0123456789abcdef", INSTALL_A, "2026-10-17"),
      "made for another install": t.passFor(INSTALL_B, 10),
      "future since": signPass(TEST_PASS_SECRET, INSTALL_A, "2026-10-28"),
      "edited since to look older": `2026-10-01.${mac}`,
      "older than PASS_MAX_AGE_DAYS": signPass(TEST_PASS_SECRET, INSTALL_A, "2025-10-01"),
      "no mac": "2026-10-17",
      "empty": "",
      "garbage": "garbage",
      "three parts": `${real}.x`,
      "bad date": signPass(TEST_PASS_SECRET, INSTALL_A, "yesterday"),
    };
    for (const [name, pass] of Object.entries(cases)) {
      const res = await t.decide(t.payload(NIF_1, mixed), INSTALL_A, { pass });
      expect([name, res.status]).toEqual([name, 401]);
      const body = await json(res);
      expect([name, body.error]).toEqual([name, "bad_pass"]);
      expect(body.flags).toEqual(FLAGS);
    }
    expect(t.upstream.state.jevCalls).toHaveLength(0);
    expect(t.upstream.state.nifCalls).toHaveLength(0);
    expect(store.spend.size).toBe(0);
    expect(store.installs.size).toBe(0);
    expect((await t.decide(t.payload(NIF_1, mixed), INSTALL_A, { pass: real })).status).toBe(200);
  });

  test("the install ID is lowercased before the pass is checked", async () => {
    const t = setup(new MemoryStorage());
    expect((await t.decide(t.payload(NIF_1, mixed), INSTALL_A.toUpperCase(), { pass: t.passFor(INSTALL_A) })).status).toBe(200);
  });
});

describe("abuse: budget pools", () => {
  test("20 new passes on 5 buckets drain only the open pool; a known install keeps its pool, then both empty gives ask limited:budget", async () => {
    const store = new MemoryStorage();
    const t = setup(store, { DAILY_SPEND_EUR: "0.1" });

    const outcomes: string[] = [];
    for (let i = 1; i <= 20; i++) {
      const res = await t.decide(t.payload(NIF_1, miss(i)), installId(i), { ip: `10.0.${i % 5}.9`, passAgeDays: 0 });
      expect(res.status).toBe(200);
      outcomes.push((await json(res)).limited ?? "answered");
    }
    expect(outcomes.filter((o) => o === "answered")).toHaveLength(4);
    expect(outcomes.filter((o) => o === "budget")).toHaveLength(16);
    expect(store.spend.get("2026-10-27|open")?.calls).toBe(4);
    expect(store.spend.has("2026-10-27|known")).toBe(false);

    for (let i = 21; i <= 26; i++) {
      const body = await json(await t.decide(t.payload(NIF_1, miss(i)), INSTALL_A));
      expect(body, `known install, request ${i}`).not.toHaveProperty("limited");
      expect(body.code).toBe("C11");
    }
    expect(store.spend.get("2026-10-27|known")?.calls).toBe(6);

    const both = await t.decide(t.payload(NIF_1, miss(27)), INSTALL_A);
    expect(both.status).toBe(200);
    expect(await json(both)).toMatchObject({ action: "ask", limited: "budget" });

    const hit = await json(await t.decide(t.payload(NIF_1, miss(1)), installId(99), { pass: null }));
    expect(hit).toMatchObject({ cached: true, code: "C11" });
    expect(t.upstream.state.jevCalls).toHaveLength(10);
  });

  test("a known install spends its own pool first and then the open one", async () => {
    const store = new MemoryStorage();
    const t = setup(store, { DAILY_SPEND_EUR: "0.05" });
    for (let i = 1; i <= 5; i++) expect(await json(await t.decide(t.payload(NIF_1, miss(i)), INSTALL_A))).not.toHaveProperty("limited");
    expect(store.spend.get("2026-10-27|known")?.calls).toBe(3);
    expect(store.spend.get("2026-10-27|open")?.calls).toBe(2);
    expect(await json(await t.decide(t.payload(NIF_1, miss(6)), INSTALL_A))).toMatchObject({ limited: "budget" });
  });

  test("per-install and per-bucket miss caps give limited:install and limited:network", async () => {
    const t = setup(new MemoryStorage(), { MISSES_NEW_INSTALL: "2", MISSES_KNOWN_INSTALL: "3", MISSES_PER_BUCKET: "5" });
    const run = async (install: string, from: number, count: number, opts: object) => {
      const out: string[] = [];
      for (let i = from; i < from + count; i++) out.push((await json(await t.decide(t.payload(NIF_1, miss(i)), install, opts))).limited ?? "answered");
      return out;
    };
    expect(await run(installId(1), 1, 3, { ip: "10.9.0.1", passAgeDays: 0 })).toEqual(["answered", "answered", "install"]);
    expect(await run(installId(2), 4, 4, { ip: "10.9.1.1" })).toEqual(["answered", "answered", "answered", "install"]);
    expect(await run(installId(3), 8, 2, { ip: "10.9.0.1" })).toEqual(["answered", "answered"]);
    expect(await run(installId(4), 10, 2, { ip: "10.9.0.1" })).toEqual(["answered", "network"]);
  });
});

describe("abuse: nif.pt queue lanes", () => {
  test("1,000 valid NIFs from new installs on 20 buckets keep the new lane at 50 or fewer, and a known install still goes first", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    const reasons = new Set<string>();
    let widest = 0;
    let k = 0;
    for (let n = 1; n <= 100; n++) {
      for (let j = 0; j < 10; j++) {
        t.clock.ms += 1000;
        const body = await json(await t.decide(t.payload(nifWith(String(60_000_000 + k++))), installId(n), { ip: `10.1.${n % 20}.1`, passAgeDays: 0 }));
        if (body.limited) reasons.add(body.limited);
        widest = Math.max(widest, [...store.queue.values()].filter((job) => job.lane === "new").length);
      }
    }
    expect(widest).toBeGreaterThan(0);
    expect(widest).toBeLessThanOrEqual(50);
    expect([...reasons].sort()).toEqual(["network", "queue"]);
    expect(t.upstream.state.nifCalls.length).toBeLessThanOrEqual(30);
    expect([...store.queue.values()].some((job) => job.lane === "new")).toBe(true);

    t.clock.ms += 7_200_000;
    const wanted = nifWith("77000001");
    const body = await json(await t.decide(t.payload(wanted), INSTALL_A, { ip: "192.0.2.50" }));
    expect(body.limited).toBeUndefined();
    expect(t.upstream.state.nifCalls.at(-1)).toBe(wanted);
  });

  test("a known install's NIF is queued in the known lane even when the new lane is full", async () => {
    const store = new MemoryStorage();
    const t = setup(store, { NIF_QUEUE_NEW: "1", NIFPT_KEY: "" });
    const first = await json(await t.decide(t.payload(NIF_1), installId(1), { passAgeDays: 0 }));
    const second = await json(await t.decide(t.payload(NIF_2), installId(2), { passAgeDays: 0 }));
    expect(first).toMatchObject({ caeKnown: false });
    expect(second).toMatchObject({ limited: "queue" });
    const known = await json(await t.decide(t.payload(NIF_2), INSTALL_A));
    expect(known).toMatchObject({ caeKnown: false });
    expect([...store.queue.values()].map((j) => [j.nif, j.lane])).toEqual([[NIF_1, "new"], [NIF_2, "known"]]);
    const raised = await json(await t.decide(t.payload(NIF_1), INSTALL_A));
    expect(raised.caeKnown).toBe(false);
    expect(store.queue.get(NIF_1)?.lane).toBe("known");
  });

  test("per-install NIF caps are separate for new and known installs", async () => {
    const t = setup(new MemoryStorage(), { NIFPT_KEY: "", NIF_ENQ_NEW_INSTALL: "2", NIF_ENQ_KNOWN_INSTALL: "3", NIF_ENQ_PER_BUCKET: "100" });
    const run = async (install: string, base: number, n: number, opts: object) => {
      const out: string[] = [];
      for (let i = 0; i < n; i++) out.push((await json(await t.decide(t.payload(nifWith(String(base + i))), install, opts))).limited ?? "queued");
      return out;
    };
    expect(await run(installId(1), 61_000_000, 3, { passAgeDays: 0 })).toEqual(["queued", "queued", "install"]);
    expect(await run(installId(2), 61_000_100, 4, {})).toEqual(["queued", "queued", "queued", "install"]);
  });

  test("an install re-asking a NIF that is already queued is not charged again", async () => {
    const t = setup(new MemoryStorage(), { NIFPT_KEY: "", NIF_ENQ_NEW_INSTALL: "1" });
    for (let i = 0; i < 4; i++) expect(await json(await t.decide(t.payload(NIF_1), installId(1), { passAgeDays: 0 }))).toMatchObject({ caeKnown: false });
  });
});

describe("abuse: network buckets", () => {
  test("IPv4 /24, IPv6 /48, mapped addresses and the unknown bucket", () => {
    const t = setup(new MemoryStorage());
    const g = t.app.guard;
    expect(g.bucketOf("203.0.113.5")).toBe(g.bucketOf("203.0.113.200"));
    expect(g.bucketOf("203.0.113.5")).not.toBe(g.bucketOf("203.0.114.5"));
    expect(g.bucketOf("::ffff:203.0.113.9")).toBe(g.bucketOf("203.0.113.5"));
    expect(g.bucketOf("2001:db8:abcd:1::1")).toBe(g.bucketOf("2001:0db8:abcd:ffff:1234:5678:9abc:def0"));
    expect(g.bucketOf("2001:db8:abcd:1::1")).not.toBe(g.bucketOf("2001:db8:abce:1::1"));
    expect(g.bucketOf("2001:db8:abcd:1::1%eth0")).toBe(g.bucketOf("2001:db8:abcd:2::1"));
    expect(g.bucketOf("2001:db8:abcd::1")).toBe(g.bucketOf("2001:db8:abcd:0:0:0:0:1"));
    const unknown = g.bucketOf(null);
    for (const junk of ["", "not-an-ip", "999.1.1.1", "1.2.3", "2001:db8::zz"]) expect(g.bucketOf(junk), junk).toBe(unknown);
    expect(g.bucketOf("203.0.113.5")).not.toBe(unknown);
  });

  test("the prefix lengths come from the configuration", () => {
    const t = setup(new MemoryStorage(), { IPV4_PREFIX: "16", IPV6_PREFIX: "32" });
    const g = t.app.guard;
    expect(g.bucketOf("203.0.1.5")).toBe(g.bucketOf("203.0.200.5"));
    expect(g.bucketOf("2001:db8:1::1")).toBe(g.bucketOf("2001:db8:ffff::1"));
  });

  test("addresses in one IPv6 /48 share the registration cap", async () => {
    const t = setup(new MemoryStorage());
    for (let i = 1; i <= 3; i++) expect((await t.register(installId(i), `2001:db8:abcd:${i}::1`)).status).toBe(200);
    expect((await json(await t.register(installId(4), "2001:db8:abcd:9::1"))).error).toBe("register_cap");
    expect((await t.register(installId(5), "2001:db8:abce:1::1")).status).toBe(200);
  });

  test("a missing Fly-Client-IP lands in one small shared bucket", async () => {
    const t = setup(new MemoryStorage(), { MISSES_PER_BUCKET: "2" });
    const out: string[] = [];
    for (let i = 1; i <= 4; i++) out.push((await json(await t.decide(t.payload(NIF_1, miss(i)), installId(i), { ip: null }))).limited ?? "answered");
    expect(out).toEqual(["answered", "answered", "network", "network"]);
    expect(await json(await t.decide(t.payload(NIF_1, miss(9)), installId(9), { ip: "192.0.2.1" }))).not.toHaveProperty("limited");
  });

  test("a burst from one bucket gets 429 rate_limited with a short Retry-After; other buckets and later seconds are fine", async () => {
    const t = setup(new MemoryStorage());
    for (let i = 0; i < 40; i++) expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(200);
    const over = await t.decide(t.payload(NIF_1, mixed));
    expect(over.status).toBe(429);
    expect(await json(over)).toMatchObject({ error: "rate_limited", flags: { decide: true } });
    expect(over.headers.get("retry-after")).toBe("1");
    expect((await t.decide(t.payload(NIF_1, mixed), INSTALL_A, { ip: "192.0.2.1" })).status).toBe(200);
    expect((await t.call("/v1/flags")).status).toBe(200);
    t.clock.ms += 1000;
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(200);
  });

  test("a bucket that passes REQS_PER_BUCKET_DAY is held off until midnight", async () => {
    const t = setup(new MemoryStorage(), { REQS_PER_BUCKET_DAY: "3" });
    for (let i = 0; i < 3; i++) expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(200);
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(429);
    t.clock.ms = Date.parse("2026-10-28T00:00:01Z");
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(200);
  });

  test("events are capped per bucket per day and add no field", async () => {
    const store = new MemoryStorage();
    const t = setup(store, { EVENTS_PER_BUCKET: "2" });
    const send = (ip: string) => t.call("/v1/events", { body: { v: 1, day: "2026-10-26", counts: { runs_started: 1 } }, ip });
    expect((await send("192.0.2.1")).status).toBe(200);
    expect((await send("192.0.2.2")).status).toBe(200);
    const over = await send("192.0.2.3");
    expect(over.status).toBe(429);
    expect((await json(over)).error).toBe("rate_limited");
    expect((await send("198.51.100.1")).status).toBe(200);
    expect(store.events.get("2026-10-26|runs_started")).toBe(3);
  });

  test("callers without a pass draw on a small allowance of their own and leave the real counters alone", async () => {
    const t = setup(new MemoryStorage(), { ANON_REQS_PER_BUCKET_DAY: "3", REQS_PER_BUCKET_DAY: "5" });
    const anon = [];
    for (let i = 0; i < 6; i++) anon.push((await t.decide(t.payload(NIF_1, mixed), installId(i + 1), { pass: null })).status);
    expect(anon).toEqual([200, 200, 200, 429, 429, 429]);
    for (let i = 0; i < 5; i++) expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(200);
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(429);
  });

  test("a bad pass is metered on the anon allowance only, never on a real bucket", async () => {
    const t = setup(new MemoryStorage(), { ANON_REQS_PER_BUCKET_DAY: "3", REQS_PER_BUCKET_DAY: "3" });
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await t.decide(t.payload(NIF_1, mixed), INSTALL_A, { pass: "forged" })).status);
    expect(codes).toEqual([401, 401, 401, 429, 429, 429]);
    expect(t.app.guard.snapshot().buckets).toHaveLength(0);
    expect(t.app.guard.snapshot().anon).toHaveLength(1);
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(200);
  });

  test("junk register bodies are free; a verified proof is counted on its own counter, not on the anon allowance events draw on", async () => {
    const t = setup(new MemoryStorage(), { ANON_REQS_PER_BUCKET_DAY: "2" });
    for (let i = 0; i < 20; i++) {
      expect((await t.call("/v1/register", { body: { v: 1, challenge: "x".repeat(71), nonce: "1" }, install: installId(i + 1), ip: `10.4.${i}.1` })).status).toBe(400);
      expect((await t.call("/v1/register", { body: { v: 1, challenge: "x", nonce: "1" }, install: installId(i + 1) })).status).toBe(400);
    }
    expect(t.app.guard.snapshot().anon).toHaveLength(0);
    expect(t.app.guard.snapshot().buckets).toHaveLength(0);
    expect((await t.register(installId(50))).status).toBe(200);
    expect(t.app.guard.snapshot().anon).toHaveLength(0);
    expect(t.app.guard.snapshot().buckets).toHaveLength(1);
  });

  test("events that drain the anon allowance of a bucket do not stop a registration with a valid proof", async () => {
    const t = setup(new MemoryStorage(), { ANON_REQS_PER_BUCKET_DAY: "3", EVENTS_PER_BUCKET: "100" });
    const send = () => t.call("/v1/events", { body: { v: 1, day: "2026-10-26", counts: { runs_started: 1 } } });
    expect([(await send()).status, (await send()).status, (await send()).status, (await send()).status]).toEqual([200, 200, 200, 429]);
    expect((await t.register(installId(1))).status).toBe(200);
  });

  test("registration attempts with a valid proof have their own daily counter per bucket", async () => {
    const t = setup(new MemoryStorage(), { REG_ATTEMPTS_PER_BUCKET: "2", REG_PER_BUCKET: "1" });
    const results = [];
    for (let i = 1; i <= 4; i++) {
      const res = await t.register(installId(i));
      results.push([res.status, (await json(res)).error]);
    }
    expect(results).toEqual([[200, undefined], [429, "register_cap"], [429, "rate_limited"], [429, "rate_limited"]]);
    expect((await t.register(installId(9), "192.0.2.99")).status).toBe(200);
    t.clock.ms = Date.parse("2026-10-28T00:00:01Z");
    expect((await t.register(installId(10))).status).toBe(200);
  });

  test("/v1/challenge is stateless: thousands from distinct networks create no bucket and are never rate limited", async () => {
    const t = setup(new MemoryStorage());
    for (let i = 0; i < 3000; i++) expect((await t.call("/v1/challenge", { ip: `10.${i >> 8}.${i & 255}.1` })).status).toBe(200);
    for (let i = 0; i < 100; i++) expect((await t.call("/v1/challenge")).status).toBe(200);
    const snap = t.app.guard.snapshot();
    expect([snap.buckets.length, snap.anon.length, snap.installs.length]).toEqual([0, 0, 0]);
    expect((await t.decide(t.payload(NIF_1, mixed), INSTALL_A, { ip: "10.0.5.9" })).status).toBe(200);
  });

  test("a full table drops a barely-used entry, never a busy one", () => {
    const t = setup(new MemoryStorage(), { REQS_PER_BUCKET_DAY: "6" });
    const g = new Guard(t.config, () => t.clock.ms, 3);
    const busy = g.bucketOf("1.1.1.1");
    for (let i = 0; i < 6; i++) expect(g.take(busy, false)).toBeNull();
    const idle = ["2.2.2.1", "3.3.3.1"].map((ip) => g.bucketOf(ip));
    for (const code of idle) g.take(code, false);
    g.take(g.bucketOf("4.4.4.1"), false);
    const keys = g.snapshot().buckets;
    expect(keys).toContain(busy);
    expect(idle.filter((code) => keys.includes(code))).toHaveLength(1);
    expect(keys).toHaveLength(3);
    expect(g.take(busy, false)).toBe(60);
  });

  test("when every entry is busy, new networks spread over at most 1,024 overflow entries, never one shared bucket", () => {
    const t = setup(new MemoryStorage(), { REQS_PER_BUCKET_DAY: "100" });
    const g = new Guard(t.config, () => t.clock.ms, 2);
    for (const ip of ["1.1.1.1", "2.2.2.1"]) for (let i = 0; i < 5; i++) g.take(g.bucketOf(ip), false);
    for (let i = 0; i < 5000; i++) g.take(g.bucketOf(`10.${i >> 8}.${i & 255}.1`), false);
    const keys = g.snapshot().buckets;
    const overflow = keys.filter((k) => k.startsWith("ovf"));
    expect(keys.length - overflow.length).toBe(2);
    expect(overflow.length).toBeGreaterThan(500);
    expect(overflow.length).toBeLessThanOrEqual(1024);
  });

  test("an anonymous flood from thousands of networks cannot evict a real install's counters", () => {
    const t = setup(new MemoryStorage(), { REQS_PER_BUCKET_DAY: "5" });
    const g = new Guard(t.config, () => t.clock.ms, 4);
    const real = g.bucketOf("1.1.1.1");
    for (let i = 0; i < 5; i++) expect(g.take(real, false)).toBeNull();
    for (let i = 0; i < 5000; i++) g.take(g.bucketOf(`10.${i >> 8}.${i & 255}.1`), true);
    expect(g.snapshot().buckets).toEqual([real]);
    expect(g.take(real, false)).toBe(60);
  });
});

describe("abuse: nothing about the network is kept", () => {
  test("day rollover changes the salt and empties the counters", async () => {
    const t = setup(new MemoryStorage(), { MISSES_PER_BUCKET: "1" });
    expect(await json(await t.decide(t.payload(NIF_1, miss(1)), installId(1)))).not.toHaveProperty("limited");
    expect(await json(await t.decide(t.payload(NIF_1, miss(2)), installId(2)))).toMatchObject({ limited: "network" });
    const before = t.app.guard.snapshot();
    expect(before.buckets).toHaveLength(1);
    expect(before.installs.length).toBeGreaterThan(0);

    t.clock.ms = Date.parse("2026-10-28T00:00:05Z");
    expect(await json(await t.decide(t.payload(NIF_1, miss(3)), installId(3)))).not.toHaveProperty("limited");
    const after = t.app.guard.snapshot();
    expect(after.salt).not.toBe(before.salt);
    expect(after.day).toBe("2026-10-28");
    expect(after.buckets).toHaveLength(1);
    expect(after.buckets[0]).not.toBe(before.buckets[0]);
    expect(after.installs).toHaveLength(1);
  });

  test("a dump of the memory store and of the guard holds no IP, no prefix and no raw install ID", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    const ips = ["203.0.113.77", "2001:db8:aaaa:bbbb::1", "198.51.100.23", "::ffff:192.0.2.55"];
    for (const [i, ip] of ips.entries()) {
      await t.register(installId(i + 1), ip);
      await t.decide(t.payload(NIF_1, miss(i + 1)), installId(i + 1), { ip });
      await t.decide(t.payload(NIF_2, miss(i + 1)), installId(i + 1), { ip, pass: null });
      await t.call("/v1/events", { body: { v: 1, day: "2026-10-26", counts: { runs_started: 1 } }, ip });
    }
    const dump = dumpOf(store) + JSON.stringify(t.app.guard.snapshot());
    expect(dump.length).toBeGreaterThan(200);
    const needles = ["203.0.113", "2001:db8", "2001:0db8", "aaaa:bbbb", "198.51.100", "192.0.2", "cb0071", "c6336417", "20010db8", "c0000237"];
    for (const needle of needles) expect(dump.toLowerCase(), needle).not.toContain(needle.toLowerCase());
    for (let i = 1; i <= ips.length; i++) expect(dump).not.toContain(installId(i));
    expect(dump).not.toContain("Fly-Client-IP");
  });
});

describe("abuse: the extension client against the real proxy", () => {
  test("registerInstall and postDecide from extension/lib work end to end, with and without the pass", async () => {
    const store = new MemoryStorage();
    const t = setup(store);
    const fetchFn = ((url: string, init: any = {}) => t.app(new Request(url, { ...init, headers: { ...init.headers, Origin: ORIGIN, "Fly-Client-IP": "192.0.2.10" } }))) as typeof fetch;
    const base = { baseUrl: "https://proxy.test", installId: INSTALL_B, fetchFn };

    const reg: any = await (client.registerInstall as (a: any) => Promise<any>)(base);
    expect(reg).toMatchObject({ ok: true, since: "2026-10-27" });

    const withPass: any = await (client.postDecide as (a: any) => Promise<any>)({ ...base, pass: reg.pass, payload: t.payload(NIF_1, mixed) });
    expect(withPass).toMatchObject({ ok: true, code: "C11", cached: false });

    const anonHit: any = await (client.postDecide as (a: any) => Promise<any>)({ ...base, payload: t.payload(NIF_1, mixed) });
    expect(anonHit).toMatchObject({ ok: true, cached: true });
    const anonMiss: any = await (client.postDecide as (a: any) => Promise<any>)({ ...base, payload: t.payload(NIF_1, miss(7)) });
    expect(anonMiss).toMatchObject({ ok: false, reason: "limited_pass", limited: "pass" });
    const forged: any = await (client.postDecide as (a: any) => Promise<any>)({ ...base, pass: signPass("another-secret-0123456789abcdef", INSTALL_B, "2026-10-27"), payload: t.payload(NIF_1, mixed) });
    expect(forged).toMatchObject({ ok: false, reason: "bad_pass" });
    expect(t.upstream.state.jevCalls).toHaveLength(1);
  });
});

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
// Same 32 bytes, different last character: the last base64url character of a 32-byte value carries two unused bits.
const respelled = (text: string) => text.slice(0, -1) + B64[B64.indexOf(text.slice(-1)) + 1];

describe("abuse: review fixes", () => {
  test("registration is a soft cap: the proof of work gets harder as the day's registrations grow, and challenges two levels behind are refused", async () => {
    const t = setup(new MemoryStorage(), { POW_BITS: "8", POW_BITS_MAX: "10", POW_STEP_REGS: "2", REG_PER_BUCKET: "50", REG_GLOBAL_DAY: "100" });
    const early = await t.challenge();
    expect(early.bits).toBe(8);
    for (let i = 1; i <= 2; i++) expect((await t.register(installId(i))).status).toBe(200);
    const mid = await t.challenge();
    expect(mid.bits).toBe(9);
    expect((await t.register(installId(3))).status).toBe(200);
    expect((await t.register(installId(4))).status).toBe(200);
    expect((await t.challenge()).bits).toBe(10);

    const oneBehind = await t.call("/v1/register", { body: { v: 1, challenge: mid.challenge, nonce: solvePow(mid.challenge, installId(9), mid.bits) }, install: installId(9) });
    expect(oneBehind.status).toBe(200);
    const twoBehind = await t.call("/v1/register", { body: { v: 1, challenge: early.challenge, nonce: solvePow(early.challenge, installId(8), early.bits) }, install: installId(8) });
    expect([twoBehind.status, (await json(twoBehind)).error]).toEqual([400, "bad_pow"]);
    t.clock.ms = Date.parse("2026-10-28T00:00:01Z");
    expect((await t.challenge()).bits).toBe(8);
  });

  test("the extension client solves whatever bits the challenge asks for, up to its limit", async () => {
    const t = setup(new MemoryStorage(), { POW_BITS: "9" });
    const fetchFn = ((url: string, init: any = {}) => t.app(new Request(url, { ...init, headers: { ...init.headers, Origin: ORIGIN } }))) as typeof fetch;
    const reg = await (client.registerInstall as (a: any) => Promise<any>)({ baseUrl: "https://proxy.test", installId: INSTALL_B, fetchFn });
    expect(reg.ok).toBe(true);
  });

  test("the extension asks again with a fresh challenge when the difficulty rose during the solve", async () => {
    let challenges = 0;
    const fetchFn = (async (url: string, init: any = {}) => {
      if (url.endsWith("/v1/challenge")) {
        challenges++;
        return Response.json({ v: 1, challenge: "c".repeat(71), bits: 1, exp: 1 });
      }
      if (challenges === 1) return Response.json({ error: "bad_pow" }, { status: 400 });
      return Response.json({ pass: "2026-10-27." + "a".repeat(43), since: "2026-10-27" });
    }) as typeof fetch;
    const first: any = await (client.registerInstall as (a: any) => Promise<any>)({ baseUrl: "https://p.test", installId: INSTALL_A, fetchFn });
    expect(first.ok).toBe(true);
    expect(challenges).toBe(2);

    challenges = 0;
    const alwaysBad = (async (url: string) => (url.endsWith("/v1/challenge") ? (challenges++, Response.json({ v: 1, challenge: "c".repeat(71), bits: 1, exp: 1 })) : Response.json({ error: "bad_pow" }, { status: 400 }))) as typeof fetch;
    const failed: any = await (client.registerInstall as (a: any) => Promise<any>)({ baseUrl: "https://p.test", installId: INSTALL_A, fetchFn: alwaysBad });
    expect(failed).toMatchObject({ ok: false, reason: "bad_pow" });
    expect(challenges).toBe(2);
  });

  test("random-sample eviction: busy entries planted at the head cannot stop idle ones from being replaced", () => {
    const t = setup(new MemoryStorage(), { REQS_PER_BUCKET_DAY: "100" });
    const g = new Guard(t.config, () => t.clock.ms, 1000);
    const busy = [];
    for (let i = 0; i < 64; i++) {
      const code = g.bucketOf(`10.0.${i}.1`);
      busy.push(code);
      for (let j = 0; j < 5; j++) g.take(code, false);
    }
    for (let i = 0; i < 936; i++) g.take(g.bucketOf(`10.${1 + (i >> 8)}.${i & 255}.1`), false);
    for (let i = 0; i < 3000; i++) g.take(g.bucketOf(`11.${i >> 8}.${i & 255}.1`), false);
    const keys = g.snapshot().buckets;
    expect(keys.filter((k) => k.startsWith("ovf"))).toHaveLength(0);
    expect(keys.length).toBeLessThanOrEqual(1000);
    for (const code of busy) expect(keys).toContain(code);
  });

  test("a signed value respelled in another base64url form is refused", async () => {
    const t = setup(new MemoryStorage());
    const ch = await t.challenge();
    expect(respelled(ch.challenge)).not.toBe(ch.challenge);
    const res = await t.call("/v1/register", { body: { v: 1, challenge: respelled(ch.challenge), nonce: solvePow(respelled(ch.challenge), INSTALL_A, ch.bits) }, install: INSTALL_A });
    expect([res.status, (await json(res)).error]).toEqual([400, "bad_pow"]);

    const pass = t.passFor(INSTALL_A);
    expect((await t.decide(t.payload(NIF_1, mixed), INSTALL_A, { pass })).status).toBe(200);
    expect((await t.decide(t.payload(NIF_1, mixed), INSTALL_A, { pass: respelled(pass) })).status).toBe(401);
    expect((await t.decide(t.payload(NIF_1, mixed), INSTALL_A, { pass: pass + "A" })).status).toBe(401);
  });

  test("a known install does not inherit a new install's empty-pool answer from a job in flight", async () => {
    const store = new MemoryStorage();
    store.merchants.set(NIF_1, { name: "Gym", caes: ["93130"], activity: "Gym" });
    const t = setup(store, { DAILY_SPEND_EUR: "0.1" });
    store.spend.set("2026-10-27|open", { calls: 4, cost: 0.04 });
    const reserve = store.reserveSpend.bind(store);
    store.reserveSpend = async (...args) => (await new Promise((r) => setTimeout(r, 20)), reserve(...args));
    const [fresh, known] = await Promise.all([
      t.decide(t.payload(NIF_1, mixed), installId(1), { passAgeDays: 0 }),
      t.decide(t.payload(NIF_1, mixed), INSTALL_A),
    ]);
    expect(await json(fresh)).toMatchObject({ limited: "budget" });
    expect(await json(known)).toMatchObject({ code: "C11", cached: false });
  });

  test("a miss that ended in limited:budget is given back, so it does not turn into limited:install", async () => {
    const store = new MemoryStorage();
    store.merchants.set(NIF_1, { name: "Gym", caes: ["93130"], activity: "Gym" });
    const t = setup(store, { DAILY_SPEND_EUR: "0.1", MISSES_NEW_INSTALL: "2", MISSES_PER_BUCKET: "2" });
    store.spend.set("2026-10-27|open", { calls: 4, cost: 0.04 });
    store.spend.set("2026-10-27|known", { calls: 6, cost: 0.06 });
    for (let i = 1; i <= 6; i++) {
      expect((await json(await t.decide(t.payload(NIF_1, miss(i)), installId(1), { passAgeDays: 0 }))).limited).toBe("budget");
    }
    store.spend.clear();
    expect(await json(await t.decide(t.payload(NIF_1, miss(7)), installId(1), { passAgeDays: 0 }))).not.toHaveProperty("limited");
  });

  test("events: one network bucket cannot add more than 200,000 to the totals in a day", () => {
    const t = setup(new MemoryStorage());
    expect(EVENT_CALL_MAX * t.config.eventsPerBucket).toBeLessThanOrEqual(200_000);
    expect(EVENT_MAX).toBeGreaterThanOrEqual(500);
  });

  test("the day rolls at 00:00 UTC by timer, with no request, and the timer does not keep the process alive", async () => {
    const t = setup(new MemoryStorage());
    const g = new Guard(t.config, () => t.clock.ms);
    g.take(g.bucketOf("1.1.1.1"), false);
    g.take(g.bucketOf("2.2.2.2"), true);
    g.takeMiss(g.bucketOf("1.1.1.1"), g.installKey(INSTALL_A), "known");
    const before = g.snapshot();
    expect([before.buckets.length, before.anon.length, before.installs.length]).toEqual([1, 1, 1]);

    const timer = g.startTimer(5);
    expect(timer.hasRef()).toBe(false);
    t.clock.ms = Date.parse("2026-10-28T00:00:01Z");
    await new Promise((r) => setTimeout(r, 60));
    clearInterval(timer);
    const after = g.snapshot();
    expect(after.day).toBe("2026-10-28");
    expect(after.salt).not.toBe(before.salt);
    expect([after.buckets.length, after.anon.length, after.installs.length]).toEqual([0, 0, 0]);
  });
});
