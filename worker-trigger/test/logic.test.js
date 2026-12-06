import { test } from "node:test";
import assert from "node:assert/strict";
import { inWindow, decide, mtParts, windowStartMs } from "../src/logic.js";

const at = (iso) => new Date(iso);
const run = (id, status, started) => ({ id, status, created_at: started, run_started_at: started });

test("MT parts across DST", () => {
  assert.deepEqual(mtParts(at("2026-12-05T16:07:00Z")), { day: 6, min: 9 * 60 + 7 });   // MST 9:07 Sat
  assert.deepEqual(mtParts(at("2026-09-05T15:07:00Z")), { day: 6, min: 9 * 60 + 7 });   // MDT 9:07 Sat
});

test("window edges (MST, Dec)", () => {
  assert.equal(inWindow(at("2026-12-05T15:37:00Z")), false); // Sat 8:37 AM MT
  assert.equal(inWindow(at("2026-12-05T16:07:00Z")), true);  // Sat 9:07 AM
  assert.equal(inWindow(at("2026-12-05T23:07:00Z")), true);  // Sat 4:07 PM (tonight's missed slot)
  assert.equal(inWindow(at("2026-12-06T00:37:00Z")), true);  // Sat 5:37 PM (UTC already Sunday)
  assert.equal(inWindow(at("2026-12-06T07:37:00Z")), true);  // Sun 12:37 AM
  assert.equal(inWindow(at("2026-12-06T08:07:00Z")), true);  // Sun 1:07 AM (last tick)
  assert.equal(inWindow(at("2026-12-06T08:37:00Z")), false); // Sun 1:37 AM
  assert.equal(inWindow(at("2026-12-06T16:07:00Z")), false); // Sun 9:07 AM
  assert.equal(inWindow(at("2026-12-04T16:07:00Z")), false); // Fri 9:07 AM
});

test("window edges (MDT, Sep)", () => {
  assert.equal(inWindow(at("2026-09-05T14:37:00Z")), false); // Sat 8:37 AM MDT
  assert.equal(inWindow(at("2026-09-05T15:07:00Z")), true);  // Sat 9:07 AM MDT
  assert.equal(inWindow(at("2026-09-06T07:07:00Z")), true);  // Sun 1:07 AM MDT
  assert.equal(inWindow(at("2026-09-06T07:37:00Z")), false); // Sun 1:37 AM MDT
});

test("all 96 SAT,SUN UTC cron ticks: exactly the in-window ones", () => {
  let n = 0;
  for (const d of ["2026-12-05", "2026-12-06"]) for (let h = 0; h < 24; h++) for (const m of ["07", "37"]) {
    if (inWindow(at(`${d}T${String(h).padStart(2, "0")}:${m}:00Z`))) n++;
  }
  // Sat 9:07 AM .. Sun 1:07 AM MT = 33 ticks
  assert.equal(n, 33);
});

test("window start", () => {
  assert.equal(windowStartMs(at("2026-12-06T02:07:00Z")), Date.parse("2026-12-05T16:00:00Z"));
  assert.equal(windowStartMs(at("2026-12-06T08:07:00Z")), Date.parse("2026-12-05T16:00:00Z"));
});

test("outside window does nothing", () => {
  assert.equal(decide(at("2026-12-04T20:07:00Z"), []).act, "outside");
});

test("skip when a run is queued or in progress (tick.sh logic)", () => {
  const now = at("2026-12-06T02:07:00Z");
  for (const s of ["queued", "in_progress", "waiting", "pending", "requested"]) {
    const d = decide(now, [run(2, s, "2026-12-06T02:05:00Z"), run(1, "completed", "2026-12-06T01:37:00Z")]);
    assert.equal(d.act, "skip", s);
    assert.deepEqual(d.active, [2]);
  }
  assert.equal(decide(now, [run(1, "completed", "2026-12-06T01:37:00Z")]).act, "dispatch");
});

test("watchdog: ok inside 45 min, alerts after", () => {
  const now = at("2026-12-06T02:07:00Z");
  assert.equal(decide(now, [run(1, "completed", "2026-12-06T01:37:00Z")]).watchdog.ok, true);
  assert.equal(decide(now, [run(1, "completed", "2026-12-06T01:22:00Z")]).watchdog.ok, true);   // 45 min exactly
  const bad = decide(now, [run(1, "completed", "2026-12-05T22:53:28Z")]);                     // tonight's gap
  assert.equal(bad.watchdog.ok, false);
  assert.match(bad.watchdog.reason, /no refresh run started in 19\d min/);
  assert.equal(bad.act, "dispatch");
});

test("watchdog: no false alarm at window open after an overnight gap", () => {
  const old = [run(1, "completed", "2026-12-05T08:07:00Z")];
  assert.equal(decide(at("2026-12-05T16:07:00Z"), old).watchdog.ok, true);  // 9:07, 7 min into window
  assert.equal(decide(at("2026-12-05T16:37:00Z"), old).watchdog.ok, true);  // 9:37
  assert.equal(decide(at("2026-12-05T17:07:00Z"), old).watchdog.ok, false); // 10:07, still nothing
});

test("watchdog: a run stuck in progress counts once, then alerts", () => {
  const now = at("2026-12-06T02:07:00Z");
  const d = decide(now, [run(9, "in_progress", "2026-12-06T01:07:00Z")]);
  assert.equal(d.act, "skip");
  assert.equal(d.watchdog.ok, false);
  assert.match(d.watchdog.reason, /stuck 9:in_progress/);
  // queued-but-never-started does not count as a start
  const q = decide(now, [run(10, "queued", "2026-12-06T02:00:00Z"), run(8, "completed", "2026-12-06T00:30:00Z")]);
  assert.equal(q.watchdog.ok, false);
});
