export type Config = {
  allowedOrigins: string[];
  installDailyCap: number;
  dailySpendEur: number;
  jevCallCostEur: number;
  jevBaseUrl: string;
  jevTimeoutMs: number;
  openrouterKey: string | undefined;
  nifptKey: string | undefined;
  nifptBaseUrl: string;
  nifptGapSeconds: number;
  nifptPerHour: number;
  nifptPerDay: number;
  nifptPaid: boolean;
  nifptInlineMs: number;
  nifptPaidPerHour: number;
  nifptPaidPerDay: number;
  nifptConcurrency: number;
  nifptBreakerFailures: number;
  nifptBreakerMinutes: number;
  nifQueueKnown: number;
  nifQueueNew: number;
  nifKnownShare: number;
  nifEnqNewInstall: number;
  nifEnqKnownInstall: number;
  nifEnqPerBucket: number;
  requirePass: boolean;
  passSecret: string;
  passMaxAgeDays: number;
  powBits: number;
  powBitsMax: number;
  powStepRegs: number;
  regPerRange: number;
  regAttemptsPerBucket: number;
  anonReqsPerBucketDay: number;
  challengeTtlS: number;
  knownAfterDays: number;
  knownPoolShare: number;
  missesNewInstall: number;
  missesKnownInstall: number;
  missesPerBucket: number;
  reqsPerBucketDay: number;
  ratePerBucket: number;
  rateBurst: number;
  regPerBucket: number;
  regGlobalDay: number;
  ipv4Prefix: number;
  ipv6Prefix: number;
  eventsPerBucket: number;
  disabled: boolean;
  pay: boolean;
  season: string;
  passPriceEur: number;
  freeAutoPerSeason: number;
  freeAutoDailyBackstop: number;
  paidPoolEur: number;
  passTokenSecret: string;
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  resendApiKey: string;
  mailFrom: string;
  ownerEmail: string;
  siteUrl: string;
  checkoutPerBucket: number;
  recoverPerBucket: number;
  unlockMissesPerBucket: number;
};

type Env = Record<string, string | undefined>;

function num(env: Env, name: string, fallback: number, min = 0, max = Infinity): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be a number between ${min} and ${max}`);
  return n;
}

function flag(env: Env, name: string, fallback: boolean): boolean {
  const raw = (env[name] ?? "").toLowerCase();
  if (raw === "") return fallback;
  if (["1", "true"].includes(raw)) return true;
  if (["0", "false"].includes(raw)) return false;
  throw new Error(`${name} must be true or false`);
}

export function originsFor(ids: string): string[] {
  return ids
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((id) => {
      if (!/^[a-p]{32}$/.test(id)) throw new Error(`ALLOWED_EXTENSION_ID must hold 32-letter extension IDs (a-p), got "${id}"`);
      return `chrome-extension://${id}`;
    });
}

export function loadConfig(env: Env): Config {
  const allowedOrigins = originsFor(env.ALLOWED_EXTENSION_ID ?? "");
  if (!allowedOrigins.length) throw new Error("ALLOWED_EXTENSION_ID is required (comma-separated for several IDs)");
  const requirePass = flag(env, "REQUIRE_PASS", true);
  const passSecret = env.PASS_SECRET ?? "";
  if (requirePass && passSecret.length < 16) throw new Error("PASS_SECRET (16+ characters) is required while REQUIRE_PASS is on: fly secrets set PASS_SECRET=$(openssl rand -hex 32)");
  if (flag(env, "NIFPT_PAID", false) && !env.NIFPT_KEY) throw new Error("NIFPT_KEY is required while NIFPT_PAID is on");
  const pay = flag(env, "FLAG_PAY", false);
  const required = ["PASS_TOKEN_SECRET", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "RESEND_API_KEY", "MAIL_FROM", "OWNER_EMAIL"];
  const missing = required.filter((name) => !env[name]);
  if (pay && missing.length) throw new Error(`${missing.join(", ")} required while FLAG_PAY is on`);
  if (pay && (env.PASS_TOKEN_SECRET ?? "").length < 16) throw new Error("PASS_TOKEN_SECRET must be 16+ characters");
  return {
    allowedOrigins,
    installDailyCap: num(env, "INSTALL_DAILY_CAP", 300, 1),
    dailySpendEur: num(env, "DAILY_SPEND_EUR", 5),
    jevCallCostEur: num(env, "JEV_CALL_COST_EUR", 0.01),
    jevBaseUrl: env.JEV_BASE_URL ?? "https://openrouter.ai/api",
    jevTimeoutMs: num(env, "JEV_TIMEOUT_MS", 15_000, 1),
    openrouterKey: env.OPENROUTER_KEY || undefined,
    nifptKey: env.NIFPT_KEY || undefined,
    nifptBaseUrl: env.NIFPT_BASE_URL ?? "https://www.nif.pt",
    nifptGapSeconds: num(env, "NIFPT_GAP_SECONDS", 60),
    nifptPerHour: num(env, "NIFPT_PER_HOUR", 10, 1),
    nifptPerDay: num(env, "NIFPT_PER_DAY", 100, 1),
    nifptPaid: flag(env, "NIFPT_PAID", false),
    nifptInlineMs: num(env, "NIFPT_INLINE_MS", 2500, 1),
    nifptPaidPerHour: num(env, "NIFPT_PAID_PER_HOUR", 300, 1),
    nifptPaidPerDay: num(env, "NIFPT_PAID_PER_DAY", 1000, 1),
    nifptConcurrency: num(env, "NIFPT_CONCURRENCY", 4, 1),
    nifptBreakerFailures: num(env, "NIFPT_BREAKER_FAILURES", 5, 1),
    nifptBreakerMinutes: num(env, "NIFPT_BREAKER_MINUTES", 15, 1, 25),
    nifQueueKnown: num(env, "NIF_QUEUE_KNOWN", 150, 1),
    nifQueueNew: num(env, "NIF_QUEUE_NEW", 50, 1),
    nifKnownShare: num(env, "NIF_KNOWN_SHARE", 0.7, 0, 1),
    nifEnqNewInstall: num(env, "NIF_ENQ_NEW_INSTALL", 10),
    nifEnqKnownInstall: num(env, "NIF_ENQ_KNOWN_INSTALL", 30),
    nifEnqPerBucket: num(env, "NIF_ENQ_PER_BUCKET", 30),
    requirePass,
    passSecret,
    passMaxAgeDays: num(env, "PASS_MAX_AGE_DAYS", 365, 1),
    powBits: num(env, "POW_BITS", 20, 1, 22),
    powBitsMax: num(env, "POW_BITS_MAX", 22, 1, 22),
    powStepRegs: num(env, "POW_STEP_REGS", 100, 1),
    regPerRange: num(env, "REG_PER_RANGE", 60),
    regAttemptsPerBucket: num(env, "REG_ATTEMPTS_PER_BUCKET", 20),
    anonReqsPerBucketDay: num(env, "ANON_REQS_PER_BUCKET_DAY", 300, 1),
    challengeTtlS: num(env, "CHALLENGE_TTL_S", 600, 1),
    knownAfterDays: num(env, "KNOWN_AFTER_DAYS", 3),
    knownPoolShare: num(env, "KNOWN_POOL_SHARE", 0.6, 0, 1),
    missesNewInstall: num(env, "MISSES_NEW_INSTALL", 40),
    missesKnownInstall: num(env, "MISSES_KNOWN_INSTALL", 120),
    missesPerBucket: num(env, "MISSES_PER_BUCKET", 100),
    reqsPerBucketDay: num(env, "REQS_PER_BUCKET_DAY", 1500, 1),
    ratePerBucket: num(env, "RATE_PER_BUCKET", 5, 0.01),
    rateBurst: num(env, "RATE_BURST", 40, 1),
    regPerBucket: num(env, "REG_PER_BUCKET", 3),
    regGlobalDay: num(env, "REG_GLOBAL_DAY", 300),
    ipv4Prefix: num(env, "IPV4_PREFIX", 24, 8, 32),
    ipv6Prefix: num(env, "IPV6_PREFIX", 48, 16, 128),
    eventsPerBucket: num(env, "EVENTS_PER_BUCKET", 20),
    disabled: ["1", "true"].includes((env.DISABLED ?? "").toLowerCase()),
    pay,
    season: env.PASS_SEASON || "2027",
    passPriceEur: num(env, "PASS_PRICE_EUR", 3.99, 0.5),
    freeAutoPerSeason: num(env, "FREE_AUTO_PER_SEASON", 25, 0),
    freeAutoDailyBackstop: num(env, "FREE_AUTO_DAILY_BACKSTOP", 40, 1),
    paidPoolEur: num(env, "PAID_POOL_EUR", 2),
    passTokenSecret: env.PASS_TOKEN_SECRET ?? "",
    stripeSecretKey: env.STRIPE_SECRET_KEY ?? "",
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET ?? "",
    resendApiKey: env.RESEND_API_KEY ?? "",
    mailFrom: env.MAIL_FROM ?? "",
    ownerEmail: env.OWNER_EMAIL ?? "",
    siteUrl: (env.SITE_URL || "https://efatura-rescue.fly.dev").replace(/\/+$/, ""),
    checkoutPerBucket: num(env, "CHECKOUT_PER_BUCKET", 10),
    recoverPerBucket: num(env, "RECOVER_PER_BUCKET", 5),
    unlockMissesPerBucket: num(env, "UNLOCK_MISSES_PER_BUCKET", 20),
  };
}
