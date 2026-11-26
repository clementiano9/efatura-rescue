import { describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { EVENT_CALL_MAX, EVENT_KEYS } from "./app.ts";
import { loadConfig } from "./config.ts";
import { formatCode } from "./mail.ts";
import { MemoryStorage } from "./memory.ts";
import { hashCode, normaliseCode, readToken, signToken, stripeSignature } from "./pay.ts";
import { EXT_ID, FLAGS, INSTALL_A, INSTALL_B, NIF_1, PAY_OFF_FLAGS, TEST_PASS_SECRET, setup } from "./testkit.ts";

const PAY_ENV = {
  FLAG_PAY: "true",
  PASS_TOKEN_SECRET: "test-token-secret-0123456789abcdef",
  STRIPE_SECRET_KEY: "sk_test_proxy",
  STRIPE_WEBHOOK_SECRET: "whsec_test_000000000000",
  RESEND_API_KEY: "re_test_key",
  MAIL_FROM: "e-Fatura Rescue <ola@example.com>",
  OWNER_EMAIL: "owner@example.com",
  SITE_URL: "https://site.test",
};
const WH_SECRET = PAY_ENV.STRIPE_WEBHOOK_SECRET;
const CODE_A = "ABCD-EFGH-JKMN-PQRS";
const CODE_B = "0123-4567-89AB-CDEF";
const hashOf = (code: string) => hashCode(normaliseCode(code)!);
const mixed = (i: number) => ({ vatShares: { "6": i / 100, "23": +(1 - i / 100).toFixed(2) } });
const json = async (res: Response): Promise<any> => res.json();
const dumpOf = (store: MemoryStorage) => JSON.stringify(store, (_k, v) => (v instanceof Map ? [...v] : v));

function payApp(env: Record<string, string> = {}) {
  const store = new MemoryStorage();
  const t = setup(store, { ...PAY_ENV, ...env });
  const state = t.upstream.state;

  const webhook = (event: object, opts: { secret?: string; at?: number; header?: string | null } = {}) => {
    const raw = JSON.stringify(event);
    const at = opts.at ?? Math.floor(t.clock.ms / 1000);
    const header = opts.header === undefined ? stripeSignature(opts.secret ?? WH_SECRET, raw, at) : opts.header;
    return t.call("/v1/stripe/webhook", { raw, origin: null, ip: null, headers: header ? { "Stripe-Signature": header } : {} });
  };
  const event = (type: string, object: object) => ({ id: "evt_1", type, data: { object } });
  const checkout = (code: string, lang: string = "pt") => t.call("/v1/checkout", { body: { code, lang } });
  const unlock = (code: string) => t.call(`/v1/unlock?code=${encodeURIComponent(code)}`);
  const recover = (email: string, ip?: string) => t.call("/v1/recover", { body: { email, lang: "pt" }, ip });
  const lastSession = () => [...state.sessions.values()].at(-1);

  // Checkout, then the webhook a real payment would send.
  async function buy(code: string, opts: { method?: string; email?: string } = {}) {
    expect((await checkout(code)).status).toBe(200);
    const session = lastSession();
    session.method = opts.method ?? "card";
    session.customer_details = { email: opts.email ?? "ana@example.com", name: "Ana Silva", address: { country: "PT" } };
    session.status = "complete";
    session.payment_status = "paid";
    expect((await webhook(event("checkout.session.completed", session))).status).toBe(200);
    return session;
  }

  const tokenFor = async (code: string) => (await json(await unlock(code))).token as string;
  const decidePaid = (token: unknown, i: number, install = INSTALL_A) => t.decide({ ...t.payload(NIF_1, mixed(i)), paid: token }, install);

  return { ...t, store, state, webhook, event, checkout, unlock, recover, lastSession, buy, tokenFor, decidePaid };
}

describe("pay: switched off", () => {
  test("every new route answers 503 pay_off and nothing is created", async () => {
    const t = payApp({ FLAG_PAY: "false" });
    for (const res of [await t.checkout(CODE_A), await t.unlock(CODE_A), await t.recover("ana@example.com"), await t.webhook(t.event("checkout.session.completed", {}))]) {
      expect(res.status).toBe(503);
      expect((await json(res)).error).toBe("pay_off");
    }
    expect(t.state.stripeCalls).toHaveLength(0);
    expect(t.store.unlocks.size).toBe(0);
  });

  test("flags say pay is off, decide ignores a paid field and adds no autoAllowed", async () => {
    const t = payApp({ FLAG_PAY: "false", FREE_AUTO_DAILY_BACKSTOP: "1" });
    expect(await json(await t.call("/v1/flags"))).toEqual(FLAGS);
    for (const i of [1, 2, 3]) {
      const body = await json(await t.decidePaid("junk", i));
      expect(body).toMatchObject({ code: "C11", paid: false });
      expect(body).not.toHaveProperty("autoAllowed");
    }
  });

  test("a deploy without the secrets fails at startup only when pay is on", () => {
    const base = { ALLOWED_EXTENSION_ID: EXT_ID, PASS_SECRET: TEST_PASS_SECRET };
    expect(loadConfig({ ...base, FLAG_PAY: "false" }).pay).toBe(false);
    expect(() => loadConfig({ ...base, FLAG_PAY: "true" })).toThrow(/STRIPE_SECRET_KEY/);
    expect(() => loadConfig({ ...base, ...PAY_ENV, PASS_TOKEN_SECRET: "short" })).toThrow(/PASS_TOKEN_SECRET/);
    expect(loadConfig({ ...base, ...PAY_ENV })).toMatchObject({ pay: true, passPriceEur: 3.99, freeAutoPerSeason: 25, freeAutoDailyBackstop: 40, season: "2027" });
  });
});

describe("pay: flags and checkout", () => {
  test("flags carry pay, price, freeAuto and season", async () => {
    const t = payApp({ PASS_PRICE_EUR: "4.5", FREE_AUTO_PER_SEASON: "10" });
    expect(await json(await t.call("/v1/flags"))).toEqual({ ...FLAGS, pay: true, price: 4.5, freeAuto: 10, season: "2027" });
  });

  test("checkout asks Stripe for card and MB WAY, with the consent text, and opens a pending unlock", async () => {
    const t = payApp();
    const res = await t.checkout(CODE_A.toLowerCase().replace("o", "0"), "pt");
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    const params = t.state.stripeCalls[0].params;
    expect([0, 1, 2].map((i) => params.get(`payment_method_types[${i}]`))).toEqual(["card", "mb_way", null]);
    expect(params.get("line_items[0][price_data][unit_amount]")).toBe("399");
    expect(params.get("line_items[0][price_data][currency]")).toBe("eur");
    expect(params.get("line_items[0][price_data][product_data][name]")).toContain("IRS 2027 (faturas de 2026)");
    expect(params.get("consent_collection[terms_of_service]")).toBe("required");
    const consent = params.get("custom_text[terms_of_service_acceptance][message]")!;
    expect(consent).toContain("14 dias");
    expect(consent).toContain("https://site.test/termos.html");
    expect(params.get("metadata[code]")).toBe("ABCDEFGHJKMNPQRS");
    expect(params.get("success_url")).toBe("https://site.test/obrigado.html?lang=pt");

    expect(await json(await t.unlock(CODE_A))).toEqual({ status: "open", flags: expect.anything() });
    expect(t.store.unlocks.get(hashOf(CODE_A))).toMatchObject({ status: "pending", season: "2027", activations: 0, sessionId: "cs_test_1" });

    await t.checkout(CODE_A, "en");
    expect(t.state.stripeCalls[2].params.get("custom_text[terms_of_service_acceptance][message]")).toContain("14-day right of withdrawal");
    expect(t.state.stripeCalls[2].params.get("line_items[0][price_data][product_data][name]")).toContain("IRS 2027 (2026 invoices)");
    expect(t.store.unlocks.get(hashOf(CODE_A))!.sessionId).toBe("cs_test_2");
    expect(t.store.unlocks.size).toBe(1);
  });

  test("bad bodies are 400, a paid code cannot be bought twice, Stripe down is 503", async () => {
    const t = payApp();
    for (const body of [{ code: "short", lang: "pt" }, { code: CODE_A, lang: "fr" }, { code: CODE_A, lang: "pt", email: "a@b.pt" }, [], { lang: "pt" }]) {
      expect((await t.call("/v1/checkout", { body })).status).toBe(400);
    }
    expect(t.state.stripeCalls).toHaveLength(0);
    await t.buy(CODE_A);
    const again = await t.checkout(CODE_A);
    expect(again.status).toBe(409);
    expect((await json(again)).error).toBe("already_paid");
    t.state.stripeDown = true;
    expect((await t.checkout(CODE_B)).status).toBe(503);
    expect(t.store.unlocks.has(hashOf(CODE_B))).toBe(false);
  });

  test("checkout needs the extension origin and is limited per network", async () => {
    const t = payApp({ CHECKOUT_PER_BUCKET: "2" });
    expect((await t.call("/v1/checkout", { body: { code: CODE_A, lang: "pt" }, origin: null })).status).toBe(403);
    expect((await t.checkout(CODE_A)).status).toBe(200);
    expect((await t.checkout(CODE_A)).status).toBe(200);
    const over = await t.checkout(CODE_A);
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).toBe(String(14 * 3600));
    expect((await t.call("/v1/checkout", { body: { code: CODE_A, lang: "pt" }, ip: "203.0.113.9" })).status).toBe(200);
  });
});

describe("pay: webhook", () => {
  test("a forged, unsigned, stale or tampered webhook is rejected and changes nothing", async () => {
    const t = payApp();
    await t.checkout(CODE_A);
    const session = { ...t.lastSession(), payment_status: "paid" };
    const ev = t.event("checkout.session.completed", session);
    const now = Math.floor(t.clock.ms / 1000);
    const good = stripeSignature(WH_SECRET, JSON.stringify(ev), now);
    for (const attempt of [
      await t.webhook(ev, { secret: "whsec_wrong_0000000000" }),
      await t.webhook(ev, { header: null }),
      await t.webhook(ev, { header: "garbage" }),
      await t.webhook(ev, { at: now - 301 }),
      await t.webhook(ev, { at: now + 301 }),
      await t.webhook(ev, { header: good.slice(0, -1) + (good.endsWith("0") ? "1" : "0") }),
      await t.webhook(ev, { header: `t=${now},v1=${"0".repeat(64)}` }),
      await t.webhook(ev, { header: `t=${now},v1=abc` }),
      await t.call("/v1/stripe/webhook", { raw: JSON.stringify({ ...ev, extra: 1 }), origin: null, ip: null, headers: { "Stripe-Signature": good } }),
    ]) {
      expect(attempt.status).toBe(400);
      expect((await json(attempt)).error).toBe("bad_signature");
    }
    expect(t.store.unlocks.get(hashOf(CODE_A))!.status).toBe("pending");
    expect(t.store.payDaily.size).toBe(0);
    expect(await t.webhook(ev, { at: now - 299 })).toHaveProperty("status", 200);
  });

  test("a valid signature with two v1 entries is accepted when either matches", async () => {
    const t = payApp();
    await t.checkout(CODE_A);
    const ev = t.event("checkout.session.completed", { ...t.lastSession(), payment_status: "paid" });
    const now = Math.floor(t.clock.ms / 1000);
    const good = stripeSignature(WH_SECRET, JSON.stringify(ev), now);
    const header = `t=${now},v1=${"0".repeat(64)},${good.split(",")[1]}`;
    expect((await t.webhook(ev, { header })).status).toBe(200);
  });

  test.each(["card", "mb_way"])("%s: the paid session unlocks the code and is counted once, even if Stripe resends it", async (method) => {
    const t = payApp();
    const session = await t.buy(CODE_A, { method });
    expect((await t.webhook(t.event("checkout.session.completed", session))).status).toBe(200);
    const res = await t.unlock(CODE_A);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.status).toBe("paid");
    expect(await t.store.getPayStats("2026-10-27")).toEqual({ paid: 1, recovery_succeeded: 0, sales_cents: 399, refunds: 0, chargebacks: 0 });
    expect(t.store.unlocks.get(hashOf(CODE_A))).toMatchObject({ status: "paid", sessionId: "cs_test_1", activations: 1 });
  });

  test("an abandoned checkout is open, a lapsed one is unknown again, a completed one whose webhook has not arrived is pending", async () => {
    const t = payApp();
    expect((await t.checkout(CODE_A)).status).toBe(200);
    const session = t.lastSession();
    const open = await t.unlock(CODE_A);
    expect([open.status, (await json(open)).status]).toEqual([200, "open"]);

    session.status = "expired";
    const expired = await t.unlock(CODE_A);
    expect(expired.status).toBe(404);
    expect((await json(expired)).error).toBe("unknown");
    expect((await t.unlock(CODE_A)).status).toBe(404);

    expect((await t.checkout(CODE_A)).status).toBe(200);
    t.lastSession().status = "complete";
    t.lastSession().payment_status = "paid";
    expect(await json(await t.unlock(CODE_A))).toMatchObject({ status: "pending" });
    t.state.stripeDown = true;
    expect((await t.unlock(CODE_A)).status).toBe(503);
  });

  test("a payment that arrives after the pending row was dropped still unlocks", async () => {
    const t = payApp();
    await t.checkout(CODE_A);
    const session = t.lastSession();
    t.clock.ms += 40 * 86_400_000;
    await t.store.cleanup("2026-12-06", new Date(t.clock.ms));
    expect(t.store.unlocks.size).toBe(0);
    await t.webhook(t.event("checkout.session.completed", { ...session, status: "complete", payment_status: "paid" }));
    expect((await json(await t.unlock(CODE_A))).status).toBe("paid");
  });

  test("sessions for another season or without a valid code are ignored", async () => {
    const t = payApp();
    const base = { id: "cs_x", payment_status: "paid", amount_total: 399 };
    for (const metadata of [{ code: "ABCDEFGHJKMNPQRS", season: "2026" }, { code: "nope", season: "2027" }, {}]) {
      expect((await t.webhook(t.event("checkout.session.completed", { ...base, metadata }))).status).toBe(200);
    }
    expect(t.store.unlocks.size).toBe(0);
    expect((await t.webhook(t.event("invoice.created", base))).status).toBe(200);
  });

  test("refunds and disputes revoke the code once; a partial refund does not", async () => {
    const t = payApp();
    const a = await t.buy(CODE_A);
    const b = await t.buy(CODE_B);
    const charge = (s: any, extra: object) => ({ id: "ch_1", payment_intent: s.payment_intent, ...extra });

    await t.webhook(t.event("charge.refunded", charge(a, { refunded: false, amount_refunded: 100 })));
    expect((await t.unlock(CODE_A)).status).toBe(200);

    for (let i = 0; i < 2; i++) await t.webhook(t.event("charge.refunded", charge(a, { refunded: true })));
    const gone = await t.unlock(CODE_A);
    expect(gone.status).toBe(410);
    expect((await json(gone)).error).toBe("revoked");
    expect((await t.checkout(CODE_A)).status).toBe(410);

    await t.webhook(t.event("charge.dispute.created", { id: "dp_1", charge: "ch_2", payment_intent: b.payment_intent }));
    expect((await t.unlock(CODE_B)).status).toBe(410);
    expect(await t.store.getPayStats("2026-10-27")).toMatchObject({ paid: 2, refunds: 1, chargebacks: 1 });
  });

  test("when Stripe cannot be reached during a refund the webhook answers 503 so Stripe retries", async () => {
    const t = payApp();
    const a = await t.buy(CODE_A);
    t.state.stripeDown = true;
    const res = await t.webhook(t.event("charge.refunded", { id: "ch_1", refunded: true, payment_intent: a.payment_intent }));
    expect(res.status).toBe(503);
    t.state.stripeDown = false;
    expect((await t.webhook(t.event("charge.refunded", { id: "ch_1", refunded: true, payment_intent: a.payment_intent }))).status).toBe(200);
    expect((await t.unlock(CODE_A)).status).toBe(410);
  });
});

describe("pay: unlock and tokens", () => {
  test("the token is signed, names the season and carries only a code prefix", async () => {
    const t = payApp();
    await t.buy(CODE_A);
    const token = await t.tokenFor(CODE_A);
    const [prefix, payload, mac] = token.split(".");
    expect(prefix).toBe("p1");
    expect(mac).toBe(createHmac("sha256", PAY_ENV.PASS_TOKEN_SECRET).update(`p1.${payload}`).digest("base64url"));
    const body = JSON.parse(Buffer.from(payload, "base64url").toString());
    expect(Object.keys(body).sort()).toEqual(["h", "iat", "s"]);
    expect(body).toEqual({ s: "2027", h: hashOf(CODE_A).slice(0, 16), iat: Math.floor(t.clock.ms / 1000) });
    expect(readToken(PAY_ENV.PASS_TOKEN_SECRET, token)).toEqual({ s: "2027", h: body.h });
    expect(readToken("another-secret-0123456789", token)).toBeNull();
    expect(readToken(PAY_ENV.PASS_TOKEN_SECRET, `p1.${payload}x.${mac}`)).toBeNull();
    expect(readToken(PAY_ENV.PASS_TOKEN_SECRET, `${token}.x`)).toBeNull();
  });

  test("a code is accepted in any spelling the user may type", async () => {
    const t = payApp();
    await t.buy(CODE_A);
    for (const spelled of ["abcd efgh jkmn pqrs", "ABCDEFGHJKMNPQRS", "abcd-efgh-jkmn-pqrs"]) expect((await json(await t.unlock(spelled))).status).toBe("paid");
    expect(normaliseCode("o1il-0000-0000-0000")).toBe("0111000000000000");
    expect(normaliseCode("too short")).toBeNull();
    expect(normaliseCode(5)).toBeNull();
    expect(formatCode("ABCDEFGHJKMNPQRS")).toBe(CODE_A);
  });

  test("the 4th activation is refused with 409", async () => {
    const t = payApp();
    await t.buy(CODE_A);
    for (let i = 0; i < 3; i++) expect((await t.unlock(CODE_A)).status).toBe(200);
    const fourth = await t.unlock(CODE_A);
    expect(fourth.status).toBe(409);
    expect((await json(fourth)).error).toBe("activation_limit");
    expect(t.store.unlocks.get(hashOf(CODE_A))!.activations).toBe(3);
  });

  test("an unknown code is 404 and a network that keeps guessing is stopped", async () => {
    const t = payApp({ UNLOCK_MISSES_PER_BUCKET: "2" });
    await t.buy(CODE_A);
    for (const code of [CODE_B, "garbage"]) {
      const res = await t.unlock(code);
      expect(res.status).toBe(404);
      expect((await json(res)).error).toBe("unknown");
    }
    expect((await t.unlock(CODE_A)).status).toBe(429);
    expect((await t.call(`/v1/unlock?code=${CODE_A}`, { ip: "203.0.113.9" })).status).toBe(200);
  });

  test("unlock works without an Origin (Chrome omits it on extension GETs) but refuses a foreign one", async () => {
    const t = payApp();
    await t.buy(CODE_A);
    expect((await t.call(`/v1/unlock?code=${CODE_A}`, { origin: null })).status).toBe(200);
    expect((await t.call(`/v1/unlock?code=${CODE_A}`, { origin: "https://evil.example" })).status).toBe(403);
  });
});

describe("pay: recovery", () => {
  test("an unknown and a known email get the same answer; only the known one is emailed the code", async () => {
    const t = payApp();
    await t.buy(CODE_A, { email: "ana@example.com" });
    const unknown = await t.recover("nobody@example.com");
    const known = await t.recover("Ana@Example.com");
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(known.status);
    expect(await unknown.text()).toBe(await known.text());
    expect(await json(await t.recover("nobody@example.com"))).toEqual({ ok: true, flags: expect.anything() });
    await t.app.pay.idle();

    expect(t.state.mails).toHaveLength(1);
    expect(t.state.mails[0]).toMatchObject({ to: "Ana@Example.com", auth: "Bearer re_test_key" });
    expect(t.state.mails[0].text).toContain(CODE_A);
    expect(t.state.mails.map((m) => m.to)).not.toContain("nobody@example.com");
    expect(await t.store.getPayStats("2026-10-27")).toMatchObject({ recovery_succeeded: 1 });
  });

  test("the answer does not wait for Stripe or Resend, so a slow Resend cannot give a known email away", async () => {
    const t = payApp();
    await t.buy(CODE_A);
    t.state.mailDown = true;
    const res = await t.recover("ana@example.com");
    expect(await json(res)).toMatchObject({ ok: true });
    await t.app.pay.idle();
    expect(t.state.mails).toHaveLength(0);
    expect((await t.store.getPayStats("2026-10-27")).recovery_succeeded).toBe(0);
    t.state.stripeDown = true;
    expect((await t.recover("ana@example.com")).status).toBe(200);
    await t.app.pay.idle();
  });

  test("a revoked code, an unpaid session and another season are not emailed", async () => {
    const t = payApp();
    const a = await t.buy(CODE_A);
    await t.webhook(t.event("charge.refunded", { id: "ch_1", refunded: true, payment_intent: a.payment_intent }));
    await t.checkout(CODE_B);
    t.lastSession().customer_details = { email: "ana@example.com", name: "Ana Silva", address: { country: "PT" } };
    t.state.sessions.set("cs_old", { id: "cs_old", payment_status: "paid", metadata: { code: "ZZZZZZZZZZZZZZZZ", season: "2026" }, customer_details: { email: "ana@example.com" } });
    expect((await t.recover("ana@example.com")).status).toBe(200);
    await t.app.pay.idle();
    expect(t.state.mails).toHaveLength(0);
  });

  test("several paid codes go out in one email", async () => {
    const t = payApp();
    await t.buy(CODE_A);
    await t.buy(CODE_B);
    await t.recover("ana@example.com");
    await t.app.pay.idle();
    expect(t.state.mails).toHaveLength(1);
    expect(t.state.mails[0].text).toContain(CODE_A);
    expect(t.state.mails[0].text).toContain(CODE_B);
  });

  test("bad bodies are 400 and each network gets a few requests a day, known or not", async () => {
    const t = payApp({ RECOVER_PER_BUCKET: "2" });
    for (const body of [{ email: "no-at-sign" }, { email: "a@b.pt", lang: "fr" }, { email: "a@b.pt", code: 1 }, { email: 5 }, []]) {
      expect((await t.call("/v1/recover", { body })).status).toBe(400);
    }
    expect((await t.recover("a@b.pt")).status).toBe(200);
    expect((await t.recover("c@d.pt")).status).toBe(200);
    const over = await t.recover("e@f.pt");
    expect(over.status).toBe(429);
    expect((await json(over)).error).toBe("rate_limited");
    expect((await t.recover("e@f.pt", "203.0.113.9")).status).toBe(200);
  });

  test("no email address or code is stored anywhere on our side", async () => {
    const t = payApp();
    await t.buy(CODE_A, { email: "ana@example.com" });
    await t.recover("ana@example.com");
    await t.app.pay.idle();
    await t.tokenFor(CODE_A);
    const dump = dumpOf(t.store);
    expect(dump).not.toContain("ana@example.com");
    expect(dump).not.toContain("Ana");
    expect(dump).not.toContain("ABCDEFGHJKMNPQRS");
    expect(dump).not.toContain(CODE_A);
    expect(dump).toContain(hashOf(CODE_A));
  });
});

describe("pay: decide", () => {
  test("a paid user is served when the free budget is used up; a free user is not", async () => {
    const t = payApp({ DAILY_SPEND_EUR: "0.05", JEV_CALL_COST_EUR: "0.01", PAID_POOL_EUR: "0.02" });
    await t.buy(CODE_A);
    const token = await t.tokenFor(CODE_A);
    t.store.spend.set("2026-10-27|open", { calls: 5, cost: 0.05 });
    t.store.spend.set("2026-10-27|known", { calls: 5, cost: 0.05 });

    expect(await json(await t.decide({ ...t.payload(NIF_1, mixed(30)) }, INSTALL_B))).toMatchObject({ limited: "budget", paid: false });
    const first = await json(await t.decidePaid(token, 31));
    expect(first).toMatchObject({ code: "C11", paid: true });
    expect(first).not.toHaveProperty("limited");
    expect(await json(await t.decidePaid(token, 32))).not.toHaveProperty("limited");
    expect(t.store.spend.get("2026-10-27|paid")).toEqual({ calls: 2, cost: 0.02 });
    expect(await json(await t.decidePaid(token, 33))).toMatchObject({ limited: "budget", paid: true });
  });

  test("a paid user keeps going past the per-install daily cap and the per-install miss cap", async () => {
    const t = payApp({ INSTALL_DAILY_CAP: "2", MISSES_KNOWN_INSTALL: "1", MISSES_NEW_INSTALL: "1" });
    await t.buy(CODE_A);
    const token = await t.tokenFor(CODE_A);
    for (const i of [1, 2, 3, 4]) expect((await json(await t.decidePaid(token, i))).paid).toBe(true);
    expect(await json(await t.decide(t.payload(NIF_1, mixed(50)), INSTALL_B))).not.toHaveProperty("limited");
    expect(await json(await t.decide(t.payload(NIF_1, mixed(51)), INSTALL_B))).toMatchObject({ limited: "install" });
    expect((await t.decide(t.payload(NIF_1, mixed(52)), INSTALL_B)).status).toBe(429);
  });

  test("forged, wrong-season, unknown and revoked tokens are treated as free", async () => {
    const t = payApp({ DAILY_SPEND_EUR: "0.05", JEV_CALL_COST_EUR: "0.01" });
    const a = await t.buy(CODE_A);
    const good = await t.tokenFor(CODE_A);
    t.store.spend.set("2026-10-27|open", { calls: 5, cost: 0.05 });
    t.store.spend.set("2026-10-27|known", { calls: 5, cost: 0.05 });
    const now = Math.floor(t.clock.ms / 1000);
    const [payload, mac] = good.split(".").slice(1);
    const cases: Record<string, string> = {
      forged: `p1.${payload}.${"A".repeat(43)}`,
      edited: `p1.${Buffer.from(JSON.stringify({ s: "2027", h: hashOf(CODE_B).slice(0, 16), iat: now })).toString("base64url")}.${mac}`,
      otherSecret: signToken("someone-elses-secret-0123456789", "2027", hashOf(CODE_A), now),
      otherSeason: signToken(PAY_ENV.PASS_TOKEN_SECRET, "2026", hashOf(CODE_A), now),
      unknownCode: signToken(PAY_ENV.PASS_TOKEN_SECRET, "2027", hashOf(CODE_B), now),
      junk: "not-a-token",
    };
    let i = 40;
    for (const [name, token] of Object.entries(cases)) {
      const body = await json(await t.decidePaid(token, i++));
      expect([name, body.paid, body.limited]).toEqual([name, false, "budget"]);
    }

    expect((await json(await t.decidePaid(good, i++))).paid).toBe(true);
    await t.webhook(t.event("charge.refunded", { id: "ch_1", refunded: true, payment_intent: a.payment_intent }));
    t.clock.ms += 61_000;
    const revoked = await json(await t.decidePaid(good, i++));
    expect([revoked.paid, revoked.limited]).toEqual([false, "budget"]);
  });

  test("a malformed paid field is 400 and the token never reaches Jev", async () => {
    const t = payApp();
    for (const paid of [5, { a: 1 }, "x".repeat(600)]) expect((await t.decidePaid(paid, 1)).status).toBe(400);
    await t.buy(CODE_A);
    await t.decidePaid(await t.tokenFor(CODE_A), 2);
    expect(JSON.stringify(t.state.jevCalls)).not.toContain("p1.");
  });

  test("without a paid token the 41st decide of an install in a day is told not to auto-fill; paid and pay-off are not", async () => {
    const t = payApp({ FREE_AUTO_DAILY_BACKSTOP: "3" });
    await t.buy(CODE_A);
    const token = await t.tokenFor(CODE_A);
    const seen = [];
    for (let n = 0; n < 5; n++) seen.push(await json(await t.decide(t.payload(NIF_1, mixed(20)), INSTALL_B)));
    expect(seen.map((b) => b.autoAllowed)).toEqual([undefined, undefined, undefined, false, false]);
    expect(seen[4]).toMatchObject({ code: "C11", paid: false, confidence: 0.95 });
    for (let n = 0; n < 5; n++) expect(await json(await t.decidePaid(token, 20))).toMatchObject({ paid: true });
    expect(await json(await t.decidePaid(token, 20))).not.toHaveProperty("autoAllowed");

    t.clock.ms = Date.parse("2026-10-28T09:00:00Z");
    expect(await json(await t.decide(t.payload(NIF_1, mixed(20)), INSTALL_B))).not.toHaveProperty("autoAllowed");
  });

  test("the default backstop is 40", async () => {
    const t = payApp({ RATE_BURST: "100" });
    let last: any;
    for (let n = 0; n < 41; n++) last = await json(await t.decide(t.payload(NIF_1, mixed(20)), INSTALL_B));
    expect(last.autoAllowed).toBe(false);
  });
});

describe("pay: events", () => {
  const day = "2026-10-26";
  const counts = Object.fromEntries(EVENT_KEYS.map((k) => [k, 1]));

  test("every funnel counter and the two maps are added to the day's totals", async () => {
    const t = payApp();
    const res = await t.call("/v1/events", { body: { v: 1, day, counts: { ...counts, corrected_to: { C05: 2, C99: 1 }, limited_by: { budget: 3, install: 1 } } } });
    expect(res.status).toBe(200);
    for (const k of EVENT_KEYS) expect(t.store.events.get(`${day}|${k}`)).toBe(1);
    expect(t.store.events.get(`${day}|corrected_to:C05`)).toBe(2);
    expect(t.store.events.get(`${day}|limited_by:budget`)).toBe(3);
    for (const key of ["portal_opened", "usar_clicks", "pending_51plus", "season_runs_4plus", "would_pay_yes", "returned_60d_no"]) expect([...EVENT_KEYS] as string[]).toContain(key);

    await t.call("/v1/events", { body: { v: 1, day, counts: { unlocked: 2 }, corrected_to: { C05: 1 } } });
    expect(t.store.events.get(`${day}|unlocked`)).toBe(3);
    expect(t.store.events.get(`${day}|corrected_to:C05`)).toBe(3);
  });

  test("the stored totals hold only counts: names from the fixed lists and whole numbers", async () => {
    const t = payApp();
    await t.call("/v1/events", { body: { v: 1, day, counts: { ...counts, corrected_to: { C05: 2 }, limited_by: { budget: 1 } } } });
    for (const [key, n] of t.store.events) {
      const [d, metric] = key.split("|");
      expect(d).toBe(day);
      expect(metric.replace(/:.*/, "")).toMatch(/^[a-z0-9_]+$/);
      expect([...EVENT_KEYS, "corrected_to", "limited_by"]).toContain(metric.replace(/:.*/, ""));
      expect(Number.isInteger(n)).toBe(true);
    }
    expect(dumpOf(t.store)).not.toMatch(/@|p1\.|[0-9]{9}/);
    expect(t.store.installs.size).toBe(0);
  });

  test("unknown keys, bad map keys and oversize reports are rejected whole", async () => {
    const t = payApp();
    const tooMany = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`reason_${String.fromCharCode(97 + i)}`, 1]));
    for (const bad of [
      { v: 1, day, counts: { corrected_to: { C77: 1 } } },
      { v: 1, day, counts: { corrected_to: { "12345678": 1 } } },
      { v: 1, day, counts: { corrected_to: { C05: 1.5 } } },
      { v: 1, day, counts: { corrected_to: { C05: -1 } } },
      { v: 1, day, counts: { corrected_to: 5 } },
      { v: 1, day, counts: { limited_by: { "Not Allowed": 1 } } },
      { v: 1, day, counts: { limited_by: { ["x".repeat(33)]: 1 } } },
      { v: 1, day, counts: { limited_by: tooMany } },
      { v: 1, day, counts: { limited_by: { budget: 1_001 } } },
      { v: 1, day, counts: {}, corrected_to: { C05: 1 }, other_map: { a: 1 } },
      { v: 1, day, counts: { email: 1 } },
      { v: 1, day, counts: { limited_by: { budget: 1 }, ...Object.fromEntries(EVENT_KEYS.slice(0, 12).map((k) => [k, 1_000])) } },
    ]) {
      const res = await t.call("/v1/events", { body: bad });
      expect([JSON.stringify(bad).slice(0, 60), res.status]).toEqual([JSON.stringify(bad).slice(0, 60), 400]);
    }
    expect(t.store.events.size).toBe(0);
    expect(EVENT_CALL_MAX).toBe(10_000);
  });

  test("a heavy real day fits in one request and a report past the per-call total is refused", async () => {
    const t = payApp();
    const heavy = { runs_started: 30, rows_shown: 900, rows_filled: 800, rows_review: 90, usar_clicks: 40, proxy_limited: 12, season_runs_4plus: 1 };
    expect((await t.call("/v1/events", { body: { v: 1, day, counts: { ...heavy, corrected_to: { C05: 20, C11: 15 }, limited_by: { budget: 12 } } } })).status).toBe(200);
    const everything = { ...Object.fromEntries(EVENT_KEYS.map((k) => [k, 999])), corrected_to: Object.fromEntries(["C01", "C02", "C03", "C04", "C05", "C06", "C07", "C08", "C09", "C10", "C11", "C12", "C13", "C14", "C15", "C99"].map((c) => [c, 999])) };
    expect(JSON.stringify({ v: 1, day, counts: everything }).length).toBeLessThan(4096);
    expect((await t.call("/v1/events", { body: { v: 1, day, counts: everything } })).status).toBe(400);
  });
});

describe("pay: daily sales email", () => {
  const nextDay = "2026-10-28T00:10:00Z";

  test("yesterday's sales go to the owner once, with the Stripe details fetched at send time", async () => {
    const t = payApp();
    await t.buy(CODE_A, { method: "mb_way", email: "ana@example.com" });
    await t.buy(CODE_B, { method: "card", email: "rui@example.com" });
    await t.webhook(t.event("charge.refunded", { id: "ch_1", refunded: true, payment_intent: t.state.sessions.get("cs_test_2").payment_intent }));

    expect(await t.app.pay.dailyReport()).toBe(0);
    t.clock.ms = Date.parse(nextDay);
    expect(await t.app.pay.dailyReport()).toBe(1);
    expect(await t.app.pay.dailyReport()).toBe(0);

    expect(t.state.mails).toHaveLength(1);
    const mail = t.state.mails[0];
    expect(mail.to).toBe("owner@example.com");
    expect(mail.key).toBe("sales-2026-10-27");
    expect(mail.subject).toContain("2026-10-27");
    expect(mail.text).toContain("Vendas: 2 | Total: 7,98 EUR | Reembolsos: 1");
    expect(mail.text).toContain("3,99 EUR | mb_way | cs_test_1 | ana@example.com | Ana Silva | PT");
    expect(mail.text).not.toContain("cs_test_2");
    expect(dumpOf(t.store)).not.toContain("ana@example.com");
  });

  test("a failed send is retried on the next tick and still goes out once", async () => {
    const t = payApp();
    await t.buy(CODE_A);
    t.clock.ms = Date.parse(nextDay);
    t.state.mailDown = true;
    expect(await t.app.pay.dailyReport()).toBe(0);
    t.state.mailDown = false;
    t.clock.ms += 600_000;
    expect(await t.app.pay.dailyReport()).toBe(1);
    expect(await t.app.pay.dailyReport()).toBe(0);
    expect(t.state.mails).toHaveLength(1);
  });

  test("a server that was down for a day still reports it, and quiet days send nothing", async () => {
    const t = payApp();
    await t.buy(CODE_A);
    t.clock.ms = Date.parse("2026-10-29T08:00:00Z");
    expect(await t.app.pay.dailyReport()).toBe(1);
    expect(t.state.mails[0].subject).toContain("2026-10-27");
    expect(await t.app.pay.dailyReport()).toBe(0);
  });

  test("nothing is sent while payments are off", async () => {
    const t = payApp({ FLAG_PAY: "false" });
    t.clock.ms = Date.parse(nextDay);
    expect(await t.app.pay.dailyReport()).toBe(0);
    expect(t.state.mails).toHaveLength(0);
  });
});

describe("pay: silence", () => {
  test("payment routes print nothing", async () => {
    const spies = [spyOn(console, "log"), spyOn(console, "info"), spyOn(console, "warn"), spyOn(console, "error"), spyOn(process.stdout, "write"), spyOn(process.stderr, "write")];
    try {
      const t = payApp();
      const a = await t.buy(CODE_A);
      await t.unlock(CODE_A);
      await t.unlock(CODE_B);
      await t.recover("ana@example.com");
      await t.app.pay.idle();
      await t.webhook(t.event("charge.refunded", { id: "ch_1", refunded: true, payment_intent: a.payment_intent }), { secret: "wrong" });
      t.state.stripeDown = true;
      await t.checkout(CODE_B);
      await t.webhook(t.event("charge.refunded", { id: "ch_1", refunded: true, payment_intent: a.payment_intent }));
      t.clock.ms = Date.parse("2026-10-28T00:10:00Z");
      await t.app.pay.dailyReport();
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

test("PAY_OFF_FLAGS match the defaults of the config", () => {
  const c = loadConfig({ ALLOWED_EXTENSION_ID: EXT_ID, PASS_SECRET: TEST_PASS_SECRET });
  expect(PAY_OFF_FLAGS).toEqual({ pay: c.pay, price: c.passPriceEur, freeAuto: c.freeAutoPerSeason, season: c.season });
});
