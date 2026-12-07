# Production hardening 08

Branch `design-engineer-production-hardening-08`, built on the deployed
`design-engineer-subscriptions-minutes-razorpay-06`. It closes the open items in
the "end-to-end gaps and upgrade plan": nothing wakes the 4 GiB container when
the plugin opens, every build container has a hard stop, and minute charges
follow the agreed rules.

## What changed

| Area | Before | Now |
| --- | --- | --- |
| Plugin opening (account, projects, links, builds, model, balance, job status) | Woke the API container | Answered by the Worker; RLS reads with the user's own token |
| API container | `standard-1` (4 GiB), sleeps after 20 min, image with Chromium | `basic` (1 GiB), sleeps after 5 min, image without Chromium (`Dockerfile.api`) |
| Google and GitHub sign-in state | Container memory (lost on restart) | `oauth_states` table, hashed state, single use, 10-min expiry |
| Cancel a build | Not available | Button on the running screen; charged run time + 10 s if started, free if queued; container stopped at once |
| Start a build | Needed 60 s available | Needs 10 minutes (`MINUTES_TOO_LOW`) |
| Repeated failures | No limit beyond 20 builds/day | 5 user-side failures in 24 h pause builds for 3 h (`BUILD_PAUSED`); our own outages and out-of-minutes don't count |
| Model not connected | Found after the container started | Refused before queueing (`MODEL_NOT_CONNECTED`) |
| Codex sign-in refresh | Saved after successful builds only | Saved on every build path |
| Email and password sign-in | Live | 410 at the Worker and backend (`ALLOW_PASSWORD_AUTH=1` re-enables, local only) |
| Rate limits | None | 240 requests/min per user (or IP); 6 build submissions/min |
| Build container cap | 20 | 50 (about 2–5% of 1,000+ active users at peak; above that, builds queue) |
| Queued-build clean-up | 50 min | 20 min |
| Images | Base64 in `design_contexts` and job results | Private bucket `design-engineer-images`; rows keep paths; only the screens being built are read |
| Image retention | Forever | Figma export deleted after a successful build or after 7 days; previews 30 days (latest successful build per project kept) |
| Admin | None | `GET /api/admin/stats?days=1` (admin accounts only): builds, success rate, failures by code, billed minutes, top accounts |
| Alerts | None | Daily 02:47 IST: error-level log `[ALERT]` when success rate < 80% over 24 h (with 5+ finished builds) |

## Tests

| Suite | Command | Count |
| --- | --- | --- |
| Backend | `cd design-engineer-backend && npm test` | 138 pass, 3 skipped (need real Chromium) |
| Worker | `cd cloudflare && npm test` | 38 |
| SQL scenarios (billing, flows, hardening) | `cd design-engineer-backend && DATABASE_URL=postgres://… scripts/test-sql.sh` | 3 suites, 26 new checks |
| Plugin flows in Chromium | `cd design-engineer-plugin && npm run build:preview && npm run test:e2e` | 57 |

All four run in `.github/workflows/production-ci.yml` on every push and pull
request. `scripts/test-sql.sh` drops and recreates its own database and refuses
Supabase URLs.

## Deploy, in this order

1. **Guardrails first.** Cloudflare dashboard → Billing → Spend limits: set a
   monthly limit. Budget alerts at $20 and $50.
2. **Pause builds.** Set the Worker variable `BUILD_DISPATCH_PAUSED=1`, then
   wait until no build is queued or running (Containers page: 0 live job
   instances).
3. **Database.** Confirm migrations 015, 016 and 017 are applied, then run
   `design-engineer-backend/supabase/018_production_hardening.sql` in the
   Supabase SQL editor. It creates the private `design-engineer-images` bucket;
   check it under Storage.
4. **Worker and containers.** `cd cloudflare && npm ci && npm run deploy`
   (needs Docker). Rate-limit namespace IDs `8101` and `8102` must not be used by
   another Worker on the account.
5. **Unpause.** Remove `BUILD_DISPATCH_PAUSED`.
6. **Plugin.** `cd design-engineer-plugin && npm run build`, then publish.
   Older plugin builds keep working; they just don't show Cancel.
7. **Move existing images.** From `design-engineer-backend`:
   `SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… node scripts/migrate-images-to-storage.js --dry-run`,
   then the same without `--dry-run`. Safe to re-run.
8. **Smoke test.** Open the plugin: the API container should stay at 0 live
   instances (only the Worker answers). Start a build, cancel it, start another
   and let it finish. As the admin account, open `/api/admin/stats`.

After a week with no problems, drop the now-empty `design_contexts.reference_png`
column.

## Rollback

`npx wrangler rollback` returns the Worker to the previous version. Migration
018 is additive; to restore the old start and charge rules, re-run the
`create_metered_job` and `finish_metered_job` definitions from
`015_cost_and_fair_billing.sql`.

## Still open

- **Free plan:** still 40 minutes lifetime. Decide monthly or lifetime, then
  change the `plans` row and the plugin and website copy.
- **Writes and GitHub calls** (create or rename projects, link repos, list
  repos and branches, fetch screens, plan, submit, Codex device sign-in, model
  key checks) still run in the API container. They only happen while someone is
  actively working, and the container now sleeps 5 minutes later on a 1 GiB
  instance.
- **Codex device sign-in** keeps its CLI process in the API container, so a
  restart during a sign-in asks the user to start it again.
- **Build container size:** builds still use `standard-1` (4 GiB). Measure peak
  memory with the fidelity check on before trying `basic`.
- **npm package cache** for builds is not added yet.
