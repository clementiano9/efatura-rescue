import { describe, expect, test } from "bun:test";
import { COUNT_KEYS, MAP_KEYS, applyEvent, completedDays, dailyBody, dueRetention, emptyState, isEmpty, pruneDays } from "../extension/lib/events.js";

const D1 = "2026-10-26";
const D2 = "2026-10-27";

describe("event totals", () => {
  test("a run adds up per day", () => {
    let s: any = emptyState();
    s = applyEvent(s, "run_start", { pending: 12 }, D1);
    s = applyEvent(s, "run_end", { shown: 12, filled: 9, answered: 3 }, D1);
    s = applyEvent(s, "submit_after_run", { autofilled: 9, corrected: 1 }, D1);
    expect(s.days[D1]).toMatchObject({ runs_started: 1, rows_shown: 12, rows_filled: 9, rows_answered: 3, rows_corrected: 1, second_pass: 0, submit_clicks: 1, pending_le20: 1 });
  });

  test("second pass counts the run after one that had more than 50 pending", () => {
    let s: any = emptyState();
    s = applyEvent(s, "run_start", { pending: 120 }, D1);
    expect(s.backlog).toBe(true);
    expect(s.days[D1].second_pass).toBe(0);
    s = applyEvent(s, "run_start", { pending: 70 }, D2);
    expect(s.days[D2].second_pass).toBe(1);
    expect(s.backlog).toBe(true);
    s = applyEvent(s, "run_start", { pending: 20 }, D2);
    expect(s.days[D2].second_pass).toBe(2);
    expect(s.backlog).toBe(false);
    s = applyEvent(s, "run_start", { pending: 5 }, D2);
    expect(s.days[D2].second_pass).toBe(2);
  });

  test("exactly 50 pending is not a backlog", () => {
    expect(applyEvent(emptyState(), "run_start", { pending: 50 }, D1).backlog).toBe(false);
  });

  test("a later correction to a delta cancels out and the sent day never goes below 0", () => {
    let s: any = emptyState();
    s = applyEvent(s, "run_end", { shown: 2, filled: 0, answered: 2 }, D1);
    s = applyEvent(s, "run_end", { shown: 0, filled: 1, answered: -1 }, D1);
    expect(dailyBody(D1, s.days[D1]).counts).toMatchObject({ rows_filled: 1, rows_answered: 1 });
    expect(dailyBody(D1, { rows_answered: -3 }).counts.rows_answered).toBe(0);
  });

  test("unknown events and junk numbers are ignored", () => {
    const s = emptyState();
    expect(applyEvent(s, "install", {}, D1)).toBe(s);
    const t: any = applyEvent(s, "run_end", { shown: "x", filled: NaN, answered: 1.9 }, D1);
    expect(t.days[D1]).toMatchObject({ rows_shown: 0, rows_filled: 0, rows_answered: 1 });
  });

  test("the request body has only the contract's keys, as integers within range", () => {
    const body = dailyBody(D1, { runs_started: 99999, rows_shown: 3.7, extra: 5 });
    expect(Object.keys(body)).toEqual(["v", "day", "counts"]);
    expect(Object.keys(body.counts)).toEqual(COUNT_KEYS);
    expect(body.counts.runs_started).toBe(1000);
    expect(body.counts.rows_shown).toBe(3);
    expect(JSON.stringify(body)).not.toMatch(/install|uuid|id"/i);
  });

  test("only finished days are sent, and old ones are dropped", () => {
    let s: any = emptyState();
    s = applyEvent(s, "run_start", {}, "2026-10-01");
    s = applyEvent(s, "run_start", {}, D1);
    s = applyEvent(s, "run_start", {}, D2);
    expect(completedDays(s, D2)).toEqual(["2026-10-01", D1]);
    expect(Object.keys(pruneDays(s, D2).days).sort()).toEqual([D1, D2]);
  });
});

describe("payment and funnel counters", () => {
  const count = (s: any, key: string, day = D1) => s.days[day][key];

  test("the contract's counters are all sent, in order after the originals", () => {
    expect(COUNT_KEYS.slice(0, 7)).toEqual(["runs_started", "rows_shown", "rows_filled", "rows_answered", "rows_corrected", "second_pass", "submit_clicks"]);
    expect(COUNT_KEYS.slice(7)).toEqual([
      "portal_opened", "runs_completed", "free_limit_reached", "paywall_shown", "checkout_clicked", "unlocked", "recovery_requested",
      "rows_review", "usar_clicks", "pagecheck_failures", "proxy_errors", "proxy_limited", "pending_le20", "pending_21_50", "pending_51plus",
      "would_pay_yes", "would_pay_no", "returned_60d_yes", "returned_60d_no", "season_runs_1", "season_runs_2_3", "season_runs_4plus",
    ]);
    expect(MAP_KEYS).toEqual(["corrected_to", "limited_by"]);
  });

  test("each funnel step adds one to its own counter", () => {
    const steps: Record<string, string> = {
      portal_opened: "portal_opened", run_complete: "runs_completed", free_limit: "free_limit_reached", paywall_shown: "paywall_shown",
      checkout_click: "checkout_clicked", unlocked: "unlocked", recovery_requested: "recovery_requested", usar_click: "usar_clicks", pagecheck_failed: "pagecheck_failures",
    };
    for (const [name, key] of Object.entries(steps)) {
      let s: any = applyEvent(emptyState(), name, {}, D1);
      s = applyEvent(s, name, {}, D1);
      expect(count(s, key), name).toBe(2);
      expect(Object.entries(s.days[D1]).filter(([, v]) => v).map(([k]) => k), name).toEqual([key]);
    }
  });

  test("pending invoices per run fall into three buckets", () => {
    let s: any = emptyState();
    for (const pending of [0, 20, 21, 50, 51, 400]) s = applyEvent(s, "run_start", { pending }, D1);
    expect(s.days[D1]).toMatchObject({ pending_le20: 2, pending_21_50: 2, pending_51plus: 2, runs_started: 6 });
    expect(count(applyEvent(emptyState(), "run_start", {}, D1), "pending_le20")).toBe(0);
  });

  test("rows needing review are summed like the other row counts", () => {
    let s: any = applyEvent(emptyState(), "run_end", { shown: 5, filled: 2, answered: 3, review: 3 }, D1);
    s = applyEvent(s, "run_end", { shown: 0, filled: 1, answered: -1, review: -1 }, D1);
    expect(count(s, "rows_review")).toBe(2);
  });

  test("the answers to the price question are counted", () => {
    let s: any = applyEvent(emptyState(), "would_pay", { answer: true }, D1);
    s = applyEvent(s, "would_pay", { answer: false }, D1);
    s = applyEvent(s, "would_pay", { answer: true }, D1);
    expect(s.days[D1]).toMatchObject({ would_pay_yes: 2, would_pay_no: 1 });
  });

  test("proxy failures split into errors and limits by reason", () => {
    let s: any = emptyState();
    for (const reason of ["network", "upstream", "limited_budget", "limited_budget", "install_cap", "rate_limited"]) s = applyEvent(s, "proxy_fail", { reason }, D1);
    expect(s.days[D1]).toMatchObject({ proxy_errors: 2, proxy_limited: 4 });
    expect(s.days[D1].limited_by).toEqual({ limited_budget: 2, install_cap: 1, rate_limited: 1 });
    expect(applyEvent(s, "proxy_fail", {}, D1)).toBe(s);
  });

  test("limited_by keeps at most ten reasons and only plain names", () => {
    let s: any = emptyState();
    for (let i = 0; i < 14; i++) s = applyEvent(s, "proxy_fail", { reason: `limited_${"abcdefghijklmn"[i]}` }, D1);
    expect(Object.keys(s.days[D1].limited_by).length).toBe(10);
    s = applyEvent(s, "proxy_fail", { reason: "limited_a" }, D1);
    expect(s.days[D1].limited_by.limited_a).toBe(2);
    const body = dailyBody(D1, { limited_by: { "bad key!": 3, ok_key: 2, upper: 1, Upper: 4 } });
    expect(body.limited_by).toEqual({ ok_key: 2, upper: 1 });
  });

  test("a report that would add up to more than 10,000 is scaled down so the proxy accepts it", () => {
    const big = Object.fromEntries(COUNT_KEYS.map((k) => [k, 1000]));
    const body: any = dailyBody(D1, { ...big, corrected_to: { C03: 1000 } });
    const sum = Object.values(body.counts).reduce((a: number, b: any) => a + b, 0) + (Object.values(body.corrected_to) as number[]).reduce((a, b) => a + b, 0);
    expect(sum).toBeLessThanOrEqual(10_000);
    expect(sum).toBeGreaterThan(9_000);
    expect(Object.keys(body.counts)).toEqual(COUNT_KEYS);
    const small: any = dailyBody(D1, { runs_started: 3 });
    expect(small.counts.runs_started).toBe(3);
  });

  test("the category a user changed to is counted per code, junk codes are dropped", () => {
    const s: any = applyEvent(emptyState(), "submit_after_run", { corrected: 3, correctedTo: { C03: 2, C11: 1, X9: 4, __proto__: 1 } }, D1);
    expect(s.days[D1].corrected_to).toEqual({ C03: 2, C11: 1 });
    expect(dailyBody(D1, s.days[D1]).corrected_to).toEqual({ C03: 2, C11: 1 });
  });

  test("maps are left out of the body when empty and the body stays free of anything personal", () => {
    expect(Object.keys(dailyBody(D1, { runs_started: 1 }))).toEqual(["v", "day", "counts"]);
    const s: any = applyEvent(applyEvent(emptyState(), "submit_after_run", { correctedTo: { C03: 1 } }, D1), "proxy_fail", { reason: "limited_pass" }, D1);
    const body = dailyBody(D1, s.days[D1]);
    expect(Object.keys(body)).toEqual(["v", "day", "counts", "corrected_to", "limited_by"]);
    expect(JSON.stringify(body)).not.toMatch(/install|uuid|token|code":|@|nif/i);
    expect(isEmpty({ corrected_to: { C03: 1 } })).toBe(false);
    expect(isEmpty({ corrected_to: {}, limited_by: { bad: 0 } })).toBe(true);
  });
});

describe("retention, computed locally and reported once", () => {
  const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

  test("came back within 60 days: yes, reported once on day 60", () => {
    let s: any = applyEvent(emptyState(), "run_start", { pending: 5, season: "2027" }, D1);
    s = applyEvent(s, "run_start", { pending: 5, season: "2027" }, plus(D1, 9));
    expect(dueRetention(s, plus(D1, 59))).toBe(s);
    const due = dueRetention(s, plus(D1, 60));
    expect(due.days[plus(D1, 60)]).toMatchObject({ returned_60d_yes: 1, returned_60d_no: 0, season_runs_2_3: 1 });
    expect(dueRetention(due, plus(D1, 61))).toBe(due);
  });

  test("never came back: no, and a single run is bucket 1", () => {
    const s: any = applyEvent(emptyState(), "run_start", { season: "2027" }, D1);
    const due = dueRetention(s, plus(D1, 70));
    expect(due.days[plus(D1, 70)]).toMatchObject({ returned_60d_no: 1, returned_60d_yes: 0, season_runs_1: 1 });
  });

  test("a second run on the first day is not a return, and four runs fall in the top bucket", () => {
    let s: any = emptyState();
    for (const n of [0, 0, 3, 5]) s = applyEvent(s, "run_start", { season: "2027" }, plus(D1, n));
    const due = dueRetention(s, plus(D1, 60));
    expect(due.days[plus(D1, 60)]).toMatchObject({ returned_60d_yes: 1, season_runs_4plus: 1 });
    let same: any = applyEvent(applyEvent(emptyState(), "run_start", { season: "2027" }, D1), "run_start", { season: "2027" }, D1);
    expect(dueRetention(same, plus(D1, 60)).days[plus(D1, 60)]).toMatchObject({ returned_60d_no: 1, season_runs_2_3: 1 });
  });

  test("a return after day 60 does not count as within 60 days", () => {
    let s: any = applyEvent(emptyState(), "run_start", { season: "2027" }, D1);
    s = applyEvent(s, "run_start", { season: "2027" }, plus(D1, 61));
    expect(dueRetention(s, plus(D1, 62)).days[plus(D1, 62)]).toMatchObject({ returned_60d_no: 1 });
  });

  test("the local retention record survives pruning and holds no ids, only days", () => {
    let s: any = applyEvent(emptyState(), "run_start", { season: "2027" }, D1);
    s = pruneDays(s, plus(D1, 40));
    expect(s.retention.firstDay).toBe(D1);
    expect(JSON.stringify(s.retention)).toBe(JSON.stringify({ firstDay: D1, runDays: [], returnedDone: false, seasons: { "2027": { firstDay: D1, runs: 1, done: false } } }));
  });

  test("a run with no season still counts for the return measure only", () => {
    const s: any = applyEvent(emptyState(), "run_start", {}, D1);
    const due = dueRetention(s, plus(D1, 60));
    expect(due.days[plus(D1, 60)]).toMatchObject({ returned_60d_no: 1, season_runs_1: 0 });
  });
});

