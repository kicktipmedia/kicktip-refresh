# kicktip-refresh-trigger (Cloudflare Worker)

GitHub drops many scheduled events for this repo (Sat Dec 5, 2026: no `refresh` tick fired from 4:00 to 6:30 PM MT,
and the whole day ran about once every 3 to 6 hours against a 30-minute schedule). This Worker is the primary Saturday trigger.
The crons in `.github/workflows/refresh.yml` stay as a backup.

## What one tick does
One cron trigger, `7,37 * * * SAT,SUN` (UTC). The game window is checked in code, in MT wall-clock time, so DST does not move it:
Saturday 9:00 AM through Sunday 1:10 AM MT. That is 33 ticks, from 9:07 AM to 1:07 AM.

1. Outside the window: return. No network calls.
2. Read repo variable `KT_SCHEDULE`. If it is not `on`, do nothing. This is the same pause switch the scheduled runs use.
3. List the last 20 `refresh` runs. If any is queued, in_progress, waiting, pending or requested, skip. This matches `tick.sh`.
4. Otherwise `POST .../workflows/refresh.yml/dispatches` with `{"ref":"main","inputs":{"deploy_target":"production"}}`.
   `ref` is the `BRANCH` var and is always `main`.
5. Watchdog: set commit status `kt-trigger/watchdog` on main's head.
   - `failure` when no `refresh` run has started in 45 min, counted from the later of the last run start and the window opening.
   - `failure` right away on a rejected token, or a 401/403/404/422 dispatch.
   - `success` otherwise.
   - A one-off 5xx is logged only. If it persists, the 45-minute rule catches it.

The Worker never touches FREEZE, Cloudflare Pages, or the site, and it cannot block a deploy. The workflow's own FREEZE, guard and email rules
apply unchanged to the runs it starts.

## Alert design
- **Channel:** a GitHub commit status. GitHub does not email for commit statuses, so a blip never emails Jared.
  It is not a required check, so it blocks nothing. Real refresh failures still email through the workflow, as today.
- **Check it:** `GH_CONFIG_DIR=/workspace/kicktip-refresh/.gh gh api repos/kicktipmedia/kicktip-refresh/commits/main/status --jq '.statuses[]|select(.context=="kt-trigger/watchdog")'`
  Site Ops can read this from the existing staleness routine on Saturdays.
- **Optional push alert:** set secret `ALERT_WEBHOOK_URL` to a Discord or Slack incoming webhook. It is off unless set.
- **Logs:** Cloudflare dashboard → Workers → kicktip-refresh-trigger → Logs. Each tick logs one JSON line.

## Credential
One fine-grained GitHub personal access token, stored only as the Worker secret `GITHUB_TOKEN`:
- Resource owner `kicktipmedia`. Repository access: only `kicktipmedia/kicktip-refresh`.
- Repository permissions:
  - Actions: Read and write (list runs, workflow_dispatch).
  - Variables: Read-only (KT_SCHEDULE).
  - Commit statuses: Read and write (watchdog).
  - Metadata: Read-only (always on).
- Expiration: up to 1 year. Put a calendar note to rotate it. An expired token turns the watchdog status `failure` on the first tick.

## Test (no network, no deploy)
```
cd worker-trigger && npm test        # node --test, 19 tests: window, DST, skip, watchdog, dispatch body
```

## Deploy (only after KT QA 2 PASS and MSM QA final PASS on the merged sha)
```
cd worker-trigger
wrangler deploy                      # needs CLOUDFLARE_API_TOKEN with Workers Scripts:Edit on account 2b5bfb98...
wrangler secret put GITHUB_TOKEN     # paste the fine-grained PAT; never commit it
wrangler triggers deploy             # only if the cron did not register; `wrangler deploy` normally does it
```
To roll back, run `wrangler delete` (or disable the cron in the dashboard). GitHub's backup crons keep running either way.
