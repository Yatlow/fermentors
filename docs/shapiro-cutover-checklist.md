# Shapiro production cutover: execution checklist (NOT YET AUTHORIZED)

**Status:** staging only. Do not change the live Web App URLs, quality function variables, script ownership, EmailJS delivery flag, scheduled triggers, or Firebase project settings merely because this document exists.

## Inventory and immutable targets

- Firebase Hosting / Firestore project: `fermenter-dashboard-bada3` (same project throughout transition).
- Old main Apps Script ID: `1ALuoqrBwhSVlIdJ56DCYFxmJhT9RRgoW0wD2dL6zXgUQsF1HVzR8J8QK`.
- New main Apps Script ID: `1gMoMFhhvszpAuFYJw_rDP2UOpqbGBYXvt6GngHOFEe9Va_L_j139GIaV`.
- Old listener Apps Script ID: `1S4vqA9svVVNVQ7gBuBMf58S8fleLhKKewACbkmg3kXbTLmE_fYyUJ3xp`.
- New listener Apps Script ID: `17Wpcc-MkSoiZ3Y2NFg3R-3RDib2mDK6lxuAsEovLxROxFb_O4WKI96BH`.
- Keep email sender `brewcrew@shapirobeer.co.il`, keep billing on Blaze, and keep full rollback credentials.
- GitHub repository: `Yatlow/fermentors`; branch `migration/shapiro-ci-prep`; PR #329 is a DRAFT.

## Pre-cutover hard gates

1. Fresh branch parity: `main` has not advanced since the staging HEAD push; rerun all server, client, and listener tests against current `main` before a new staging push. Confirm source parity between the new projects and the tested commit.
2. Verify the two **new versioned** Web App deployments serve their intended immutable version. HEAD push alone does NOT update these deployments.
3. Confirm access to actual Drive folders, all required brew templates, quality sheet/media, Firestore read/write scopes, and the Calendar under `app@shapirobeer.co.il`. Do not assume Editor permissions alone transfer ownership.
4. Compare secret presence, key length and matching fingerprints **without showing values**: `QUALITY_WEBHOOK_SECRET` between Apps Script and Firebase Secret Manager, `QUALITY_EMAILJS_PRIVATE_KEY`, `CELLAR_LISTENER_SECRET` between main and listener. Keep `QUALITY_EMAILJS_ENABLED` false in standby; change only after old worker is out of service.
5. Inventory *all* old and new ScriptProperties and classify by: credentials/config, idempotency keys (`post_idempotency:`), pending operation/outbox state, packaging/shipment dedupe windows, listener sheet mapping (`cellar_listener:`), maintenance watermarks and volatile cache. ScriptProperties is project-scoped; copying source code or secrets alone is insufficient.
6. Take a private backed-up snapshot of state and source versions. Do not put properties, tokens, user contact data or secrets in public GitHub logs/PR. Check capacity limits and avoid blindly copying stale trigger-installed flags. Maintain access to the old snapshot for rollback.
7. Confirm the old listener's per-sheet installable onEdit triggers and hourly reconciliation, plus the old main's five-minute `runAsyncMaintenance_` trigger. Trigger visibility depends on the executing Google account; verify under each owner. New main/listener should have **zero** live triggers until cutover.
8. Run end-to-end writes in genuinely isolated test resources: create/read/update one fake measurement in a test Firestore environment and sheet, test dedupe and retries, creation of new brew, packaging/pallet behavior, cellar edit, quality intake, and email routing against a non-production inbox. Do not run `runFermentorCycle`, `setupCellarListenerService`, `reconcileCellarListeners_`, a production `doPost`, or quality queue recovery on real live data to simulate a test. Source-only tests cannot fulfill this gate.
9. Plan a quiet operational window with no brewery form submissions, manual sheet edits, outgoing pallets or quality reports in progress. Record Firestore queue/outbox states and check that all jobs are drained. Identify workers with leases/in-progress state.
10. Prepare immutable recovery references: old and new Web App URLs/deployment IDs, previous Firebase Hosting release, old and new script property snapshots, current Google account authorization, and a named person who can perform rollback.

## Actual cutover: execute only after explicit authorization

1. Announce the quiet period and pause submissions or queue them durably; do NOT silently drop reports.
2. Finish or drain existing queued outbox/quality jobs and verify outcomes. Capture final idempotency and listener mapping state.
3. Disable the OLD main scheduled triggers; disable the OLD listener onEdit triggers and its hourly reconciliation; verify zero **old** managed triggers under the old executing account. Do not delete the old Web Apps or credentials.
4. Migrate required state into the new scripts, filtering volatile caches and old trigger-installed flags. Validate state/fingerprints without logging raw values.
5. Install the NEW listener triggers exactly once for active sheets and one hourly trigger, with proper mappings; install exactly one NEW five-minute main maintenance trigger. Verify trigger counts and execution account; NEVER run both generations simultaneously.
6. Update production client `VITE_APPS_SCRIPT_URL` / source fallback and deploy Hosting using a tested build. Update the Cloud Function's `QUALITY_APPS_SCRIPT_URL` to the new main versioned Web App and redeploy the *quality-reports* codebase only after confirming the HMAC secret matches. Confirm all old production paths have been replaced, including repo variables.
7. Enable quality email sending only on the single active server, keeping `brewcrew@shapirobeer.co.il` as sender. Verify one mail on one NEW test case and no backfill/duplicates. Keep explicit gate for live deliveries.
8. Unpause normal operations. Observe real end-to-end production transactions for fermentation, cellaring, packaging, shipment and quality.

## Stop / rollback criteria

Immediately stop cutover if any: double trigger ownership, duplicate submissions/pallets/emails, missing queue/idempotency record, incomplete HMAC wiring, wrong Google account, inconsistent sheet data, or unmatched current `main` vs staged source.

Rollback is **not** simply switching URLs: first quiesce the new writers, inventory all completed new writes and outstanding jobs, reconcile state and idempotency into the old project, then re-enable the old triggers and old routes exactly once. Preserve the successful work already committed to Firestore/Sheets. Never delete new data to force rollback.

## Evidence to record (avoid secrets)

- Git SHA of staging and approved release.
- Tests and successful deployment version numbers.
- Count and handler type of OLD and NEW triggers before/after.
- Snapshot timestamps, key names and safe fingerprint comparisons only.
- Outbox, pending queue, retry, failure and duplicate counters before/after.
- Single test submissions' reference IDs, receipts and destination (redact contact details).
- Post-cutover monitoring results and explicit go/no-go approval.

## Verified staging milestones as of 2026-12-27

- GitHub Actions isolated staging identity, source validation and tests passed.
- Tested source was synchronized to both new Apps Script HEAD projects (37 main files, 2 listener files), using the designated brewery account; see GitHub Actions run 52154198886.
- **Both new versioned Web Apps were explicitly published as version 2**, and the exact expected new deployment IDs were validated; see GitHub Actions run 52154496441.
- This is source/deployment readiness only, NOT live traffic, isolated integration test, queue/ScriptProperties reconciliation, or trigger ownership readiness.

## Outstanding blockers as of 2026-12-27

- No verified isolated write-test environment or successful end-to-end write-test suite.
- New versioned Web Apps (@2) are deployed but have not passed an isolated, end-to-end write/read smoke test.
- Required project-scoped ScriptProperties and listener trigger map have not been fully reconciled.
- Old/new trigger ownership handoff has not been performed and should not occur before approval.
- Production frontend and quality Cloud Function are intentionally unchanged.

This is a plan and checklist, not proof of cutover readiness.
