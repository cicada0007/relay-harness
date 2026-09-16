# Blocked

Items only you can provide. Work continues on everything else. Remove an item once it is resolved.

## Open

### B-02 Customer inputs for the release comparison

- **Needed by:** the Step 4 release gate (the comparison against the Friday overnight run).
- **What's missing:**
  - the exact overnight prompt;
  - the Friday run's files (session files or supervisor state) and pull requests;
  - the browser flows they test by hand today.
- **Unblocked when:** these are placed in a folder on this machine and its path is added here.


### B-03 Turning on Relay's sandbox service

- **Needed by:** Step 4c. Until then every queue check runs on the developer's machine, labelled "local, not sandboxed" with the reason "the sandbox service is not set up yet" or "this Relay server has no sandbox service".
- **What's missing:** operator steps on relayevals.com that need production credentials, all from `relay_reliable/apps/web` once the broker PR is merged:
  1. Rotate the E2B API key in the E2B dashboard. The current one was pasted into a chat and must be treated as exposed.
  2. Set the new key as a Worker secret: `npx wrangler secret put E2B_API_KEY`.
  3. Choose a random webhook secret of at least 32 characters, and set it the same way: `npx wrangler secret put E2B_WEBHOOK_SECRET`.
  4. Apply migration 0017 to the production database: `psql "$DATABASE_URL" -f drizzle/0017_the_sandbox_minutes.sql`. It only adds tables, a column and a constraint, and it is safe to run twice.
  5. Deploy the Worker: `npm run deploy:worker`.
  6. Register the webhook, with both values in the shell: `node scripts/register-e2b-webhook.mjs`. `--list` shows what is registered.
- **Unblocked when:** the six steps are done. A signed-in `relay queue run` then logs "checks run in Relay sandboxes", and its report shows `sandbox <id>` under Tests.
