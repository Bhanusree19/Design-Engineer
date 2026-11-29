# Cost hardening — first increment (not deployment-ready)
This commit caps job containers at 20, samples logs, reduces billing polling and caches single-branch checks, exits idle rejected dispatches, and introduces migration 015 for deferred settlement and build limits. Free lifetime policy remains unchanged; Plus changes to 120 only if still at 100.
Before deploying: pause dispatch, drain all active reservations, apply migration 015 in staging, validate billing and renewal, and deploy matching backend/plugin together. Do not run old backend against new billing functions. Existing historical failed charges are not automatically refunded.
Remaining: complete Worker API migration, persistent OAuth state, separate sign-in image, R2 migration, cancellation, hard deadlines/leases, period-specific settlement, explicit stale container destruction, credential rotation, security review and performance benchmarks. Existing API sleep remains 20 minutes to preserve in-memory OAuth state. SQL scenario suite and CI must pass before release.

## Second increment
Authenticated build status, billing status/history and health now run directly on the Worker, with ownership filtering and fidelity redaction; other routes still use the API container. Codex credential refresh uses conditional update after a successful agent run. SQL regression expectations updated for deferred settlement and 120-minute Plus. Full migration, cancellation, persistent OAuth, storage and benchmark work remain; do not deploy without tests.

## Lifecycle hardening increment

The dedicated job process allows up to 15 seconds to claim, 15 minutes to execute, and 10 seconds to settle before scheduling process exit. The execution deadline applies even when a metering RPC or settlement RPC stalls. An in-process duplicate waits for a claim to resolve and acknowledges an already running build. Stale reconciliation checks the expected state and cutoff again under a row lock, then invokes the job container's stop RPC for successfully finalized running jobs. The stop RPC checks the runtime running flag before calling the installed Containers SDK 0.0.28 destroy method.

Migration 016 adds the state check without altering the original settlement procedure. The historical failed-charge report is read-only. If GitHub created a PR and Supabase did not persist it, automated PR recovery remains pending. Settlement still lacks subscription-period attribution.

The shared API container still handles most operations. Worker migration, durable OAuth, Codex sign-in image isolation, R2, cancellation, durable submission idempotency, abuse controls, and production benchmarks remain open.

The queue now checks job status before obtaining a job container stub. It acknowledges active and terminal duplicates and retries when status is unavailable. The main queue retries five times. The dead-letter consumer retries reconciliation three times and releases holds only for jobs still queued. GitHub reconnection clears cached branch errors, and the browser tests exercise the current Figma canvas selection flow.


## Execution configuration and GitHub delivery

Migration 017 captures the stack and repository context alongside the existing repository, branch, and model snapshots. The dedicated build container uses those saved values and verifies the claimed job owner through a single-use internal handoff. Screen content remains mutable until execution reads it.

Implementation branches use the job UUID. An ambiguous GitHub create response triggers a lookup for the same head and base before the request is treated as failed. This handles a lost GitHub response while the build process is alive. Recovery after database settlement failure or container loss still requires a durable reconciliation mechanism.
