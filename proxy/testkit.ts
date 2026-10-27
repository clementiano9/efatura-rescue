import { createApp } from "./app.ts";
import { loadConfig, type Config } from "./config.ts";
import type { Storage } from "./storage.ts";

export const EXT_ID = "a".repeat(32);
export const ORIGIN = `chrome-extension://${EXT_ID}`;
export const INSTALL_A = "11111111-1111-4111-8111-111111111111";
export const INSTALL_B = "22222222-2222-4222-8222-222222222222";

export function nifWith(prefix8: string): string {
  const sum = [...prefix8].reduce((a, d, i) => a + Number(d) * (9 - i), 0);
  const check = 11 - (sum % 11);
  return prefix8 + (check >= 10 ? 0 : check);
}

export const NIF_1 = nifWith("50000001");
export const NIF_2 = nifWith("50000002");
export const NIF_3 = nifWith("50000003");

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

export function setup(storage: Storage, env: Record<string, string> = {}, startMs = Date.parse("2026-10-27T10:00:00Z")) {
  const clock = { ms: startMs };
  const upstream = fakeUpstream();
  const config: Config = loadConfig({ ALLOWED_EXTENSION_ID: EXT_ID, OPENROUTER_KEY: "sk-or-test", NIFPT_KEY: "nif-test", ...env });
  const app = createApp({ storage, config, fetch: upstream.fetcher, now: () => clock.ms });

  const call = (path: string, init: { method?: string; body?: unknown; install?: string | null; origin?: string | null; raw?: string } = {}) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (init.origin !== null) headers.Origin = init.origin ?? ORIGIN;
    if (init.install !== null && path === "/v1/decide") headers["X-Install-Id"] = init.install ?? INSTALL_A;
    return app(
      new Request(`https://proxy.test${path}`, {
        method: init.method ?? (init.body !== undefined || init.raw !== undefined ? "POST" : "GET"),
        headers,
        body: init.raw ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
      }),
    );
  };
  const payload = (nif: string, extra: object = {}) => ({ v: 1, nif, vatShares: { "23": 1 }, exempt: false, history: {}, ...extra });
  const decide = (body: unknown, install?: string | null) => call("/v1/decide", { body, install });
  return { app, call, decide, payload, clock, upstream, config };
}
