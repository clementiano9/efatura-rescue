import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { migrate } from "./migrate.ts";
import { MemoryStorage } from "./memory.ts";
import { PostgresStorage } from "./postgres.ts";
import type { Storage } from "./storage.ts";
import { stripeSignature } from "./pay.ts";
import { INSTALL_A, NIF_1, NIF_2, NIF_3, setup } from "./testkit.ts";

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
  expect(await migrate(sql)).toEqual(["001_init.sql", "002_abuse.sql", "003_pay.sql"]);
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
      ["daily_salt", "daily_spend", "event_totals", "flags", "install_usage", "jev_cache", "merchants", "nif_calls", "nif_queue", "pay_daily", "schema_migrations", "unlocks"].sort(),
    );
    for (const t of tables) expect(t.relrowsecurity).toBe(true);
    const [{ n }] = await sql`select count(*)::int as n from pg_policies`;
    expect(n).toBe(0);
  });

  test("no column can hold an IP address, request body or raw install ID", async () => {
    const cols = (await sql`select column_name from information_schema.columns where table_schema = 'public'`).map((c: any) => c.column_name);
    for (const banned of ["ip", "body", "install_id", "user_agent", "headers", "bucket", "prefix", "network", "pass", "since"]) expect(cols).not.toContain(banned);
  });

  test("no column of the payment tables can hold an email, a raw code or an install ID", async () => {
    const cols = (await sql`select column_name from information_schema.columns where table_schema = 'public' and table_name in ('unlocks', 'pay_daily')`).map((c: any) => c.column_name);
    expect(cols.sort()).toEqual(["activations", "chargebacks", "code_hash", "created_at", "day", "mailed", "paid", "paid_at", "recovery_succeeded", "refunds", "sales_cents", "season", "status", "stripe_session_id"].sort());
  });

  test("003 adds the paid spend pool and keeps the other pools", async () => {
    const old = await PGlite.create();
    try {
      await old.exec(await Bun.file(`${import.meta.dir}/migrations/001_init.sql`).text());
      await old.exec(await Bun.file(`${import.meta.dir}/migrations/002_abuse.sql`).text());
      await old.exec("insert into daily_spend (day, pool, calls, cost_eur) values ('2026-10-27', 'known', 1, 0.01)");
      await old.exec(await Bun.file(`${import.meta.dir}/migrations/003_pay.sql`).text());
      await old.exec("insert into daily_spend (day, pool, calls, cost_eur) values ('2026-10-27', 'paid', 1, 0.01)");
      expect((await old.query("select pool from daily_spend order by pool")).rows).toEqual([{ pool: "known" }, { pool: "paid" }]);
      await expect(old.exec("insert into daily_spend (day, pool) values ('2026-10-27', 'vip')")).rejects.toThrow();
      await expect(old.exec("insert into unlocks (code_hash, season, created_at) values ('abc', '2027', now())")).rejects.toThrow();
      await expect(old.exec(`insert into unlocks (code_hash, season, status, created_at) values ('${"a".repeat(64)}', '2027', 'gifted', now())`)).rejects.toThrow();
    } finally {
      await old.close();
    }
  });

  test("002 keeps existing rows: old spend becomes the open pool, old queue entries the known lane", async () => {
    const old = await PGlite.create();
    try {
      await old.exec(await Bun.file(`${import.meta.dir}/migrations/001_init.sql`).text());
      await old.exec("insert into nif_queue (nif, enqueued_at, next_attempt_at) values ('500000010', now(), now()); insert into daily_spend (day, calls, cost_eur) values ('2026-10-27', 3, 0.03);");
      await old.exec(await Bun.file(`${import.meta.dir}/migrations/002_abuse.sql`).text());
      expect((await old.query("select lane from nif_queue")).rows).toEqual([{ lane: "known" }]);
      expect((await old.query("select pool, calls from daily_spend")).rows).toEqual([{ pool: "open", calls: 3 }]);
      await old.exec("insert into daily_spend (day, pool, calls, cost_eur) values ('2026-10-27', 'known', 1, 0.01)");
      await expect(old.exec("insert into daily_spend (day, pool, calls, cost_eur) values ('2026-10-27', 'known', 1, 0.01)")).rejects.toThrow();
      await expect(old.exec("insert into daily_spend (day, pool) values ('2026-10-27', 'vip')")).rejects.toThrow();
      await expect(old.exec("insert into nif_queue (nif, enqueued_at, next_attempt_at, lane) values ('500000027', now(), now(), 'vip')")).rejects.toThrow();
    } finally {
      await old.close();
    }
  });
});

const limits = { gapSeconds: 60, perHour: 2, perDay: 3, knownShare: 0.7 };
const T0 = new Date("2026-10-27T10:00:00Z");
const after = (s: number) => new Date(T0.getTime() + s * 1000);
const answers = { category: { choice: "C11", probabilities: { C11: 0.9, C99: 0.1 }, confidence: 0.9 } };

function storageContract(name: string, make: () => Promise<Storage>) {
  describe(`storage contract: ${name}`, () => {
    test("flags default on, merchants round-trip and leave the queue", async () => {
      const s = await make();
      expect(await s.getFlags()).toEqual({ decide: true, autofill: true, message: null });
      expect(await s.getMerchant(NIF_1)).toBeNull();
      expect(await s.enqueueNif(NIF_1, T0, "known", 10)).toBe(true);
      expect(await s.queuePosition(NIF_1)).toBe(1);
      await s.saveMerchant(NIF_1, { name: "Gym SA", caes: ["93130", "47640"], activity: "Gym" }, T0);
      expect(await s.getMerchant(NIF_1)).toEqual({ name: "Gym SA", caes: ["93130", "47640"], activity: "Gym" });
      expect(await s.queuePosition(NIF_1)).toBeNull();
      await s.saveMerchant(NIF_2, { name: "", caes: [], activity: "" }, T0);
      expect(await s.getMerchant(NIF_2)).toEqual({ name: "", caes: [], activity: "" });
    });

    test("queue order, cap, retry and give-up", async () => {
      const s = await make();
      expect(await s.enqueueNif(NIF_2, T0, "known", 2)).toBe(true);
      expect(await s.enqueueNif(NIF_1, after(1), "known", 2)).toBe(true);
      expect(await s.enqueueNif(NIF_1, after(5), "known", 2)).toBe(true);
      expect(await s.enqueueNif("500000050", after(2), "known", 2)).toBe(false);
      expect(await s.queuePosition(NIF_2)).toBe(1);
      expect(await s.queuePosition(NIF_1)).toBe(2);
      expect(await s.nextNifJob(after(3), "known")).toBe(NIF_2);
      await s.failNifJob(NIF_2, after(3), after(300), 2);
      expect(await s.nextNifJob(after(10), "known")).toBe(NIF_1);
      expect(await s.nextNifJob(after(400), "known")).toBe(NIF_2);
      await s.failNifJob(NIF_2, after(400), after(700), 2);
      expect(await s.queuePosition(NIF_2)).toBeNull();
    });

    test("nif.pt slots honour gap, hourly and daily limits", async () => {
      const s = await make();
      expect(await s.nifWaitSeconds(T0, limits)).toBe(0);
      expect(await s.reserveNifSlot(T0, limits, "known")).toBe(true);
      expect(await s.reserveNifSlot(after(30), limits, "known")).toBe(false);
      expect(await s.nifWaitSeconds(after(30), limits)).toBe(30);
      expect(await s.reserveNifSlot(after(61), limits, "known")).toBe(true);
      expect(await s.reserveNifSlot(after(130), limits, "known")).toBe(false);
      expect(await s.nifWaitSeconds(after(130), limits)).toBe(3600 - 130);
      expect(await s.reserveNifSlot(after(3700), limits, "known")).toBe(true);
      expect(await s.reserveNifSlot(after(7400), limits, "known")).toBe(false);
    });

    test("due jobs come in nextNifJob order, only when their retry time has come, up to the limit", async () => {
      const s = await make();
      await s.enqueueNif(NIF_2, T0, "known", 10);
      await s.enqueueNif(NIF_1, after(1), "known", 10);
      await s.enqueueNif(NIF_3, after(2), "known", 10);
      await s.enqueueNif("500000050", after(3), "new", 10);
      await s.failNifJob(NIF_2, after(4), after(300), 3);
      expect(await s.dueNifJobs(after(10), "known", 10)).toEqual([NIF_1, NIF_3]);
      expect(await s.dueNifJobs(after(10), "known", 1)).toEqual([NIF_1]);
      expect(await s.dueNifJobs(after(400), "known", 10)).toEqual([NIF_2, NIF_1, NIF_3]);
      expect(await s.dueNifJobs(after(10), "new", 10)).toEqual(["500000050"]);
      expect(await s.nifDue(NIF_2, after(10))).toBe(false);
      expect(await s.nifDue(NIF_2, after(400))).toBe(true);
      expect(await s.nifDue("500000069", after(400))).toBe(false);
    });

    test("with no gap, reservations in the same millisecond all succeed until the hourly or daily limit", async () => {
      const s = await make();
      const flat = { gapSeconds: 0, perHour: 3, perDay: 4, knownShare: 0.7 };
      const same = await Promise.all([1, 2, 3, 4].map(() => s.reserveNifSlot(T0, flat, "known")));
      expect(same.filter(Boolean)).toHaveLength(3);
      expect(await s.reserveNifSlot(after(3700), flat, "known")).toBe(true);
      expect(await s.reserveNifSlot(after(3701), flat, "known")).toBe(false);
    });

    test("with a gap, only one of two reservations in the same millisecond wins", async () => {
      const s = await make();
      const same = await Promise.all([s.reserveNifSlot(T0, limits, "known"), s.reserveNifSlot(T0, limits, "known")]);
      expect(same.filter(Boolean)).toHaveLength(1);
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

      expect(await s.reserveSpend("2026-10-27", 0.01, 0.02, "open")).toBe(true);
      expect(await s.reserveSpend("2026-10-27", 0.01, 0.02, "open")).toBe(true);
      expect(await s.reserveSpend("2026-10-27", 0.01, 0.02, "open")).toBe(false);
      expect(await s.reserveSpend("2026-10-28", 0.5, 0.2, "open")).toBe(false);
      expect(await s.reserveSpend("2026-10-28", 0.1, 0.2, "open")).toBe(true);
    });

    test("spend pools are counted apart", async () => {
      const s = await make();
      expect(await s.reserveSpend("2026-10-27", 0.01, 0.01, "known")).toBe(true);
      expect(await s.reserveSpend("2026-10-27", 0.01, 0.01, "known")).toBe(false);
      expect(await s.reserveSpend("2026-10-27", 0.01, 0.01, "open")).toBe(true);
      expect(await s.reserveSpend("2026-10-27", 0.01, 0.01, "open")).toBe(false);
      expect(await Promise.all([1, 2, 3].map(() => s.reserveSpend("2026-10-28", 0.01, 0.02, "known"))).then((r) => r.filter(Boolean).length)).toBe(2);
    });

    test("queue lanes: separate caps, known first, a new-lane NIF moves up when a known install asks", async () => {
      const s = await make();
      expect(await s.enqueueNif(NIF_1, T0, "new", 1)).toBe(true);
      expect(await s.enqueueNif(NIF_2, after(1), "new", 1)).toBe(false);
      expect(await s.enqueueNif(NIF_2, after(1), "known", 1)).toBe(true);
      expect(await s.queuePosition(NIF_2)).toBe(1);
      expect(await s.queuePosition(NIF_1)).toBe(2);
      expect(await s.nextNifJob(after(2), "known")).toBe(NIF_2);
      expect(await s.nextNifJob(after(2), "new")).toBe(NIF_1);

      expect(await s.enqueueNif(NIF_1, after(3), "known", 1)).toBe(true);
      expect(await s.nextNifJob(after(4), "known")).toBe(NIF_1);
      expect(await s.nextNifJob(after(4), "new")).toBeNull();
      expect(await s.enqueueNif(NIF_1, after(5), "new", 1)).toBe(true);
      expect(await s.nextNifJob(after(6), "new")).toBeNull();
    });

    test("the lane cap holds when many requests enqueue at once", async () => {
      const s = await make();
      const nifs = ["500000030", "500000031", "500000032", "500000033", "500000034", "500000035"];
      const results = await Promise.all(nifs.map((nif) => s.enqueueNif(nif, T0, "new", 2)));
      expect(results.filter(Boolean)).toHaveLength(2);
      const k = await make();
      const known = await Promise.all(nifs.map((nif) => k.enqueueNif(nif, T0, "known", 3)));
      expect(known.filter(Boolean)).toHaveLength(3);
    });

    test("the new lane may use only the share of daily nif.pt calls that the known lane does not keep", async () => {
      const s = await make();
      const wide = { gapSeconds: 60, perHour: 100, perDay: 10, knownShare: 0.7 };
      for (let i = 0; i < 3; i++) expect(await s.reserveNifSlot(after(i * 61), wide, "new")).toBe(true);
      expect(await s.reserveNifSlot(after(3 * 61), wide, "new")).toBe(false);
      expect(await s.nifWaitSeconds(after(3 * 61), wide, "new")).toBeGreaterThan(80_000);
      expect(await s.nifWaitSeconds(after(3 * 61), wide, "known")).toBe(0);
      expect(await s.reserveNifSlot(after(3 * 61), wide, "known")).toBe(true);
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

    test("unlocks: pending, paid once, activations capped, revoked once, failed and retried", async () => {
      const s = await make();
      const h = "a".repeat(64);
      expect(await s.getUnlock(h)).toBeNull();
      expect(await s.unlockStatusByPrefix(h.slice(0, 16), "2027")).toBeNull();
      expect(await s.startUnlock(h, "2027", "cs_1", T0)).toBe("ok");
      expect(await s.startUnlock(h, "2027", "cs_2", after(5))).toBe("ok");
      expect(await s.getUnlock(h)).toEqual({ status: "pending", season: "2027", activations: 0, sessionId: "cs_2" });
      expect(await s.activateUnlock(h, 3)).toBeNull();

      await s.markFailed(h);
      expect((await s.getUnlock(h))!.status).toBe("failed");
      expect(await s.startUnlock(h, "2027", "cs_3", after(10))).toBe("ok");

      expect(await s.markPaid(h, "2027", "cs_3", after(20), 399)).toBe(true);
      expect(await s.markPaid(h, "2027", "cs_3", after(21), 399)).toBe(false);
      expect(await s.startUnlock(h, "2027", "cs_4", after(22))).toBe("paid");
      expect(await s.unlockStatusByPrefix(h.slice(0, 16), "2027")).toBe("paid");
      expect(await s.unlockStatusByPrefix(h.slice(0, 16), "2026")).toBeNull();
      expect(await s.paidSessions("2026-10-27")).toEqual(["cs_3"]);
      expect(await s.paidSessions("2026-10-28")).toEqual([]);

      const taken = await Promise.all([1, 2, 3, 4, 5].map(() => s.activateUnlock(h, 3)));
      expect(taken.filter((n) => n !== null).sort()).toEqual([1, 2, 3]);
      expect((await s.getUnlock(h))!.activations).toBe(3);

      expect(await s.revokeUnlock(h, "refunds", after(30))).toBe(true);
      expect(await s.revokeUnlock(h, "refunds", after(31))).toBe(false);
      expect(await s.markPaid(h, "2027", "cs_5", after(32), 399)).toBe(false);
      expect(await s.startUnlock(h, "2027", "cs_6", after(33))).toBe("revoked");
      expect(await s.activateUnlock(h, 9)).toBeNull();
      expect(await s.paidSessions("2026-10-27")).toEqual([]);
      expect(await s.getPayStats("2026-10-27")).toEqual({ paid: 1, recovery_succeeded: 0, sales_cents: 399, refunds: 1, chargebacks: 0 });

      const other = "b".repeat(64);
      expect(await s.markPaid(other, "2027", "cs_9", after(40), 399)).toBe(true);
      expect(await s.revokeUnlock(other, "chargebacks", after(41))).toBe(true);
      expect((await s.getPayStats("2026-10-27")).chargebacks).toBe(1);
    });

    test("pay stats add up per day, the sales email is claimed once and can be released, stale pending unlocks are dropped", async () => {
      const s = await make();
      expect(await s.getPayStats("2026-10-26")).toEqual({ paid: 0, recovery_succeeded: 0, sales_cents: 0, refunds: 0, chargebacks: 0 });
      await s.addPayStats("2026-10-26", { recovery_succeeded: 1 });
      await s.addPayStats("2026-10-26", { recovery_succeeded: 2, sales_cents: 50 });
      expect(await s.getPayStats("2026-10-26")).toMatchObject({ recovery_succeeded: 3, sales_cents: 50 });

      const claims = await Promise.all([1, 2, 3].map(() => s.claimSalesMail("2026-10-26")));
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await s.claimSalesMail("2026-10-26")).toBe(false);
      await s.releaseSalesMail("2026-10-26");
      expect(await s.claimSalesMail("2026-10-26")).toBe(true);
      expect(await s.getPayStats("2026-10-26")).toMatchObject({ recovery_succeeded: 3, sales_cents: 50 });

      const stale = "c".repeat(64);
      const fresh = "d".repeat(64);
      const paid = "e".repeat(64);
      await s.startUnlock(stale, "2027", "cs_s", after(-31 * 86_400));
      await s.startUnlock(fresh, "2027", "cs_f", after(-29 * 86_400));
      await s.markPaid(paid, "2027", "cs_p", after(-30 * 86_400), 399);
      await s.cleanup("2026-10-27", T0);
      expect(await s.getUnlock(stale)).toBeNull();
      expect((await s.getUnlock(fresh))!.status).toBe("pending");
      expect((await s.getUnlock(paid))!.status).toBe("paid");
    });

    test("paid and revoked unlocks are purged 12 months after the season ends, on 1 January two years on", async () => {
      const s = await make();
      const [paid, revoked, next] = ["1".repeat(64), "2".repeat(64), "3".repeat(64)];
      await s.markPaid(paid, "2027", "cs_a", T0, 399);
      await s.markPaid(revoked, "2027", "cs_b", T0, 399);
      await s.revokeUnlock(revoked, "refunds", T0);
      await s.markPaid(next, "2028", "cs_c", T0, 399);
      await s.cleanup("2028-12-31", new Date("2028-12-31T23:59:59Z"));
      expect(await s.getUnlock(paid)).not.toBeNull();
      expect(await s.getUnlock(revoked)).not.toBeNull();
      await s.cleanup("2029-01-01", new Date("2029-01-01T00:00:00Z"));
      expect(await s.getUnlock(paid)).toBeNull();
      expect(await s.getUnlock(revoked)).toBeNull();
      expect(await s.getUnlock(next)).not.toBeNull();
    });

    test("the paid spend pool is counted apart", async () => {
      const s = await make();
      expect(await s.reserveSpend("2026-10-27", 0.01, 0.01, "paid")).toBe(true);
      expect(await s.reserveSpend("2026-10-27", 0.01, 0.01, "paid")).toBe(false);
      expect(await s.reserveSpend("2026-10-27", 0.01, 0.01, "open")).toBe(true);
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
  await sql.unsafe("truncate merchants, nif_queue, nif_calls, jev_cache, daily_salt, install_usage, daily_spend, event_totals, unlocks, pay_daily; update flags set decide = true, autofill = true, message = null");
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
    const t = setup(pg, { INSTALL_DAILY_CAP: "4", DAILY_SPEND_EUR: "0.02", JEV_CALL_COST_EUR: "0.01", KNOWN_POOL_SHARE: "0.5" });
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
    expect(overSpend.status).toBe(200);
    expect(((await overSpend.json()) as any)).toMatchObject({ action: "ask", limited: "budget" });

    const stored = JSON.stringify(await sql`select * from install_usage`) + JSON.stringify(await sql`select * from daily_salt`);
    expect(stored).not.toContain(INSTALL_A);
    expect(stored).not.toContain(other);
    const spend = await sql`select pool, calls::int as calls, cost_eur::float as cost from daily_spend order by pool`;
    expect(spend.map((r: any) => ({ ...r }))).toEqual([{ pool: "known", calls: 1, cost: 0.01 }, { pool: "open", calls: 1, cost: 0.01 }]);
  });

  test("paid mode runs on Postgres: back-to-back merchants in the same millisecond, a slow call that finishes in the background, a pump that drains several jobs", async () => {
    await sql.unsafe("truncate merchants, nif_queue, nif_calls, jev_cache, daily_salt, install_usage, daily_spend, event_totals");
    const t = setup(pg, { NIFPT_PAID: "true", NIFPT_INLINE_MS: "50" });

    const decide = async (nif: string) => (await (await t.decide(t.payload(nif))).json()) as any;
    expect(await decide(NIF_1)).toMatchObject({ caeKnown: true, caes: ["93130"] });
    expect(await decide(NIF_2)).toMatchObject({ caeKnown: true, caes: ["93130"] });
    expect(t.upstream.state.nifCalls).toEqual([NIF_1, NIF_2]);
    expect((await sql`select count(distinct at)::int as n from nif_calls`)[0].n).toBe(2);
    expect((await sql`select count(*)::int as n from nif_queue`)[0].n).toBe(0);

    t.upstream.state.nifDelayMs = 200;
    expect(await decide(NIF_3)).toMatchObject({ caeKnown: false });
    await Bun.sleep(350);
    expect(await decide(NIF_3)).toMatchObject({ caeKnown: true });
    expect(t.upstream.state.nifCalls).toEqual([NIF_1, NIF_2, NIF_3]);

    t.upstream.state.nifDelayMs = 0;
    const queued = Array.from({ length: 8 }, (_, i) => `50000010${i}`);
    for (const nif of queued) await pg.enqueueNif(nif, new Date(t.clock.ms), "known", 10);
    await t.app.nif.pump();
    expect(t.upstream.state.nifCalls.slice(3).sort()).toEqual(queued);
    expect((await sql`select count(*)::int as n from nif_queue`)[0].n).toBe(0);
    expect((await sql`select count(*)::int as n from merchants`)[0].n).toBe(11);
  });

  test("the abuse controls run on Postgres: lanes, pools and an anonymous caller", async () => {
    await sql.unsafe("truncate merchants, nif_queue, nif_calls, jev_cache, daily_salt, install_usage, daily_spend, event_totals");
    const t = setup(pg, { NIFPT_KEY: "", DAILY_SPEND_EUR: "0.02", KNOWN_POOL_SHARE: "0.5" });
    const mixed = { vatShares: { "6": 0.5, "23": 0.5 } };

    const fresh = "44444444-4444-4444-8444-444444444444";
    expect(((await (await t.decide(t.payload(NIF_1, mixed), fresh, { passAgeDays: 0 })).json()) as any).caeKnown).toBe(false);
    expect(((await (await t.decide(t.payload(NIF_2, mixed), INSTALL_A)).json()) as any).caeKnown).toBe(false);
    const anon = (await (await t.decide(t.payload("500000100"), "55555555-5555-4555-8555-555555555555", { pass: null })).json()) as any;
    expect(anon).toMatchObject({ caeKnown: true, limited: "pass" });
    const unknownToAnon = (await (await t.decide(t.payload(NIF_3), "55555555-5555-4555-8555-555555555555", { pass: null })).json()) as any;
    expect(unknownToAnon).toMatchObject({ caeKnown: false, limited: "pass" });
    expect((await sql`select nif, lane from nif_queue order by nif`).map((r: any) => [r.nif, r.lane])).toEqual([[NIF_1, "new"], [NIF_2, "known"]]);

    await t.decide(t.payload(NIF_1, mixed), INSTALL_A);
    expect((await sql`select lane from nif_queue where nif = ${NIF_1}`)[0].lane).toBe("known");
    expect((await sql`select count(*)::int as n from daily_spend`)[0].n).toBe(0);
  });

  test("payments run on Postgres: checkout, webhook, unlock, paid pool, refund, daily email", async () => {
    await sql.unsafe("truncate merchants, nif_queue, nif_calls, jev_cache, daily_salt, install_usage, daily_spend, event_totals, unlocks, pay_daily");
    const t = setup(pg, {
      FLAG_PAY: "true", PASS_TOKEN_SECRET: "test-token-secret-0123456789abcdef", STRIPE_SECRET_KEY: "sk_test_proxy", STRIPE_WEBHOOK_SECRET: "whsec_test_000000000000",
      RESEND_API_KEY: "re_x", MAIL_FROM: "a@b.pt", OWNER_EMAIL: "owner@example.com", DAILY_SPEND_EUR: "0.01", KNOWN_POOL_SHARE: "0.5", PAID_POOL_EUR: "0.02",
    });
    const code = "ABCD-EFGH-JKMN-PQRS";
    const send = (event: object) => {
      const raw = JSON.stringify(event);
      return t.call("/v1/stripe/webhook", { raw, origin: null, ip: null, headers: { "Stripe-Signature": stripeSignature("whsec_test_000000000000", raw, Math.floor(t.clock.ms / 1000)) } });
    };

    expect((await t.call("/v1/checkout", { body: { code, lang: "pt" } })).status).toBe(200);
    const session = [...t.upstream.state.sessions.values()][0];
    expect(((await (await t.call(`/v1/unlock?code=${code}`)).json()) as any).status).toBe("open");
    Object.assign(session, { payment_status: "paid", customer_details: { email: "ana@example.com", name: "Ana", address: { country: "PT" } } });
    expect((await send({ id: "e1", type: "checkout.session.completed", data: { object: session } })).status).toBe(200);
    expect((await send({ id: "e1", type: "checkout.session.completed", data: { object: session } })).status).toBe(200);
    const unlocked: any = await (await t.call(`/v1/unlock?code=${code}`)).json();
    expect(unlocked.status).toBe("paid");

    const mixed = { vatShares: { "6": 0.5, "23": 0.5 } };
    expect((await sql`select count(*)::int as n from daily_spend`)[0].n).toBe(0);
    const free: any = await (await t.decide({ ...t.payload(NIF_1, mixed), paid: unlocked.token }, INSTALL_A)).json();
    expect(free).toMatchObject({ code: "C11", paid: true });
    const spend = await sql`select pool, calls::int as calls from daily_spend`;
    expect(spend.map((r: any) => ({ ...r }))).toEqual([{ pool: "paid", calls: 1 }]);

    expect((await sql`select code_hash, status, activations::int as activations from unlocks`).map((r: any) => ({ status: r.status, activations: r.activations }))).toEqual([{ status: "paid", activations: 1 }]);
    expect(JSON.stringify(await sql`select * from unlocks`) + JSON.stringify(await sql`select * from pay_daily`)).not.toMatch(/ABCDEFGH|ana@example|owner@/);
    expect((await sql`select paid::int as paid, sales_cents::int as cents from pay_daily where day = '2026-10-27'`)[0]).toEqual({ paid: 1, cents: 399 });

    await send({ id: "e2", type: "charge.refunded", data: { object: { id: "ch_1", refunded: true, payment_intent: session.payment_intent } } });
    expect((await t.call(`/v1/unlock?code=${code}`)).status).toBe(410);

    t.clock.ms = Date.parse("2026-10-28T00:10:00Z");
    expect(await t.app.pay.dailyReport()).toBe(1);
    expect(await t.app.pay.dailyReport()).toBe(0);
    expect(t.upstream.state.mails[0].text).toContain("Reembolsos: 1");
  });

  test("events through the app", async () => {
    await sql`truncate event_totals`;
    const t = setup(pg);
    const res = await t.call("/v1/events", { body: { v: 1, day: "2026-10-26", counts: { runs_started: 1, second_pass: 1 } } });
    expect(res.status).toBe(200);
    expect((await sql`select count(*)::int as n from event_totals`)[0].n).toBe(2);

    await sql`truncate event_totals`;
    await t.call("/v1/events", { body: { v: 1, day: "2026-10-26", counts: { paywall_shown: 3, corrected_to: { C05: 2 }, limited_by: { budget: 1 } } } });
    expect((await sql`select metric, count::int as n from event_totals order by metric`).map((r: any) => [r.metric, r.n])).toEqual([["corrected_to:C05", 2], ["limited_by:budget", 1], ["paywall_shown", 3]]);
  });
});
