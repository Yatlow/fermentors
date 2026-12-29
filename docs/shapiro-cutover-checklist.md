# Shapiro production cutover: execution checklist (NOT YET AUTHORIZED)

**Status** · Staging only. Do not change the live Web App URLs, quality function variables, script ownership, EmailJS delivery flag, scheduled triggers, or Firebase project settings merely because this document exists.

## Evidence from 2026-12-28

**Hold production.** The last verified production commit is `260123fd`. Keep [PR 329](https://github.com/Yatlow/fermentors/pull/329) separate from the [cutover draft](https://github.com/Yatlow/fermentors/pull/330). Never merge the test branch to trigger a release.

- [Read-only audit](https://github.com/Yatlow/fermentors/actions/runs/52226306267) verified that all 37 main files and both listener files match Git, HEAD and the published version 2. The brewery identity can copy the three default templates, add files to the brew and media folders, and edit the log, quality and packaging sheets. The standby main has only five settings and no Drive overrides.
- At inspection time nine queue counts were zero. Repeat the aggregate read immediately before transfer by rerunning the migration verification workflow on its reviewed SHA. Unflushed ScriptProperties logs, phone outboxes and running Apps Script executions require separate owner checks.
- [Isolated checks](https://github.com/Yatlow/fermentors/actions/runs/52226306275) exercise synthetic measurements, a lost brew creation acknowledgement, duplicate packaging and edit triggers, plus quality mail intercepted locally. The Firestore emulator uses a Commit for timestamp-guarded PATCH operations because its PATCH handler reported a base version of zero. The adapter retains both the original timestamp and field mask. A stale competing claim must fail.
- The staging clasp OAuth client has Drive access. Native spreadsheet import and export succeeded. Sheets API creation by that client returned SERVICE_DISABLED. A separate connected account performed two real cell writes and readbacks. The separate editor check below used the actual Apps Script measurement writer.
- [Cutover checks](https://github.com/Yatlow/fermentors/pull/330/checks) include the legacy packaging fallback. The release calls one shared Apps Script workflow. It verifies both remote copies before allowing Hosting. A browser-only change must leave the verified Web App versions untouched.

### Standby editor and trigger checks

- Both standby web apps execute as the brewery account on version 2. The UI showed zero triggers on each. The new listener URL matched its deployment. The shared credential matched inside each pair, with a separate credential for the new pair. Webhook and EmailJS keys compared equal across the old and new main projects. Delivery was on for the existing server and off for the standby. This does not prove the current Secret Manager value or the live email recipients.
- An editor-only check in the standby main created a temporary native spreadsheet and called the existing measurement writer three times. The insert, update and repeated update left one row with the updated temperature, preserved pressure and sugar, and one copy of the appended note. The file was trashed, no trigger was created, and the temporary check was removed. No web endpoint or scheduled process was invoked.
- The brewery account could read the operational calendar and query Firestore. The data returned 18 distinct active spreadsheets. All were readable and editable. The counts for brewing and cellar matched the respective legacy edit trigger counts. Counts alone cannot verify each trigger target. Resource Manager permission testing from Apps Script was unavailable (SERVICE_DISABLED). A separate IAM check can confirm a direct grant without writing production data.
- All 50 recent executions sampled in each previous project were marked completed. Treat that as a point-in-time sample. The old main UI displays only the first 50 properties. The old listener had 15 mapping entries. Neither the screen nor the read-only helper provides a full private backup.

| Project | Existing duties | Expected standby until approval |
| --- | --- | --- |
| Main | 3 brewingSheetOnEdit, 1 runAsyncMaintenance_, 6 other timers below | 0 triggers |
| Listener | 15 cellarSheetOnEdit, 1 hourlyCellarListenerMaintenance | 0 triggers |

Capture the exact schedules under the old owner for `syncCalendarToFirestore`, `clearPackagingCache`, `cleanOldCalendarEvents`, `resetChangeCache`, `calculateWeeklyStyleAverages`, and `syncActiveHistoricalMeasurements`. Check whether each is still needed and whether the task already runs in the shared maintenance cycle. Record its next run, replacement or retirement before disabling the old job. Avoid scheduling the same work twice. Recompute edit targets from current tank state at switchover.

### Recovery references observed before cutover

| Resource | Observed reference |
| --- | --- |
| Production Hosting | `556d6d15ae274ecf` |
| Current main Apps Script | version 262 |
| Current listener | version 4 |
| Quality function in europe-west1 | `qualityreport-00010-cof` |
| Standby main and listener | version 2 each |

The active quality function currently targets the production main. The audit job cannot see a repository-level quality URL. Check the production environment variable separately. During approved cutover the manual quality workflow also accepts an explicit verified Hosting route. This option refuses a stale Hosting SHA and still checks the approved Shapiro URL. Keep a private copy of the previous URL and the release references before changing anything.

### Owner checks that still block production

1. Confirm the protected production environment only accepts main and verify the brewery credential there. The staging credential alone only establishes staging identity.
2. Inspect the four projects under the actual trigger owners. The optional [owner audit](../tools/shapiro/owner-audit.gs) is kept outside clasp roots. It reads properties and trigger metadata and returns counts. If used in the editor, run `shapiroOwnerAudit_` without deployment, remove the temporary file and reverify source parity. Its output is an inventory, never a backup. The UI showed the old triggers under another owner. ScriptApp.getProjectTriggers only enumerates triggers owned by the executing user.
3. Check a private snapshot of both owners, match the webhook, notification and listener credentials locally, and verify the new listener URL. Keep standby mail off. Preserve unexpired POST receipts for 24 hours and packaging receipts for 14 days, weekly shipment markers, planning markers and warm-test manifests. Investigate interrupted requests and unfamiliar keys. Rebuild owner-specific Drive cursors, trigger flags and volatile caches. Never transfer an active lease.
4. Exercise a separately isolated Apps Script writer using disposable resources. Verify the template recipients and sender before a single authorized test delivery. The live quality worker has multiple recipients. Do not enable it for this test or put any test address into GitHub.
5. During the approved quiet window stop old ingress including cached clients and wait for outstanding executions. A successful authenticated POST calls `writeOperationReceipt_` which can recreate the five-minute trigger. Deleting it while leaving old requests flowing risks two active workers. Include main-project `brewingSheetOnEdit` triggers for ACTION 0, in addition to listener `cellarSheetOnEdit` for ACTION 1. Reconcile after transfer and verify zero old writers before resuming.

## Owner evidence supplied after the initial audit (2026-12-28/29)

- Old main: 10 triggers, 65 mapped sheets, 1020 properties, 369662 estimated bytes; 32 unclassified entries require review. Private backup reported created (1020 properties, 10 triggers). Old listener: 16 triggers, 15 mappings, 16 properties; private backup reported created. Verify restricted access and refresh both snapshots at cutover.
- New main: zero triggers, zero mappings, five configuration properties; email disabled, new listener route configured. New listener: zero triggers, zero mappings, one configuration property. Temporary OwnerAudit files were added to all four HEADs; remove only those temporary files and recheck source parity.
- Owner-local fingerprints matched within each listener pair and differed across pairs. EmailJS and webhook fingerprints matched across main projects; Firebase Secret Manager enabled version 1 matched the webhook fingerprint. No secret values recorded here.
- Production environment branch policy verified by administrator CLI: exactly main; administrator bypass enabled. Production credential identity still requires separate verification. Brewery account can list Firebase project, Hosting, qualityReport v2 and secret metadata; owner role reported in IAM. Actual deployment remains untested.
- Confirmed old main timer schedules (Asia/Jerusalem):

| Handler | Schedule |
| --- | --- |
| syncCalendarToFirestore | hourly |
| clearPackagingCache | first of month, 02:00–03:00 |
| cleanOldCalendarEvents | Sunday, 00:00–01:00 |
| resetChangeCache | first of month, 00:00–01:00 |
| calculateWeeklyStyleAverages | Saturday, 09:00–10:00 |
| syncActiveHistoricalMeasurements | daily, 03:00–04:00 |

- Still blocked: production credential identity, actual isolated hosted integration, verified single-recipient mail, classification and transfer of durable state, ownership audit, removal of temporary helpers and fresh queue checks. No production switch authorized.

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
7. Confirm the old listener's per-sheet installable onEdit triggers and hourly reconciliation, plus the main's ACTION 0 onEdit triggers and its five-minute `runAsyncMaintenance_` trigger. Trigger visibility depends on the executing Google account; verify under each owner. New main/listener should have **zero** live triggers until cutover.
8. Run end-to-end writes in genuinely isolated test resources: create/read/update one fake measurement in a test Firestore environment and sheet, test dedupe and retries, creation of new brew, packaging/pallet behavior, cellar edit, quality intake, and email routing against a non-production inbox. Do not run `runFermentorCycle`, `setupCellarListenerService`, `reconcileCellarListeners_`, a production `doPost`, or quality queue recovery on real live data to simulate a test. Source-only tests cannot fulfill this gate.
9. Plan a quiet operational window with no brewery form submissions, manual sheet edits, outgoing pallets or quality reports in progress. Record Firestore queue/outbox states and check that all jobs are drained. Identify workers with leases/in-progress state.
10. Prepare immutable recovery references: old and new Web App URLs/deployment IDs, previous Firebase Hosting release, old and new script property snapshots, current Google account authorization, and a named person who can perform rollback.

## Actual cutover: execute only after explicit authorization

1. Announce the quiet period and pause submissions or queue them durably; do NOT silently drop reports.
2. Finish or drain existing queued outbox/quality jobs and verify outcomes. Capture final idempotency and listener mapping state.
3. Block the old write routes and disable the OLD main scheduled and brew edit triggers. Account for the six additional timed duties listed above. Disable the OLD listener onEdit triggers and its hourly reconciliation. Verify zero **old** managed triggers under the old executing account. Do not delete the old Web Apps or credentials.
4. Migrate required state into the new scripts, filtering volatile caches and old trigger-installed flags. Validate state/fingerprints without logging raw values.
5. Install the NEW main brew onEdit triggers for ACTION 0 and listener triggers for ACTION 1 exactly once for active sheets and one hourly trigger, with proper mappings; install exactly one NEW five-minute main maintenance trigger. Restore the other approved schedules exactly once. Verify trigger counts and execution account; NEVER run both generations simultaneously.
6. Update production client `VITE_APPS_SCRIPT_URL` / source fallback and deploy Hosting using a tested build. Update the Cloud Function's `QUALITY_APPS_SCRIPT_URL` to the new main versioned Web App and redeploy the *quality-reports* codebase only after confirming the HMAC secret matches. Confirm all old production paths have been replaced, including repo variables.
7. Enable quality email sending only on the single active server, keeping `brewcrew@shapirobeer.co.il` as sender. Verify one mail on one NEW test case and no backfill/duplicates. Keep explicit gate for live deliveries.
8. Unpause normal operations. Observe real end-to-end production transactions for fermentation, cellaring, packaging, shipment and quality.

## Stop / rollback criteria

Stop cutover on double trigger ownership, duplicate submissions/pallets/emails, missing queue/idempotency record, incomplete HMAC wiring, wrong Google account, inconsistent sheet data, or unmatched current `main` vs staged source.

For rollback, first quiesce the new writers, inventory all completed new writes and outstanding jobs, reconcile state and idempotency into the old project, then re-enable the old triggers and old routes exactly once. Preserve the successful work already committed to Firestore/Sheets. Never delete new data to force rollback.

## Evidence to record (avoid secrets)

- Git SHA of staging and approved release.
- Tests and successful deployment version numbers.
- Count and handler type of OLD and NEW triggers before/after.
- Snapshot timestamps, key names and safe fingerprint comparisons only.
- Outbox, pending queue, retry, failure and duplicate counters before/after.
- Single test submissions' reference IDs, receipts and destination (redact contact details).
- Post-cutover monitoring results and explicit go/no-go approval.
