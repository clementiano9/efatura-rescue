// Anonymous daily totals for POST /v1/events (see "Proxy API contract" in ARCHITECTURE.md). No install ID is ever part of this data.
import { CATEGORIES } from "./logic.js";

export const COUNT_KEYS = [
  "runs_started", "rows_shown", "rows_filled", "rows_answered", "rows_corrected", "second_pass", "submit_clicks",
  "portal_opened", "runs_completed", "free_limit_reached", "paywall_shown", "checkout_clicked", "unlocked", "recovery_requested",
  "rows_review", "usar_clicks", "pagecheck_failures", "proxy_errors", "proxy_limited",
  "pending_le20", "pending_21_50", "pending_51plus", "would_pay_yes", "would_pay_no",
  "returned_60d_yes", "returned_60d_no", "season_runs_1", "season_runs_2_3", "season_runs_4plus",
];
// Maps of key to count. They sit next to `counts` in the request body and are left out when empty.
export const MAP_KEYS = ["corrected_to", "limited_by"];
export const LIMITED_BY_MAX_KEYS = 10;
export const MAX_COUNT = 1_000;
export const MAX_TOTAL = 10_000;
export const BACKLOG_THRESHOLD = 50;
export const KEEP_DAYS = 14;
export const RETENTION_DAYS = 60;

// One event name that adds one to one counter.
const COUNTER_EVENTS = {
  portal_opened: "portal_opened",
  run_complete: "runs_completed",
  free_limit: "free_limit_reached",
  paywall_shown: "paywall_shown",
  checkout_click: "checkout_clicked",
  unlocked: "unlocked",
  recovery_requested: "recovery_requested",
  usar_click: "usar_clicks",
  pagecheck_failed: "pagecheck_failures",
};

const LIMIT_REASONS = new Set(["install_cap", "global_cap", "rate_limited"]);
export const isLimitReason = (reason) => LIMIT_REASONS.has(reason) || /^limited_[a-z_]+$/.test(reason);

export const emptyCounts = () => Object.fromEntries(COUNT_KEYS.map((k) => [k, 0]));
export const emptyState = () => ({ days: {}, backlog: false });
export const utcDay = (date = new Date()) => date.toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

// Deltas may be negative (a row that was only answered later gets filled); the sum is clamped when the day is sent.
const delta = (n) => (Number.isFinite(n) ? Math.max(-MAX_COUNT, Math.min(MAX_COUNT, Math.trunc(n))) : 0);

const mapKeyOk = {
  corrected_to: (k) => Object.hasOwn(CATEGORIES, k),
  limited_by: (k) => /^[a-z_]{1,32}$/.test(k),
};

function addToMap(counts, map, key, n = 1) {
  if (typeof key !== "string" || !mapKeyOk[map](key)) return counts;
  const current = counts[map] ?? {};
  if (!Object.hasOwn(current, key) && map === "limited_by" && Object.keys(current).length >= LIMITED_BY_MAX_KEYS) return counts;
  return { ...counts, [map]: { ...current, [key]: (current[key] ?? 0) + delta(n) } };
}

const emptyRetention = () => ({ firstDay: null, runDays: [], returnedDone: false, seasons: {} });

// Local only: the day of the first run, the other days with a run (at most 60 days after it) and runs per season.
function noteRun(retention, day, season) {
  const r = { ...emptyRetention(), ...(retention ?? {}) };
  r.firstDay ??= day;
  if (!r.returnedDone && day !== r.firstDay && !r.runDays.includes(day) && r.runDays.length <= RETENTION_DAYS) r.runDays = [...r.runDays, day];
  if (typeof season === "string" && /^\d{4}$/.test(season)) {
    const s = r.seasons[season] ?? { firstDay: day, runs: 0, done: false };
    r.seasons = { ...r.seasons, [season]: s.done ? s : { ...s, runs: s.runs + 1 } };
  }
  return r;
}

const pendingBucket = (n) => (n <= 20 ? "pending_le20" : n <= 50 ? "pending_21_50" : "pending_51plus");
const seasonBucket = (runs) => (runs <= 1 ? "season_runs_1" : runs <= 3 ? "season_runs_2_3" : "season_runs_4plus");

// `state` is { days: { "YYYY-MM-DD": counts }, backlog, retention }. `backlog` is the local flag "an earlier run had more than 50 pending".
export function applyEvent(state, name, data = {}, day = utcDay()) {
  let counts = { ...emptyCounts(), ...(state.days[day] ?? {}) };
  let { backlog, retention } = state;
  if (name === "run_start") {
    counts.runs_started += 1;
    if (backlog) counts.second_pass += 1;
    const pending = Number(data.pending);
    if (Number.isFinite(pending) && pending >= 0) counts[pendingBucket(pending)] += 1;
    backlog = pending > BACKLOG_THRESHOLD;
    retention = noteRun(retention, day, data.season);
  } else if (name === "run_end") {
    counts.rows_shown += delta(data.shown);
    counts.rows_filled += delta(data.filled);
    counts.rows_answered += delta(data.answered);
    counts.rows_review += delta(data.review);
  } else if (name === "submit_after_run") {
    counts.submit_clicks += 1;
    counts.rows_corrected += delta(data.corrected);
    if (data.correctedTo && typeof data.correctedTo === "object") {
      for (const [code, n] of Object.entries(data.correctedTo)) counts = addToMap(counts, "corrected_to", code, n);
    }
  } else if (name === "would_pay") {
    counts[data.answer === true ? "would_pay_yes" : "would_pay_no"] += 1;
  } else if (name === "proxy_fail") {
    if (typeof data.reason !== "string") return state;
    if (isLimitReason(data.reason)) {
      counts.proxy_limited += 1;
      counts = addToMap(counts, "limited_by", data.reason);
    } else counts.proxy_errors += 1;
  } else if (Object.hasOwn(COUNTER_EVENTS, name)) {
    counts[COUNTER_EVENTS[name]] += 1;
  } else return state;
  return { ...state, days: { ...state.days, [day]: counts }, backlog, retention };
}

// Once, 60 days after the first run: did the person come back on another day, and how many runs did the season get.
// Added to today's totals, which go out with the next finished day.
export function dueRetention(state, today = utcDay()) {
  const r = state.retention;
  if (!r?.firstDay) return state;
  const counts = { ...emptyCounts(), ...(state.days[today] ?? {}) };
  const next = { ...r, seasons: { ...r.seasons } };
  let changed = false;
  if (!r.returnedDone && daysBetween(r.firstDay, today) >= RETENTION_DAYS) {
    counts[r.runDays.some((d) => daysBetween(r.firstDay, d) <= RETENTION_DAYS) ? "returned_60d_yes" : "returned_60d_no"] += 1;
    next.returnedDone = true;
    changed = true;
  }
  for (const [season, s] of Object.entries(r.seasons)) {
    if (s.done || daysBetween(s.firstDay, today) < RETENTION_DAYS) continue;
    counts[seasonBucket(s.runs)] += 1;
    next.seasons[season] = { ...s, done: true };
    changed = true;
  }
  return changed ? { ...state, days: { ...state.days, [today]: counts }, retention: next } : state;
}

function cleanMap(map, key) {
  const out = {};
  for (const [k, n] of Object.entries(map ?? {})) {
    const v = Math.max(0, Math.min(MAX_COUNT, Math.trunc(n || 0)));
    if (v > 0 && mapKeyOk[key](k) && Object.keys(out).length < (key === "limited_by" ? LIMITED_BY_MAX_KEYS : Infinity)) out[k] = v;
  }
  return out;
}

// The proxy refuses a report whose values add up to more than 10,000. Far beyond real use, but a refused day would be lost.
function capTotal(body) {
  const values = (o) => Object.values(o);
  const total = values(body.counts).reduce((a, b) => a + b, 0) + MAP_KEYS.reduce((a, k) => a + values(body[k] ?? {}).reduce((x, y) => x + y, 0), 0);
  if (total <= MAX_TOTAL) return body;
  const k = MAX_TOTAL / total;
  const shrink = (o) => Object.fromEntries(Object.entries(o).map(([key, n]) => [key, Math.floor(n * k)]));
  const out = { ...body, counts: shrink(body.counts) };
  for (const key of MAP_KEYS) if (body[key]) out[key] = shrink(body[key]);
  return out;
}

export function dailyBody(day, counts) {
  const clamp = (n) => Math.max(0, Math.min(MAX_COUNT, Math.trunc(n || 0)));
  const body = { v: 1, day, counts: Object.fromEntries(COUNT_KEYS.map((k) => [k, clamp(counts?.[k])])) };
  for (const key of MAP_KEYS) {
    const map = cleanMap(counts?.[key], key);
    if (Object.keys(map).length) body[key] = map;
  }
  return capTotal(body);
}

export const completedDays = (state, today = utcDay()) => Object.keys(state.days).filter((d) => d < today).sort();

export function pruneDays(state, today = utcDay()) {
  const cutoff = utcDay(new Date(Date.parse(`${today}T00:00:00Z`) - KEEP_DAYS * 86_400_000));
  return { ...state, days: Object.fromEntries(Object.entries(state.days).filter(([d]) => d >= cutoff)) };
}

export const isEmpty = (counts) => COUNT_KEYS.every((k) => !counts?.[k]) && MAP_KEYS.every((k) => !Object.keys(cleanMap(counts?.[k], k)).length);
