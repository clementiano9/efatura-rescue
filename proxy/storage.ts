export type Flags = { decide: boolean; autofill: boolean; message: { pt: string; en: string } | null };
export type Merchant = { name: string; caes: string[]; activity: string };
export type Lane = "known" | "new";
export type Pool = "known" | "open" | "paid";
export type NifLimits = { gapSeconds: number; perHour: number; perDay: number; knownShare: number };
export type JevAnswers = { category: { choice: string; probabilities: Record<string, number>; confidence: number } };

export type UnlockStatus = "pending" | "paid" | "revoked" | "failed";
export type Unlock = { status: UnlockStatus; season: string; activations: number; sessionId: string };
export type PayStats = { paid: number; recovery_succeeded: number; sales_cents: number; refunds: number; chargebacks: number };

export interface Storage {
  getFlags(): Promise<Flags>;

  getMerchant(nif: string): Promise<Merchant | null>;
  saveMerchant(nif: string, merchant: Merchant, at: Date): Promise<void>;

  // False when the lane is full and the NIF is not already queued. A NIF queued in the new lane moves to the known lane when a known install asks for it.
  enqueueNif(nif: string, at: Date, lane: Lane, maxInLane: number): Promise<boolean>;
  queuePosition(nif: string): Promise<number | null>;
  nextNifJob(at: Date, lane: Lane): Promise<string | null>;
  // Up to `limit` queued NIFs whose retry time has come, in the order nextNifJob would take them.
  dueNifJobs(at: Date, lane: Lane, limit: number): Promise<string[]>;
  nifDue(nif: string, at: Date): Promise<boolean>;
  nifNextAttempt(nif: string): Promise<Date | null>;
  failNifJob(nif: string, at: Date, retryAt: Date, maxAttempts: number): Promise<void>;
  reserveNifSlot(at: Date, limits: NifLimits, lane: Lane): Promise<boolean>;
  nifWaitSeconds(at: Date, limits: NifLimits, lane?: Lane): Promise<number>;

  getJev(hash: string, notBefore: Date): Promise<JevAnswers | null>;
  putJev(hash: string, answers: JevAnswers, at: Date): Promise<void>;

  dailySalt(day: string): Promise<string>;
  bumpInstall(day: string, key: string): Promise<number>;
  reserveSpend(day: string, costEur: number, capEur: number, pool: Pool): Promise<boolean>;

  addEvents(day: string, counts: Record<string, number>): Promise<void>;

  getUnlock(hash: string): Promise<Unlock | null>;
  // Status of the unlock whose hash starts with the 16 hex characters held in a paid token.
  unlockStatusByPrefix(prefix: string, season: string): Promise<UnlockStatus | null>;
  // Creates the pending row, or points a pending or failed one at a new Stripe session. "paid" and "revoked" rows are left alone and reported.
  startUnlock(hash: string, season: string, sessionId: string, at: Date): Promise<"ok" | "paid" | "revoked">;
  // True only when this call turned the row paid (a missing row is created paid). Counts the sale in the same step. A revoked row stays revoked.
  markPaid(hash: string, season: string, sessionId: string, at: Date, amountCents: number): Promise<boolean>;
  markFailed(hash: string): Promise<void>;
  // True only when this call revoked the row. Counts the refund or chargeback in the same step.
  revokeUnlock(hash: string, kind: "refunds" | "chargebacks", at: Date): Promise<boolean>;
  // The new activation count, or null when the row is not paid or already has `max` activations.
  activateUnlock(hash: string, max: number): Promise<number | null>;

  addPayStats(day: string, delta: Partial<PayStats>): Promise<void>;
  getPayStats(day: string): Promise<PayStats>;
  paidSessions(day: string): Promise<string[]>;
  // True for the one caller that may send that day's sales email.
  claimSalesMail(day: string): Promise<boolean>;
  releaseSalesMail(day: string): Promise<void>;

  cleanup(day: string, at: Date): Promise<void>;
}

export const DEFAULT_FLAGS: Flags = { decide: true, autofill: true, message: null };

// Retention stated on the privacy pages (site/privacidade.html, site/en/privacy.html): keep these in step.
export const JEV_KEEP_DAYS = 90;
export const MERCHANT_KEEP_MONTHS = 12;

export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const secondsToMidnight = (ms: number) => Math.max(1, Math.ceil((Date.parse(dayOf(ms)) + 86_400_000 - ms) / 1000));
export const ZERO_PAY: PayStats = { paid: 0, recovery_succeeded: 0, sales_cents: 0, refunds: 0, chargebacks: 0 };

// Retention stated on the privacy pages: unpaid rows go after 30 days (a late payment recreates the row); paid and revoked rows go
// 12 months after the season ends, and a season ends on 31 December of its year (season 2027 is purged from 1 January 2029).
export const UNLOCK_PENDING_DAYS = 30;
export const UNLOCK_KEEP_MONTHS = 12;
export const unlockPurgeAt = (season: string) => Date.UTC(Number(season) + 1, UNLOCK_KEEP_MONTHS, 1);

export function cleanMessage(raw: unknown): Flags["message"] {
  if (!raw || typeof raw !== "object") return null;
  const { pt, en } = raw as Record<string, unknown>;
  if (typeof pt !== "string" || typeof en !== "string") return null;
  return { pt: pt.slice(0, 280), en: en.slice(0, 280) };
}

// The new lane may use only the share of the daily nif.pt calls that the known lane does not keep.
export function laneLimits(limits: NifLimits, lane: Lane): NifLimits {
  return lane === "known" ? limits : { ...limits, perDay: Math.max(1, Math.floor(limits.perDay * (1 - limits.knownShare))) };
}

// Seconds from `now` until a nif.pt call is allowed, given the timestamps (ms) of earlier calls in the last 24 hours.
export function waitSeconds(callTimes: number[], now: number, limits: NifLimits): number {
  const sorted = [...callTimes].sort((a, b) => a - b);
  let free = now;
  if (sorted.length) free = Math.max(free, sorted[sorted.length - 1] + limits.gapSeconds * 1000);
  for (const [windowMs, max] of [[3_600_000, limits.perHour], [86_400_000, limits.perDay]] as const) {
    const inWindow = sorted.filter((t) => t > now - windowMs);
    if (inWindow.length >= max) free = Math.max(free, inWindow[inWindow.length - max] + windowMs);
  }
  return Math.max(0, Math.ceil((free - now) / 1000));
}
