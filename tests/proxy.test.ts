import { describe, expect, test } from "bun:test";
import { DEFAULT_FLAGS, RETRY_MAX, RETRY_MIN, getChallenge, getFlags, interpretDecision, normalizeFlags, passRetryDelayMs, postDecide, postRegister, registerInstall } from "../extension/lib/proxy.js";
import { errorMessage, flagMessage } from "../extension/lib/messages.js";

const payload = { v: 1, nif: "500000001", vatShares: { "23": 1 }, exempt: false, history: {} };
const okBody = (over: any = {}) => ({ code: "C11", confidence: 0.93, probabilities: { C11: 0.93, C99: 0.05 }, caeKnown: true, cached: false, flags: DEFAULT_FLAGS, ...over });

describe("proxy answers", () => {
  test("a confident answer is filled in, a weak one is asked", () => {
    expect(interpretDecision(200, okBody(), payload)).toMatchObject({ ok: true, code: "C11", action: "auto" });
    expect(interpretDecision(200, okBody({ confidence: 0.8 }), payload)).toMatchObject({ ok: true, action: "ask" });
  });

  test("the amount guard holds back a specific category at a merchant that also sells goods", () => {
    const res: any = interpretDecision(200, okBody({ caes: ["93130"] }), payload);
    expect(res).toMatchObject({ ok: true, action: "ask", guarded: true });
    expect(interpretDecision(200, okBody({ code: "C99", caes: ["93130"] }), payload)).toMatchObject({ action: "auto" });
  });

  test("an unknown category code, bad confidence or junk body is rejected", () => {
    for (const body of [okBody({ code: "C77" }), okBody({ code: "__proto__" }), okBody({ confidence: 1.5 }), okBody({ confidence: "0.9" }), null, "x", []]) {
      expect(interpretDecision(200, body, payload)).toMatchObject({ ok: false, reason: "bad_response" });
    }
  });

  test("probabilities keep only known codes and always include the chosen one", () => {
    const res: any = interpretDecision(200, okBody({ probabilities: { X1: 0.5, C03: 0.2, C05: "a" } }), payload);
    expect(res.probabilities).toEqual({ C03: 0.2, C11: 0.93 });
  });

  test("an unknown merchant comes back with a retry time inside the limits", () => {
    expect(interpretDecision(200, okBody({ caeKnown: false, retryAfter: 5 }), payload)).toMatchObject({ caeKnown: false, retryAfter: RETRY_MIN });
    expect(interpretDecision(200, okBody({ caeKnown: false, retryAfter: 99999 }), payload).retryAfter).toBe(RETRY_MAX);
    expect(interpretDecision(200, okBody({ caeKnown: false }), payload).retryAfter).toBe(RETRY_MIN);
    expect(interpretDecision(200, okBody(), payload).retryAfter).toBeNull();
  });

  test("every error status becomes a failed row with a reason", () => {
    const err = (status: number, error: string) => interpretDecision(status, { error, message: "x", flags: DEFAULT_FLAGS }, payload, { retryAfterHeader: "120" });
    expect(err(429, "install_cap")).toMatchObject({ ok: false, reason: "install_cap", retryAfter: 120 });
    expect(err(429, "global_cap")).toMatchObject({ ok: false, reason: "global_cap" });
    expect(err(503, "upstream")).toMatchObject({ ok: false, reason: "upstream" });
    expect(err(503, "disabled")).toMatchObject({ ok: false, reason: "disabled" });
    expect(err(400, "bad_request")).toMatchObject({ ok: false, reason: "bad_response" });
    expect(interpretDecision(500, "<html>", payload)).toMatchObject({ ok: false, reason: "upstream" });
  });
});

describe("flags", () => {
  test("only booleans and a short text per language are kept", () => {
    const f = normalizeFlags({ decide: true, autofill: false, message: { pt: " Olá ", en: "x".repeat(900), fr: "non" }, selector: "#a", js: "alert(1)" });
    expect(Object.keys(f).sort()).toEqual(["autofill", "decide", "freeAuto", "message", "pay", "price", "season"]);
    expect(f.autofill).toBe(false);
    expect(f.message?.pt).toBe("Olá");
    expect(f.message?.en.length).toBe(300);
    expect(f.message).not.toHaveProperty("fr");
  });

  test("bad values fall back to the last known flags", () => {
    const prev = { ...DEFAULT_FLAGS, autofill: false };
    expect(normalizeFlags({ decide: "yes", autofill: 1, message: 5, pay: "yes", price: "3", freeAuto: 2.5, season: 2027 }, prev)).toEqual(prev);
    expect(normalizeFlags(undefined, prev)).toBe(prev);
  });

  test("error bodies carry flags that are applied", () => {
    const res: any = interpretDecision(503, { error: "disabled", flags: { decide: false, autofill: false, message: { pt: "pausa", en: "pause" } } }, payload);
    expect(res.flags).toEqual({ ...DEFAULT_FLAGS, decide: false, autofill: false, message: { pt: "pausa", en: "pause" } });
    expect(flagMessage(res.flags, "pt")).toBe("pausa");
    expect(flagMessage({ message: { en: "only en" } }, "pt")).toBe("only en");
    expect(flagMessage(DEFAULT_FLAGS, "pt")).toBeNull();
  });

  test("a failed fetch keeps the old flags", async () => {
    const prev = { decide: true, autofill: false, message: null };
    const boom = async () => { throw new Error("offline"); };
    expect(await getFlags({ baseUrl: "https://x", prevFlags: prev, fetchFn: boom as any })).toEqual({ flags: prev, fetched: false });
  });
});

describe("payment flags and the paid token", () => {
  test("pay is off by default and the price, free limit and season have the contract's defaults", () => {
    expect(DEFAULT_FLAGS).toMatchObject({ pay: false, price: 3.99, freeAuto: 25, season: "2027" });
    expect(normalizeFlags({ decide: true })).toMatchObject({ pay: false, price: 3.99, freeAuto: 25, season: "2027" });
  });

  test("payment flags are read and kept within sane bounds", () => {
    expect(normalizeFlags({ pay: true, price: 4.5, freeAuto: 10, season: "2028" })).toMatchObject({ pay: true, price: 4.5, freeAuto: 10, season: "2028" });
    expect(normalizeFlags({ price: 3.999 }).price).toBe(4);
    for (const price of [0, -1, 1e9, NaN, "3.99"]) expect(normalizeFlags({ price }).price).toBe(3.99);
    for (const freeAuto of [-1, 1e9, 1.5, "25"]) expect(normalizeFlags({ freeAuto }).freeAuto).toBe(25);
    for (const season of ["27", "20270", "x", 2027, null]) expect(normalizeFlags({ season }).season).toBe("2027");
  });

  test("old stored flags without payment fields pick up the defaults", () => {
    const old = { decide: true, autofill: true, message: null };
    expect(normalizeFlags({ pay: true }, old as any)).toMatchObject({ pay: true, price: 3.99, freeAuto: 25, season: "2027" });
  });

  test("the daily backstop and the token verdict are read from the answer", () => {
    expect(interpretDecision(200, okBody(), payload)).toMatchObject({ autoAllowed: true, paid: null });
    expect(interpretDecision(200, okBody({ autoAllowed: false, paid: false }), payload)).toMatchObject({ ok: true, action: "auto", autoAllowed: false, paid: false });
    expect(interpretDecision(200, okBody({ autoAllowed: true, paid: true }), payload)).toMatchObject({ autoAllowed: true, paid: true });
    expect(interpretDecision(200, okBody({ autoAllowed: "no", paid: "yes" }), payload)).toMatchObject({ autoAllowed: true, paid: null });
  });

  test("the token goes in the body next to the payload, and only when there is one", async () => {
    let seen: any;
    const fetchFn = async (url: string, init: any) => { seen = init; return new Response(JSON.stringify(okBody()), { status: 200 }); };
    await postDecide({ baseUrl: "https://p.test", installId: "x", paid: "p1.a.b", payload, fetchFn: fetchFn as any });
    expect(JSON.parse(seen.body)).toEqual({ ...payload, paid: "p1.a.b" });
    expect(Object.keys(seen.headers).sort()).toEqual(["Content-Type", "X-Install-Id"]);
    await postDecide({ baseUrl: "https://p.test", installId: "x", paid: null, payload, fetchFn: fetchFn as any });
    expect(JSON.parse(seen.body)).toEqual(payload);
  });
});

describe("network client", () => {
  const reply = (status: number, body: any, headers: Record<string, string> = {}) => async () => new Response(JSON.stringify(body), { status, headers });

  test("sends the payload and the install ID header, nothing else", async () => {
    let seen: any;
    const fetchFn = async (url: string, init: any) => { seen = { url, init }; return new Response(JSON.stringify(okBody()), { status: 200 }); };
    const res: any = await postDecide({ baseUrl: "https://p.test", installId: "11111111-1111-4111-8111-111111111111", payload, fetchFn: fetchFn as any });
    expect(res.ok).toBe(true);
    expect(seen.url).toBe("https://p.test/v1/decide");
    expect(seen.init.method).toBe("POST");
    expect(seen.init.credentials).toBe("omit");
    expect(Object.keys(seen.init.headers).sort()).toEqual(["Content-Type", "X-Install-Id"]);
    expect(JSON.parse(seen.init.body)).toEqual(payload);
  });

  test("an invalid payload is never sent", async () => {
    let calls = 0;
    const fetchFn = async () => { calls++; return new Response("{}"); };
    const res: any = await postDecide({ baseUrl: "https://p.test", installId: "x", payload: { ...payload, total: 5 }, fetchFn: fetchFn as any });
    expect(res).toMatchObject({ ok: false, reason: "bad_request" });
    expect(calls).toBe(0);
  });

  test("network failures and bad JSON leave the row unanswered", async () => {
    const boom = async () => { throw new TypeError("Failed to fetch"); };
    expect(await postDecide({ baseUrl: "https://p.test", installId: "x", payload, fetchFn: boom as any })).toMatchObject({ ok: false, reason: "network" });
    const notJson = async () => new Response("<html>", { status: 200 });
    expect(await postDecide({ baseUrl: "https://p.test", installId: "x", payload, fetchFn: notJson as any })).toMatchObject({ ok: false, reason: "bad_response" });
    expect(await postDecide({ baseUrl: "https://p.test", installId: "x", payload, fetchFn: reply(429, { error: "install_cap" }, { "Retry-After": "3600" }) as any })).toMatchObject({ ok: false, reason: "install_cap", retryAfter: 3600 });
  });

  test("every failure reason has a plain message in both languages", () => {
    const limited = ["pass", "budget", "install", "network", "queue"].map((l) => `limited_${l}`);
    for (const reason of ["network", "install_cap", "global_cap", "rate_limited", "bad_pass", "upstream", "disabled", "bad_response", "bad_request", "unknown", ...limited]) {
      for (const lang of ["pt", "en"]) expect(errorMessage(reason, lang).length).toBeGreaterThan(10);
    }
    for (const reason of limited) expect(errorMessage(reason, "en")).not.toBe(errorMessage("bad_response", "en"));
  });
});

describe("abuse controls", () => {
  const PASS = "2026-10-17.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";

  test("decide works with no pass: the header is only sent when a pass is stored", async () => {
    let seen: any;
    const fetchFn = async (url: string, init: any) => { seen = init; return new Response(JSON.stringify(okBody()), { status: 200 }); };
    const anon: any = await postDecide({ baseUrl: "https://p.test", installId: "x", payload, fetchFn: fetchFn as any });
    expect(anon.ok).toBe(true);
    expect(Object.keys(seen.headers)).not.toContain("X-Install-Pass");
    await postDecide({ baseUrl: "https://p.test", installId: "x", pass: PASS, payload, fetchFn: fetchFn as any });
    expect(seen.headers["X-Install-Pass"]).toBe(PASS);
  });

  test("a limited answer turns the row amber with a reason of its own, and is not a blocking error", () => {
    for (const limited of ["pass", "budget", "install", "network", "queue"]) {
      const res: any = interpretDecision(200, okBody({ code: "C99", confidence: 0, action: "ask", limited }), payload);
      expect(res).toMatchObject({ ok: false, reason: `limited_${limited}`, limited, retryAfter: null });
      expect(res.flags).toEqual(DEFAULT_FLAGS);
    }
    expect(interpretDecision(200, okBody({ limited: "weird" }), payload)).toMatchObject({ ok: true });
  });

  test("bad_pass and rate_limited are separate failure reasons", () => {
    expect(interpretDecision(401, { error: "bad_pass" }, payload)).toMatchObject({ ok: false, reason: "bad_pass" });
    expect(interpretDecision(429, { error: "rate_limited" }, payload, { retryAfterHeader: "1" })).toMatchObject({ ok: false, reason: "rate_limited", retryAfter: RETRY_MIN });
  });

  test("registration: challenge, proof and pass travel as the contract says, and bad answers fail closed", async () => {
    const calls: any[] = [];
    const fetchFn = async (url: string, init: any = {}) => {
      calls.push({ url, init });
      if (url.endsWith("/v1/challenge")) return new Response(JSON.stringify({ v: 1, challenge: "c".repeat(71), bits: 4, exp: 1 }), { status: 200 });
      return new Response(JSON.stringify({ pass: PASS, since: "2026-10-17", flags: DEFAULT_FLAGS }), { status: 200 });
    };
    const res: any = await registerInstall({ baseUrl: "https://p.test", installId: "11111111-1111-4111-8111-111111111111", fetchFn: fetchFn as any });
    expect(res).toEqual({ ok: true, pass: PASS, since: "2026-10-17" });
    expect(calls[0].url).toBe("https://p.test/v1/challenge");
    expect(calls[1].init.headers["X-Install-Id"]).toBe("11111111-1111-4111-8111-111111111111");
    const sent = JSON.parse(calls[1].init.body);
    expect(Object.keys(sent).sort()).toEqual(["challenge", "nonce", "v"]);

    const junkPass = async () => new Response(JSON.stringify({ pass: "x", since: "2026-10-17" }), { status: 200 });
    expect(await postRegister({ baseUrl: "https://p.test", installId: "x", challenge: "c", nonce: "1", fetchFn: junkPass as any })).toMatchObject({ ok: false });
    const capped = async () => new Response(JSON.stringify({ error: "register_cap" }), { status: 429, headers: { "Retry-After": "3600" } });
    expect(await postRegister({ baseUrl: "https://p.test", installId: "x", challenge: "c", nonce: "1", fetchFn: capped as any })).toMatchObject({ ok: false, reason: "register_cap", status: 429 });
    const boom = async () => { throw new TypeError("offline"); };
    expect(await getChallenge({ baseUrl: "https://p.test", fetchFn: boom as any })).toMatchObject({ ok: false, reason: "network" });
    expect(await registerInstall({ baseUrl: "https://p.test", installId: "x", fetchFn: boom as any })).toMatchObject({ ok: false, reason: "network" });
  });

  test("registration waits for the proxy's Retry-After, kept between 10 minutes and 6 hours", async () => {
    const at = (seconds: string | null) => async () => new Response(JSON.stringify({ error: "register_cap" }), { status: 429, headers: seconds ? { "Retry-After": seconds } : {} });
    const call = (seconds: string | null) => postRegister({ baseUrl: "https://p.test", installId: "x", challenge: "c", nonce: "1", fetchFn: at(seconds) as any });
    expect(passRetryDelayMs(await call("7200"))).toBe(7200_000);
    expect(passRetryDelayMs(await call("86400"))).toBe(6 * 3600_000);
    expect(passRetryDelayMs(await call("30"))).toBe(10 * 60_000);
    expect(passRetryDelayMs(await call("3600"))).toBe(3600_000);
    expect(passRetryDelayMs(await call(null))).toBe(10 * 60_000);
    expect(passRetryDelayMs({ ok: false, reason: "network" })).toBe(10 * 60_000);
  });

  test("a proof that runs out of time is reported, not retried in a loop", async () => {
    const fetchFn = async () => new Response(JSON.stringify({ v: 1, challenge: "c".repeat(71), bits: 22, exp: 1 }), { status: 200 });
    const res = await registerInstall({ baseUrl: "https://p.test", installId: "x", fetchFn: fetchFn as any, budgetMs: 30 });
    expect(res).toMatchObject({ ok: false, reason: "pow_timeout" });
  });
});
