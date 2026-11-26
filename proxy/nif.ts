import type { Config } from "./config.ts";
import type { Limited } from "./guard.ts";
import type { Lane, Merchant, NifLimits, Storage } from "./storage.ts";

export function validNif(nif: string): boolean {
  if (!/^[1-9]\d{8}$/.test(nif)) return false;
  const sum = [...nif.slice(0, 8)].reduce((a, d, i) => a + Number(d) * (9 - i), 0);
  const check = 11 - (sum % 11);
  return Number(nif[8]) === (check >= 10 ? 0 : check);
}

export type Resolved = { merchant: Merchant } | { retryAfter: number } | { refused: Limited };

const MAX_ATTEMPTS = 3;
const RETRY_MS = 300_000;
const CREDITS_LOG_MS = 3_600_000;
const PUMP_LIMIT = 20;
const EMPTY: Merchant = { name: "", caes: [], activity: "" };

// `message` is one of a few fixed reasons, safe to log.
class LookupError extends Error {}

type Outcome = { merchant: Merchant } | { skipped: "limit" | "failed" | "not due" };

export class NifService {
  private pumping = false;
  private flights = new Map<string, Promise<Outcome>>();
  private active = 0;
  private failures = 0;
  private openUntil = 0;
  // open: no calls until openUntil, then one probe call (probe) decides whether to close it again.
  private breaker: "closed" | "open" | "probe" = "closed";
  private creditsLoggedAt = -Infinity;
  readonly limits: NifLimits;

  constructor(
    private storage: Storage,
    private cfg: Config,
    private fetcher: typeof fetch,
    private now: () => number,
  ) {
    this.limits = cfg.nifptPaid
      ? { gapSeconds: 0, perHour: cfg.nifptPaidPerHour, perDay: cfg.nifptPaidPerDay, knownShare: cfg.nifKnownShare }
      : { gapSeconds: cfg.nifptGapSeconds, perHour: cfg.nifptPerHour, perDay: cfg.nifptPerDay, knownShare: cfg.nifKnownShare };
  }

  // A null lane only looks the merchant up. `gate` runs once, just before a NIF that is not yet queued would be added.
  async resolve(nif: string, lane: Lane | null, gate?: () => Limited | null): Promise<Resolved> {
    if (!validNif(nif)) return { merchant: EMPTY };
    const known = await this.storage.getMerchant(nif);
    if (known) return { merchant: known };
    if (!lane) return { refused: "pass" };

    if ((await this.storage.queuePosition(nif)) === null) {
      const refused = gate?.();
      if (refused) return { refused };
    }
    const at = new Date(this.now());
    if (!(await this.storage.enqueueNif(nif, at, lane, lane === "known" ? this.cfg.nifQueueKnown : this.cfg.nifQueueNew))) return { refused: "queue" };
    if (this.cfg.nifptPaid) await this.lookupInline(nif, lane);
    else await this.pump();

    const after = await this.storage.getMerchant(nif);
    if (after) return { merchant: after };
    return { retryAfter: await this.retryAfter(nif, lane) };
  }

  // Waits up to the inline budget. The nif.pt call is never aborted: past the budget it finishes in the background and saves the merchant.
  private async lookupInline(nif: string, lane: Lane) {
    if (!this.cfg.nifptKey) return;
    const due = await this.storage.nifDue(nif, new Date(this.now()));
    // Started before the pump kick, so a backlog cannot take every call slot first.
    const flight = due ? (this.flights.get(nif) ?? this.start(nif, lane))?.catch(() => null) : null;
    void this.pump().catch(() => {});
    if (!flight) return;
    let timer: ReturnType<typeof setTimeout>;
    const budget = new Promise<null>((done) => (timer = setTimeout(() => done(null), this.cfg.nifptInlineMs)));
    await Promise.race([flight, budget]).finally(() => clearTimeout(timer));
  }

  private async retryAfter(nif: string, lane: Lane) {
    const at = new Date(this.now());
    const [wait, position, next] = await Promise.all([
      this.storage.nifWaitSeconds(at, this.limits, lane),
      this.storage.queuePosition(nif),
      this.cfg.nifptPaid ? this.storage.nifNextAttempt(nif) : null,
    ]);
    const ahead = Math.max(0, (position ?? 1) - 1);
    const until = (ms: number) => Math.max(0, Math.ceil((ms - at.getTime()) / 1000));
    // Paid mode retries a failed row only at its next attempt, and nothing runs while the breaker is open.
    const held = this.cfg.nifptPaid ? Math.max(next ? until(next.getTime()) : 0, this.breaker === "closed" ? 0 : until(this.openUntil)) : 0;
    return Math.min(3600, Math.max(30, Math.max(wait, held) + ahead * this.limits.gapSeconds + 5));
  }

  // Free mode looks up at most one queued merchant, known lane first. Paid mode works through the due jobs of both lanes.
  async pump(): Promise<void> {
    if (this.pumping || !this.cfg.nifptKey) return;
    this.pumping = true;
    try {
      if (this.cfg.nifptPaid) return await this.pumpPaid();
      for (const lane of ["known", "new"] as const) {
        const nif = await this.storage.nextNifJob(new Date(this.now()), lane);
        if (!nif) continue;
        await (this.flights.get(nif) ?? this.start(nif, lane));
        return;
      }
    } finally {
      this.pumping = false;
    }
  }

  // Keeps starting due jobs as slots free up, one slot short of the maximum so an inline lookup can always start.
  private async pumpPaid() {
    const slots = Math.max(1, this.cfg.nifptConcurrency - 1);
    let budget = PUMP_LIMIT;
    let stop = false;
    for (const lane of ["known", "new"] as const) {
      const running = new Set<Promise<void>>();
      for (const nif of await this.storage.dueNifJobs(new Date(this.now()), lane, PUMP_LIMIT)) {
        if (budget <= 0) break;
        if (this.flights.has(nif)) continue;
        let flight: Promise<Outcome> | null = null;
        while (!stop && !(flight = this.start(nif, lane, slots))) {
          if (!running.size) stop = true;
          else await Promise.race(running);
        }
        if (stop || !flight) break;
        budget--;
        const done: Promise<void> = flight
          .then((o) => void ("skipped" in o && o.skipped === "limit" && (stop = true)), () => {})
          .finally(() => running.delete(done));
        running.add(done);
      }
      await Promise.all(running);
      if (stop || budget <= 0) return;
    }
  }

  // Null when the breaker is open or no call slot below `maxActive` is free.
  private start(nif: string, lane: Lane, maxActive = this.cfg.nifptConcurrency): Promise<Outcome> | null {
    const paid = this.cfg.nifptPaid;
    if (paid && (this.breaker === "probe" || (this.breaker === "open" && this.now() < this.openUntil))) return null;
    if (this.active >= maxActive) return null;
    const probe = paid && this.breaker === "open";
    if (probe) this.breaker = "probe";
    this.active++;
    const flight = this.lookupOnce(nif, lane).finally(() => {
      this.active--;
      this.flights.delete(nif);
      if (probe && this.breaker === "probe") this.breaker = "open";
    });
    this.flights.set(nif, flight);
    return flight;
  }

  private async lookupOnce(nif: string, lane: Lane): Promise<Outcome> {
    const known = await this.storage.getMerchant(nif);
    if (known) {
      const at = new Date(this.now());
      await this.storage.failNifJob(nif, at, at, 1);
      return { merchant: known };
    }
    // The pump lists its jobs before waiting for a slot; a failure in between pushes the row's next attempt out.
    if (!(await this.storage.nifDue(nif, new Date(this.now())))) return { skipped: "not due" };
    if (!(await this.storage.reserveNifSlot(new Date(this.now()), this.limits, lane))) return { skipped: "limit" };
    try {
      const merchant = await this.lookup(nif);
      this.noteLookup(true);
      await this.storage.saveMerchant(nif, merchant, new Date(this.now()));
      return { merchant };
    } catch (e) {
      console.log("nif.pt lookup failed:", e instanceof LookupError ? e.message : "storage error");
      if (e instanceof LookupError) this.noteLookup(false);
      await this.storage.failNifJob(nif, new Date(this.now()), new Date(this.now() + RETRY_MS), MAX_ATTEMPTS);
      return { skipped: "failed" };
    }
  }

  // Only nif.pt answers count here, not storage errors.
  private noteLookup(ok: boolean) {
    if (!this.cfg.nifptPaid) return;
    if (ok) {
      this.failures = 0;
      this.breaker = "closed";
      return;
    }
    this.failures++;
    if (this.breaker === "open" || (this.breaker === "closed" && this.failures < this.cfg.nifptBreakerFailures)) return;
    this.breaker = "open";
    this.openUntil = this.now() + this.cfg.nifptBreakerMinutes * 60_000;
    console.log(`nif.pt paused for ${this.cfg.nifptBreakerMinutes} minutes after ${this.failures} failures in a row`);
  }

  private async lookup(nif: string): Promise<Merchant> {
    const url = `${this.cfg.nifptBaseUrl}/?json=1&q=${nif}&key=${encodeURIComponent(this.cfg.nifptKey!)}`;
    let res: Response;
    try {
      res = await this.fetcher(url, { signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      throw new LookupError(["TimeoutError", "AbortError"].includes((e as Error)?.name) ? "timeout" : "network");
    }
    if (!res.ok) throw new LookupError(`http ${res.status}`);
    const data: any = await res.json().catch(() => {
      throw new LookupError("bad reply");
    });
    if (data?.credits) this.logCredits(data.credits);
    if (data?.result !== "success") throw new LookupError("refused");
    const records = data.records && typeof data.records === "object" && !Array.isArray(data.records) ? data.records : null;
    const rec = records?.[nif];
    // Without a key nif.pt still answers "success", with a placeholder record named "Key necessary".
    if (/key necessary/i.test(`${data.message ?? ""} ${rec?.title ?? ""}`)) throw new LookupError("needs key");
    if (!records) throw new LookupError("bad reply");
    if (!rec) return EMPTY;
    const cae = rec.cae;
    return {
      name: String(rec.title ?? ""),
      caes: (Array.isArray(cae) ? cae : cae ? [cae] : []).map(String).filter((c) => /^\d{4,6}$/.test(c)),
      activity: String(rec.activity ?? "").slice(0, 500),
    };
  }

  private logCredits(credits: unknown) {
    if (this.now() - this.creditsLoggedAt < CREDITS_LOG_MS) return;
    this.creditsLoggedAt = this.now();
    console.log("nif.pt credits", JSON.stringify(credits));
  }
}
