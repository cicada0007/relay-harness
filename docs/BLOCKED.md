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

### B-05 The Polar products for the four plans (D-63)

- **Needed by:** selling Pro and Team at all. Every checkout refuses with `billing_product_not_configured`, naming the variable, until these exist.
- **Only you can do this:** there is no Polar token on this machine, and creating billing products is a change to what customers are charged. I will not handle a token in a chat. Put one in `apps/web/.env.local` yourself and I can create the products through the API, or make them in the Polar dashboard — either is fine.
- **Five products, in Polar first, always** — the pricing page must never advertise a price the checkout does not charge:

  | Product | Price | Kind | Worker secret |
  |---|---|---|---|
  | Relay Pro (monthly) | $15/month | subscription | `POLAR_PRODUCT_PRO` |
  | Relay Pro (yearly) | $144/year | subscription | `POLAR_PRODUCT_PRO_YEARLY` |
  | Relay Team (monthly) | $25 per seat/month | subscription, per-seat | `POLAR_PRODUCT_TEAM_SEAT` |
  | Relay Team (yearly) | $240 per seat/year | subscription, per-seat | `POLAR_PRODUCT_TEAM_SEAT_YEARLY` |
  | Sandbox minutes (500) | $10 | one-time | `POLAR_PRODUCT_SANDBOX_PACK` |

- **Keep** `POLAR_PRODUCT_TEAM` and `POLAR_PRODUCT_TEAM_YEARLY` set: they are the $15 Team the one paying team bought, and it keeps that price and keeps Team.
- **Then, in order:** set the five secrets on the Worker; apply migration `0019_the_four_plans`; deploy relay-web; release the harness. The agent enforces the limits only from the release, so the web must go first.
- **Unblocked when:** `/api/billing/checkout?plan=pro&interval=year` redirects to a Polar checkout rather than answering `billing_product_not_configured`.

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

### B-04 Shipping the relayevals.com/admin control room (D-57)

- **Needed by:** the founder's request that relayevals.com/admin be the admin panel, and the short install command.
- **Done:** paranormal07/relay-harness#58 (panel) and #59 (`relay remote`), and paranormal07/relayevals#46 (install.sh) and #47 (the control room). Each has its tests and checks green on this machine. Nothing is merged or deployed.
- **What's missing, in order:**
  1. **Merge** the four PRs: say "merge". #59 is stacked on #58, so #58 goes first.
  2. **Router** (serves the short install command), in a terminal in `relay_reliable/infra/cloudflare/relay-downloads-router`: `npx wrangler deploy`. Auto mode refuses this command, so it has to be run by hand.
  3. **Migration 0018** on Neon production, in `relay_reliable/apps/web` on `main` after the merge: `npm run db:migrate`. It only adds two tables.
  4. **relay-web**, from `main` after the merge, in the same folder: `npm run deploy:worker`. Deploying before the merge removes the new pages and routes.
  5. **Release 0.6.93:** say "publish". Until then no machine has `relay remote`, and /admin shows every user how to connect one.
  6. **On each machine:** `relay remote on --control`.
- **Unblocked when:** `curl -fsSL https://relayevals.com/install.sh | head -3` shows the relay installer, and relayevals.com/admin lists a machine a minute after step 6.
