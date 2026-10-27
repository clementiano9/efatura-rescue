import { randomBytes } from "node:crypto";
import { DEFAULT_FLAGS, JEV_KEEP_DAYS, MERCHANT_KEEP_MONTHS, waitSeconds, type Flags, type JevAnswers, type Merchant, type NifLimits, type Storage } from "./storage.ts";

type Job = { nif: string; enqueuedAt: number; attempts: number; nextAttemptAt: number };

export class MemoryStorage implements Storage {
  flags: Flags = { ...DEFAULT_FLAGS };
  merchants = new Map<string, Merchant>();
  merchantAt = new Map<string, number>();
  queue = new Map<string, Job>();
  nifCalls: number[] = [];
  jev = new Map<string, { answers: JevAnswers; at: number }>();
  salts = new Map<string, string>();
  installs = new Map<string, number>();
  spend = new Map<string, { calls: number; cost: number }>();
  events = new Map<string, number>();

  async getFlags() {
    return { ...this.flags };
  }

  async getMerchant(nif: string) {
    return this.merchants.get(nif) ?? null;
  }

  async saveMerchant(nif: string, merchant: Merchant, at: Date) {
    this.merchants.set(nif, merchant);
    this.merchantAt.set(nif, at.getTime());
    this.queue.delete(nif);
  }

  async enqueueNif(nif: string, at: Date, maxQueue: number) {
    if (this.queue.has(nif)) return true;
    if (this.queue.size >= maxQueue) return false;
    this.queue.set(nif, { nif, enqueuedAt: at.getTime(), attempts: 0, nextAttemptAt: at.getTime() });
    return true;
  }

  private ordered() {
    return [...this.queue.values()].sort((a, b) => a.enqueuedAt - b.enqueuedAt || a.nif.localeCompare(b.nif));
  }

  async queuePosition(nif: string) {
    const i = this.ordered().findIndex((j) => j.nif === nif);
    return i < 0 ? null : i + 1;
  }

  async nextNifJob(at: Date) {
    return this.ordered().find((j) => j.nextAttemptAt <= at.getTime())?.nif ?? null;
  }

  async failNifJob(nif: string, _at: Date, retryAt: Date, maxAttempts: number) {
    const job = this.queue.get(nif);
    if (!job) return;
    job.attempts += 1;
    job.nextAttemptAt = retryAt.getTime();
    if (job.attempts >= maxAttempts) this.queue.delete(nif);
  }

  async reserveNifSlot(at: Date, limits: NifLimits) {
    if (waitSeconds(this.nifCalls, at.getTime(), limits) > 0) return false;
    this.nifCalls.push(at.getTime());
    return true;
  }

  async nifWaitSeconds(at: Date, limits: NifLimits) {
    return waitSeconds(this.nifCalls, at.getTime(), limits);
  }

  async getJev(hash: string, notBefore: Date) {
    const hit = this.jev.get(hash);
    return hit && hit.at >= notBefore.getTime() ? hit.answers : null;
  }

  async putJev(hash: string, answers: JevAnswers, at: Date) {
    this.jev.set(hash, { answers, at: at.getTime() });
  }

  async dailySalt(day: string) {
    let salt = this.salts.get(day);
    if (!salt) this.salts.set(day, (salt = randomBytes(32).toString("hex")));
    return salt;
  }

  async bumpInstall(day: string, key: string) {
    const k = `${day}|${key}`;
    const n = (this.installs.get(k) ?? 0) + 1;
    this.installs.set(k, n);
    return n;
  }

  async reserveSpend(day: string, costEur: number, capEur: number) {
    const row = this.spend.get(day) ?? { calls: 0, cost: 0 };
    if (row.cost + costEur > capEur + 1e-9) return false;
    this.spend.set(day, { calls: row.calls + 1, cost: row.cost + costEur });
    return true;
  }

  async addEvents(day: string, counts: Record<string, number>) {
    for (const [metric, n] of Object.entries(counts)) {
      const k = `${day}|${metric}`;
      this.events.set(k, (this.events.get(k) ?? 0) + n);
    }
  }

  async cleanup(day: string, at: Date) {
    for (const k of this.installs.keys()) if (k.split("|")[0] < day) this.installs.delete(k);
    for (const d of this.salts.keys()) if (d < day) this.salts.delete(d);
    this.nifCalls = this.nifCalls.filter((t) => t > at.getTime() - 86_400_000);
    const jevFloor = at.getTime() - JEV_KEEP_DAYS * 86_400_000;
    for (const [hash, hit] of this.jev) if (hit.at < jevFloor) this.jev.delete(hash);
    const merchantFloor = new Date(at);
    merchantFloor.setUTCMonth(merchantFloor.getUTCMonth() - MERCHANT_KEEP_MONTHS);
    for (const [nif, t] of this.merchantAt) {
      if (t < merchantFloor.getTime()) {
        this.merchants.delete(nif);
        this.merchantAt.delete(nif);
      }
    }
  }
}
