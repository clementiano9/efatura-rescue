export type Flags = { decide: boolean; autofill: boolean; message: { pt: string; en: string } | null };
export type Merchant = { name: string; caes: string[]; activity: string };
export type Lane = "known" | "new";
export type Pool = "known" | "open";
export type NifLimits = { gapSeconds: number; perHour: number; perDay: number; knownShare: number };
export type JevAnswers = { category: { choice: string; probabilities: Record<string, number>; confidence: number } };

export interface Storage {
  getFlags(): Promise<Flags>;

  getMerchant(nif: string): Promise<Merchant | null>;
  saveMerchant(nif: string, merchant: Merchant, at: Date): Promise<void>;

  // False when the lane is full and the NIF is not already queued. A NIF queued in the new lane moves to the known lane when a known install asks for it.
  enqueueNif(nif: string, at: Date, lane: Lane, maxInLane: number): Promise<boolean>;
  queuePosition(nif: string): Promise<number | null>;
  nextNifJob(at: Date, lane: Lane): Promise<string | null>;
  failNifJob(nif: string, at: Date, retryAt: Date, maxAttempts: number): Promise<void>;
  reserveNifSlot(at: Date, limits: NifLimits, lane: Lane): Promise<boolean>;
  nifWaitSeconds(at: Date, limits: NifLimits, lane?: Lane): Promise<number>;

  getJev(hash: string, notBefore: Date): Promise<JevAnswers | null>;
  putJev(hash: string, answers: JevAnswers, at: Date): Promise<void>;

  dailySalt(day: string): Promise<string>;
  bumpInstall(day: string, key: string): Promise<number>;
  reserveSpend(day: string, costEur: number, capEur: number, pool: Pool): Promise<boolean>;

  addEvents(day: string, counts: Record<string, number>): Promise<void>;
  cleanup(day: string, at: Date): Promise<void>;
}

export const DEFAULT_FLAGS: Flags = { decide: true, autofill: true, message: null };

// Retention stated on the privacy pages (site/privacidade.html, site/en/privacy.html): keep these in step.
export const JEV_KEEP_DAYS = 90;
export const MERCHANT_KEEP_MONTHS = 12;

export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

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
