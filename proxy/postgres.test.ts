import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { migrate } from "./migrate.ts";
import { MemoryStorage } from "./memory.ts";
import { PostgresStorage } from "./postgres.ts";
import type { Storage } from "./storage.ts";
import { INSTALL_A, NIF_1, NIF_2, setup } from "./testkit.ts";

// PGlite is real Postgres compiled to WASM, served over the wire protocol so Bun.sql runs unchanged.
const port = 54000 + Math.floor(Math.random() * 900);
let db: PGlite;
let server: PGLiteSocketServer;
let sql: SQL;
let pg: PostgresStorage;

beforeAll(async () => {
  db = await PGlite.create();
  server = new PGLiteSocketServer({ db, port, host: "127.0.0.1" });
  await server.start();
  sql = new SQL(`postgres://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`, { max: 1 });
  expect(await migrate(sql)).toEqual(["001_init.sql"]);
  pg = new PostgresStorage(sql);
});

afterAll(async () => {
  await sql.close();
  await server.stop();
  await db.close();
});

describe("migrations", () => {
  test("re-running is a no-op", async () => {
    expect(await migrate(sql)).toEqual([]);
  });

  test("every table has row level security on and no policies", async () => {
    const tables = await sql`select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r'`;
    expect(tables.map((t: any) => t.relname).sort()).toEqual(
      ["daily_salt", "daily_spend", "event_totals", "flags", "install_usage", "jev_cache", "merchants", "nif_calls", "nif_queue", "schema_migrations"].sort(),
    );
    for (const t of tables) expect(t.relrowsecurity).toBe(true);
    const [{ n }] = await sql`select count(*)::int as n from pg_policies`;
    expect(n).toBe(0);
  });

  test("no column can hold an IP address, request body or raw install ID", async () => {
    const cols = (await sql`select column_name from information_schema.columns where table_schema = 'public'`).map((c: any) => c.column_name);
    for (const banned of ["ip", "body", "install_id", "user_agent", "headers"]) expect(cols).not.toContain(banned);
  });
});

const limits = { gapSeconds: 60, perHour: 2, perDay: 3 };
const T0 = new Date("2026-10-27T10:00:00Z");
const after = (s: number) => new Date(T0.getTime() + s * 1000);
const answers = { category: { choice: "C11", probabilities: { C11: 0.9, C99: 0.1 }, confidence: 0.9 } };

function storageContract(name: string, make: () => Promise<Storage>) {
  describe(`storage contract: ${name}`, () => {
    test("flags default on, merchants round-trip and leave the queue", async () => {
      const s = await make();
      expect(await s.getFlags()).toEqual({ decide: true, autofill: true, message: null });
      expect(await s.getMerchant(NIF_1)).toBeNull();
      expect(await s.enqueueNif(NIF_1, T0, 10)).toBe(true);
      expect(await s.queuePosition(NIF_1)).toBe(1);
      await s.saveMerchant(NIF_1, { name: "Gym SA", caes: ["93130", "47640"], activity: "Gym" }, T0);
      expect(await s.getMerchant(NIF_1)).toEqual({ name: "Gym SA", caes: ["93130", "47640"], activity: "Gym" });
      expect(await s.queuePosition(NIF_1)).toBeNull();
      await s.saveMerchant(NIF_2, { name: "", caes: [], activity: "" }, T0);
      expect(await s.getMerchant(NIF_2)).toEqual({ name: "", caes: [], activity: "" });
    });

    test("queue order, cap, retry and give-up", async () => {
      const s = await make();
      expect(await s.enqueueNif(NIF_2, T0, 2)).toBe(true);
      expect(await s.enqueueNif(NIF_1, after(1), 2)).toBe(true);
      expect(await s.enqueueNif(NIF_1, after(5), 2)).toBe(true);
      expect(await s.enqueueNif("500000050", after(2), 2)).toBe(false);
      expect(await s.queuePosition(NIF_2)).toBe(1);
      expect(await s.queuePosition(NIF_1)).toBe(2);
      expect(await s.nextNifJob(after(3))).toBe(NIF_2);
      await s.failNifJob(NIF_2, after(3), after(300), 2);
      expect(await s.nextNifJob(after(10))).toBe(NIF_1);
      expect(await s.nextNifJob(after(400))).toBe(NIF_2);
      await s.failNifJob(NIF_2, after(400), after(700), 2);
      expect(await s.queuePosition(NIF_2)).toBeNull();
    });

    test("nif.pt slots honour gap, hourly and daily limits", async () => {
      const s = await make();
      expect(await s.nifWaitSeconds(T0, limits)).toBe(0);
      expect(await s.reserveNifSlot(T0, limits)).toBe(true);
      expect(await s.reserveNifSlot(after(30), limits)).toBe(false);
      expect(await s.nifWaitSeconds(after(30), limits)).toBe(30);
      expect(await s.reserveNifSlot(after(61), limits)).toBe(true);
      expect(await s.reserveNifSlot(after(130), limits)).toBe(false);
      expect(await s.nifWaitSeconds(after(130), limits)).toBe(3600 - 130);
      expect(await s.reserveNifSlot(after(3700), limits)).toBe(true);
      expect(await s.reserveNifSlot(after(7400), limits)).toBe(false);
    });

    test("Jev cache by hash with an expiry floor", async () => {
      const s = await make();
      const hash = "a".repeat(64);
      expect(await s.getJev(hash, T0)).toBeNull();
      await s.putJev(hash, answers, T0);
      expect(await s.getJev(hash, after(-10))).toEqual(answers);
      expect(await s.getJev(hash, after(10))).toBeNull();
    });

    test("salt is stable within a day, counters and spend are atomic increments", async () => {
      const s = await make();
      const salt = await s.dailySalt("2026-10-27");
      expect(salt).toMatch(/^[0-9a-f]{64}$/);
      expect(await s.dailySalt("2026-10-27")).toBe(salt);
      expect(await s.dailySalt("2026-10-28")).not.toBe(salt);
      expect(await Promise.all([s.bumpInstall("2026-10-27", "k"), s.bumpInstall("2026-10-27", "k"), s.bumpInstall("2026-10-27", "k")]).then((r) => r.sort())).toEqual([1, 2, 3]);
      expect(await s.bumpInstall("2026-10-27", "other")).toBe(1);

      expect(await s.reserveSpend("2026-10-27", 0.01, 0.02)).toBe(true);
      expect(await s.reserveSpend("2026-10-27", 0.01, 0.02)).toBe(true);
      expect(await s.reserveSpend("2026-10-27", 0.01, 0.02)).toBe(false);
      expect(await s.reserveSpend("2026-10-28", 0.5, 0.2)).toBe(false);
      expect(await s.reserveSpend("2026-10-28", 0.1, 0.2)).toBe(true);
    });

    test("events add up; cleanup drops old salts and counters", async () => {
      const s = await make();
      await s.addEvents("2026-10-26", { runs_started: 2, rows_shown: 50 });
      await s.addEvents("2026-10-26", { runs_started: 3 });
      await s.dailySalt("2026-10-26");
      await s.bumpInstall("2026-10-26", "old");
      await s.cleanup("2026-10-27", T0);
      expect(await s.bumpInstall("2026-10-26", "old")).toBe(1);
    });

    test("cleanup purges Jev answers after 90 days and merchants not refreshed in 12 months", async () => {
      const s = await make();
      const days = (n: number) => after(-n * 86_400);
      const [oldHash, newHash] = ["b".repeat(64), "c".repeat(64)];
      await s.putJev(oldHash, answers, days(91));
      await s.putJev(newHash, answers, days(89));
      const m = { name: "Gym SA", caes: ["93130"], activity: "Gym" };
      await s.saveMerchant(NIF_1, m, days(370));
      await s.saveMerchant(NIF_2, m, days(360));
      await s.cleanup("2026-10-27", T0);
      expect(await s.getJev(oldHash, days(400))).toBeNull();
      expect(await s.getJev(newHash, days(400))).toEqual(answers);
      expect(await s.getMerchant(NIF_1)).toBeNull();
      expect(await s.getMerchant(NIF_2)).toEqual(m);
    });
  });
}

storageContract("memory", async () => new MemoryStorage());
storageContract("postgres", async () => {
  await sql.unsafe("truncate merchants, nif_queue, nif_calls, jev_cache, daily_salt, install_usage, daily_spend, event_totals; update flags set decide = true, autofill = true, message = null");
  return pg;
});

describe("postgres specifics", () => {
  test("flags row is read, message sanitised", async () => {
    await sql`update flags set decide = false, autofill = false, message = ${JSON.stringify({ pt: "Olá", en: "Hi", selector: "#x" })}::jsonb`;
    expect(await pg.getFlags()).toEqual({ decide: false, autofill: false, message: { pt: "Olá", en: "Hi" } });
    await sql`update flags set message = ${JSON.stringify({ selector: "#x" })}::jsonb`;
    expect((await pg.getFlags()).message).toBeNull();
    await sql`update flags set decide = true, autofill = true, message = null`;
  });

  test("event totals land in the table", async () => {
    await sql`truncate event_totals`;
    await pg.addEvents("2026-10-26", { runs_started: 2, rows_shown: 50 });
    await pg.addEvents("2026-10-26", { runs_started: 3 });
    const rows = await sql`select metric, count::int as n from event_totals order by metric`;
    expect(rows.map((r: any) => [r.metric, r.n])).toEqual([["rows_shown", 50], ["runs_started", 5]]);
  });

  test("cleanup deletes yesterday's salt and counters only", async () => {
    await sql`truncate daily_salt, install_usage`;
    await pg.dailySalt("2026-10-26");
    await pg.dailySalt("2026-10-27");
    await pg.bumpInstall("2026-10-26", "old");
    await pg.bumpInstall("2026-10-27", "new");
    await pg.cleanup("2026-10-27", T0);
    expect((await sql`select day::text from daily_salt`).map((r: any) => r.day)).toEqual(["2026-10-27"]);
    expect((await sql`select install_key from install_usage`).map((r: any) => r.install_key)).toEqual(["new"]);
  });

  test("the whole app runs on Postgres: one lookup, cache, caps, nothing identifying stored", async () => {
    await sql.unsafe("truncate merchants, nif_queue, nif_calls, jev_cache, daily_salt, install_usage, daily_spend, event_totals");
    const t = setup(pg, { INSTALL_DAILY_CAP: "4", DAILY_SPEND_EUR: "0.02", JEV_CALL_COST_EUR: "0.01" });
    const mixed = { vatShares: { "6": 0.5, "23": 0.5 } };

    const first: any = await (await t.decide(t.payload(NIF_1, mixed))).json();
    expect(first).toMatchObject({ code: "C11", action: "auto", caeKnown: true, cached: false });
    const second: any = await (await t.decide(t.payload(NIF_1, mixed))).json();
    expect(second.cached).toBe(true);
    expect(t.upstream.state.nifCalls).toEqual([NIF_1]);
    expect(t.upstream.state.jevCalls).toHaveLength(1);

    const queued: any = await (await t.decide(t.payload(NIF_2, mixed))).json();
    expect(queued).toMatchObject({ caeKnown: false, action: "ask" });
    expect((await sql`select nif from nif_queue`).map((r: any) => r.nif)).toEqual([NIF_2]);

    expect((await t.decide(t.payload(NIF_1, mixed))).status).toBe(200);
    const capped = await t.decide(t.payload(NIF_1, mixed));
    expect(capped.status).toBe(429);
    expect(((await capped.json()) as any).error).toBe("install_cap");

    const other = "33333333-3333-4333-8333-333333333333";
    expect((await t.decide(t.payload(NIF_1, { vatShares: { "6": 0.3, "23": 0.7 } }), other)).status).toBe(200);
    const overSpend = await t.decide(t.payload(NIF_1, { vatShares: { "6": 0.2, "23": 0.8 } }), other);
    expect(overSpend.status).toBe(429);
    expect(((await overSpend.json()) as any).error).toBe("global_cap");

    const stored = JSON.stringify(await sql`select * from install_usage`) + JSON.stringify(await sql`select * from daily_salt`);
    expect(stored).not.toContain(INSTALL_A);
    expect(stored).not.toContain(other);
    const [spend] = await sql`select calls::int as calls, cost_eur::float as cost from daily_spend`;
    expect(spend).toEqual({ calls: 2, cost: 0.02 });
  });

  test("events through the app", async () => {
    await sql`truncate event_totals`;
    const t = setup(pg);
    const res = await t.call("/v1/events", { body: { v: 1, day: "2026-10-26", counts: { runs_started: 1, second_pass: 1 } } });
    expect(res.status).toBe(200);
    expect((await sql`select count(*)::int as n from event_totals`)[0].n).toBe(2);
  });
});
