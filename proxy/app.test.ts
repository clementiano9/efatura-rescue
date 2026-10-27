import { describe, expect, spyOn, test } from "bun:test";
import { EVENT_KEYS } from "./app.ts";
import { MemoryStorage } from "./memory.ts";
import { validNif } from "./nif.ts";
import { waitSeconds } from "./storage.ts";
import { INSTALL_A, INSTALL_B, NIF_1, NIF_2, ORIGIN, nifWith, setup } from "./testkit.ts";

const mixed = { vatShares: { "6": 0.5, "23": 0.5 } };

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
      expect(body.flags).toEqual({ decide: true, autofill: true, message: null });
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
    expect(body.flags).toEqual({ decide: true, autofill: true, message: null });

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

  test("global spend cap returns 429 global_cap, but cached answers are still served", async () => {
    const t = setup(new MemoryStorage(), { DAILY_SPEND_EUR: "0.03", JEV_CALL_COST_EUR: "0.01" });
    const shares = [0.2, 0.3, 0.4, 0.5].map((s) => ({ vatShares: { "6": s, "23": +(1 - s).toFixed(2) } }));
    for (const s of shares.slice(0, 3)) expect((await t.decide(t.payload(NIF_1, s))).status).toBe(200);
    const over = await t.decide(t.payload(NIF_1, shares[3]));
    expect(over.status).toBe(429);
    const body: any = await over.json();
    expect(body.error).toBe("global_cap");
    expect(body.flags.decide).toBe(true);
    expect(((await (await t.decide(t.payload(NIF_1, shares[0]))).json()) as any).cached).toBe(true);
    expect(t.upstream.state.jevCalls).toHaveLength(3);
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
    expect(body.flags).toEqual({ decide: false, autofill: false, message: { pt: "Em manutenção", en: "Down for maintenance" } });
    expect(t.upstream.state.jevCalls).toHaveLength(0);
    expect(t.upstream.state.nifCalls).toHaveLength(0);
  });

  test("DISABLED env overrides the table", async () => {
    const t = setup(new MemoryStorage(), { DISABLED: "1" });
    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(503);
    expect(((await (await t.call("/v1/flags")).json()) as any)).toEqual({ decide: false, autofill: false, message: null });
  });

  test("flags are booleans plus one message; anything else in the row is dropped", async () => {
    const store = new MemoryStorage();
    store.flags = { decide: true, autofill: false, message: { pt: "a", en: "b", selector: "#x" } as any };
    const t = setup(store);
    const flags: any = await (await t.call("/v1/flags")).json();
    expect(Object.keys(flags).sort()).toEqual(["autofill", "decide", "message"]);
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
    const limits = { gapSeconds: 60, perHour: 2, perDay: 3 };
    const now = 10_000_000_000;
    expect(waitSeconds([], now, limits)).toBe(0);
    expect(waitSeconds([now - 30_000], now, limits)).toBe(30);
    expect(waitSeconds([now - 120_000, now - 90_000], now, limits)).toBe(3600 - 120);
    expect(waitSeconds([now - 7_200_000, now - 5_400_000, now - 3_700_000], now, limits)).toBe(86_400 - 7_200 );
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
    expect(body.flags).toEqual({ decide: true, autofill: true, message: null });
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
    expect(EVENT_KEYS).toHaveLength(9);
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
      { v: 1, day, counts: { runs_started: 10_001 } },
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
});
