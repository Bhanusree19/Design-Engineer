# Production deployment guide

This branch is suitable for staging review of the lifecycle increment. Production rollout of the four-phase refactor remains pending. Keep the production Worker and plugin on the currently approved release.

## Before staging

1. Check the Cloudflare Worker and Pages Git integrations for this branch. Disable automatic production builds for the branch before publishing any new revision. The repository's checked-in workflows use Wrangler dry-run.
2. Export the staging database schema and record plan balances. Set the Worker variable `BUILD_DISPATCH_PAUSED=1` to pause new submissions and queue dispatch. Drain active jobs and reconcile queued holds before continuing. Do this before applying migration 015 or shipping the new execution time limits.
3. Use a disposable Supabase project or database for the SQL scenarios. Check current schema and migration history before executing any SQL.

```sql
select status, count(*) from public.implementation_jobs group by status;
select state, count(*), sum(reserved_seconds)
from public.minute_reservations group by state;
select slug, build_minutes from public.plans order by slug;
select to_regprocedure('public.fail_stale_metered_job(uuid,text)');
```

## SQL Editor order

For an empty Supabase project, paste and run `design-engineer-backend/supabase/schema.sql`. It embeds the numbered migrations through 017. For an existing database already at 014, run `015_cost_and_fair_billing.sql` with no active reservations, then `016_guard_stale_reconciliation.sql`, then `017_snapshot_build_execution.sql`. For an existing database at 015 or 016, start with its first missing migration. Drain queued and running builds before applying 017 and deploying the matching backend, because old job records lack the execution snapshot. Bring any older installations through their missing historical migrations in numerical order first.

```sql
select to_regprocedure('public.reconcile_expired_metered_job(uuid,text,timestamp with time zone,text)');
select has_function_privilege('authenticated',
  'public.reconcile_expired_metered_job(uuid,text,timestamptz,text)', 'EXECUTE');
select slug, build_minutes from public.plans order by slug;
select column_name from information_schema.columns
where table_schema = 'public' and table_name = 'implementation_jobs'
  and column_name in ('execution_stack', 'execution_repo_context');
```

The privilege check should return false. Verify the expected Free, Plus, and Studio allowances of 40, 120, and 200 minutes. To review historic charges without changing balances, run `report_charged_failed_jobs.sql`. A diagnostic result is not a refund instruction.

## Staging Worker and plugin

Use separate staging bindings and credentials. The Worker uses `BACKEND_CONTAINER`, `JOB_CONTAINER`, and `JOBS_QUEUE`. Clear `BUILD_DISPATCH_PAUSED` after staging is ready to resume. Paused messages still use the configured queue retry and dead-letter limits. The main queue retries five times before sending messages to the dead-letter consumer. That consumer retries database reconciliation three times. If it cannot release a queued hold, scheduled reconciliation remains available after database recovery. The producer and consumer queue and dead-letter queue names are in `cloudflare/wrangler.jsonc`. Keep the existing Durable Object migration tags and compatibility date in staging. This increment introduces no R2 bucket or separate authentication image.

Configure staging values for `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `ENCRYPTION_KEY`, `BACKEND_URL`, and `GATEWAY_SHARED_SECRET`. For payment and fidelity testing configure `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_PLUS_PLAN_ID`, `RAZORPAY_STUDIO_PLAN_ID`, `ADMIN_EMAILS` or `ADMIN_USER_IDS`, and `FIDELITY_CHECK`.

From `cloudflare`, run `npm ci`, `npm test`, and `npm run check:deploy` with a running Docker daemon. The dry-run prepares the backend image context and builds both configured containers. Review the staging configuration and bindings before manually deploying it with Wrangler. In `design-engineer-plugin`, run `npm ci`, `npm run typecheck`, and `npm run build`, then load the build with the staging API configured in the Figma development plugin. Configure GitHub to return to the staging Worker at `/auth/github/callback`. Configure Google to return to the staging Supabase Auth callback, then allow the staging Worker redirect at `/auth/google/callback/*` in Supabase Auth. Point the Razorpay test webhook at the staging Worker path `/billing/webhook` and use the test webhook signing secret. Website assets and pricing are unchanged by this increment.

## Staging verification and recovery

- Run successful and failed builds. Use the build UUID to correlate the plugin status, Supabase records, Cloudflare logs, and the `job-<UUID>` container. Confirm an instance is stopped after the job response or stale cleanup. Check queue depth, failed dispatches, and zombie runtimes.
- Read the build's `minute_reservations` entry before and after settlement. Confirm failed builds finish with zero billed seconds and release the reservation. Check quota exhaustion separately and verify successful charges are capped at the reservation.
- Run duplicate delivery checks and simulate a temporary database outage in staging. Confirm no duplicate PR, no unexpected reconciliation of a newly claimed build, and bounded container lifetime. A PR created immediately before persistence failure currently requires manual investigation using the build UUID.
- Verify sign-in, Razorpay capture, renewal and cancellation with sandbox subscriptions and check normal and administrator fidelity access.
- If staging regresses, restore the previous Worker and matching image. Leave migrations 016 and 017 in place. Their additions are compatible with the prior backend. Do not roll a pre-015 backend back onto changed settlement semantics without a coordinated billing recovery plan.

Production monitoring, R2 backfill, separate Codex authentication, and representative Cloudflare memory and runtime benchmarks require additional implementation and staging verification.
