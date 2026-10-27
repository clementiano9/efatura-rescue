import { describe, expect, test } from "bun:test";
import { DEFAULT_FLAGS, RETRY_MAX, RETRY_MIN, getFlags, interpretDecision, normalizeFlags, postDecide } from "../extension/lib/proxy.js";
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
    expect(Object.keys(f).sort()).toEqual(["autofill", "decide", "message"]);
    expect(f.autofill).toBe(false);
    expect(f.message?.pt).toBe("Olá");
    expect(f.message?.en.length).toBe(300);
    expect(f.message).not.toHaveProperty("fr");
  });

  test("bad values fall back to the last known flags", () => {
    const prev = { decide: true, autofill: false, message: null };
    expect(normalizeFlags({ decide: "yes", autofill: 1, message: 5 }, prev)).toEqual(prev);
    expect(normalizeFlags(undefined, prev)).toBe(prev);
  });

  test("error bodies carry flags that are applied", () => {
    const res: any = interpretDecision(503, { error: "disabled", flags: { decide: false, autofill: false, message: { pt: "pausa", en: "pause" } } }, payload);
    expect(res.flags).toEqual({ decide: false, autofill: false, message: { pt: "pausa", en: "pause" } });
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
    for (const reason of ["network", "install_cap", "global_cap", "upstream", "disabled", "bad_response", "bad_request", "unknown"]) {
      for (const lang of ["pt", "en"]) expect(errorMessage(reason, lang).length).toBeGreaterThan(10);
    }
  });
});
