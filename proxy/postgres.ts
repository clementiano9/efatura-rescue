import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { DEFAULT_FLAGS, JEV_KEEP_DAYS, MERCHANT_KEEP_MONTHS, UNLOCK_PENDING_DAYS, UNLOCK_KEEP_MONTHS, ZERO_PAY, cleanMessage, dayOf, laneLimits, waitSeconds, type Flags, type JevAnswers, type Lane, type Merchant, type NifLimits, type PayStats, type Pool, type Storage, type Unlock, type UnlockStatus } from "./storage.ts";

// Serialises queue inserts so the lane cap holds under concurrent requests.
const QUEUE_LOCK = "7301";
// Serialises nif.pt call reservations so the hourly and daily counts are exact.
const CALLS_LOCK = "7302";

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

  async dueNifJobs(at: Date, lane: Lane, limit: number) {
    const rows = await this.sql`select nif from nif_queue where lane = ${lane}::text and next_attempt_at <= ${at}::timestamptz order by enqueued_at, nif limit ${limit}::int`;
    return rows.map((r: { nif: string }) => r.nif);
  }

  async nifDue(nif: string, at: Date) {
    const rows = await this.sql`select 1 from nif_queue where nif = ${nif} and next_attempt_at <= ${at}::timestamptz`;
    return rows.length === 1;
  }

  async nifNextAttempt(nif: string) {
    const [row] = await this.sql`select next_attempt_at from nif_queue where nif = ${nif}`;
    return row ? new Date(row.next_attempt_at) : null;
  }

  async failNifJob(nif: string, _at: Date, retryAt: Date, maxAttempts: number) {
    await this.sql`update nif_queue set attempts = attempts + 1, next_attempt_at = ${retryAt}::timestamptz where nif = ${nif}`;
    await this.sql`delete from nif_queue where nif = ${nif} and attempts >= ${maxAttempts}::int`;
  }

  async reserveNifSlot(at: Date, limits: NifLimits, lane: Lane) {
    const l = laneLimits(limits, lane);
    return this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${CALLS_LOCK}::bigint)`;
      // `at` is the primary key: a reservation in the same millisecond as an earlier one lands one microsecond after it.
      const rows = await tx`
        insert into nif_calls (at)
        select greatest(${at}::timestamptz, coalesce((select max(at) + interval '1 microsecond' from nif_calls), ${at}::timestamptz))
        where (${String(l.gapSeconds)}::float8 <= 0 or not exists (select 1 from nif_calls where at > ${at}::timestamptz - make_interval(secs => ${String(l.gapSeconds)}::float8)))
          and (select count(*) from nif_calls where at > ${at}::timestamptz - interval '1 hour') < ${l.perHour}::int
          and (select count(*) from nif_calls where at > ${at}::timestamptz - interval '1 day') < ${l.perDay}::int
        on conflict (at) do nothing
        returning at`;
      return rows.length === 1;
    });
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

  async getUnlock(hash: string): Promise<Unlock | null> {
    const [row] = await this.sql`select status, season, activations, stripe_session_id from unlocks where code_hash = ${hash}`;
    return row ? { status: row.status as UnlockStatus, season: row.season, activations: Number(row.activations), sessionId: row.stripe_session_id } : null;
  }

  async unlockStatusByPrefix(prefix: string, season: string): Promise<UnlockStatus | null> {
    const [row] = await this.sql`select status from unlocks where left(code_hash, 16) = ${prefix} and season = ${season} limit 1`;
    return row ? (row.status as UnlockStatus) : null;
  }

  async startUnlock(hash: string, season: string, sessionId: string, at: Date) {
    const rows = await this.sql`
      insert into unlocks (code_hash, season, stripe_session_id, status, created_at)
      values (${hash}, ${season}, ${sessionId}, 'pending', ${at}::timestamptz)
      on conflict (code_hash) do update set stripe_session_id = excluded.stripe_session_id, status = 'pending'
        where unlocks.status in ('pending', 'failed')
      returning code_hash`;
    if (rows.length === 1) return "ok" as const;
    const [row] = await this.sql`select status from unlocks where code_hash = ${hash}`;
    return row.status === "revoked" ? ("revoked" as const) : ("paid" as const);
  }

  private async addPay(q: SQL, day: string, d: Partial<PayStats>) {
    const v = { ...ZERO_PAY, ...d };
    await q`
      insert into pay_daily (day, paid, recovery_succeeded, sales_cents, refunds, chargebacks)
      values (${day}::date, ${v.paid}::int, ${v.recovery_succeeded}::int, ${String(v.sales_cents)}::bigint, ${v.refunds}::int, ${v.chargebacks}::int)
      on conflict (day) do update set
        paid = pay_daily.paid + excluded.paid,
        recovery_succeeded = pay_daily.recovery_succeeded + excluded.recovery_succeeded,
        sales_cents = pay_daily.sales_cents + excluded.sales_cents,
        refunds = pay_daily.refunds + excluded.refunds,
        chargebacks = pay_daily.chargebacks + excluded.chargebacks`;
  }

  async markPaid(hash: string, season: string, sessionId: string, at: Date, amountCents: number) {
    return this.sql.begin(async (tx) => {
      const rows = await tx`
        insert into unlocks (code_hash, season, stripe_session_id, status, created_at, paid_at)
        values (${hash}, ${season}, ${sessionId}, 'paid', ${at}::timestamptz, ${at}::timestamptz)
        on conflict (code_hash) do update set status = 'paid', stripe_session_id = excluded.stripe_session_id, paid_at = excluded.paid_at
          where unlocks.status in ('pending', 'failed')
        returning code_hash`;
      if (rows.length !== 1) return false;
      await this.addPay(tx, dayOf(at.getTime()), { paid: 1, sales_cents: amountCents });
      return true;
    });
  }

  async markFailed(hash: string) {
    await this.sql`update unlocks set status = 'failed' where code_hash = ${hash} and status = 'pending'`;
  }

  async revokeUnlock(hash: string, kind: "refunds" | "chargebacks", at: Date) {
    return this.sql.begin(async (tx) => {
      const rows = await tx`update unlocks set status = 'revoked' where code_hash = ${hash} and status <> 'revoked' returning code_hash`;
      if (rows.length !== 1) return false;
      await this.addPay(tx, dayOf(at.getTime()), { [kind]: 1 });
      return true;
    });
  }

  async activateUnlock(hash: string, max: number) {
    const [row] = await this.sql`update unlocks set activations = activations + 1 where code_hash = ${hash} and status = 'paid' and activations < ${max}::int returning activations`;
    return row ? Number(row.activations) : null;
  }

  async addPayStats(day: string, delta: Partial<PayStats>) {
    await this.addPay(this.sql, day, delta);
  }

  async getPayStats(day: string): Promise<PayStats> {
    const [row] = await this.sql`select paid, recovery_succeeded, sales_cents, refunds, chargebacks from pay_daily where day = ${day}::date`;
    if (!row) return { ...ZERO_PAY };
    return { paid: Number(row.paid), recovery_succeeded: Number(row.recovery_succeeded), sales_cents: Number(row.sales_cents), refunds: Number(row.refunds), chargebacks: Number(row.chargebacks) };
  }

  async paidSessions(day: string) {
    const rows = await this.sql`select stripe_session_id from unlocks where status = 'paid' and (paid_at at time zone 'UTC')::date = ${day}::date order by paid_at limit 200`;
    return rows.map((r: { stripe_session_id: string }) => r.stripe_session_id);
  }

  async claimSalesMail(day: string) {
    const rows = await this.sql`
      insert into pay_daily (day, mailed) values (${day}::date, true)
      on conflict (day) do update set mailed = true where pay_daily.mailed = false
      returning day`;
    return rows.length === 1;
  }

  async releaseSalesMail(day: string) {
    await this.sql`update pay_daily set mailed = false where day = ${day}::date`;
  }

  async cleanup(day: string, at: Date) {
    await this.sql`delete from unlocks where status in ('pending', 'failed') and created_at < ${at}::timestamptz - make_interval(days => ${UNLOCK_PENDING_DAYS}::int)`;
    await this.sql`delete from unlocks where status in ('paid', 'revoked') and make_date(season::int + 1, 1, 1) + make_interval(months => ${UNLOCK_KEEP_MONTHS}::int) <= (${at}::timestamptz at time zone 'UTC')::date`;
    await this.sql`delete from install_usage where day < ${day}::date`;
    await this.sql`delete from daily_salt where day < ${day}::date`;
    await this.sql`delete from nif_calls where at < ${at}::timestamptz - interval '2 days'`;
    await this.sql`delete from jev_cache where created_at < ${at}::timestamptz - make_interval(days => ${JEV_KEEP_DAYS}::int)`;
    await this.sql`delete from merchants where fetched_at < ${at}::timestamptz - make_interval(months => ${MERCHANT_KEEP_MONTHS}::int)`;
  }
}
