// Pure decision logic for the KickTip refresh trigger. No I/O here, so it unit-tests in plain node.

export const TZ = "America/Denver";
// Game window in MT wall-clock time (DST-proof, unlike a UTC cron):
// Saturday from 09:00 through Sunday 01:10 (last tick :07 after 1 AM).
export const WINDOW = { startDay: 6, startMin: 9 * 60, endDay: 0, endMin: 70 };
export const WATCHDOG_MIN = 45;
// Run statuses that mean "not finished yet". Any of these blocks a new dispatch.
export const ACTIVE = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);
// Statuses where the run has not started on a runner yet.
const NOT_STARTED = new Set(["queued", "waiting", "pending", "requested"]);

const DAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Local MT day-of-week (0=Sun) and minutes since local midnight. */
export function mtParts(date) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { day: DAYS[p.weekday], min: Number(p.hour) * 60 + Number(p.minute) };
}

/** True when `date` is inside the Saturday game window. */
export function inWindow(date, w = WINDOW) {
  const { day, min } = mtParts(date);
  if (day === w.startDay && min >= w.startMin) return true;
  if (day === w.endDay && min < w.endMin) return true;
  return false;
}

/** Epoch ms when the current window opened (Saturday startMin MT). Only valid when inWindow(date). */
export function windowStartMs(date, w = WINDOW) {
  const { day, min } = mtParts(date);
  const minsSinceStart = day === w.startDay ? min - w.startMin : 24 * 60 - w.startMin + min;
  // Truncate to the minute so seconds don't skew the result.
  const base = Math.floor(date.getTime() / 60000) * 60000;
  return base - minsSinceStart * 60000;
}

/**
 * Decide what one tick does.
 * runs: GitHub workflow runs (newest first), each {id, status, created_at, run_started_at}.
 * Returns {act: 'outside'|'skip'|'dispatch', active, watchdog: {ok, reason, lastStartMs}}.
 */
export function decide(now, runs, opts = {}) {
  const w = opts.window || WINDOW;
  const limitMin = opts.watchdogMin ?? WATCHDOG_MIN;
  if (!inWindow(now, w)) return { act: "outside", active: [], watchdog: null };

  const active = runs.filter((r) => ACTIVE.has(r.status));
  let lastStartMs = 0;
  for (const r of runs) {
    if (NOT_STARTED.has(r.status)) continue;
    const t = Date.parse(r.run_started_at || r.created_at);
    if (t > lastStartMs) lastStartMs = t;
  }
  // Count from the window opening, so the first ticks of a window never alert on overnight gaps.
  const since = Math.max(lastStartMs, windowStartMs(now, w));
  const gapMin = Math.floor((now.getTime() - since) / 60000);
  const ok = gapMin <= limitMin;
  let reason = ok
    ? `last refresh start ${gapMin} min ago`
    : `no refresh run started in ${gapMin} min (limit ${limitMin})`;
  if (!ok && active.length) reason += `; ${active.length} run(s) stuck ${active.map((r) => `${r.id}:${r.status}`).join(",")}`;

  return {
    act: active.length ? "skip" : "dispatch",
    active: active.map((r) => r.id),
    watchdog: { ok, reason, gapMin, lastStartMs },
  };
}
