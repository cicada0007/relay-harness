# Blocked

Items only you can provide. Work continues on everything else. Remove an item once it is resolved.

## Open

### B-02 Customer inputs for the release comparison

- **Needed by:** the Step 4 release gate (the comparison against the Friday overnight run).
- **What's missing:**
  - the exact overnight prompt;
  - the Friday run's files (session files or supervisor state) and pull requests;
  - the browser flows they test by hand today.
- **Done meanwhile (D-52):** the comparison ran on a stand-in request of the same shape. It needs rerunning on the customer's prompt.
- **Unblocked when:** these are placed in a folder on this machine and its path is added here.

### B-04 Model access for the price-ordered comparison

- **Needed by:** the Step 4 release gate. The frontier-share figure is still an estimate (D-52).
- **What's missing:** a model login with allowance left. The Codex login on this machine is on a free ChatGPT plan. It refuses every call with `usage_limit_reached` until 16 Oct 2026, 10:12 UTC.
- **Unblocked when:** that date passes, or `relay` is signed in (`/login`) to a ChatGPT plan with Codex allowance. Then rerun the stand-in's second pair:
  - baseline: all gpt-5.5;
  - routed: gpt-5.5 as the Decider, terra as the strong tier, luna as the fast tier.

  At API rates, the two runs are worth about $2.50.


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
