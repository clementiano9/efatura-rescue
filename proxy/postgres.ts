import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { DEFAULT_FLAGS, JEV_KEEP_DAYS, MERCHANT_KEEP_MONTHS, cleanMessage, laneLimits, waitSeconds, type Flags, type JevAnswers, type Lane, type Merchant, type NifLimits, type Pool, type Storage } from "./storage.ts";

// Serialises queue inserts so the lane cap holds under concurrent requests.
const QUEUE_LOCK = "7301";

const asJson = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

export class PostgresStorage implements Storage {
  constructor(readonly sql: SQL) {}

  static connect(url: string, options: Record<string, unknown> = {}) {
    return new PostgresStorage(new SQL(url, { max: 4, idleTimeout: 20, connectionTimeout: 10, ...options }));
  }

  close() {
    return this.sql.close();
  }

  async getFlags(): Promise<Flags> {
    const [row] = await this.sql`select decide, autofill, message from flags where id = 1`;
    if (!row) return { ...DEFAULT_FLAGS };
    return { decide: Boolean(row.decide), autofill: Boolean(row.autofill), message: cleanMessage(asJson(row.message)) };
  }

  async getMerchant(nif: string): Promise<Merchant | null> {
    const [row] = await this.sql`select name, caes, activity from merchants where nif = ${nif}`;
    return row ? { name: row.name, caes: [...row.caes], activity: row.activity } : null;
  }

  async saveMerchant(nif: string, m: Merchant, at: Date) {
    await this.sql.begin(async (tx) => {
      await tx`
        insert into merchants (nif, name, caes, activity, fetched_at)
        values (${nif}, ${m.name}, ${tx.array(m.caes, "TEXT")}, ${m.activity}, ${at})
        on conflict (nif) do update set name = excluded.name, caes = excluded.caes, activity = excluded.activity, fetched_at = excluded.fetched_at`;
      await tx`delete from nif_queue where nif = ${nif}`;
    });
  }

  async enqueueNif(nif: string, at: Date, lane: Lane, maxInLane: number) {
    await this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${QUEUE_LOCK}::bigint)`;
      if (lane === "known") await tx`update nif_queue set lane = 'known' where nif = ${nif} and lane <> 'known'`;
      await tx`
        insert into nif_queue (nif, enqueued_at, next_attempt_at, lane)
        select ${nif}::text, ${at}::timestamptz, ${at}::timestamptz, ${lane}::text
        where (select count(*) from nif_queue where lane = ${lane}::text) < ${maxInLane}::int
        on conflict (nif) do nothing`;
    });
    return (await this.queuePosition(nif)) !== null;
  }

  async queuePosition(nif: string) {
    const [row] = await this.sql`
      select (select count(*) from nif_queue o
        where ((o.lane <> 'known')::int, o.enqueued_at, o.nif) < ((q.lane <> 'known')::int, q.enqueued_at, q.nif))::int + 1 as pos
      from nif_queue q where q.nif = ${nif}`;
    return row ? Number(row.pos) : null;
  }

  async nextNifJob(at: Date, lane: Lane) {
    const [row] = await this.sql`select nif from nif_queue where lane = ${lane}::text and next_attempt_at <= ${at}::timestamptz order by enqueued_at, nif limit 1`;
    return row ? (row.nif as string) : null;
  }

  async failNifJob(nif: string, _at: Date, retryAt: Date, maxAttempts: number) {
    await this.sql`update nif_queue set attempts = attempts + 1, next_attempt_at = ${retryAt}::timestamptz where nif = ${nif}`;
    await this.sql`delete from nif_queue where nif = ${nif} and attempts >= ${maxAttempts}::int`;
  }

  async reserveNifSlot(at: Date, limits: NifLimits, lane: Lane) {
    const l = laneLimits(limits, lane);
    const rows = await this.sql`
      insert into nif_calls (at)
      select ${at}::timestamptz
      where not exists (select 1 from nif_calls where at > ${at}::timestamptz - make_interval(secs => ${String(l.gapSeconds)}::float8))
        and (select count(*) from nif_calls where at > ${at}::timestamptz - interval '1 hour') < ${l.perHour}::int
        and (select count(*) from nif_calls where at > ${at}::timestamptz - interval '1 day') < ${l.perDay}::int
      on conflict (at) do nothing
      returning at`;
    return rows.length === 1;
  }

  async nifWaitSeconds(at: Date, limits: NifLimits, lane: Lane = "known") {
    const rows = await this.sql`select at from nif_calls where at > ${at}::timestamptz - interval '1 day'`;
    return waitSeconds(rows.map((r: { at: Date }) => new Date(r.at).getTime()), at.getTime(), laneLimits(limits, lane));
  }

  async getJev(hash: string, notBefore: Date): Promise<JevAnswers | null> {
    const [row] = await this.sql`select answers from jev_cache where request_hash = ${hash} and created_at >= ${notBefore}::timestamptz`;
    return row ? (asJson(row.answers) as JevAnswers) : null;
  }

  async putJev(hash: string, answers: JevAnswers, at: Date) {
    await this.sql`
      insert into jev_cache (request_hash, answers, created_at) values (${hash}, ${JSON.stringify(answers)}::jsonb, ${at}::timestamptz)
      on conflict (request_hash) do update set answers = excluded.answers, created_at = excluded.created_at`;
  }

  async dailySalt(day: string) {
    await this.sql`insert into daily_salt (day, salt) values (${day}::date, ${randomBytes(32).toString("hex")}) on conflict (day) do nothing`;
    const [row] = await this.sql`select salt from daily_salt where day = ${day}::date`;
    return row.salt as string;
  }

  async bumpInstall(day: string, key: string) {
    const [row] = await this.sql`
      insert into install_usage (day, install_key, count) values (${day}::date, ${key}, 1)
      on conflict (day, install_key) do update set count = install_usage.count + 1
      returning count`;
    return Number(row.count);
  }

  async reserveSpend(day: string, costEur: number, capEur: number, pool: Pool) {
    const cost = String(costEur);
    const cap = String(capEur);
    const rows = await this.sql`
      insert into daily_spend (day, pool, calls, cost_eur)
      select ${day}::date, ${pool}::text, 1, ${cost}::numeric where ${cost}::numeric <= ${cap}::numeric
      on conflict (day, pool) do update set calls = daily_spend.calls + 1, cost_eur = daily_spend.cost_eur + ${cost}::numeric
      where daily_spend.cost_eur + ${cost}::numeric <= ${cap}::numeric
      returning calls`;
    return rows.length === 1;
  }

  async addEvents(day: string, counts: Record<string, number>) {
    await this.sql.begin(async (tx) => {
      for (const [metric, n] of Object.entries(counts)) {
        await tx`
          insert into event_totals (day, metric, count) values (${day}::date, ${metric}, ${String(n)}::bigint)
          on conflict (day, metric) do update set count = event_totals.count + excluded.count`;
      }
    });
  }

  async cleanup(day: string, at: Date) {
    await this.sql`delete from install_usage where day < ${day}::date`;
    await this.sql`delete from daily_salt where day < ${day}::date`;
    await this.sql`delete from nif_calls where at < ${at}::timestamptz - interval '2 days'`;
    await this.sql`delete from jev_cache where created_at < ${at}::timestamptz - make_interval(days => ${JEV_KEEP_DAYS}::int)`;
    await this.sql`delete from merchants where fetched_at < ${at}::timestamptz - make_interval(months => ${MERCHANT_KEEP_MONTHS}::int)`;
  }
}
