import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Config } from "./config.ts";
import { recoveryMail, salesMail, sendMail, type SaleLine } from "./mail.ts";
import { dayOf, secondsToMidnight, type Storage } from "./storage.ts";

export type PayResult = { status: number; body: Record<string, unknown>; headers?: Record<string, string> };

export const MAX_ACTIVATIONS = 3;
export const WEBHOOK_MAX_BYTES = 64 * 1024;
const STRIPE = "https://api.stripe.com/v1";
const WEBHOOK_TOLERANCE_S = 300;
const TOKEN_CACHE_MS = 60_000;
const MAX_TRACKED = 50_000;
const REPORT_DAYS_BACK = 3;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const CODE = /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{16}$/;

const reply = (status: number, body: Record<string, unknown>, headers?: Record<string, string>): PayResult => ({ status, body, headers });
const bad = (message: string) => reply(400, { error: "bad_request", message });
const upstream = () => reply(503, { error: "upstream", message: "upstream failed" });

const hmac = (key: string, data: string) => createHmac("sha256", key).update(data).digest();
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);
const isPlain = (o: unknown): o is Record<string, unknown> => o !== null && typeof o === "object" && !Array.isArray(o);

// Uppercase, no dashes or spaces, I and L read as 1, O as 0. Null when the result is not a 16-character code.
export function normaliseCode(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 64) return null;
  const code = raw.toUpperCase().replace(/[-\s]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
  return CODE.test(code) ? code : null;
}

export const hashCode = (code: string) => createHash("sha256").update(code).digest("hex");

export const signToken = (secret: string, season: string, hash: string, iatSeconds: number) => {
  const payload = Buffer.from(JSON.stringify({ s: season, h: hash.slice(0, 16), iat: iatSeconds })).toString("base64url");
  return `p1.${payload}.${hmac(secret, `p1.${payload}`).toString("base64url")}`;
};

export function readToken(secret: string, token: string): { s: string; h: string } | null {
  const [prefix, payload, mac, extra] = token.split(".");
  if (prefix !== "p1" || !payload || !mac || extra !== undefined) return null;
  const given = Buffer.from(mac, "base64url");
  if (given.toString("base64url") !== mac || !same(given, hmac(secret, `p1.${payload}`))) return null;
  try {
    const body = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (isPlain(body) && typeof body.s === "string" && typeof body.h === "string" && /^[0-9a-f]{16}$/.test(body.h)) return { s: body.s, h: body.h };
  } catch {}
  return null;
}

export const stripeSignature = (secret: string, body: string, t: number) => `t=${t},v1=${hmac(secret, `${t}.${body}`).toString("hex")}`;

export function signatureOk(secret: string, body: string, header: string | null, nowMs: number): boolean {
  if (!header) return false;
  let t = NaN;
  const given: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=");
    if (k === "t") t = Number(v);
    else if (k === "v1" && v) given.push(v);
  }
  if (!Number.isInteger(t) || Math.abs(nowMs / 1000 - t) > WEBHOOK_TOLERANCE_S) return false;
  const expected = hmac(secret, `${t}.${body}`);
  return given.some((hex) => /^[0-9a-f]{64}$/i.test(hex) && same(Buffer.from(hex, "hex"), expected));
}

// Counts per key for the current UTC day. The keys are bucket codes, so they never hold an address.
class DayCounter {
  private day = "";
  private counts = new Map<string, number>();

  constructor(private now: () => number) {}

  private roll() {
    const day = dayOf(this.now());
    if (day !== this.day) {
      this.day = day;
      this.counts.clear();
    }
  }

  count(key: string) {
    this.roll();
    return this.counts.get(key) ?? 0;
  }

  add(key: string) {
    this.roll();
    if (!this.counts.has(key) && this.counts.size >= MAX_TRACKED) this.counts.delete(this.counts.keys().next().value!);
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }

  take(key: string, limit: number) {
    if (this.count(key) >= limit) return false;
    this.add(key);
    return true;
  }
}

export class Pay {
  private checkouts: DayCounter;
  private recovers: DayCounter;
  private misses: DayCounter;
  private tokens = new Map<string, { status: string | null; at: number }>();
  private tasks = new Set<Promise<void>>();

  constructor(
    private storage: Storage,
    private config: Config,
    private fetcher: typeof fetch,
    private now: () => number,
  ) {
    this.checkouts = new DayCounter(now);
    this.recovers = new DayCounter(now);
    this.misses = new DayCounter(now);
  }

  private async stripe(path: string, params?: URLSearchParams, post = false): Promise<any> {
    const query = params && !post ? `?${params}` : "";
    const res = await this.fetcher(`${STRIPE}${path}${query}`, {
      method: post ? "POST" : "GET",
      headers: { Authorization: `Bearer ${this.config.stripeSecretKey}`, ...(post ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
      body: post ? params : undefined,
    });
    if (!res.ok) throw new Error(`stripe ${res.status}`);
    return res.json();
  }

  private limited(bucketDay: DayCounter, key: string, limit: number): PayResult | null {
    if (bucketDay.take(key, limit)) return null;
    return reply(429, { error: "rate_limited", message: "too many requests from this network today" }, { "Retry-After": String(secondsToMidnight(this.now())) });
  }

  async checkout(body: unknown, bucket: string): Promise<PayResult> {
    if (!isPlain(body)) return bad("body must be an object");
    const extra = Object.keys(body).filter((k) => !["code", "lang"].includes(k));
    if (extra.length) return bad(`unknown field: ${extra[0]}`);
    const code = normaliseCode(body.code);
    if (!code) return bad("code must be 16 letters and digits");
    const lang = body.lang ?? "pt";
    if (lang !== "pt" && lang !== "en") return bad("lang must be pt or en");

    const hash = hashCode(code);
    const known = await this.storage.getUnlock(hash);
    if (known?.status === "paid") return reply(409, { error: "already_paid", message: "this code is already paid" });
    if (known?.status === "revoked") return reply(410, { error: "revoked", message: "this code was revoked" });
    const wait = this.limited(this.checkouts, bucket, this.config.checkoutPerBucket);
    if (wait) return wait;

    const { season, siteUrl } = this.config;
    const label = lang === "pt" ? `IRS ${season} (faturas de ${Number(season) - 1})` : `IRS ${season} (${Number(season) - 1} invoices)`;
    const terms = lang === "pt" ? `${siteUrl}/termos.html` : `${siteUrl}/en/terms.html`;
    const consent =
      lang === "pt"
        ? `Ao pagar, pede o acesso imediato ao conteúdo digital e perde o direito de livre resolução de 14 dias. Veja os [termos](${terms}).`
        : `By paying, you ask for immediate access to the digital content and lose your 14-day right of withdrawal. See the [terms](${terms}).`;
    const params = new URLSearchParams({
      mode: "payment",
      locale: lang,
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "eur",
      "line_items[0][price_data][unit_amount]": String(Math.round(this.config.passPriceEur * 100)),
      "line_items[0][price_data][product_data][name]": `e-Fatura Rescue: ${label}`,
      "payment_method_types[0]": "card",
      "payment_method_types[1]": "mb_way",
      "consent_collection[terms_of_service]": "required",
      "custom_text[terms_of_service_acceptance][message]": consent,
      "metadata[code]": code,
      "metadata[season]": season,
      success_url: `${siteUrl}/obrigado.html?lang=${lang}`,
      cancel_url: lang === "pt" ? `${siteUrl}/` : `${siteUrl}/en/`,
    });
    let session: any;
    try {
      session = await this.stripe("/checkout/sessions", params, true);
    } catch {
      return upstream();
    }
    if (typeof session?.url !== "string" || typeof session?.id !== "string") return upstream();
    const started = await this.storage.startUnlock(hash, season, session.id, new Date(this.now()));
    if (started === "paid") return reply(409, { error: "already_paid", message: "this code is already paid" });
    if (started === "revoked") return reply(410, { error: "revoked", message: "this code was revoked" });
    return reply(200, { url: session.url });
  }

  async webhook(raw: string, signature: string | null): Promise<PayResult> {
    if (!signatureOk(this.config.stripeWebhookSecret, raw, signature, this.now())) return reply(400, { error: "bad_signature", message: "signature does not match" });
    let event: any;
    try {
      event = JSON.parse(raw);
    } catch {
      return bad("body must be JSON");
    }
    try {
      await this.handleEvent(event);
    } catch {
      return upstream();
    }
    return reply(200, { received: true });
  }

  private async handleEvent(event: any) {
    const object = event?.data?.object;
    if (!isPlain(object)) return;
    switch (event.type) {
      case "checkout.session.completed":
        return this.sessionSettled(object);
      case "charge.refunded":
        if (object.refunded === true) await this.revokeByIntent(object.payment_intent, "refunds");
        return;
      case "charge.dispute.created":
        return this.revokeByIntent(object.payment_intent, "chargebacks");
    }
  }

  // The code hash of a Checkout Session this server made for the current season, else null.
  private ours(session: Record<string, unknown>): { hash: string; code: string } | null {
    const meta = isPlain(session.metadata) ? session.metadata : {};
    const code = normaliseCode(meta.code);
    return code && meta.season === this.config.season ? { hash: hashCode(code), code } : null;
  }

  private async sessionSettled(session: Record<string, unknown>) {
    const ours = this.ours(session);
    const id = typeof session.id === "string" ? session.id : "";
    if (!ours || !id) return;
    if (session.payment_status !== "paid") return;
    const amount = Number.isInteger(session.amount_total) ? (session.amount_total as number) : Math.round(this.config.passPriceEur * 100);
    await this.storage.markPaid(ours.hash, this.config.season, id, new Date(this.now()), amount);
  }

  private async revokeByIntent(intent: unknown, kind: "refunds" | "chargebacks") {
    if (typeof intent !== "string" || !intent) return;
    const found = await this.stripe("/checkout/sessions", new URLSearchParams({ payment_intent: intent, limit: "10" }));
    for (const session of Array.isArray(found?.data) ? found.data : []) {
      const meta = isPlain(session?.metadata) ? session.metadata : {};
      const code = normaliseCode(meta.code);
      if (code) await this.storage.revokeUnlock(hashCode(code), kind, new Date(this.now()));
    }
  }

  async unlock(rawCode: string | null, bucket: string): Promise<PayResult> {
    if (this.misses.count(bucket) >= this.config.unlockMissesPerBucket) {
      return reply(429, { error: "rate_limited", message: "too many unknown codes from this network today" }, { "Retry-After": String(secondsToMidnight(this.now())) });
    }
    const code = normaliseCode(rawCode);
    const hash = code ? hashCode(code) : null;
    const row = hash ? await this.storage.getUnlock(hash) : null;
    if (!hash || !row || row.season !== this.config.season || row.status === "failed") {
      this.misses.add(bucket);
      return reply(404, { error: "unknown", message: "no such code" });
    }
    if (row.status === "revoked") return reply(410, { error: "revoked", message: "this code was revoked" });
    if (row.status === "pending") return this.checkoutState(hash, row.sessionId);
    if ((await this.storage.activateUnlock(hash, MAX_ACTIVATIONS)) === null) return reply(409, { error: "activation_limit", message: "this code was used on 3 browsers already" });
    return reply(200, { status: "paid", token: signToken(this.config.passTokenSecret, this.config.season, hash, Math.floor(this.now() / 1000)) });
  }

  // A pending row is an abandoned checkout ("open"), a lapsed one (unknown again) or a paid one whose webhook has not arrived yet ("pending").
  private async checkoutState(hash: string, sessionId: string): Promise<PayResult> {
    let session: any;
    try {
      session = await this.stripe(`/checkout/sessions/${encodeURIComponent(sessionId)}`);
    } catch {
      return upstream();
    }
    if (session?.status === "open") return reply(200, { status: "open" });
    if (session?.status === "expired") {
      await this.storage.markFailed(hash);
      return reply(404, { error: "unknown", message: "no such code" });
    }
    return reply(200, { status: "pending" });
  }

  // True when the token is signed by us, is for this season and its code is paid and not revoked. The status is cached for a minute.
  async isPaidToken(token: string): Promise<boolean> {
    const read = readToken(this.config.passTokenSecret, token);
    if (!read || read.s !== this.config.season) return false;
    const cached = this.tokens.get(read.h);
    if (cached && this.now() - cached.at < TOKEN_CACHE_MS) return cached.status === "paid";
    let status: string | null;
    try {
      status = await this.storage.unlockStatusByPrefix(read.h, read.s);
    } catch {
      return false;
    }
    if (this.tokens.size >= MAX_TRACKED) this.tokens.clear();
    this.tokens.set(read.h, { status, at: this.now() });
    return status === "paid";
  }

  // Answers at once and always the same; the Stripe lookup and the email happen after the reply, so a known and an unknown address cannot be told apart by timing.
  recover(body: unknown, bucket: string): PayResult {
    if (!isPlain(body)) return bad("body must be an object");
    const extra = Object.keys(body).filter((k) => !["email", "lang"].includes(k));
    if (extra.length) return bad(`unknown field: ${extra[0]}`);
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const lang = body.lang ?? "pt";
    if (email.length > 254 || !EMAIL.test(email)) return bad("email is not valid");
    if (lang !== "pt" && lang !== "en") return bad("lang must be pt or en");
    const wait = this.limited(this.recovers, bucket, this.config.recoverPerBucket);
    if (wait) return wait;

    const task: Promise<void> = this.sendRecovery(email, lang).catch(() => {}).finally(() => void this.tasks.delete(task));
    this.tasks.add(task);
    return reply(200, { ok: true });
  }

  private async sendRecovery(email: string, lang: "pt" | "en") {
    const codes = new Set<string>();
    for (const variant of new Set([email, email.toLowerCase()])) {
      const found = await this.stripe("/checkout/sessions", new URLSearchParams({ "customer_details[email]": variant, limit: "20" }));
      for (const session of Array.isArray(found?.data) ? found.data : []) {
        const ours = isPlain(session) ? this.ours(session) : null;
        if (!ours || session.payment_status !== "paid") continue;
        if ((await this.storage.getUnlock(ours.hash))?.status === "revoked") continue;
        codes.add(ours.code);
      }
    }
    if (!codes.size) return;
    const mail = recoveryMail(lang, [...codes], this.config.season);
    if (await sendMail(this.config, this.fetcher, { to: email, ...mail })) await this.storage.addPayStats(dayOf(this.now()), { recovery_succeeded: 1 });
  }

  // Resolves when every recovery started so far has finished. For tests and shutdown.
  async idle() {
    await Promise.all([...this.tasks]);
  }

  private async saleLine(sessionId: string): Promise<SaleLine> {
    try {
      const s = await this.stripe(`/checkout/sessions/${encodeURIComponent(sessionId)}`, new URLSearchParams({ "expand[0]": "payment_intent.payment_method" }));
      return {
        sessionId,
        amountCents: Number.isInteger(s.amount_total) ? s.amount_total : null,
        method: s.payment_intent?.payment_method?.type ?? "?",
        email: s.customer_details?.email ?? "",
        name: s.customer_details?.name ?? "",
        country: s.customer_details?.address?.country ?? "",
      };
    } catch {
      return { sessionId, amountCents: null, method: "?", email: "", name: "", country: "" };
    }
  }

  // Emails the owner each earlier UTC day's sales once, looking back a few days in case the server was down. Days with nothing to report send nothing.
  async dailyReport(): Promise<number> {
    if (!this.config.pay) return 0;
    let sent = 0;
    for (let back = REPORT_DAYS_BACK; back >= 1; back--) {
      const day = dayOf(this.now() - back * 86_400_000);
      if (!(await this.storage.claimSalesMail(day))) continue;
      try {
        const stats = await this.storage.getPayStats(day);
        const sessions = await this.storage.paidSessions(day);
        if (!sessions.length && !stats.paid && !stats.refunds && !stats.chargebacks && !stats.recovery_succeeded) continue;
        const lines = await Promise.all(sessions.map((id) => this.saleLine(id)));
        const mail = salesMail(day, stats, lines);
        if (!(await sendMail(this.config, this.fetcher, { to: this.config.ownerEmail, ...mail, idempotencyKey: `sales-${day}` }))) throw new Error("mail failed");
        sent++;
      } catch {
        await this.storage.releaseSalesMail(day).catch(() => {});
      }
    }
    return sent;
  }
}
