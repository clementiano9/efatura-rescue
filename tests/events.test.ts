import { describe, expect, test } from "bun:test";
import { COUNT_KEYS, applyEvent, completedDays, dailyBody, emptyState, pruneDays } from "../extension/lib/events.js";

const D1 = "2026-10-26";
const D2 = "2026-10-27";

describe("event totals", () => {
  test("a run adds up per day", () => {
    let s: any = emptyState();
    s = applyEvent(s, "run_start", { pending: 12 }, D1);
    s = applyEvent(s, "run_end", { shown: 12, filled: 9, answered: 3 }, D1);
    s = applyEvent(s, "submit_after_run", { autofilled: 9, corrected: 1 }, D1);
    expect(s.days[D1]).toEqual({ runs_started: 1, rows_shown: 12, rows_filled: 9, rows_answered: 3, rows_corrected: 1, second_pass: 0, submit_clicks: 1 });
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
    expect(body.counts.runs_started).toBe(10000);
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
