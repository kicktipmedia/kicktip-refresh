// KickTip refresh trigger: a Cloudflare Worker cron that dispatches the `refresh` workflow on main
// every 30 min in the Saturday game window, because GitHub drops most scheduled events.
// GitHub's own schedule in refresh.yml stays as a backup.
//
// Per tick (one cron, :07 and :37 UTC on Sat/Sun; the window itself is checked in MT in code):
//   1. outside the MT window -> do nothing
//   2. read repo variable KT_SCHEDULE; not 'on' -> do nothing (same pause switch as the scheduled runs)
//   3. list recent refresh runs; any queued/in_progress -> skip (same as tick.sh)
//   4. otherwise POST workflow_dispatch on main, deploy_target=production (one 5xx retry in the same tick)
//   5. watchdog: commit status `kt-trigger/watchdog` on main's head (failure if no run started in 45 min)
// It never touches FREEZE, the site, or Cloudflare Pages. It only asks GitHub to run the workflow.

import { decide } from "./logic.js";

const API = "https://api.github.com";

export function gh(env, path, init = {}) {
  return fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "kicktip-refresh-trigger",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
}

/** True when a 403/429 is a GitHub rate limit, not a token or permission rejection. */
export async function isRateLimited(res) {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  if (res.headers.get("x-ratelimit-remaining") === "0") return true;
  let text = "";
  try { text = await res.clone().text(); } catch { /* ignore */ }
  return /rate[\s_-]*limit/i.test(text);
}

async function setStatus(env, state, description) {
  const ref = await gh(env, `/repos/${env.REPO}/git/ref/heads/${env.BRANCH}`);
  if (!ref.ok) return `status skipped: ref HTTP ${ref.status}`;
  const sha = (await ref.json()).object.sha;
  const r = await gh(env, `/repos/${env.REPO}/statuses/${sha}`, {
    method: "POST",
    body: JSON.stringify({
      state, context: "kt-trigger/watchdog", description: description.slice(0, 140),
      target_url: `https://github.com/${env.REPO}/actions/workflows/${env.WORKFLOW}`,
    }),
  });
  return `status ${state} on ${sha.slice(0, 7)}: HTTP ${r.status}`;
}

async function alertHook(env, text) {
  // Optional and off by default. Set ALERT_WEBHOOK_URL (a Discord/Slack-style incoming webhook) to enable.
  if (!env.ALERT_WEBHOOK_URL) return;
  try {
    await fetch(env.ALERT_WEBHOOK_URL, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, content: text }),
    });
  } catch (_) { /* never let alerting break a tick */ }
}

function dispatch(env) {
  return gh(env, `/repos/${env.REPO}/actions/workflows/${env.WORKFLOW}/dispatches`, {
    method: "POST",
    body: JSON.stringify({ ref: env.BRANCH, inputs: { deploy_target: "production" } }),
  });
}

export async function tick(env, now = new Date()) {
  const log = [];
  const plan0 = decide(now, []);
  if (plan0.act === "outside") return { act: "outside", log: ["outside MT window"] };
  if (!env.GITHUB_TOKEN) return { act: "error", log: ["GITHUB_TOKEN secret missing"] };

  const v = await gh(env, `/repos/${env.REPO}/actions/variables/KT_SCHEDULE`);
  if (!v.ok) {
    const limited = await isRateLimited(v);
    const why = limited ? " (rate limited)" : (v.status === 401 || v.status === 403) ? " (token rejected)" : "";
    log.push(`KT_SCHEDULE read HTTP ${v.status}${why}; not dispatching`);
    if ((v.status === 401 || v.status === 403) && !limited) {
      log.push(await setStatus(env, "failure", `trigger token rejected (HTTP ${v.status}); refresh not dispatched`));
      await alertHook(env, `KickTip trigger: token rejected (HTTP ${v.status})`);
    }
    return { act: "error", log };
  }
  if ((await v.json()).value !== "on") return { act: "paused", log: ["KT_SCHEDULE is not on"] };

  const rr = await gh(env, `/repos/${env.REPO}/actions/workflows/${env.WORKFLOW}/runs?per_page=20`);
  if (!rr.ok) return { act: "error", log: [`run list HTTP ${rr.status}; not dispatching`] };
  const runs = (await rr.json()).workflow_runs || [];
  const plan = decide(now, runs);

  if (plan.act === "skip") {
    log.push(`skip: active run(s) ${plan.active.join(",")}`);
  } else {
    let d = await dispatch(env);
    if (d.status >= 500 && d.status <= 599) {
      log.push(`dispatch ${env.BRANCH}: HTTP ${d.status}, retrying once`);
      d = await dispatch(env);
    }
    const limited = await isRateLimited(d);
    log.push(`dispatch ${env.BRANCH}: HTTP ${d.status}${limited ? " (rate limited)" : ""}`);
    if (d.status !== 204 && !limited && [401, 403, 404, 422].includes(d.status)) {
      // A permanent problem (bad token, wrong repo/workflow): alert now instead of waiting 45 min.
      plan.watchdog = { ok: false, reason: `dispatch rejected HTTP ${d.status}` };
    }
  }

  const wd = plan.watchdog;
  log.push(`watchdog ${wd.ok ? "ok" : "ALERT"}: ${wd.reason}`);
  log.push(await setStatus(env, wd.ok ? "success" : "failure", wd.reason));
  if (!wd.ok) await alertHook(env, `KickTip refresh watchdog: ${wd.reason}`);
  return { act: plan.act, log };
}

export default {
  async scheduled(controller, env, ctx) {
    const res = await tick(env, new Date(controller.scheduledTime));
    console.log(JSON.stringify(res));
  },
  // No public HTTP surface: workers_dev is off and there are no routes. Anything that reaches fetch gets 404.
  async fetch() {
    return new Response("not found", { status: 404 });
  },
};
