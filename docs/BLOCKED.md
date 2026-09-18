# Blocked

Items only you can provide. Work continues on everything else. Remove an item once it is resolved.

## Open

### B-02 Customer inputs for the release comparison

- **Needed by:** the Step 4 release gate (the comparison against the Friday overnight run).
- **What's missing:**
  - the exact overnight prompt;
  - the Friday run's files (session files or supervisor state) and pull requests;
  - the browser flows they test by hand today.
- **Done meanwhile (D-52):** the comparison ran on a stand-in request of the same shape, with the tiers in price order, and met every release criterion. It needs rerunning on the customer's prompt.
- **Only the customer has these:**
  - Their Friday run happened on their machine, and nothing from it reached Relay's servers.
  - GitHub shows no pull requests from it to this account.
- **Unblocked when:** these are placed in a folder on this machine and its path is added here.

### B-03 Turning on Relay's sandbox service

- **Needed by:** Step 4c.
- **Done on 16 Sep:**
  - Migration 0017 is applied to production.
  - `relay-web` is deployed with the sandbox routes, `E2B_API_KEY` and `E2B_WEBHOOK_SECRET`; `POST /api/sandbox/templates` answers 401 without a sign-in.
  - The E2B webhook (`sandbox.lifecycle.killed`) points at `https://relayevals.com/api/webhooks/e2b`. Its secret was replaced after the first one was pasted into a chat, and the new one was never printed.
  - The deploy was made from the broker branch, before paranormal07/relayevals#45 was merged. Deploying `main` before that merge would remove the routes.
- **What's missing:**
  1. **Rotate the E2B API key** in the E2B dashboard: create a new key and delete the old one, which was pasted into a chat and still works. Put the new key in `~/.zshenv`, then, in a new terminal in `relay_reliable/apps/web`: `printf %s "$E2B_API_KEY" | npx wrangler secret put E2B_API_KEY`.
  2. **Webhook deliveries.** E2B records the `killed` events, but no delivery reached relayevals.com in four tries over 15 minutes, although the URL answers requests from E2B's own network. Check the webhook's delivery log in the E2B dashboard, or ask E2B support. Minutes are still booked when a check finishes, or at the sandbox's timeout; the webhook only replaces that figure with E2B's own.
- **Unblocked when:** the key is rotated and a delivery is seen (`npx wrangler tail relay-web` shows `POST /api/webhooks/e2b` with 200). A signed-in `relay queue run` logs "checks run in Relay sandboxes" once the harness PR is released.

### B-04 Connecting a machine to relayevals.com/admin (D-57)

- **Needed by:** the founder's request that relayevals.com/admin be the admin panel.
- **Done on 17 Sep:**
  - #58, #59 and paranormal07/relayevals#46 and #47 are merged.
  - The downloads router is deployed: `curl -fsSL https://relayevals.com/install.sh` serves the relay installer.
  - Migrations 0017 and 0018 are recorded on Neon production; 0017 had been applied by hand and was re-run harmlessly. `npm run db:migrate` does not read `.env.local`; `node --env-file=.env.local node_modules/drizzle-kit/bin.cjs migrate` does.
  - relay-web is deployed. Signed-out visitors to /admin are sent to sign in, and `/api/fleet/sync` answers 401 without a token.
  - v0.6.93 is published on the stable channel, and a clean install of it has `relay remote`.
- **What's missing:** on this machine, which runs 0.6.92, `relay update` and then `relay remote on --control`.
- **Unblocked when:** relayevals.com/admin lists the machine, about a minute after that.
