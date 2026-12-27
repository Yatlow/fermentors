# Shapiro Apps Script CI migration — preparation only

This branch adds a **read-only** GitHub Actions check for the two new Apps Script deployments under `app@shapirobeer.co.il`. It does not change either existing production workflow, any frontend/backend URL, Firebase data, billing, or scheduled triggers. It must not be merged until the production cutover is explicitly coordinated (merging into main triggers the existing Hosting workflow).

## New credential (separate from production)

The repository is public. Never commit a `.clasprc.json` file, paste it into a PR, or print its contents. Do not overwrite the current `CLASPRC_JSON` secret.

1. Enable Google Apps Script API in [Apps Script user settings](https://script.google.com/home/usersettings), signed in as the Shapiro app account.
2. On a trusted computer with Node.js and GitHub CLI installed, authenticate clasp using its own file, selecting **app@shapirobeer.co.il**, not a personal Google account.

```bash
umask 077
mkdir -p "$HOME/.config/shapiro-clasp"
AUTH="$HOME/.config/shapiro-clasp/.clasprc.json"
npx --yes @google/clasp@3.4.1 --auth "$AUTH" login
npx --yes @google/clasp@3.4.1 --auth "$AUTH" show-authorized-user
```

Confirm the email shown is the app account. The next command reads the credential directly from the file into the GitHub Actions environment secret; it does not print the credential. Use an authorized GitHub CLI session for Yatlow/fermentors.

```bash
gh auth status
gh secret set CLASPRC_SHAPIRO_JSON --repo Yatlow/fermentors --env shapiro-staging < "$AUTH"
```

If the environment does not exist, create it at repository Settings → Environments → New environment (`shapiro-staging`). Restrict it to the `migration/shapiro-ci-prep` branch, and require an authorized reviewer if appropriate.

3. Rerun **Verify Shapiro Apps Script migration (read only)** on the migration branch once the secret is installed. The initial branch-triggered check is expected to report a missing secret until configured. The workflow verifies the authorized account exactly, both versioned deployment IDs, and access to the source code through pull. It cannot push code, change deployments, or run Apps Script functions.

## Next — separate, coordinated cutover only

After the check passes, prepare the production change: point both clasp configs at the new IDs, use the new credentials with production access controls, update the two deployment IDs explicitly, update the frontend and the quality Cloud Function URLs, reconcile and drain existing queues, safely transfer installable triggers, enable quality email send only on the active primary server, verify real write/read paths, and keep a rollback plan. Do not change the old deployment or its credential during staging.

Existing EmailJS sender stays unchanged. Existing Firebase project and billing stay unchanged.
