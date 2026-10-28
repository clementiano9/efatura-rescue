import { createHash } from "node:crypto";
import { createApp } from "./app.ts";
import { loadConfig, type Config } from "./config.ts";
import { leadingZeroBits, signPass } from "./guard.ts";
import { dayOf, type Storage } from "./storage.ts";

export const EXT_ID = "a".repeat(32);
export const ORIGIN = `chrome-extension://${EXT_ID}`;
export const INSTALL_A = "11111111-1111-4111-8111-111111111111";
export const INSTALL_B = "22222222-2222-4222-8222-222222222222";
export const TEST_PASS_SECRET = "test-pass-secret-0123456789abcdef";
export const DEFAULT_IP = "198.51.100.7";

export const installId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export function nifWith(prefix8: string): string {
  const sum = [...prefix8].reduce((a, d, i) => a + Number(d) * (9 - i), 0);
  const check = 11 - (sum % 11);
  return prefix8 + (check >= 10 ? 0 : check);
}

export const NIF_1 = nifWith("50000001");
export const NIF_2 = nifWith("50000002");
export const NIF_3 = nifWith("50000003");

export function solvePow(challenge: string, install: string, bits: number): string {
  for (let n = 0; ; n++) {
    if (leadingZeroBits(createHash("sha256").update(`${challenge}:${install}:${n}`).digest()) >= bits) return String(n);
  }
}

export function fakeUpstream() {
  const state = {
    jevCalls: [] as any[],
    nifCalls: [] as string[],
    jevDown: false,
    choice: "C11",
    confidence: 0.95,
    jevDelayMs: 0,
  };
  const fetcher = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.includes("nif.pt")) {
      const nif = new URL(url).searchParams.get("q")!;
      state.nifCalls.push(nif);
      return Response.json({ result: "success", records: { [nif]: { title: "Test Gym SA", cae: ["93130"], activity: "Gym" } } });
    }
    if (url.endsWith("/v1/systemone")) {
      state.jevCalls.push({ body: JSON.parse(init.body), auth: init.headers.Authorization });
      if (state.jevDelayMs) await new Promise((r) => setTimeout(r, state.jevDelayMs));
      if (state.jevDown) return new Response("boom", { status: 500 });
      const { choice, confidence } = state;
      return Response.json({ answers: { category: { choice, probabilities: { [choice]: confidence, C99: 1 - confidence }, confidence } } });
    }
    return new Response("unexpected", { status: 404 });
  }) as typeof fetch;
  return { state, fetcher };
}

type CallInit = {
  method?: string;
  body?: unknown;
  install?: string | null;
  origin?: string | null;
  raw?: string;
  ip?: string | null;
  pass?: string | null;
  passAgeDays?: number;
};

export function setup(storage: Storage, env: Record<string, string> = {}, startMs = Date.parse("2026-10-27T10:00:00Z")) {
  const clock = { ms: startMs };
  const upstream = fakeUpstream();
  const config: Config = loadConfig({
    ALLOWED_EXTENSION_ID: EXT_ID,
    OPENROUTER_KEY: "sk-or-test",
    NIFPT_KEY: "nif-test",
    PASS_SECRET: TEST_PASS_SECRET,
    POW_BITS: "8",
    ...env,
  });
  const build = () => createApp({ storage, config, fetch: upstream.fetcher, now: () => clock.ms });
  let app = build();

  const passFor = (install: string, ageDays = 10) => signPass(config.passSecret, install, dayOf(clock.ms - ageDays * 86_400_000));

  const call = (path: string, init: CallInit = {}) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (init.origin !== null) headers.Origin = init.origin ?? ORIGIN;
    const needsInstall = path === "/v1/decide" || path === "/v1/register";
    if (init.install !== null && needsInstall) headers["X-Install-Id"] = init.install ?? INSTALL_A;
    if (init.ip !== null) headers["Fly-Client-IP"] = init.ip ?? DEFAULT_IP;
    if (path === "/v1/decide" && init.install !== null && init.pass !== null) {
      headers["X-Install-Pass"] = init.pass ?? passFor(init.install ?? INSTALL_A, init.passAgeDays);
    }
    return app(
      new Request(`https://proxy.test${path}`, {
        method: init.method ?? (init.body !== undefined || init.raw !== undefined ? "POST" : "GET"),
        headers,
        body: init.raw ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
      }),
    );
  };
  const payload = (nif: string, extra: object = {}) => ({ v: 1, nif, vatShares: { "23": 1 }, exempt: false, history: {}, ...extra });
  const decide = (body: unknown, install?: string | null, opts: Omit<CallInit, "body" | "install"> = {}) => call("/v1/decide", { body, install, ...opts });

  const challenge = async (ip?: string | null): Promise<{ v: number; challenge: string; bits: number; exp: number }> => (await call("/v1/challenge", { ip })).json() as any;
  const registrationBody = async (install: string, ip?: string | null) => {
    const ch = await challenge(ip);
    return { v: 1, challenge: ch.challenge, nonce: solvePow(ch.challenge, install, ch.bits) };
  };
  const register = async (install: string, ip?: string | null) => call("/v1/register", { body: await registrationBody(install, ip), install, ip });

  return {
    get app() {
      return app;
    },
    restart() {
      app = build();
    },
    call,
    decide,
    payload,
    clock,
    upstream,
    config,
    passFor,
    challenge,
    registrationBody,
    register,
  };
}
