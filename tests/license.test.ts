import { describe, expect, test } from "bun:test";
import {
  CODE_ALPHABET, FREE_KEY, OPEN_GIVE_UP_MS, MAX_NOT_FOUND, POLL_GIVE_UP_MS, POLL_MAX_MS, POLL_MIN_MS, TOKEN_KEY,
  advancePending, claimFree, claimFreeIn, clearToken, formatCode, freeUsed, generateCode, getUnlock, interpretUnlock,
  isEmail, loadToken, newPending, normalizeCode, parseToken, pollDelayMs, pollDue, postCheckout, postRecover, safeCheckoutUrl, saveToken, tokenValid,
} from "../extension/lib/license.js";
import { has, t } from "../extension/lib/i18n.js";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const token = (over: any = {}) => `p1.${b64({ s: "2027", h: "0123456789abcdef", iat: 1_790_000_000, ...over })}.${Buffer.from("signature").toString("base64url")}`;

const area = (init: Record<string, any> = {}, failing = false) => {
  const data: Record<string, any> = { ...init };
  const guard = () => { if (failing) throw new Error("storage off"); };
  return {
    data,
    get: async (key: string) => { guard(); return key in data ? { [key]: data[key] } : {}; },
    set: async (o: Record<string, any>) => { guard(); Object.assign(data, o); },
    remove: async (key: string) => { guard(); delete data[key]; },
  };
};

const reply = (status: number, body: any) => async () => new Response(JSON.stringify(body), { status });

describe("unlock code", () => {
  test("16 Crockford characters from 80 random bits", () => {
    expect(generateCode(() => new Uint8Array(10))).toBe("0".repeat(16));
    expect(generateCode(() => new Uint8Array(10).fill(255))).toBe("Z".repeat(16));
    const code = generateCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{16}$/);
    expect([...code].every((c) => CODE_ALPHABET.includes(c))).toBe(true);
    expect(new Set(Array.from({ length: 20 }, () => generateCode())).size).toBe(20);
  });

  test("shown as four groups of four", () => {
    expect(formatCode("ABCDEFGHJKMNPQRS")).toBe("ABCD-EFGH-JKMN-PQRS");
  });

  test("typed codes are cleaned the way the server does it", () => {
    expect(normalizeCode("abcd-efgh-jkmn-pqrs")).toBe("ABCDEFGHJKMNPQRS");
    expect(normalizeCode(" ABCD EFGH JKMN PQRS ")).toBe("ABCDEFGHJKMNPQRS");
    expect(normalizeCode("0123-4567-89AB-CDEI")).toBe("0123456789ABCDE1");
    expect(normalizeCode("o0o0-O0O0-0000-000l")).toBe("0000000000000001");
    expect(normalizeCode("ABCD-EFGH-JKMN-PQR")).toBeNull();
    expect(normalizeCode("ABCD-EFGH-JKMN-PQRSU")).toBeNull();
    expect(normalizeCode("ABCD-EFGH-JKMN-PQRU")).toBeNull();
    expect(normalizeCode(undefined)).toBeNull();
  });
});

describe("season token", () => {
  test("accepts the contract's shape and only the current season", () => {
    expect(parseToken(token())).toMatchObject({ s: "2027", h: "0123456789abcdef" });
    expect(tokenValid(token(), "2027")).toBe(true);
    expect(tokenValid(token({ s: "2026" }), "2027")).toBe(false);
  });

  test("anything else is refused", () => {
    for (const bad of [null, 5, "", "p1.x", "p2." + token().slice(3), token().replace("p1.", "p0."), `p1.${b64({ s: "2027", h: "XYZ", iat: 1 })}.sig`, `p1.${b64({ s: "2027", h: "0123456789abcdef" })}.sig`, "p1.@@@.sig", `p1.${b64([1])}.sig`, "p1." + "a".repeat(700) + ".sig"]) {
      expect(parseToken(bad as any)).toBeNull();
    }
  });

  test("is kept in sync and local storage, and a missing copy is filled in", async () => {
    const sync = area(), local = area();
    await saveToken(token(), { sync, local } as any);
    expect(sync.data[TOKEN_KEY]).toBe(token());
    expect(local.data[TOKEN_KEY]).toBe(token());

    const onlySync = area({ [TOKEN_KEY]: token() }), emptyLocal = area();
    expect(await loadToken("2027", { sync: onlySync, local: emptyLocal } as any)).toBe(token());
    expect(emptyLocal.data[TOKEN_KEY]).toBe(token());

    const onlyLocal = area({ [TOKEN_KEY]: token() }), emptySync = area();
    expect(await loadToken("2027", { sync: emptySync, local: onlyLocal } as any)).toBe(token());
    expect(emptySync.data[TOKEN_KEY]).toBe(token());
  });

  test("a token from another season or a broken sync area does not count", async () => {
    const old = area({ [TOKEN_KEY]: token({ s: "2026" }) });
    expect(await loadToken("2027", { sync: area(), local: old } as any)).toBeNull();
    const local = area({ [TOKEN_KEY]: token() });
    expect(await loadToken("2027", { sync: area({}, true), local } as any)).toBe(token());
    await saveToken(token(), { sync: area({}, true), local: area() } as any);
  });

  test("clearing removes both copies", async () => {
    const sync = area({ [TOKEN_KEY]: token() }), local = area({ [TOKEN_KEY]: token() });
    await clearToken({ sync, local } as any);
    expect(sync.data[TOKEN_KEY]).toBeUndefined();
    expect(local.data[TOKEN_KEY]).toBeUndefined();
  });
});

describe("free counter", () => {
  test("the 26th invoice is refused, and re-running the same invoices never counts twice", () => {
    let state: any;
    for (let i = 1; i <= 25; i++) {
      const res = claimFreeIn(state, { id: i, season: "2027", limit: 25 });
      expect(res.allowed).toBe(true);
      state = res.state;
    }
    expect(claimFreeIn(state, { id: 26, season: "2027", limit: 25 })).toMatchObject({ allowed: false, used: 25 });
    for (let i = 1; i <= 25; i++) expect(claimFreeIn(state, { id: i, season: "2027", limit: 25 })).toMatchObject({ allowed: true, used: 25 });
    expect(claimFreeIn(state, { id: "7", season: "2027", limit: 25 }).state.ids.length).toBe(25);
  });

  test("a new season starts from zero", () => {
    const full = claimFreeIn({ season: "2027", ids: ["1", "2"] }, { id: 3, season: "2027", limit: 2 });
    expect(full.allowed).toBe(false);
    expect(claimFreeIn(full.state, { id: 3, season: "2028", limit: 2 })).toMatchObject({ allowed: true, used: 1 });
  });

  test("a limit of zero lets nothing through", () => {
    expect(claimFreeIn(undefined, { id: 1, season: "2027", limit: 0 }).allowed).toBe(false);
  });

  test("kept in local storage, one slot per id", async () => {
    const local = area();
    expect(await claimFree({ id: 10, season: "2027", limit: 2, local } as any)).toEqual({ allowed: true, used: 1 });
    expect(await claimFree({ id: 10, season: "2027", limit: 2, local } as any)).toEqual({ allowed: true, used: 1 });
    expect(await claimFree({ id: 11, season: "2027", limit: 2, local } as any)).toEqual({ allowed: true, used: 2 });
    expect(await claimFree({ id: 12, season: "2027", limit: 2, local } as any)).toEqual({ allowed: false, used: 2 });
    expect(local.data[FREE_KEY]).toEqual({ season: "2027", ids: ["10", "11"] });
    expect(await freeUsed("2027", local as any)).toBe(2);
    expect(await freeUsed("2028", local as any)).toBe(0);
  });
});

describe("checkout, unlock and recovery calls", () => {
  const code = "ABCDEFGHJKMNPQRS";

  test("checkout sends the formatted code and the language, and opens only Stripe", async () => {
    let seen: any;
    const fetchFn = async (url: string, init: any) => { seen = { url, init }; return new Response(JSON.stringify({ url: "https://checkout.stripe.com/c/pay/cs_test_1" }), { status: 200 }); };
    expect(await postCheckout({ baseUrl: "https://p.test", code, lang: "en", fetchFn: fetchFn as any })).toEqual({ ok: true, url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    expect(seen.url).toBe("https://p.test/v1/checkout");
    expect(seen.init.credentials).toBe("omit");
    expect(JSON.parse(seen.init.body)).toEqual({ code: "ABCD-EFGH-JKMN-PQRS", lang: "en" });

    expect(safeCheckoutUrl("https://evil.example/stripe.com")).toBeNull();
    expect(safeCheckoutUrl("http://checkout.stripe.com/x")).toBeNull();
    expect(safeCheckoutUrl("https://stripe.com.evil.example/x")).toBeNull();
    expect(safeCheckoutUrl("javascript:alert(1)")).toBeNull();
    expect(await postCheckout({ baseUrl: "https://p.test", code, lang: "pt", fetchFn: reply(200, { url: "https://evil.example" }) as any })).toEqual({ ok: false, reason: "bad_response" });
  });

  test("checkout failures become reasons", async () => {
    expect(await postCheckout({ baseUrl: "https://p.test", code, lang: "pt", fetchFn: reply(503, { error: "pay_off" }) as any })).toEqual({ ok: false, reason: "pay_off" });
    expect(await postCheckout({ baseUrl: "https://p.test", code, lang: "pt", fetchFn: reply(500, {}) as any })).toEqual({ ok: false, reason: "upstream" });
    const boom = async () => { throw new TypeError("offline"); };
    expect(await postCheckout({ baseUrl: "https://p.test", code, lang: "pt", fetchFn: boom as any })).toEqual({ ok: false, reason: "network" });
  });

  test("every unlock answer maps to one outcome", () => {
    const tk = token();
    expect(interpretUnlock(200, { status: "paid", token: tk }, "2027")).toEqual({ kind: "paid", token: tk });
    expect(interpretUnlock(200, { status: "paid", token: token({ s: "2026" }) }, "2027")).toEqual({ kind: "error" });
    expect(interpretUnlock(200, { status: "paid" }, "2027")).toEqual({ kind: "error" });
    expect(interpretUnlock(200, { status: "pending" }, "2027")).toEqual({ kind: "pending" });
    expect(interpretUnlock(200, { status: "open" }, "2027")).toEqual({ kind: "open" });
    expect(interpretUnlock(404, { error: "unknown" }, "2027")).toEqual({ kind: "unknown" });
    expect(interpretUnlock(409, { error: "activation_limit" }, "2027")).toEqual({ kind: "activation_limit" });
    expect(interpretUnlock(410, { error: "revoked" }, "2027")).toEqual({ kind: "revoked" });
    expect(interpretUnlock(500, null, "2027")).toEqual({ kind: "error" });
    expect(interpretUnlock(200, "x", "2027")).toEqual({ kind: "error" });
  });

  test("unlock asks with the code in the query and survives a network failure", async () => {
    let seen: any;
    const fetchFn = async (url: string, init: any) => { seen = { url, init }; return new Response(JSON.stringify({ status: "pending" }), { status: 200 }); };
    expect(await getUnlock({ baseUrl: "https://p.test", code, season: "2027", fetchFn: fetchFn as any })).toEqual({ kind: "pending" });
    expect(seen.url).toBe("https://p.test/v1/unlock?code=ABCD-EFGH-JKMN-PQRS");
    expect(seen.init.credentials).toBe("omit");
    const boom = async () => { throw new TypeError("offline"); };
    expect(await getUnlock({ baseUrl: "https://p.test", code, season: "2027", fetchFn: boom as any })).toEqual({ kind: "network" });
  });

  test("recovery sends only the email and language, and a bad email is never sent", async () => {
    let seen: any;
    const fetchFn = async (url: string, init: any) => { seen = { url, init }; return new Response(JSON.stringify({ ok: true }), { status: 200 }); };
    expect(await postRecover({ baseUrl: "https://p.test", email: "a@b.pt", lang: "pt", fetchFn: fetchFn as any })).toEqual({ ok: true });
    expect(seen.url).toBe("https://p.test/v1/recover");
    expect(JSON.parse(seen.init.body)).toEqual({ email: "a@b.pt", lang: "pt" });

    seen = null;
    expect(await postRecover({ baseUrl: "https://p.test", email: "not an email", lang: "pt", fetchFn: fetchFn as any })).toEqual({ ok: false, reason: "bad_email" });
    expect(seen).toBeNull();
    expect(await postRecover({ baseUrl: "https://p.test", email: "a@b.pt", lang: "pt", fetchFn: reply(429, {}) as any })).toEqual({ ok: false, reason: "rate_limited" });
    expect(isEmail("a@b")).toBe(false);
  });
});

describe("polling after checkout", () => {
  const T0 = 1_000_000;

  test("waits longer between polls, up to ten minutes", () => {
    expect(pollDelayMs(0)).toBe(POLL_MIN_MS);
    expect(pollDelayMs(3)).toBe(POLL_MIN_MS * 2);
    expect(pollDelayMs(6)).toBe(POLL_MIN_MS * 4);
    expect(pollDelayMs(500)).toBe(POLL_MAX_MS);
  });

  test("a pending answer keeps polling and remembers it was seen", () => {
    const start = newPending("C", T0);
    expect(pollDue(start, T0)).toBe(true);
    const step = advancePending(start, { kind: "pending" }, T0);
    expect(step.done).toBeNull();
    expect(step.pending).toMatchObject({ attempts: 1, sawPending: true, nextAt: T0 + POLL_MIN_MS });
    expect(pollDue(step.pending, T0 + 1000)).toBe(false);
    expect(pollDue(step.pending, T0 + POLL_MIN_MS)).toBe(true);
  });

  test("an open session is polled quietly for 30 minutes, then dropped; a real pending is never dropped that way", () => {
    const p = newPending("C", T0);
    const step = advancePending(p, { kind: "open" }, T0 + 60_000);
    expect(step.done).toBeNull();
    expect(step.pending).toMatchObject({ attempts: 1, sawPending: false });
    expect(advancePending(p, { kind: "open" }, T0 + OPEN_GIVE_UP_MS).done).toBeNull();
    expect(advancePending(p, { kind: "open" }, T0 + OPEN_GIVE_UP_MS + 1)).toEqual({ pending: null, done: "abandoned" });
    const seen = { ...p, sawPending: true };
    expect(advancePending(seen, { kind: "open" }, T0 + OPEN_GIVE_UP_MS + 1).done).toBeNull();
    expect(advancePending(seen, { kind: "pending" }, T0 + OPEN_GIVE_UP_MS + 1).pending?.sawPending).toBe(true);
  });

  test("a token, a refused code or a revoked one stops polling", () => {
    const p = newPending("C", T0);
    expect(advancePending(p, { kind: "paid", token: "x" }, T0)).toEqual({ pending: null, done: "paid" });
    expect(advancePending(p, { kind: "activation_limit" }, T0)).toEqual({ pending: null, done: "activation_limit" });
    expect(advancePending(p, { kind: "revoked" }, T0)).toEqual({ pending: null, done: "revoked" });
  });

  test("network errors are retried; an unknown code stops after a few tries", () => {
    let p: any = newPending("C", T0);
    p = advancePending(p, { kind: "network" }, T0).pending;
    p = advancePending(p, { kind: "error" }, T0).pending;
    expect(p).toMatchObject({ attempts: 2, sawPending: false });
    let res: any = { pending: newPending("C", T0), done: null };
    for (let i = 0; i < MAX_NOT_FOUND; i++) res = advancePending(res.pending, { kind: "unknown" }, T0);
    expect(res).toEqual({ pending: null, done: "unknown" });
  });

  test("gives up after a day", () => {
    const p = newPending("C", T0);
    expect(advancePending(p, { kind: "pending" }, T0 + POLL_GIVE_UP_MS + 1)).toEqual({ pending: null, done: "expired" });
    expect(advancePending(p, { kind: "pending" }, T0 + POLL_GIVE_UP_MS).done).toBeNull();
  });
});

describe("pass messages", () => {
  test("every outcome the options page and panel can show has text in both languages", () => {
    for (const kind of ["ok", "pending", "open", "unknown", "activation_limit", "revoked", "expired", "bad_code", "network", "error"]) expect(has(`unlock_${kind}`), kind).toBe(true);
    for (const key of ["pay_cta", "pay_cta_one", "pay_note", "pay_active", "pay_pending", "pay_check", "pay_failed", "row_free_limit", "would_pay_q", "would_pay_yes", "would_pay_no", "would_pay_thanks", "season_label", "opt_pass", "opt_pass_active", "opt_pass_pending", "opt_pass_free", "opt_pass_code", "opt_code", "opt_recover"]) {
      expect(has(key), key).toBe(true);
    }
  });

  test("the unlock line names the invoices left and the price", () => {
    expect(t("pay_cta", { n: 12, price: "3,99 €" }, "pt")).toBe("Faltam 12 faturas – Desbloquear por 3,99 €");
    expect(t("pay_cta_one", { price: "3,99 €" }, "pt")).toBe("Falta 1 fatura – Desbloquear por 3,99 €");
    expect(t("season_label", { season: "2027", year: 2026 }, "pt")).toBe("IRS 2027 (faturas de 2026)");
    expect(t("season_label", { season: "2027", year: 2026 }, "en")).toBe("IRS 2027 (2026 invoices)");
    expect(t("would_pay_q", { price: "3,99 €" }, "pt")).toBe("Pagaria 3,99 €?");
  });
});
