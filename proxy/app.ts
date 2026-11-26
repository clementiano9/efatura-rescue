import { createHash, createHmac } from "node:crypto";
import { ALL_CODES, checkPayload, guardAnswer, jevRequest, readAnswer } from "../extension/lib/logic.js";
import type { Config } from "./config.ts";
import { Guard, type Limited, type Tier } from "./guard.ts";
import { askJev } from "./jev.ts";
import { NifService } from "./nif.ts";
import { Pay, WEBHOOK_MAX_BYTES, type PayResult } from "./pay.ts";
import { dayOf, secondsToMidnight, type Flags, type JevAnswers, type Merchant, type Storage } from "./storage.ts";

export const EVENT_KEYS = [
  "runs_started",
  "rows_shown",
  "rows_filled",
  "rows_answered",
  "rows_corrected",
  "second_pass",
  "submit_clicks",
  "installs",
  "uninstalls",
  "portal_opened",
  "runs_completed",
  "free_limit_reached",
  "paywall_shown",
  "checkout_clicked",
  "unlocked",
  "recovery_requested",
  "rows_review",
  "usar_clicks",
  "pagecheck_failures",
  "proxy_errors",
  "proxy_limited",
  "pending_le20",
  "pending_21_50",
  "pending_51plus",
  "would_pay_yes",
  "would_pay_no",
  "returned_60d_yes",
  "returned_60d_no",
  "season_runs_1",
  "season_runs_2_3",
  "season_runs_4plus",
] as const;
export const EVENT_MAPS = ["corrected_to", "limited_by"] as const;
export const EVENT_MAX = 1_000;
export const EVENT_CALL_MAX = 10_000;
const LIMIT_KEY = /^[a-z_]{1,32}$/;
const LIMIT_KEYS_MAX = 10;

const ENDPOINTS = ["/v1/flags", "/v1/decide", "/v1/events", "/v1/challenge", "/v1/register", "/v1/checkout", "/v1/stripe/webhook", "/v1/unlock", "/v1/recover"];
const PAY_ROUTES = ["POST /v1/checkout", "GET /v1/unlock", "POST /v1/recover"];
const ANON_METERED = ["/v1/events"];
const PLACEHOLDER_CODE = "C99";
const DECIDE_MAX_BYTES = 1024;
const EVENTS_MAX_BYTES = 4096;
const PAY_MAX_BYTES = 1024;
const PAID_TOKEN_MAX = 512;
const REGISTER_MAX_BYTES = 512;
const FLAGS_TTL_MS = 10_000;
const JEV_CACHE_MS = 30 * 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNREADABLE: Flags = { decide: true, autofill: false, message: null };

type Lane = Tier | "paid";

export type Deps = {
  storage: Storage;
  config: Config;
  fetch?: typeof fetch;
  now?: () => number;
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

class BudgetSpent extends Error {}

const isPlain = (o: unknown): o is Record<string, unknown> => o !== null && typeof o === "object" && !Array.isArray(o);
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

export function createApp(deps: Deps) {
  const { storage, config } = deps;
  const fetcher = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const nif = new NifService(storage, config, fetcher, now);
  const pay = new Pay(storage, config, fetcher, now);
  const guard = new Guard(config, now);
  const knownCap = round6(config.dailySpendEur * config.knownPoolShare);
  const openCap = round6(config.dailySpendEur - knownCap);
  const inFlight = new Map<string, Promise<JevAnswers>>();
  let flagsCache: { at: number; flags: Flags } | null = null;

  async function currentFlags() {
    if (!flagsCache || now() - flagsCache.at > FLAGS_TTL_MS) {
      try {
        flagsCache = { at: now(), flags: await storage.getFlags() };
      } catch {
        if (!flagsCache) flagsCache = { at: now(), flags: UNREADABLE };
      }
    }
    const flags = flagsCache!.flags;
    const open = config.disabled ? { ...flags, decide: false, autofill: false } : flags;
    return { ...open, pay: config.pay, price: config.passPriceEur, freeAuto: config.freeAutoPerSeason, season: config.season };
  }

  const untilMidnight = () => String(secondsToMidnight(now()));

  function respond(status: number, body: object, origin: string | null, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { "Content-Type": "application/json", "Cache-Control": "no-store", Vary: "Origin", ...extra };
    if (origin && config.allowedOrigins.includes(origin)) {
      headers["Access-Control-Allow-Origin"] = origin;
      headers["Access-Control-Expose-Headers"] = "Retry-After";
    }
    return new Response(JSON.stringify(body), { status, headers });
  }

  async function readJson(req: Request, maxBytes: number): Promise<unknown> {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > maxBytes) throw new HttpError(400, "bad_request", "body too large");
    try {
      return JSON.parse(new TextDecoder().decode(buf));
    } catch {
      throw new HttpError(400, "bad_request", "body must be JSON");
    }
  }

  function readInstallId(req: Request): string {
    const installId = req.headers.get("x-install-id") ?? "";
    if (!UUID.test(installId)) throw new HttpError(400, "bad_request", "X-Install-Id must be a UUID");
    return installId.toLowerCase();
  }

  // A paid pass draws from the paid pool only. A new install draws from the open pool only; a known install draws from its own pool first.
  async function reserveJevSpend(day: string, tier: Lane): Promise<boolean> {
    const cost = config.jevCallCostEur;
    if (tier === "paid") return storage.reserveSpend(day, cost, config.paidPoolEur, "paid");
    if (tier === "known" && (await storage.reserveSpend(day, cost, knownCap, "known"))) return true;
    return storage.reserveSpend(day, cost, openCap, "open");
  }

  async function sharedJev(hash: string, request: object, day: string, tier: Lane): Promise<JevAnswers> {
    const key = `${hash}|${tier === "known" || tier === "paid" ? tier : "new"}`;
    const running = inFlight.get(key);
    if (running) return running;
    const job = (async () => {
      if (!(await reserveJevSpend(day, tier))) throw new BudgetSpent();
      const answers = await askJev(request, config, fetcher);
      await storage.putJev(hash, answers, new Date(now()));
      return answers;
    })();
    inFlight.set(key, job);
    try {
      return await job;
    } finally {
      inFlight.delete(key);
    }
  }

  const limitedAnswer = (limited: Limited, merchant: Merchant | null) => ({
    code: PLACEHOLDER_CODE,
    confidence: 0,
    probabilities: {},
    action: "ask",
    caes: merchant?.caes ?? [],
    caeKnown: merchant !== null,
    cached: false,
    limited,
  });

  async function decide(req: Request, flags: Flags, bucket: string) {
    if (!flags.decide) throw new HttpError(503, "disabled", "switched off");
    const installId = readInstallId(req);

    const passHeader = req.headers.get("x-install-pass");
    let tier: Tier = config.requirePass ? "anon" : "new";
    if (passHeader !== null) {
      const earned = guard.readPass(installId, passHeader);
      if (!earned) {
        const waitBad = guard.take(bucket, true);
        if (waitBad !== null) throw new HttpError(429, "rate_limited", "too many requests", { "Retry-After": String(waitBad) });
        throw new HttpError(401, "bad_pass", "install pass is not valid");
      }
      tier = earned;
    }
    const wait = guard.take(bucket, tier === "anon");
    if (wait !== null) throw new HttpError(429, "rate_limited", "too many requests", { "Retry-After": String(wait) });

    let payload: any = await readJson(req, DECIDE_MAX_BYTES);
    let token: string | null = null;
    if (isPlain(payload) && "paid" in payload) {
      const { paid: given, ...rest } = payload;
      if (typeof given !== "string" || given.length > PAID_TOKEN_MAX) throw new HttpError(400, "bad_request", "paid must be a token string");
      token = given;
      payload = rest;
    }
    const problem = checkPayload(payload);
    if (problem) throw new HttpError(400, "bad_request", problem);
    const paid = config.pay && tier !== "anon" && token !== null && (await pay.isPaidToken(token));

    const day = dayOf(now());
    let decidesToday = 0;
    if (tier !== "anon") {
      const key = createHmac("sha256", await storage.dailySalt(day)).update(installId).digest("hex");
      decidesToday = await storage.bumpInstall(day, key);
      if (decidesToday > config.installDailyCap && !paid) {
        throw new HttpError(429, "install_cap", "daily limit for this install reached", { "Retry-After": untilMidnight() });
      }
    }
    const autoAllowed = !(config.pay && tier !== "anon" && !paid && decidesToday > config.freeAutoDailyBackstop);
    const finish = <T extends object>(answer: T) => ({ ...answer, paid, ...(autoAllowed ? {} : { autoAllowed: false }) });

    const lane = tier === "anon" ? null : tier;
    const installKey = guard.installKey(installId);
    const resolved = await nif.resolve(payload.nif, lane, lane ? () => guard.takeNifEnqueue(bucket, installKey, lane) : undefined);
    if ("refused" in resolved) return finish(limitedAnswer(resolved.refused, null));
    if ("retryAfter" in resolved) {
      return finish({ code: PLACEHOLDER_CODE, confidence: 0, probabilities: {}, action: "ask", caes: [], caeKnown: false, retryAfter: resolved.retryAfter, cached: false });
    }

    const request = jevRequest(payload, resolved.merchant, ALL_CODES);
    const hash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
    let answers = await storage.getJev(hash, new Date(now() - JEV_CACHE_MS));
    const cached = answers !== null;
    if (!answers) {
      if (tier === "anon") return finish(limitedAnswer("pass", resolved.merchant));
      const refused = paid ? null : guard.takeMiss(bucket, installKey, tier);
      if (refused) return finish(limitedAnswer(refused, resolved.merchant));
      try {
        answers = await sharedJev(hash, request, day, paid ? "paid" : tier);
      } catch (e) {
        if (e instanceof BudgetSpent) {
          if (!paid) guard.refundMiss(bucket, installKey);
          return finish(limitedAnswer("budget", resolved.merchant));
        }
        throw e;
      }
    }

    const answer = guardAnswer(readAnswer(answers), payload, resolved.merchant);
    return finish({
      code: answer.code,
      confidence: answer.confidence,
      probabilities: answer.probabilities,
      action: flags.autofill ? answer.action : "ask",
      ...("guarded" in answer ? { guarded: true } : {}),
      caes: resolved.merchant.caes,
      caeKnown: true,
      cached,
    });
  }

  async function register(req: Request, bucket: string, range: string) {
    const installId = readInstallId(req);
    const body = await readJson(req, REGISTER_MAX_BYTES);
    if (!isPlain(body)) throw new HttpError(400, "bad_request", "body must be an object");
    const extra = Object.keys(body).filter((k) => !["v", "challenge", "nonce"].includes(k));
    if (extra.length) throw new HttpError(400, "bad_request", `unknown field: ${extra[0]}`);
    if (body.v !== 1) throw new HttpError(400, "bad_request", "v must be 1");
    if (typeof body.challenge !== "string" || typeof body.nonce !== "string" || !/^[0-9A-Za-z]{1,32}$/.test(body.nonce)) {
      throw new HttpError(400, "bad_request", "challenge and nonce must be strings");
    }

    const open = guard.openChallenge(body.challenge);
    if (!open) throw new HttpError(400, "bad_pow", "challenge is invalid or expired");
    if (guard.isSpent(open.id)) throw new HttpError(409, "spent", "challenge already used");
    if (open.bits < guard.bitsFor(range) - 1 || !guard.powOk(body.challenge, installId, body.nonce, open.bits)) throw new HttpError(400, "bad_pow", "proof of work does not meet the target");
    if (!guard.takeRegAttempt(bucket)) throw new HttpError(429, "rate_limited", "too many registration attempts from this network today", { "Retry-After": "3600" });
    if (!guard.takeRegistration(bucket, range)) throw new HttpError(429, "register_cap", "too many registrations from this network today", { "Retry-After": untilMidnight() });
    guard.markSpent(open.id, open.exp);
    return guard.passFor(installId);
  }

  async function events(req: Request, bucket: string) {
    if (!guard.takeEvents(bucket)) throw new HttpError(429, "rate_limited", "too many reports from this network today", { "Retry-After": "3600" });
    const body = await readJson(req, EVENTS_MAX_BYTES);
    if (!isPlain(body)) throw new HttpError(400, "bad_request", "body must be an object");
    const extra = Object.keys(body).filter((k) => !["v", "day", "counts", ...EVENT_MAPS].includes(k));
    if (extra.length) throw new HttpError(400, "bad_request", `unknown field: ${extra[0]}`);
    if (body.v !== 1) throw new HttpError(400, "bad_request", "v must be 1");

    const today = Date.parse(dayOf(now()));
    const day = typeof body.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.day) ? Date.parse(body.day) : NaN;
    if (!(day >= today - 14 * 86_400_000 && day <= today + 86_400_000) || new Date(day).toISOString().slice(0, 10) !== body.day) {
      throw new HttpError(400, "bad_request", "day must be a recent YYYY-MM-DD date");
    }

    if (!isPlain(body.counts)) throw new HttpError(400, "bad_request", "counts must be an object");
    const counts: Record<string, number> = {};
    const add = (metric: string, n: unknown) => {
      if (!Number.isInteger(n) || (n as number) < 0 || (n as number) > EVENT_MAX) throw new HttpError(400, "bad_request", `bad value for ${metric}`);
      if (n) counts[metric] = n as number;
    };
    const addMap = (name: (typeof EVENT_MAPS)[number], map: unknown) => {
      if (!isPlain(map)) throw new HttpError(400, "bad_request", `${name} must be an object`);
      const keys = Object.keys(map);
      if (name === "limited_by" && keys.length > LIMIT_KEYS_MAX) throw new HttpError(400, "bad_request", "too many limited_by keys");
      for (const key of keys) {
        const known = name === "corrected_to" ? ALL_CODES.includes(key) : LIMIT_KEY.test(key);
        if (!known) throw new HttpError(400, "bad_request", `unknown ${name} key: ${key}`);
        add(`${name}:${key}`, map[key]);
      }
    };
    for (const [k, n] of Object.entries(body.counts)) {
      if ((EVENT_MAPS as readonly string[]).includes(k)) addMap(k as (typeof EVENT_MAPS)[number], n);
      else if (!(EVENT_KEYS as readonly string[]).includes(k)) throw new HttpError(400, "bad_request", `unknown count: ${k}`);
      else add(k, n);
    }
    for (const name of EVENT_MAPS) if (name in body) addMap(name, body[name]);
    if (Object.values(counts).reduce((a, n) => a + n, 0) > EVENT_CALL_MAX) throw new HttpError(400, "bad_request", "counts add up to too much for one report");
    await storage.addEvents(body.day as string, counts);
    return { ok: true };
  }

  async function readRaw(req: Request, maxBytes: number): Promise<string> {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > maxBytes) throw new HttpError(400, "bad_request", "body too large");
    return new TextDecoder().decode(buf);
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const origin = req.headers.get("origin");
    if (url.pathname === "/health") return new Response("ok");
    if (!url.pathname.startsWith("/v1/")) return respond(404, { error: "not_found" }, null);

    const flags = await currentFlags();
    const fail = (e: HttpError) => respond(e.status, { error: e.code, message: e.message, flags }, origin, e.headers);

    try {
      // Stripe sends no Origin header; the signature is the check.
      if (url.pathname === "/v1/stripe/webhook" && req.method === "POST") {
        if (!config.pay) throw new HttpError(503, "pay_off", "payments are off");
        const done = await pay.webhook(await readRaw(req, WEBHOOK_MAX_BYTES), req.headers.get("stripe-signature"));
        return respond(done.status, done.body, null, done.headers);
      }

      // Chrome sends no Origin on an extension's GET when it holds host permission, so GETs cannot require one.
      // They stay safe without it: flags is public, a challenge creates no state, and unlock needs the secret code.
      const originlessGet = req.method === "GET" && ["/v1/flags", "/v1/challenge", "/v1/unlock"].includes(url.pathname);
      if (origin ? !config.allowedOrigins.includes(origin) : !originlessGet) throw new HttpError(403, "forbidden_origin", "origin not allowed");

      if (req.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": origin!,
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, X-Install-Id, X-Install-Pass",
            "Access-Control-Max-Age": "86400",
            Vary: "Origin",
          },
        });
      }

      if (url.pathname === "/v1/flags" && req.method === "GET") return respond(200, flags, origin);

      if (url.pathname === "/v1/challenge" && req.method === "GET") return respond(200, { v: 1, ...guard.newChallenge(guard.rangeOf(req.headers.get("fly-client-ip"))) }, origin);

      const bucket = guard.bucketOf(req.headers.get("fly-client-ip"));
      if (ANON_METERED.includes(url.pathname)) {
        const wait = guard.take(bucket, true);
        if (wait !== null) throw new HttpError(429, "rate_limited", "too many requests", { "Retry-After": String(wait) });
      }

      if (PAY_ROUTES.includes(`${req.method} ${url.pathname}`)) {
        if (!config.pay) throw new HttpError(503, "pay_off", "payments are off");
        let done: PayResult;
        if (url.pathname === "/v1/unlock") done = await pay.unlock(url.searchParams.get("code"), bucket);
        else if (url.pathname === "/v1/checkout") done = await pay.checkout(await readJson(req, PAY_MAX_BYTES), bucket);
        else done = pay.recover(await readJson(req, PAY_MAX_BYTES), bucket);
        return respond(done.status, { ...done.body, flags }, origin, done.headers);
      }
      if (url.pathname === "/v1/register" && req.method === "POST") return respond(200, { ...(await register(req, bucket, guard.rangeOf(req.headers.get("fly-client-ip")))), flags }, origin);
      if (url.pathname === "/v1/decide" && req.method === "POST") return respond(200, { ...(await decide(req, flags, bucket)), flags }, origin);
      if (url.pathname === "/v1/events" && req.method === "POST") return respond(200, { ...(await events(req, bucket)), flags }, origin);
      throw new HttpError(ENDPOINTS.includes(url.pathname) ? 405 : 404, "not_found", "no such endpoint");
    } catch (e) {
      if (e instanceof HttpError) return fail(e);
      return fail(new HttpError(503, "upstream", "upstream failed"));
    }
  }

  return Object.assign(handle, { guard, pay, nif });
}
