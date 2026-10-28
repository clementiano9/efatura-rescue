import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { PostgresStorage } from "./postgres.ts";
import { NifService } from "./nif.ts";
import { dayOf } from "./storage.ts";

function fatal(message: string): never {
  console.error(`fatal: ${message}`);
  process.exit(1);
}

const config = (() => {
  try {
    return loadConfig(process.env);
  } catch (e) {
    return fatal((e as Error).message);
  }
})();
const databaseUrl = process.env.DATABASE_URL ?? fatal("DATABASE_URL is required");
if (!config.openrouterKey) fatal("OPENROUTER_KEY is required");

const storage = PostgresStorage.connect(databaseUrl);
const app = createApp({ storage, config });
app.guard.startTimer();
const nifWorker = new NifService(storage, config, fetch, Date.now);

const port = Number(process.env.PORT ?? 8080);
Bun.serve({ port, hostname: "0.0.0.0", maxRequestBodySize: 8 * 1024, development: false, fetch: app, error: () => new Response(null, { status: 500 }) });

const tidy = () => storage.cleanup(dayOf(Date.now()), new Date()).catch(() => {});
setInterval(() => nifWorker.pump().catch(() => {}), 20_000);
setInterval(tidy, 3_600_000);
tidy();

process.on("uncaughtException", (e) => console.error(`fatal: ${e.message}`));
process.on("unhandledRejection", (e) => console.error(`fatal: ${(e as Error)?.message ?? "unhandled rejection"}`));
console.log(`e-fatura-rescue proxy listening on :${port}${config.disabled ? " (DISABLED)" : ""}`);
