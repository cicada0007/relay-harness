# Plans

Relay is free. The agent, its sessions, the daemon, goals and autonomous runs, subagents, memory, skills, MCP, recovery, reports and your own completion gate cost nothing and always will.

Five things are part of a paid plan, and all five are about doing more at once, or doing it on your own machines, rather than doing it differently:

| | Free | Pro | Team | Enterprise |
|---|---|---|---|---|
| The agent | everything | everything | everything | everything |
| `relay queue` | one repository at a time | any number | any number | any number |
| `relay queue run --unattended` | – | yes | yes | yes |
| A model chosen for each task | – | yes | yes | yes |
| Checks in Relay sandboxes | – | 300 min/month | 600 min/seat, pooled | 1,500 min/seat, pooled |
| Checks on your own runners | – | – | yes | yes |

Prices, seats and what a team adds on the web are on [relayevals.com/pricing](https://relayevals.com/pricing).

```bash
relay plans         # the plan you're on this month, and every plan side by side
relay plan          # the plan this machine is on, and what it allows, at length
relay upgrade       # pick a plan, open checkout in your browser, and wait for it to start
relay downgrade     # open your Billing page: invoices, and cancelling
relay team          # your team: seats, the cloud pool this month, the team's limits
relay agents list   # the agent CLIs Relay can run here: claude, codex and your own
relay agents add    # install one after asking, then run its own login in this terminal
```

## `relay plans`

`relay plans` answers when asked, and nothing else in Relay brings plans up. It is drawn as the design draws it (RT01): the plan you're on this month, the four plans side by side, and one choice in a box with the status line under it.

```
● You're on Pro · this month so far · resets Nov 1

    queue             any number of repositories at once
    unattended runs   on   runs keep going after the terminal closes
    a model per task  on   one model plans and reviews, another works
    cloud             ██░░░░░░░░░░░░ 48m of 5h used   4h 12m left · after that, checks run on this laptop

                            Free                Pro  ← you    Team                    Enterprise
  queue                     1 repo at a time    any number    any number              any number
  unattended runs           —                   ✓             ✓                       ✓
  a model per task          —                   ✓             ✓                       ✓
  cloud time                2 h/mo              5 h/mo        10 h/seat/mo, pooled    25 h/seat/mo, pooled
  your own runners          —                   —             ✓                       ✓
  price (yearly · monthly)  $0                  $12 · $15     $20 · $25 per seat      from $20k a year

  In every plan: sandboxes · Relay runs the proof · 0 tests changed check · honest stops · never buys usage
```

On Free, at a terminal, it ends with the choice:

```
╭──────────────────────────────────────────────────────────────────────────────────────────╮
│ ❯ 1. Upgrade          same as relay upgrade · checkout opens in your browser              │
│   2. Stay on Free                                                                         │
╰──────────────────────────────────────────────────────────────────────────────────────────╯
acme-app · main · enter upgrade · esc close                                 claude 52% · codex 30%
```

- **This month** is the server's answer for your account, with the cloud minutes used and left on a paid plan (the minutes Relay's sandboxes run your checks on). Your own Claude and ChatGPT usage is on the status line, as %; Relay never prices it.
- **The comparison** is what each plan carries as relayevals.com defines it and Relay's own prices; the only dollars are Relay's. In a narrow terminal the columns drop from the right, never the plan you're on, and a line says which.
- **The choice** shows only at a terminal on Free or the trial: ↑↓ or a digit, enter, esc. A script gets `Upgrade: relay upgrade` instead, and `--json` the numbers alone.

## Credits, and `relay topup` (pricing v5)

Shown only once relayevals.com sends credits for your account; until then nothing below appears. A credit is a dollar. Credits pay for Relay's own models, and only for them: cloud time comes with the plan each month (Free 2 h, Pro 5 h, Team 10 h a seat, pooled, Enterprise 25 h a seat) and with every top-up (70 minutes for every $10, never expiring), and when both are used up checks run on your machine. Credits are spent in this order: the month's credits, gifts (the $10 welcome bonus, 30 days), then top-ups (never expire).

- **The status line** shows `credits $27.40 · cloud 5h` beside your name; the amount turns amber when you are running low or at zero.
- **The welcome bonus** is said once, under the sign-in: `✓ $10.00 of credits added · good for 30 days`.
- **Running low** (under $1, or under 10% of the most you held) is one line under the task that took you there, said once until your balance goes up again.
- **Before a task on Relay's models** the card shows the model, about what it will cost, and the limit it stops at (Free $0.50, Pro $5, Team $10; `credits.taskLimitUsd` on a paid plan). The estimate is what a task that size usually costs on that model: the context each call resends times the calls such a task takes, counting the cache only where the model caches, at the live price; over $1 (`credits.askOverUsd`) the card asks first. While it works, the status line says what it has spent against its limit: `task $1.80 of $5`. At the limit the task stops with its work kept on its branch, and the stop says what it spent and how to go on, or to run it on your own plan, one key each: `G` goes on with the same limit (on Free, another $0.50); on a paid plan `r` doubles this task's limit (`relay retry <task> --limit <usd>`) and `o` takes it off (`relay retry <task> --no-limit`). Either holds for that task only. `credits.taskLimitUsd` set to `"off"` takes the limit off every task.
- **At zero** a task on Relay's models is saved, not started: run it on your own Claude or ChatGPT plan, top up and run it, or leave it for later. Nothing is charged.
- **`relay topup`** opens relayevals.com/topup (nothing about your machine is in the link), waits for the credits (Ctrl+C stops waiting; `--no-wait` only opens the page), says `✓ $25.00 added.`, and starts a task that was waiting for credits.
- **`relay plans`** compares Free, Pro and Team by price, monthly credits (Free $1, Pro $12, Team $15 a seat, pooled), cloud hours and Relay's models (every plan has all of them), then shows this month's refill, bonus and top-ups. The month starts on your billing day, or on the day your trial started.
- **`relay plan`** shows the month the same way: cloud hours used of those included, the cloud time left from top-ups, and your credits by kind (this month's, the bonus with its end date, top-ups).
- **The status line**, while the chat runs on Relay's models, shows the limit a task stops at (`limit $0.50 a task` on Free) in place of `cap $25 a task`, which is your own cap for a provider you pay.

## `relay upgrade` at a terminal

A bare `relay upgrade` lists Pro yearly ($12 a month, $144 billed yearly), Pro monthly ($15) and Team (from $20 a seat) in a box. Your pick keeps "✓ chosen", opens checkout in your browser, and the command waits for the plan to change:

```
╭──────────────────────────────────────────────────────────────────────────────────────────────╮
│ ❯ 1. Pro · $12/month billed yearly ($144)   ✓ chosen   any number of repositories · …          │
│   2. Pro · $15 month to month                                                                 │
│   3. Team · from $20/seat                              2 seats or more · 10 h/seat cloud, …    │
│   4. Not now                                                                                  │
╰──────────────────────────────────────────────────────────────────────────────────────────────╯

● Opening checkout in your browser · relay never sees your card
  https://relayevals.com/upgrade?plan=pro&interval=year   didn't open? copy this link
  ⠼ Waiting for checkout… · 48s · esc cancel

✓ Pro is on · $144 billed yearly · manage it in relay plans

    queue              1 repo → any number   repositories worked at once
    unattended runs    on                    runs keep going after the terminal closes
    a model per task   on                    one model plans and reviews, another works
    cloud this month   5 h                   5h left · resets Nov 1
```

It asks relayevals.com for the plan every 5 seconds, for at most 15 minutes. Esc stops waiting and loses nothing: for two hours every Relay process on the machine keeps asking, so the plan arrives within a minute of paying. An account that never had the trial gets 14 days of Pro first, with no card. `relay upgrade pro --yearly`, `relay upgrade team` and `--pack` skip the picker; `--no-wait` opens the page and ends, as a script or CI always does; `--json` prints the link and never waits. It ends at what changed: it does not ask about remote sync (since 30 Oct 2026; `relay remote on` turns sync on whenever you like).

## `relay team`

It prints what the machine can read about your team: the header with your role and connected agents, the seats, the cloud pool this month as a bar, the team's limits as its policy floor (which no member can loosen), and, when relayevals.com answers the roster to an admin, the people table (proven this month, cloud used and cap, each person's own plan usage as %), the approvers and the Slack channel. An admin at a terminal gets a menu (change cloud caps, edit policy, invite someone), and each choice opens the Team page where that change is made; this command writes nothing. Until relayevals.com answers the roster (`GET /api/team/roster`), the people are on the Team page, which it links. `--json` prints the same.

## `relay agents list` and `relay agents add`

`relay agents list` shows claude and codex, installed or not and signed in or not, with each plan's usage as %, and every CLI you declared in `meta.harnesses` or `~/.relay/agent/meta/harnesses.json`. `relay agents add` (or `add codex`) installs a missing one with npm after asking, then runs that agent's own login in your terminal; Relay only waits for it to finish and never sees the login. Relay itself needs no Node.js, so on a computer without npm it says installing needs Node.js (nodejs.org) and runs nothing; first run offers to skip instead. With nobody at the terminal it prints the commands to run and changes nothing. A bare `relay agents` still opens the sessions view.

## Sign in first

Relay needs a free Relay account to be used. A machine that is not signed in is asked to sign in before anything else, and there is no way to skip it.

- **The sign-in screen** is the same on first run and for someone who already uses Relay. It lists three ways in: **Continue with GitHub**, **Continue with Google** and **Continue with Agent ID**. ↑↓ or 1–3 picks one and Enter continues. The browser opens relayevals.com with the code filled in and the way you picked shown first; with no browser, the short code is on screen to type on any device.
- **No skip.** There is no "Not now" and no days of grace. Esc does not skip the sign-in; while a sign-in is waiting on the browser it only stops that try. Ctrl+C quits Relay. A prompt given at startup waits for the sign-in and is sent the moment you are back.
- **Work already running finishes.** Only new work is asked to sign in first.
- **No $20 count.** No footer counts towards $20 and no heads-up shows at $15; the count itself goes on, as the [anonymous counts](settings.md#anonymous-usage-counts) carry it.
- **Without a chat.** At a terminal, `relay -p` stops with "Sign in to Relay first. It's free and takes a minute." and exit code 5: run `relay login`, then run again. With nobody at the terminal (a pipe, cron, `CI`) and in RPC mode, it says once on stderr how to sign in and runs. It never waits for a sign-in.
- **Offline**, nothing is held up, and the chat says so once. Nothing new is sent.


## Upgrading a machine that is not signed in

A plan reaches a machine only through its Relay sign-in, so `relay upgrade` on a machine that is not signed in signs it in first, in the terminal, and then opens the page:

```
Sign in to Relay first, so the plan reaches this machine.
Asking for a sign-in code…
  Open   https://relayevals.com/device   (on any device)
  Code   RLAY-C8ZV-WFCS
  Code copied to the clipboard.
  Waiting for approval, 14:52 left. q stops.
Signed in to Relay as @you.
Starting Pro:
  https://relayevals.com/upgrade?plan=pro&interval=month
```

- **The code** is copied to the clipboard as it appears. Over SSH the copy is asked of your terminal, and the line says "Code sent to your terminal's clipboard." instead. Over SSH, in CI or with no display, no browser is opened: open the page on any device.
- **A code that expires or is declined** says what it asked for, and <kbd>r</kbd> or Enter gets a new one. <kbd>q</kbd>, Esc or Ctrl+C stops, and nothing is opened.
- **Nobody at the terminal** — a script, a pipe or CI — cannot approve a code, so `relay upgrade` refuses there with exit code 1 and says what to run in a terminal. It opens nothing. `relay login` signs in the same way without opening a plan page, and so does `/account login` inside `relay`.
- A machine already signed in goes straight to the page, as before.

The panel's Settings page has the same Upgrade, and signs the machine in first the same way ([the panel](panel.md#settings)).

## How the agent knows

A machine that is signed in to Relay asks `relayevals.com` which plan your account is on. A machine that is not signed in runs as Free, and asks nothing.

- **Once an hour.** The answer is kept in `~/.relay/agent/plan.json` and reused for an hour. It is asked for sooner when a trial or paid period it names has ended since.
- **When it is asked.** By `relay plan`, `relay upgrade` and the queue commands, and by every session — interactive, `relay -p` and the daemon's — when it starts and before each turn, whenever the copy is missing or past its hour. A session asks in the background and never waits: its first turn may run on the copy it had, and the answer applies from the next turn. A new session that started on your default model only because the copy said Free moves to the planning model before its first turn, unless you chose a model.
- **After `relay upgrade`.** The page opens before anything is paid, so for the next two hours the machine asks again whenever its answer is more than a minute old, until the plan changes. Come back from the checkout and the next turn, queue command or `relay plan` picks the new plan up. `relay plan --refresh` asks at once.
- **Three days offline.** When the server cannot be reached, the last answer holds for 72 hours. After that the machine runs as Free until it can ask again — it never stops working. A queue refusal then says Relay could not be reached, rather than offering a plan your account may already have; `relay plan --refresh` asks again. A session that cannot reach Relay asks at most once a minute.
- **Nothing waits on it.** A session reads the file and asks in the background, with a five-second limit. A queue run that cannot ask in five seconds proceeds on what it has. With `--offline` (or `RELAY_OFFLINE=1`) a session asks nothing.
- **What is sent:** your sign-in, and nothing else. No code, no prompt, no path, no repository, no branch.
- **Signing out** — `relay logout`, `/account logout` or the panel's Sign out — asks relayevals.com to revoke this machine's token, then deletes the account and this file whatever the answer. If the server cannot be reached, the machine is still signed out, and you are told the token was not revoked: signing in again on the machine replaces it.

```bash
relay plan --json       # the answer, and how old this machine's copy is
relay plan --refresh    # ask now, rather than using the copy from the last hour
```

On a team's plan, `relay plan` also prints the seats the team pays for.

## What each limit does

**One repository at a time.** On Free, `relay queue add` and `relay queue plan` refuse while another repository's queue holds queued or running tasks. Finished, parked and removed tasks do not count, so a queue you have worked to the end never blocks the next repository and you never have to delete anything to move on.

`relay queue run` refuses only while another repository is being worked right now, so a machine that already has two queues with tasks in them can empty both — one at a time.

The same limit holds in [the panel](panel.md) and for commands sent from relayevals.com ([remote](remote.md)): adding a task there is refused as `relay queue add` is, and starting a run as `relay queue run` is.

**Unattended runs.** On Free, `relay queue run --unattended` refuses. `relay queue run` in an open terminal works on every plan and does the same work — closing the terminal is the part that is Pro.

The panel is held to the same line. On Free, a run started from [the panel](panel.md#runs-on-free) works while the panel is open: the panel says so before it starts, and closing the panel stops the run and puts its running task back in the queue, as `relay queue stop` does. On a paid plan the same run is detached and keeps going. A run started from relayevals.com ([remote](remote.md)) has nobody at the machine, so it is unattended by nature and refused on Free; like every refusal here, it says Relay could not be reached rather than offering an upgrade when that is why the machine is on Free.

**A model for each task.** With the router, a top model plans, routes and reviews while lighter models do the coding ([the model team](model-team.md)). Without it:

- every queue tier is your default model, and `models.tiers` is ignored, with a note in the run;
- the Decider is not consulted, and does not review;
- a new session starts on your default model;
- `rlm(tier=…)` runs the child on its parent's model;
- `relay queue plan` still works, planned by your default model;
- naming a model yourself — `--model`, `/model`, `rlm(model="provider/id")` — works on every plan.

**Checks in Relay sandboxes.** With a plan, each queue task's test, lint and build run in a fresh sandbox ([the queue's checks](queue.md)). On Free they run on your machine, which is also what happens on any plan when a sandbox cannot be had. Either way the run report says where each check ran.

**Checks on your own runners.** On Team and Enterprise, the blueprint's `runner` runs each queue task's checks on your own host over ssh, through a command of yours, or in a GitHub Actions workflow of yours, instead of in a sandbox ([Checks on your own runners](queue.md#checks-on-your-own-runners)). On Free and Pro the checks run where they would without it, and each says why. Only an answer from relayevals.com that includes runners turns them on: an older server's answer, or a `plan.json` an older version wrote, never does. `relay plan --json` shows it as `limits.runners`.

## Sandbox minutes

This is how an account without credits counts cloud time; once relayevals.com sends credits for your account, cloud time is the plan's hours and your top-up minutes, as above. The one thing Relay meters. Minutes are counted from when a sandbox starts until it stops, per calendar month in UTC, against your plan's pool — your own on Pro, the team's on Team and Enterprise.

- **Included:** Pro 300 a month; Team 600 per seat, shared; Enterprise 1,500 per seat, shared.
- **More:** 500 minutes for $10, prepaid. They never expire.
- **A cap:** by default a month draws at most 500 minutes from packs.
- **When they run out:** checks run on your machine instead and the report says so. Work never stops for billing.
- **Per task and per sandbox:** 60 minutes a task and 30 minutes a sandbox, on every plan.

`relay plan` prints the month's minutes. Your own plans and keys are never metered by Relay: that account is billed by whoever you connected with `/connect`.

## The trial

Every account gets Pro for 14 days, once, with no card. It starts the first time your plan is asked for — right after a sign-in from a chat, the first time a signed-in machine runs a queue command, or when you open your plan page. Nothing is charged when it ends; the account goes back to Free and everything you ran stays as it is.

## Being offered the control room

The `relay plan` that finds your trial has begun asks once whether to turn on remote sync, since a plan comes with a control room on the web (`relay upgrade` asked too until 30 Oct 2026). Either answer is remembered and you are not asked again, a refusal changes nothing about your plan, and nobody at a terminal is never asked. See [Being offered sync](remote.md#being-offered-sync).

## Every page, on every plan

relayevals.com/control has the same pages whatever plan you are on. A page whose feature is part of Pro — sandbox minutes on Usage, the router on Connections, unattended runs on Schedules, a second repository on Queue — says so in one card at the top, and shows everything your machines reported underneath it all the same. A template a past trial built, tiers a machine still reports and the unattended runs it made before a plan lapsed stay: they are yours. A number a machine never sent reads as "—" with the reason, never as 0.

## What a plan never changes

A run passes when your own completion command exits zero. That command runs against your own code on every plan, and no plan, trial, outage or expiry changes what counts as done.
