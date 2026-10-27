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
  nifQueueMax: number;
  disabled: boolean;
};

type Env = Record<string, string | undefined>;

function num(env: Env, name: string, fallback: number, min = 0): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) throw new Error(`${name} must be a number >= ${min}`);
  return n;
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
  return {
    allowedOrigins,
    installDailyCap: num(env, "INSTALL_DAILY_CAP", 300, 1),
    dailySpendEur: num(env, "DAILY_SPEND_EUR", 5),
    jevCallCostEur: num(env, "JEV_CALL_COST_EUR", 0.01),
    jevBaseUrl: env.JEV_BASE_URL ?? "https://openrouter.ai/api",
    jevTimeoutMs: num(env, "JEV_TIMEOUT_MS", 20_000, 1),
    openrouterKey: env.OPENROUTER_KEY || undefined,
    nifptKey: env.NIFPT_KEY || undefined,
    nifptBaseUrl: env.NIFPT_BASE_URL ?? "https://www.nif.pt",
    nifptGapSeconds: num(env, "NIFPT_GAP_SECONDS", 60),
    nifptPerHour: num(env, "NIFPT_PER_HOUR", 10, 1),
    nifptPerDay: num(env, "NIFPT_PER_DAY", 100, 1),
    nifQueueMax: num(env, "NIF_QUEUE_MAX", 200, 1),
    disabled: ["1", "true"].includes((env.DISABLED ?? "").toLowerCase()),
  };
}
