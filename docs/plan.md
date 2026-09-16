# Plan: next version (router, E2B tests, run report)

> Supplied on 14 September 2026 and kept as written. Where the brief differs, the brief wins (D-16): quotas are 60 minutes per task and 600 per day, reports live on the task's branch, and code uses tier names.

Written 14 September 2026 from the first overnight customer run. Three features, one release. Target: four to six weeks.

## What the feedback said

The customer ran Relay overnight on Friday and Cursor cloud overnight on Saturday. Verdict: Relay's one real advantage was running in the local environment (no sandbox, same envs, same secrets); otherwise "no massive win yet." Three reasons, in their words:

1. No steering. Relay gave the initial brief and small nudges; it did not direct the agent to do things a certain way.
2. One model for everything. Expensive frontier credits (Astra, Fable) spent on small outcomes; the customer wants workhorse models (Sol, Opus) to do most coding and frontier models consulted for decisions.
3. Tests. Test reports need real, deterministic browser automation tests, which the customer does by hand today and most people do not do at all.

And one easy win: after a long run, a Markdown report of every test, every major and minor change, and everything that needs the customer's hand.

The diagnosis: the harness ran, but it did not supervise. The next version makes the supervisor visible: it decomposes, assigns, consults, tests in a real browser, and reports.

## The release in one line

A frontier model plans and decides, workhorse models code, every task's tests run in an E2B sandbox Relay pays for, and the run ends with a report the customer can read over coffee.

---

## Feature 1: Model router

### Goal

Take the customer's prompt, dissect it into tasks, assign each task to the model best suited to it, and consult a frontier model at decision points. Cut frontier spend on small outcomes; raise output quality on the decisions that matter. Make steering visible.

### Design: two tiers, routing at task granularity

Two roles, each with a model chosen by policy:

- Decider (frontier: Astra, Fable, or whichever the customer allows). Decomposes the prompt, writes each task's brief and done-criteria, picks the worker per task, reviews at checkpoints, resolves stuck states, does the final review.
- Worker (workhorse: Sol, Opus, or the customer's choice). Does the coding turns inside a task.

Routing happens once per task, when the task manifest is written. It does not happen mid-task. A task's worker model is fixed for that task, recorded in the manifest, and inherited by that task's subagents. This keeps every run reproducible (the artifact says exactly which model did what) and avoids the silent mid-run swaps that make results impossible to compare.

The Decider's consultations are explicit, budgeted calls with their own event type, so the report can show "consulted Fable 6 times, $2.10" next to "Sol did 140 turns, $4.80."

### How it works

1. Intake. The prompt (or backlog item) goes to the Decider with the repo blueprint and knowledge. It returns a task graph: tasks with briefs, done-criteria, dependencies, estimated size (S, M, L), risk (low, medium, high), and a suggested worker per task.
2. Assignment. The router applies the suitability table (below) and the org's allowed-models policy to the Decider's suggestion. The result is written into each task's manifest. The customer sees the plan before it runs (or after, in unattended mode, with the plan in the report).
3. Execution. Each task runs on its worker model through the normal loop, with its own budget carved from the run's budget.
4. Consult points. The worker's loop calls the Decider when: the task's plan needs a design choice the brief did not settle; a stuck or plateau detection fires; a check fails twice on the same criterion; the diff exceeds the task's expected size by 2x; or the task claims done. The Decider returns a short direction (continue, change approach with these instructions, split the task, escalate to human). That direction is steering, and it lands in the log and the report.
5. Final review. When the task graph completes, the Decider reviews the whole diff against the original prompt and writes the summary and the "needs you" list for the report.

### Suitability table (default; editable per org)

| Task profile | Default worker | Why |
|---|---|---|
| S or M, low risk, single language, tests exist | workhorse fast tier | Cheapest that passes tests |
| L, or cross-file, or medium risk | workhorse strong tier | Needs the larger context and more careful edits |
| High risk (auth, payments, migrations, public API) | strong tier, with Decider review mandatory at done | Mistakes are expensive |
| Test authoring (unit, integration, browser) | workhorse strong tier | Tests need care; browser tests especially |
| Research or spike (no code change) | fast tier | Output is a note |
| Decisions, decomposition, review | Decider (frontier) | Where quality shows |

Tiers map to concrete models in Models settings. Example mapping the customer described: fast tier = Sol, strong tier = Opus, Decider = Fable or Astra.

### Cost control

- Decider budget per run (turns and spend), default 15 percent of the run's spend cap. When it is exhausted the worker continues without consults and the report flags it.
- Consult calls send the task brief, the last three turns' summary, the diff stat, and the failing check, not the whole context.
- Cost view in the report and the panel: spend by role and by model, with what the run would have cost at all-frontier for comparison.

### Recorded

Task manifest: decider model, worker model, suitability row, allowed-models policy version. Events: route.assigned, consult.request, consult.direction (with the direction text), review.final.

### Acceptance

- A multi-part prompt becomes a task graph with per-task briefs and done-criteria, visible before execution.
- Each task's model is fixed and recorded; no mid-task model changes appear in any log.
- Consults are budgeted, logged, and shown in the report with their directions.
- On the customer's overnight prompt, frontier spend falls to under 25 percent of total spend with resolved rate unchanged or better (measured on the run's own judge).

### Effort

Two to three weeks: Decider intake and task graph (4 days), router and manifest plumbing (3 days), consult points in the loop (4 days), final review (2 days), cost view (2 days).

---

## Feature 2: Tests in E2B sandboxes, with deterministic browser tests

### Goal

Every task's checks (test, lint, build) and its browser tests run in an isolated E2B sandbox that Relay provides. Customers need no E2B key and no setup beyond their blueprint. Browser tests are deterministic by construction. Coding still happens locally in the customer's environment (the advantage the customer liked); only verification moves to the sandbox.

### Why E2B for tests and not for coding

Local execution keeps the customer's environment, secrets, and speed. Test runs are the part that benefits from isolation: a clean machine every time, parallelism without contention, a real browser without polluting the developer's machine, and deterministic conditions. Splitting the two keeps the local advantage and adds the reliability the customer asked for.

### How it works

1. Template per repo. From the blueprint (runtime, initialize, services), Relay builds an E2B template for the repo on first use and rebuilds it when the lockfile hash changes. The template has the dependencies installed, Playwright with browsers, and the blueprint's services available. Build once, reuse for every task.
2. Test run per checkpoint. At a task's CHECK, the harness pushes the worktree diff to a fresh sandbox from the template, applies it, and runs the blueprint's test, lint, and build commands plus the browser suite. Results, junit or equivalent output, Playwright traces, screenshots, and videos come back as artifacts by digest.
3. Relay-owned key and webhook. The E2B API key is Relay's. Sandboxes are created through Relay's service, which enforces per-org quotas and receives E2B's completion webhook. The customer sees results in the run and the report; they never see or need an E2B account.
4. Fallback. If E2B is unavailable or the org's quota is exhausted, checks run locally as they do today and the report marks them "local, not sandboxed."

### Deterministic browser tests

Relay generates and runs browser tests under a fixed profile so the same test gives the same result on every run:

- Playwright with a pinned browser build in the template.
- Fixed viewport, locale, timezone, and color scheme; animations disabled; frozen clock (Date and timers) at a stated instant; a seeded random source.
- Network mocked by default for third-party calls (recorded fixtures per test); the app's own backend runs inside the sandbox from the blueprint's services.
- Seeded test data from a fixture the test names; no dependence on prior state.
- Retries set to zero in CI mode; a flaky test is a failure with a "flaky" tag, not a pass on the second try.
- Every failure captures a trace, a screenshot, and the console log, attached to the report.
- Tests the agent writes must follow this profile; the router assigns browser-test authoring to the strong tier, and the Decider reviews new browser tests before they count toward done.

Relay ships a `relay test browser init` step that adds the profile (Playwright config, fixtures folder, clock and network helpers) to a repo that has none, so "most people don't do this" becomes "Relay set it up."

### Cost control (Relay pays for E2B)

- Quota per org: sandbox minutes per task and per day (defaults: 20 minutes per task, 300 per day; Pro and Team tiers set the ceilings). The panel and the report show usage.
- Templates are cached; a sandbox lives only for the check and is killed on completion or at a hard timeout.
- Test selection: on intermediate checks run the affected tests first (from the diff); the full suite runs at the task's done check.
- Browser suites run in parallel sandboxes when the quota allows.

### Recorded

check.sandbox events with sandbox id, template hash, commands, exit codes, durations, artifact digests; quota.tick with minutes used.

### Acceptance

- A repo with a blueprint gets a template built without customer action; first test run in a sandbox completes within the quota.
- Browser tests run under the fixed profile; the same test on the same commit gives the same result across five consecutive runs.
- Traces and screenshots for every failure are attached to the report.
- Local fallback works and is labelled.

### Effort

Two to three weeks: template builder from blueprint (3 days), sandbox check runner and artifact return (4 days), Relay service with key custody, quotas, and webhook (3 days), deterministic profile and `init` (3 days), test selection (2 days).

---

## Feature 3: The run report (Markdown, saved in the folder)

### Goal

After any run, and especially after a long one, a single Markdown file the customer reads in the morning: every test, every change, every decision, and everything that needs their hand.

### Where it lives

`.relay/reports/<YYYY-MM-DD>-<task-slug>.md` in the repository worktree (committed on the run's branch), and a copy in session artifacts. The PR body is generated from the same source. Multi-task runs get one run report plus one section per task.

### Contents

```
# Run report: <prompt, first line>
Run <id> on <repo> · branch <name> · <start> to <end> · <n> tasks · <turns> turns · $<spend>

## Summary
Three to six sentences from the Decider's final review: what was asked, what was delivered, what was not.

## Needs you
- [ ] Merge PR #421 (all checks green)
- [ ] Set secret STRIPE_KEY; task 3 paused at 02:14 waiting for it
- [ ] Decide: keep the new rate limiter as middleware or move it to the gateway (see Decisions)
- [ ] 2 tests could not be fixed: src/billing/invoice.test.ts::rounds_up_cents, ::currency_fallback (see Tests)
- [ ] Review the migration in task 2 before deploying

## Tasks
| # | Task | Model | Outcome | Turns | Spend | PR |
| 1 | Fix session expiry | Sol | done, checks green | 11 | $0.84 | #421 |
| 2 | Add rate limit headers | Opus | done, 1 consult | 43 | $3.10 | #422 |
| 3 | Invoice rounding | Opus | parked: secret missing | 9 | $0.70 | – |

## Tests
Every test that ran, grouped by suite, with status, duration, sandbox or local, and links to traces for failures.
| Suite | Test | Status | Duration | Where | Artifacts |
| vitest | auth/session · expires at boundary | pass | 12 ms | sandbox e2b:4f2 | |
| playwright | checkout · applies coupon | fail | 4.1 s | sandbox e2b:4f2 | trace, screenshot |
Totals: 214 pass, 2 fail, 0 flaky, 1 skipped. Coverage delta: +2.3 percent.

## Changes
### Major (the Decider's classification: behaviour, API, schema, dependencies)
- src/api/middleware/rateLimit.ts: new; per-user token bucket, headers on 429 (task 2)
- migrations/0042_invoice_rounding.sql: new; changes invoice_cents to bigint (task 3, not applied)
### Minor (refactors, tests, docs, formatting)
- src/auth/session.ts: expiry off-by-one (task 1)
- 14 test files added or changed (listed)
Full file list with commit shas at the end.

## Decisions and steering
Each consult: when, why it was called, the Decider's direction, what the worker did next.
- 01:22, task 2: worker asked where rate limiting should live. Decider: middleware, not gateway; keep gateway config untouched. Worker followed.
- 02:40, task 2: stuck (A-B-A on header casing). Decider: use the RFC casing, add a test asserting it. Resolved in 3 turns.

## Cost and models
Spend by role and model; what it would have cost at all-frontier; E2B minutes used against quota.

## Learning
What refine wrote during this run (memories, skills), labelled observed or expected, with a link to the Learning page.

## Timeline
One line per task state change and per consult, with times.
```

### Rules

- Every number and file in the report comes from the event log and artifacts; nothing is written from memory.
- "Needs you" is first, after the summary, because it is the part the customer acts on.
- Major versus minor is the Decider's classification with its one-line reason; the customer can reclassify in the PR.
- The report is written even when the run fails or is stopped, with the state it reached.
- Long reports keep the sections; tables collapse to counts with a link to the full table in artifacts.

### Acceptance

- After the customer's overnight prompt, the report lists every test that ran with status and location, every changed file classified, every consult, and a "Needs you" list that is complete (nothing the run left for the human is missing from it).
- The PR body matches the report's summary, needs-you, and changes sections.

### Effort

One week: report generator from events and artifacts (3 days), Decider classification and summary prompts (1 day), PR body (1 day), folder commit and morning delivery (1 day).

---

## Sequencing

Weeks 1 to 2: router core (intake, task graph, assignment, manifest plumbing). Report generator in parallel, since it only needs events that already exist.
Weeks 2 to 4: consult points and final review; E2B template builder and sandbox check runner; Relay service with key, quotas, webhook.
Weeks 4 to 5: deterministic browser profile and `init`; test selection; report gains the sandbox and consult sections.
Week 6: run the customer's overnight prompt again with all three on; compare against the Friday run (resolved rate, frontier share of spend, tests run, report completeness).

Release when: the week 6 comparison shows frontier spend under 25 percent, browser tests deterministic across five runs, and the customer's "needs you" list is complete.

## Risks

- Router quality depends on the Decider's decomposition. Mitigation: the plan is visible before execution in attended mode; the report shows every consult, so bad steering is diagnosable.
- E2B cost is Relay's. Mitigation: quotas, template caching, test selection, hard timeouts; watch minutes per resolved task in the panel.
- Browser tests written by the agent can be brittle even under the profile. Mitigation: Decider review of new browser tests; flaky tagging; zero retries.
- Consults can become a second chat. Mitigation: consult inputs are a fixed small packet; Decider budget is capped.
- Reports can get long. Mitigation: needs-you first; counts with links for long tables.

## What this does not change

Local execution for coding stays. One binary, one install. Routing is per task and recorded; a task's subagents inherit its worker. The E2B key never reaches the customer's machine; sandboxes run tests, not the agent.
