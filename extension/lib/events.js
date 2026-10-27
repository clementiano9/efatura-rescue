// Anonymous daily totals for POST /v1/events (see "Proxy API contract" in ARCHITECTURE.md). No install ID is ever part of this data.
export const COUNT_KEYS = ["runs_started", "rows_shown", "rows_filled", "rows_answered", "rows_corrected", "second_pass", "submit_clicks"];
export const MAX_COUNT = 10_000;
export const BACKLOG_THRESHOLD = 50;
export const KEEP_DAYS = 14;

export const emptyCounts = () => Object.fromEntries(COUNT_KEYS.map((k) => [k, 0]));
export const emptyState = () => ({ days: {}, backlog: false });
export const utcDay = (date = new Date()) => date.toISOString().slice(0, 10);

// Deltas may be negative (a row that was only answered later gets filled); the sum is clamped when the day is sent.
const delta = (n) => (Number.isFinite(n) ? Math.max(-MAX_COUNT, Math.min(MAX_COUNT, Math.trunc(n))) : 0);

// `state` is { days: { "YYYY-MM-DD": counts }, backlog }. `backlog` is the local flag "an earlier run had more than 50 pending".
export function applyEvent(state, name, data = {}, day = utcDay()) {
  const counts = { ...emptyCounts(), ...(state.days[day] ?? {}) };
  let backlog = state.backlog;
  if (name === "run_start") {
    counts.runs_started += 1;
    if (backlog) counts.second_pass += 1;
    backlog = Number(data.pending) > BACKLOG_THRESHOLD;
  } else if (name === "run_end") {
    counts.rows_shown += delta(data.shown);
    counts.rows_filled += delta(data.filled);
    counts.rows_answered += delta(data.answered);
  } else if (name === "submit_after_run") {
    counts.submit_clicks += 1;
    counts.rows_corrected += delta(data.corrected);
  } else return state;
  return { days: { ...state.days, [day]: counts }, backlog };
}

export function dailyBody(day, counts) {
  const clamp = (n) => Math.max(0, Math.min(MAX_COUNT, Math.trunc(n || 0)));
  return { v: 1, day, counts: Object.fromEntries(COUNT_KEYS.map((k) => [k, clamp(counts?.[k])])) };
}

export const completedDays = (state, today = utcDay()) => Object.keys(state.days).filter((d) => d < today).sort();

export function pruneDays(state, today = utcDay()) {
  const cutoff = utcDay(new Date(Date.parse(`${today}T00:00:00Z`) - KEEP_DAYS * 86_400_000));
  return { ...state, days: Object.fromEntries(Object.entries(state.days).filter(([d]) => d >= cutoff)) };
}

export const isEmpty = (counts) => COUNT_KEYS.every((k) => !counts?.[k]);
