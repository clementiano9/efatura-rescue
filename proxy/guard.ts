import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import type { Config } from "./config.ts";
import { dayOf } from "./storage.ts";

export type Tier = "anon" | "new" | "known";
export type Limited = "pass" | "budget" | "install" | "network" | "queue";

const DAY_MS = 86_400_000;
const CHALLENGE_BYTES = 21;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{71}$/;
const MAX_BUCKETS = 50_000;

const hmac = (key: Buffer | string, data: Buffer | string) => createHmac("sha256", key).update(data).digest();
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

export function leadingZeroBits(bytes: Uint8Array): number {
  let bits = 0;
  for (const byte of bytes) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

function ipv6Bytes(text: string): Buffer {
  const tail = text.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (tail) {
    const [, head, a, b, c, d] = tail;
    text = `${head}${((+a << 8) | +b).toString(16)}:${((+c << 8) | +d).toString(16)}`;
  }
  const [left, right] = text.split("::");
  const l = left ? left.split(":") : [];
  const r = right === undefined ? null : right ? right.split(":") : [];
  const groups = r === null ? l : [...l, ...Array(8 - l.length - r.length).fill("0"), ...r];
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16), i * 2));
  return out;
}

function keepBits(bytes: Buffer, bits: number): Buffer {
  const out = Buffer.alloc(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    const left = Math.max(0, Math.min(8, bits - i * 8));
    out[i] = bytes[i] & (0xff << (8 - left)) & 0xff;
  }
  return out;
}

// The truncated network of an address, as text, or null when the header is not an IP address.
export function networkOf(ip: string, v4Bits: number, v6Bits: number): string | null {
  const raw = ip.trim().split("%")[0];
  if (isIPv4(raw)) return `4:${keepBits(Buffer.from(raw.split(".").map(Number)), v4Bits).toString("hex")}`;
  if (!isIPv6(raw)) return null;
  const bytes = ipv6Bytes(raw);
  const mapped = bytes.subarray(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (mapped) return `4:${keepBits(bytes.subarray(12), v4Bits).toString("hex")}`;
  return `6:${keepBits(bytes, v6Bits).toString("hex")}`;
}

export const signPass = (secret: string, installId: string, since: string) =>
  `${since}.${hmac(secret, `${installId.toLowerCase()}|${since}`).toString("base64url")}`;


const MAC_RE = /^[A-Za-z0-9_-]{43}$/;
const LOW_USE = 3;
const EVICT_SAMPLES = 16;
const OVERFLOW_SHARDS = 1024;

// A 32-byte MAC in its one canonical base64url spelling. Other spellings of the same bytes are refused.
function macBytes(text: string): Buffer | null {
  if (!MAC_RE.test(text)) return null;
  const bytes = Buffer.from(text, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === text ? bytes : null;
}

type Real = { tokens: number; at: number; reqs: number; misses: number; regs: number; regAttempts: number; nifEnq: number };
type Anon = { tokens: number; at: number; reqs: number; events: number };
type Install = { misses: number; nifEnq: number };

// When full, a barely-used entry among a random sample makes room, so planted busy entries cannot block eviction. When the sample
// holds only busy entries, the code goes to one of 1,024 shared overflow entries instead of one entry for everybody.
class Table<T extends { reqs: number }> {
  private map = new Map<string, T>();
  private order: string[] = [];
  private at = new Map<string, number>();

  constructor(
    private max: number,
    private make: () => T,
    private shard: (code: string) => string,
    private random: () => number = Math.random,
  ) {}

  get(code: string): T {
    const found = this.map.get(code);
    if (found) return found;
    let key = code;
    if (this.map.size >= this.max && !this.evict()) {
      key = this.shard(code);
      const shared = this.map.get(key);
      if (shared) return shared;
    }
    const entry = this.make();
    this.map.set(key, entry);
    this.at.set(key, this.order.length);
    this.order.push(key);
    return entry;
  }

  private evict(): boolean {
    let best: string | null = null;
    for (let i = 0; i < EVICT_SAMPLES; i++) {
      const key = this.order[Math.floor(this.random() * this.order.length)];
      if (key === undefined || key.startsWith("ovf")) continue;
      const reqs = this.map.get(key)!.reqs;
      if (reqs <= LOW_USE && (best === null || reqs < this.map.get(best)!.reqs)) best = key;
    }
    if (best === null) return false;
    const i = this.at.get(best)!;
    const last = this.order.pop()!;
    if (last !== best) {
      this.order[i] = last;
      this.at.set(last, i);
    }
    this.at.delete(best);
    this.map.delete(best);
    return true;
  }

  clear() {
    this.map.clear();
    this.order = [];
    this.at.clear();
  }

  keys() {
    return [...this.order];
  }
}

// Everything here lives in process memory only. Bucket codes are HMACs under a salt that is never stored and is replaced at 00:00 UTC.
// Callers without a valid pass, and every /v1/events and /v1/register attempt, use the separate `anon` table with a small allowance,
// so they cannot use up or evict the counters of networks that real installs are in.
export class Guard {
  private bootKey = randomBytes(32);
  private day = "";
  private salt: Buffer = Buffer.alloc(0);
  private real: Table<Real>;
  private anon: Table<Anon>;
  private installs = new Map<string, Install>();
  private spent = new Map<string, number>();
  private regGlobal = 0;
  private ranges = new Map<string, number>();

  constructor(
    private cfg: Config,
    private now: () => number,
    maxBuckets = MAX_BUCKETS,
  ) {
    const shard = (code: string) => `ovf${hmac(this.salt, `ovf|${code}`).readUInt16BE(0) % OVERFLOW_SHARDS}`;
    this.real = new Table(maxBuckets, () => ({ tokens: this.cfg.rateBurst, at: this.now(), reqs: 0, misses: 0, regs: 0, regAttempts: 0, nifEnq: 0 }), shard);
    this.anon = new Table(maxBuckets, () => ({ tokens: this.cfg.rateBurst, at: this.now(), reqs: 0, events: 0 }), shard);
    this.roll();
  }

  // Replaces the salt and forgets every counter when the UTC day changes. Called on each request and by the timer.
  roll() {
    const day = dayOf(this.now());
    if (day === this.day) return;
    this.day = day;
    this.salt = randomBytes(32);
    this.real.clear();
    this.anon.clear();
    this.installs.clear();
    this.regGlobal = 0;
    this.ranges.clear();
  }

  startTimer(everyMs = 30_000) {
    const timer = setInterval(() => this.roll(), everyMs);
    timer.unref();
    return timer;
  }

  private code(label: string) {
    return hmac(this.salt, label).subarray(0, 16).toString("hex");
  }

  bucketOf(ipHeader: string | null): string {
    this.roll();
    const network = ipHeader ? networkOf(ipHeader, this.cfg.ipv4Prefix, this.cfg.ipv6Prefix) : null;
    return this.code(`bucket|${network ?? "unknown"}`);
  }

  // The wider range (IPv4 /16, IPv6 /40) that registrations are counted over.
  rangeOf(ipHeader: string | null): string {
    this.roll();
    const network = ipHeader ? networkOf(ipHeader, 16, 40) : null;
    return this.code(`range|${network ?? "unknown"}`);
  }

  installKey(installId: string): string {
    this.roll();
    return this.code(`install|${installId.toLowerCase()}`);
  }

  private install(key: string): Install {
    let i = this.installs.get(key);
    if (!i) this.installs.set(key, (i = { misses: 0, nifEnq: 0 }));
    return i;
  }

  private refill(b: { tokens: number; at: number }) {
    const t = this.now();
    b.tokens = Math.min(this.cfg.rateBurst, b.tokens + ((t - b.at) / 1000) * this.cfg.ratePerBucket);
    b.at = t;
  }

  private wait(b: { tokens: number }) {
    if (b.tokens < 1) return Math.max(1, Math.ceil((1 - b.tokens) / this.cfg.ratePerBucket));
    b.tokens -= 1;
    return null;
  }

  // Seconds to wait when the bucket is over its rate or its daily request count, null when the request may go on.
  // `anon` callers draw on a small allowance of their own and never touch the counters of real installs.
  take(code: string, anon: boolean): number | null {
    this.roll();
    if (anon) {
      const a = this.anon.get(code);
      this.refill(a);
      if (++a.reqs > this.cfg.anonReqsPerBucketDay) return 60;
      return this.wait(a);
    }
    const b = this.real.get(code);
    this.refill(b);
    if (++b.reqs > this.cfg.reqsPerBucketDay) return 60;
    return this.wait(b);
  }

  takeMiss(code: string, installKey: string, tier: "new" | "known"): Limited | null {
    const b = this.real.get(code);
    const i = this.install(installKey);
    if (i.misses >= (tier === "known" ? this.cfg.missesKnownInstall : this.cfg.missesNewInstall)) return "install";
    if (b.misses >= this.cfg.missesPerBucket) return "network";
    i.misses++;
    b.misses++;
    return null;
  }

  refundMiss(code: string, installKey: string) {
    const b = this.real.get(code);
    const i = this.install(installKey);
    b.misses = Math.max(0, b.misses - 1);
    i.misses = Math.max(0, i.misses - 1);
  }

  takeNifEnqueue(code: string, installKey: string, tier: "new" | "known"): Limited | null {
    const b = this.real.get(code);
    const i = this.install(installKey);
    if (i.nifEnq >= (tier === "known" ? this.cfg.nifEnqKnownInstall : this.cfg.nifEnqNewInstall)) return "install";
    if (b.nifEnq >= this.cfg.nifEnqPerBucket) return "network";
    i.nifEnq++;
    b.nifEnq++;
    return null;
  }

  takeEvents(code: string): boolean {
    const a = this.anon.get(code);
    if (a.events >= this.cfg.eventsPerBucket) return false;
    a.events++;
    return true;
  }

  // Counted only once a proof of work has verified, on its own counter, so it never draws on the anon allowance that /v1/events uses.
  takeRegAttempt(code: string): boolean {
    this.roll();
    const b = this.real.get(code);
    if (b.regAttempts >= this.cfg.regAttemptsPerBucket) return false;
    b.regAttempts++;
    return true;
  }

  // Registration is never refused for being busy: the proof of work just gets harder (see bitsFor). One hard limit stays: registrations per network bucket.
  takeRegistration(code: string, range: string): boolean {
    this.roll();
    const b = this.real.get(code);
    if (b.regs >= this.cfg.regPerBucket) return false;
    b.regs++;
    this.ranges.set(range, (this.ranges.get(range) ?? 0) + 1);
    this.regGlobal++;
    return true;
  }

  // +1 bit for every POW_STEP_REGS registrations today, and the highest level once REG_GLOBAL_DAY is passed. Never above POW_BITS_MAX.
  bitsNow(): number {
    this.roll();
    const ceiling = Math.max(this.cfg.powBits, this.cfg.powBitsMax);
    if (this.regGlobal >= this.cfg.regGlobalDay) return ceiling;
    return Math.min(ceiling, this.cfg.powBits + Math.floor(this.regGlobal / this.cfg.powStepRegs));
  }

  // A range with REG_PER_RANGE registrations today is asked for 2 more bits, still capped at POW_BITS_MAX.
  bitsFor(range: string): number {
    const ceiling = Math.max(this.cfg.powBits, this.cfg.powBitsMax);
    const extra = (this.ranges.get(range) ?? 0) >= this.cfg.regPerRange ? 2 : 0;
    return Math.min(ceiling, this.bitsNow() + extra);
  }

  // challenge = b64url(random16 | exp:u32 | bits:u8) + b64url(HMAC(bootKey, those 21 bytes)). Both parts have a fixed width, so fields cannot be spliced.
  newChallenge(range: string) {
    const bits = this.bitsFor(range);
    const exp = Math.floor(this.now() / 1000) + this.cfg.challengeTtlS;
    const body = Buffer.alloc(CHALLENGE_BYTES);
    randomBytes(16).copy(body);
    body.writeUInt32BE(exp, 16);
    body[20] = bits;
    for (const [id, until] of this.spent) if (until <= this.now() / 1000) this.spent.delete(id);
    return { challenge: body.toString("base64url") + hmac(this.bootKey, body).toString("base64url"), bits, exp };
  }

  // Null when the challenge is not ours, was altered, has expired or predates a restart.
  openChallenge(challenge: string): { id: string; exp: number; bits: number } | null {
    if (!CHALLENGE_RE.test(challenge)) return null;
    const body = Buffer.from(challenge.slice(0, 28), "base64url");
    const mac = macBytes(challenge.slice(28));
    if (!mac || body.length !== CHALLENGE_BYTES || body.toString("base64url") !== challenge.slice(0, 28)) return null;
    if (!same(mac, hmac(this.bootKey, body))) return null;
    const exp = body.readUInt32BE(16);
    if (exp <= this.now() / 1000) return null;
    return { id: body.subarray(0, 16).toString("hex"), exp, bits: body[20] };
  }

  isSpent(id: string) {
    return this.spent.has(id);
  }

  markSpent(id: string, exp: number) {
    this.spent.set(id, exp);
  }

  powOk(challenge: string, installId: string, nonce: string, bits: number) {
    return leadingZeroBits(createHash("sha256").update(`${challenge}:${installId}:${nonce}`).digest()) >= bits;
  }

  passFor(installId: string) {
    const since = dayOf(this.now());
    return { pass: signPass(this.cfg.passSecret, installId, since), since };
  }

  // The tier a valid pass earns, or null when the pass is forged, for another install, dated in the future or too old.
  readPass(installId: string, pass: string): "new" | "known" | null {
    const [since, macText, extra] = pass.split(".");
    if (extra !== undefined || !since || !macText || !/^\d{4}-\d{2}-\d{2}$/.test(since)) return null;
    const given = macBytes(macText);
    if (!given || !same(given, hmac(this.cfg.passSecret, `${installId.toLowerCase()}|${since}`))) return null;
    const today = Date.parse(dayOf(this.now()));
    const age = (today - Date.parse(since)) / DAY_MS;
    if (!(age >= 0 && age <= this.cfg.passMaxAgeDays)) return null;
    return age >= this.cfg.knownAfterDays ? "known" : "new";
  }

  snapshot() {
    return {
      day: this.day,
      salt: this.salt.toString("hex"),
      buckets: this.real.keys(),
      anon: this.anon.keys(),
      installs: [...this.installs.keys()],
      spent: [...this.spent.keys()],
    };
  }
}
