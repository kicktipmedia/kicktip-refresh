import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { tick, isRateLimited } from "../src/index.js";

const env = { GITHUB_TOKEN: "test-not-a-token", REPO: "kicktipmedia/kicktip-refresh", WORKFLOW: "refresh.yml", BRANCH: "main" };
let calls, routes;
beforeEach(() => {
  calls = [];
  routes = {};
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const path = url.replace("https://api.github.com", "");
    const headers = init.headers || {};
    calls.push({
      method, path,
      body: init.body ? JSON.parse(init.body) : undefined,
      auth: headers.Authorization,
      ua: headers["User-Agent"],
    });
    const key = `${method} ${path.split("?")[0]}`;
    let spec = routes[key] || [404, {}];
    if (Array.isArray(spec[0])) {
      spec = spec.length > 1 ? spec.shift() : spec[0];
    }
    const [status, body, hdrs] = spec;
    return new Response(status === 204 ? null : JSON.stringify(body ?? {}), {
      status,
      headers: hdrs || {},
    });
  };
});
const base = (runs, kt = "on") => {
  routes["GET /repos/kicktipmedia/kicktip-refresh/actions/variables/KT_SCHEDULE"] = [200, { value: kt }];
  routes["GET /repos/kicktipmedia/kicktip-refresh/actions/workflows/refresh.yml/runs"] = [200, { workflow_runs: runs }];
  routes["POST /repos/kicktipmedia/kicktip-refresh/actions/workflows/refresh.yml/dispatches"] = [204, null];
  routes["GET /repos/kicktipmedia/kicktip-refresh/git/ref/heads/main"] = [200, { object: { sha: "e1319328abcdef" } }];
  routes["POST /repos/kicktipmedia/kicktip-refresh/statuses/e1319328abcdef"] = [201, {}];
};
const NOW = new Date("2026-12-06T02:07:00Z");
const recent = [{ id: 1, status: "completed", created_at: "2026-12-06T01:37:00Z", run_started_at: "2026-12-06T01:37:00Z" }];

test("outside window: zero network calls", async () => {
  base([]);
  const r = await tick(env, new Date("2026-12-04T20:07:00Z"));
  assert.equal(r.act, "outside");
  assert.equal(calls.length, 0);
});

test("dispatches main with deploy_target=production, posts success status", async () => {
  base(recent);
  const r = await tick(env, NOW);
  assert.equal(r.act, "dispatch");
  const d = calls.find((c) => c.path.endsWith("/dispatches"));
  assert.deepEqual(d.body, { ref: "main", inputs: { deploy_target: "production" } });
  const s = calls.find((c) => c.path.includes("/statuses/"));
  assert.equal(s.body.state, "success");
  assert.equal(s.body.context, "kt-trigger/watchdog");
  assert.equal(calls.filter((c) => c.method === "POST").length, 2);
});

test("skips when a run is in progress; never dispatches", async () => {
  base([{ id: 5, status: "in_progress", created_at: "2026-12-06T02:01:00Z", run_started_at: "2026-12-06T02:01:00Z" }]);
  const r = await tick(env, NOW);
  assert.equal(r.act, "skip");
  assert.equal(calls.some((c) => c.path.endsWith("/dispatches")), false);
});

test("KT_SCHEDULE off pauses (no dispatch, no status)", async () => {
  base([], "off");
  const r = await tick(env, NOW);
  assert.equal(r.act, "paused");
  assert.equal(calls.filter((c) => c.method === "POST").length, 0);
});

test("garbage KT_SCHEDULE values must not dispatch", async () => {
  for (const kt of ["ON", " on", "on\n", "on ", "banana", "", "true", "1", "On"]) {
    calls = [];
    base(recent, kt);
    const r = await tick(env, NOW);
    assert.equal(r.act, "paused", kt);
    assert.equal(calls.some((c) => c.path.endsWith("/dispatches") || c.path.includes("/runs")), false, kt);
  }
});

test("every GitHub call sends User-Agent kicktip-refresh-trigger", async () => {
  base(recent);
  await tick(env, NOW);
  assert.ok(calls.length > 0);
  for (const c of calls) {
    assert.equal(c.ua, "kicktip-refresh-trigger", `${c.method} ${c.path}`);
  }
});

test("watchdog failure status after a 3h gap, still dispatches", async () => {
  base([{ id: 1, status: "completed", created_at: "2026-12-05T22:53:28Z", run_started_at: "2026-12-05T22:53:28Z" }]);
  const r = await tick(env, NOW);
  assert.equal(r.act, "dispatch");
  const s = calls.find((c) => c.path.includes("/statuses/"));
  assert.equal(s.body.state, "failure");
  assert.ok(s.body.description.length <= 140);
});

test("rejected token: failure status, no dispatch", async () => {
  base([]);
  routes["GET /repos/kicktipmedia/kicktip-refresh/actions/variables/KT_SCHEDULE"] = [401, {}];
  const r = await tick(env, NOW);
  assert.equal(r.act, "error");
  assert.equal(calls.some((c) => c.path.endsWith("/dispatches")), false);
  assert.equal(calls.find((c) => c.path.includes("/statuses/")).body.state, "failure");
  assert.match(r.log.join("|"), /token rejected/);
});

test("rate-limit 403 on KT_SCHEDULE is not a token rejection", async () => {
  base(recent);
  routes["GET /repos/kicktipmedia/kicktip-refresh/actions/variables/KT_SCHEDULE"] = [
    403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" },
  ];
  const r = await tick(env, NOW);
  assert.equal(r.act, "error");
  assert.match(r.log.join("|"), /rate limited/);
  assert.doesNotMatch(r.log.join("|"), /token rejected/);
  assert.equal(calls.some((c) => c.path.endsWith("/dispatches") || c.path.includes("/statuses/")), false);
});

test("rate-limit 403 by message only, no remaining header", async () => {
  base(recent);
  routes["GET /repos/kicktipmedia/kicktip-refresh/actions/variables/KT_SCHEDULE"] = [
    403, { message: "You have exceeded a secondary rate limit" },
  ];
  const r = await tick(env, NOW);
  assert.equal(r.act, "error");
  assert.match(r.log.join("|"), /rate limited/);
  assert.doesNotMatch(r.log.join("|"), /token rejected/);
  assert.equal(calls.some((c) => c.path.includes("/statuses/")), false);
});

test("permission 403 is still a token rejection", async () => {
  base(recent);
  routes["GET /repos/kicktipmedia/kicktip-refresh/actions/variables/KT_SCHEDULE"] = [
    403, { message: "Resource not accessible by personal access token" }, { "x-ratelimit-remaining": "4999" },
  ];
  const r = await tick(env, NOW);
  assert.equal(r.act, "error");
  assert.match(r.log.join("|"), /token rejected/);
  assert.doesNotMatch(r.log.join("|"), /rate limited/);
  assert.equal(calls.find((c) => c.path.includes("/statuses/")).body.state, "failure");
});

test("isRateLimited: remaining 0 or a rate-limit message, not a bare 403", async () => {
  const r0 = new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
  const rMsg = new Response(JSON.stringify({ message: "API rate limit exceeded for user" }), { status: 403 });
  const r429 = new Response("slow down", { status: 429 });
  const rPerm = new Response(JSON.stringify({ message: "Resource not accessible by personal access token" }), {
    status: 403, headers: { "x-ratelimit-remaining": "12" },
  });
  const r401 = new Response("{}", { status: 401, headers: { "x-ratelimit-remaining": "0" } });
  assert.equal(await isRateLimited(r0), true);
  assert.equal(await isRateLimited(rMsg), true);
  assert.equal(await isRateLimited(r429), true);
  assert.equal(await isRateLimited(rPerm), false);
  assert.equal(await isRateLimited(r401), false);
});

test("dispatch 403 flips watchdog to failure immediately", async () => {
  base(recent);
  routes["POST /repos/kicktipmedia/kicktip-refresh/actions/workflows/refresh.yml/dispatches"] = [403, {}];
  await tick(env, NOW);
  assert.equal(calls.find((c) => c.path.includes("/statuses/")).body.state, "failure");
});

test("dispatch rate-limit 403 is a blip, not a token rejection", async () => {
  base(recent);
  routes["POST /repos/kicktipmedia/kicktip-refresh/actions/workflows/refresh.yml/dispatches"] = [
    403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" },
  ];
  const r = await tick(env, NOW);
  assert.match(r.log.join("|"), /rate limited/);
  assert.equal(calls.find((c) => c.path.includes("/statuses/")).body.state, "success");
});

test("dispatch 502 then 204 succeeds on one retry", async () => {
  base(recent);
  routes["POST /repos/kicktipmedia/kicktip-refresh/actions/workflows/refresh.yml/dispatches"] = [[502, {}], [204, null]];
  const r = await tick(env, NOW);
  assert.match(r.log.join("|"), /HTTP 502, retrying once/);
  assert.match(r.log.join("|"), /HTTP 204/);
  assert.equal(calls.filter((c) => c.path.endsWith("/dispatches")).length, 2);
  assert.equal(calls.find((c) => c.path.includes("/statuses/")).body.state, "success");
});

test("dispatch 502 twice is a blip: one retry, status stays success", async () => {
  base(recent);
  routes["POST /repos/kicktipmedia/kicktip-refresh/actions/workflows/refresh.yml/dispatches"] = [502, {}];
  const r = await tick(env, NOW);
  assert.match(r.log.join("|"), /HTTP 502, retrying once/);
  assert.equal(calls.filter((c) => c.path.endsWith("/dispatches")).length, 2);
  assert.equal(calls.find((c) => c.path.includes("/statuses/")).body.state, "success");
});

test("only main is ever dispatched", async () => {
  base([]);
  await tick({ ...env }, NOW);
  for (const c of calls.filter((c) => c.path.endsWith("/dispatches"))) assert.equal(c.body.ref, "main");
});
