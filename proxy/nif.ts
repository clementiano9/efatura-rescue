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
const EMPTY: Merchant = { name: "", caes: [], activity: "" };

export class NifService {
  private pumping = false;
  readonly limits: NifLimits;

  constructor(
    private storage: Storage,
    private cfg: Config,
    private fetcher: typeof fetch,
    private now: () => number,
  ) {
    this.limits = { gapSeconds: cfg.nifptGapSeconds, perHour: cfg.nifptPerHour, perDay: cfg.nifptPerDay, knownShare: cfg.nifKnownShare };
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
    await this.pump();

    const after = await this.storage.getMerchant(nif);
    if (after) return { merchant: after };
    return { retryAfter: await this.retryAfter(nif, lane) };
  }

  private async retryAfter(nif: string, lane: Lane) {
    const at = new Date(this.now());
    const [wait, position] = await Promise.all([this.storage.nifWaitSeconds(at, this.limits, lane), this.storage.queuePosition(nif)]);
    const ahead = Math.max(0, (position ?? 1) - 1);
    return Math.min(3600, Math.max(30, wait + ahead * this.cfg.nifptGapSeconds + 5));
  }

  // Looks up at most one queued merchant, known lane first, and only when nif.pt's limits allow it.
  async pump(): Promise<void> {
    if (this.pumping || !this.cfg.nifptKey) return;
    this.pumping = true;
    try {
      const at = new Date(this.now());
      for (const lane of ["known", "new"] as const) {
        const nif = await this.storage.nextNifJob(at, lane);
        if (!nif) continue;
        if (!(await this.storage.reserveNifSlot(at, this.limits, lane))) return;
        try {
          await this.storage.saveMerchant(nif, await this.lookup(nif), new Date(this.now()));
        } catch {
          await this.storage.failNifJob(nif, at, new Date(this.now() + RETRY_MS), MAX_ATTEMPTS);
        }
        return;
      }
    } finally {
      this.pumping = false;
    }
  }

  private async lookup(nif: string): Promise<Merchant> {
    const url = `${this.cfg.nifptBaseUrl}/?json=1&q=${nif}&key=${encodeURIComponent(this.cfg.nifptKey!)}`;
    const res = await this.fetcher(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`nif.pt ${res.status}`);
    const data: any = await res.json();
    if (data?.result !== "success") throw new Error("nif.pt refused the lookup");
    const rec = data.records?.[nif];
    if (!rec) return EMPTY;
    const cae = rec.cae;
    return {
      name: String(rec.title ?? ""),
      caes: (Array.isArray(cae) ? cae : cae ? [cae] : []).map(String).filter((c) => /^\d{4,6}$/.test(c)),
      activity: String(rec.activity ?? "").slice(0, 500),
    };
  }
}
