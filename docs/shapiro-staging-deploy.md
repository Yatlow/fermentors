# Shapiro isolated staging pipeline

This PR adds validation and an explicitly gated *future* Apps Script staging HEAD push to the two **new** projects owned by app@shapirobeer.co.il.

- On pushes to this migration branch, the workflow only validates source code and checks staging metadata.
- A manual push-staging-head operation additionally requires the phrase SHAPIRO_STAGING_ONLY.
- The old repo .clasp.json script IDs are overridden only inside a temporary workspace with the two known **new** project IDs.
- Credentials come only from the shapiro-staging GitHub environment secret, not repository files or stdout.
- Pushing HEAD does NOT redeploy the versioned Web Apps, install triggers, change Firebase, modify GitHub production workflows or alter email routing.
- Do not merge into main as a routine change: every main merge triggers the existing Firebase Hosting production workflow.
- A working staging upload is not a substitute for end-to-end tests, syncing Script Properties including idempotency state, draining queued jobs, and transferring trigger ownership exactly once.
- The old and new script copies must never run scheduled jobs simultaneously. Keep old web app URLs and secrets available for controlled rollback.

Next: isolated read/write tests, then new versioned Web App deploys, and only then a separately approved cutover of frontend and quality endpoints plus triggers. Do not enable quality emails in staging.
