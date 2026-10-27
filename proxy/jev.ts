import { ALL_CODES } from "../extension/lib/logic.js";
import type { Config } from "./config.ts";
import type { JevAnswers } from "./storage.ts";

export class UpstreamError extends Error {}

export function readAnswers(body: any): JevAnswers {
  const cat = body?.answers?.category;
  const confidence = cat?.confidence;
  if (!cat || !ALL_CODES.includes(cat.choice) || typeof confidence !== "number" || !(confidence >= 0 && confidence <= 1)) {
    throw new UpstreamError("unexpected Jev answer");
  }
  const probabilities: Record<string, number> = {};
  for (const [code, p] of Object.entries(cat.probabilities ?? {})) {
    if (ALL_CODES.includes(code) && typeof p === "number" && p >= 0 && p <= 1) probabilities[code] = p;
  }
  return { category: { choice: cat.choice, probabilities, confidence } };
}

export async function askJev(request: object, cfg: Config, fetcher: typeof fetch): Promise<JevAnswers> {
  if (!cfg.openrouterKey) throw new UpstreamError("OPENROUTER_KEY is not set");
  let res: Response;
  try {
    res = await fetcher(`${cfg.jevBaseUrl}/v1/systemone`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.openrouterKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(cfg.jevTimeoutMs),
    });
  } catch {
    throw new UpstreamError("Jev unreachable");
  }
  if (!res.ok) throw new UpstreamError(`Jev ${res.status}`);
  try {
    return readAnswers(await res.json());
  } catch (e) {
    throw e instanceof UpstreamError ? e : new UpstreamError("Jev sent invalid JSON");
  }
}
