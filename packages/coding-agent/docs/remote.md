# Remote sync: `relay remote`

`relay remote` connects this machine to your control room at [relayevals.com/control](https://relayevals.com/control). There you can see your machines, their queues and what they spend, and, if you allow it, send them commands.

It is off until you turn it on, and it is off for each machine separately. Control (applying commands sent from the website) is a second, separate switch, also off until you turn it on.

```bash
relay remote on                     # send this machine's snapshot
relay remote on --control           # also apply commands sent from relayevals.com
relay remote on --label "build box" # the name the machine is shown under
relay remote status
relay remote off                    # stop sending
relay remote off --forget           # stop, and ask relayevals.com to delete what it has
```

The same switches are on the Settings page of [`relay panel`](panel.md), under **relayevals.com control room**.

## Before you start

Remote sync uses the Relay account this machine is signed in to. `relay remote on` refuses until it is signed in. To sign in, do one of these:
- start `relay` and run `/account login`;
- use **Sign in to Relay** on the Get started page of `relay panel`.

Each signed-in person sees the machines they signed in. A team owner also sees the machines of the team's members, but only a machine's own account can send it commands.

Relay's founders see every machine's numbers at relayevals.com/admin: its version, whether it syncs, its task counts, spend, and why tasks were parked, grouped by kind. They never see a task's title there. The one reason shown in full is a Relay or provider error, since fixing those is Relay's job.

## What is sent

While sync is on, a background agent sends a snapshot about every 30 seconds. It holds titles and numbers only:
- **This machine:** the Relay version, the operating system and processor type, the label you chose, whether control is on, and how many daemons and queue runs are working.
- **Each repository with a queue:** its name (the GitHub `owner/name`, or the folder's name), and whether it is paused or quarantined, with the reason in one line. Also:
  - whether a run is working it, and when it last showed it was alive;
  - how many tasks are in each state;
  - whether its blueprint is verified, stale, missing or unchecked;
  - its ceilings and the ones in force;
  - how many pull requests are open, and this month's spend.
- **Each task** (every waiting, running and parked task, and those finished in the last 30 days, up to 300 per repository):
  - its id, the first line of its title (with anything that looks like a path replaced by "…"), its status and priority;
  - its attempts, budgets, spend and turns, and the tier and model it runs on;
  - its pull request link, and the task it builds on or was split from;
  - how its last attempt ended, and why it was parked, as one line with anything that looks like a file path replaced by "…";
  - the latest turn and spend of a running attempt.
- **Each run** (the last 50 per repository): its id, state, start and finish times, why it stopped, how many tasks it verified, parked and cancelled, its spend, the models it used, and how many tasks it touched. Also, from its attempt records, the numbers the panel's Runs table shows beside its spend:
  - the turns its attempts used;
  - how many of its attempts each budget stopped: turns, time or spend;
  - its tokens by bucket (input, output, cache reads, cache writes), and how many attempts were logged before relay recorded tokens, so theirs are unknown.
- **Spend:** today, the last 7 days and the last 30 days, by repository, by model and by day.
- **Usage:** the last 30 days as the panel's [Usage page](panel.md#usage) counts them: spend on runs and on planning, how many runs spent, tasks verified and cost per resolved task, how many attempts ended and how many each budget stopped, and tokens by bucket, in all and by model. relayevals.com/control/usage shows these as they are sent, and adds machines together; it works nothing out again.
- **The price sheet:** the day the model catalogue this relay ships read its prices, when this machine's `models.json` (which can set prices of its own) last changed, and the price per million tokens of each catalogue model the last 30 days' spend went to, marked as from the catalogue or from `models.json`. A model you defined yourself is counted there, never named. relayevals.com only shows these rates: every dollar it shows is one this machine worked out when the turn ran.
- **Ceilings:** the organization's turns and spend per task, spend per day and month, autonomy level, and retention.
- **The Overview's four indicators**, with their counter-indicators, as the panel shows them. The task horizon goes without its number for now: relayevals.com cannot show it yet, so the site sees its counter and whether it is measured.
- **Models:** the default model, the tiers, which providers are connected and how (a subscription, a key or the environment; never the key), and how each model has done.
- **The router:** whether this machine's plan includes it; for each tier, whether you set it, Relay chose it or it is the default model, the model it uses and its list best first; and spend by role, the Decider's and the workers', for the last 30 days and the last 50 runs (by run id), with what the same tokens would cost at the frontier model's list prices (dated by the price sheet). Model names here are only ids from Relay's own model catalogue: a model you define in `models.json` is sent as "set" without its name. No token counts are sent, only dollars.
- **Learning:** whether it is on, and how many entries, snapshots and recent refinements there are.
- **Experiments:** each study's id, task count, dates, and each arm's runs, resolved rate and interval, and spend.
- **Command results:** for each command applied or refused since the last snapshot, its id, the result, and a one-line message in Relay's words.
- **Sandboxes:** for each repository, the key of the sandbox template a check of its base branch would use now (a SHA-256 of its lockfiles, `initialize` and runtime, worked out from this machine's git, never by asking a sandbox), or why there is none (no blueprint, no base branch here, a blueprint that does not read); and, over the last 30 days, how many checks ran in a Relay sandbox, how many ran on this machine instead, and how many of those because the minutes ran out. relayevals.com's Sandboxes page uses them to mark a stored template stale. Why a check ran on this machine is not sent.
- **Schedules:** every `relay schedule` entry and `/heartbeat` the daemons hold (the agent's own heartbeats for its subagents are left out), and each repository that ran unattended in the last 30 days, up to 50 in all:
  - its id (a repository's is its `owner/name`), its kind (once, cron, repeating, heartbeat or unattended queue run) and status;
  - when it fires next and fired last, how many times it has, and when a live unattended run stops starting tasks;
  - its last 20 fires: when, what came of each (ran, skipped, failed, interrupted, running), how long it took, and the session or queue run it started;
  - the label you typed with `relay schedule add --label` or `relay schedule edit --label`, and only that: a heartbeat's label, which the agent can write, is never sent;
  - whether every daemon answered, none was running, or one did not answer, so a list that may be incomplete says so.

## What is never sent

- a task's brief, done-criteria or failure output;
- a run's log lines;
- a diff, a commit, a branch name or a file's contents;
- a file path or folder path;
- a blueprint command or a failing command;
- a run report;
- a prompt, a message sent to a task, or anything a session wrote;
- a scheduled prompt, its schedule as written, the session it prompts, its folder or its last error;
- what a learning entry says;
- a key, token or password.

The snapshot is limited to 512 KB. When a machine has more than fits, the oldest finished tasks go first, then the oldest runs; the counts stay whole.

## When relayevals.com is older than this relay

relayevals.com refuses a whole snapshot that carries a field it does not know, so nothing it was never meant to take can slip through. A relay newer than the site would then be refused on every sync. Instead, the agent sends the snapshot again at once without the fields added since the snapshot's format first shipped, or without just the ones the site names as unknown, and syncs everything else. It leaves them out for an hour, then offers them again, so they arrive within the hour of the site taking them. `remote.log` says so: "relayevals.com does not take usage yet; synced without it, and offers it again in an hour".

## The background agent

- `relay remote on` starts it. `relay panel` and `relay queue run` start it again after a restart, while sync is on.
- It runs apart from any terminal. Its files are in the agent folder (`~/.relay/agent`):
  - `remote.json`: your choices;
  - `remote-state.json`: the last sync, the last error, and command results not yet sent;
  - `remote.pid`: the agent's process id;
  - `remote.log`: its output.
- `relay remote status` shows whether sync and control are on, the account, whether the agent is running, when the last sync was, the last error, and how many command results are waiting to be sent.
- **When the site cannot be reached**, the agent waits and tries again: 30 seconds, then 1, 2 and 5 minutes. It never stops a run or the panel.
- **When the sign-in is revoked** on relayevals.com, the agent stops and turns sync off. `relay remote status` then says: "The Relay sign-in was revoked; run relay remote on after signing in again."
- **When you sign out** of Relay on this machine, the agent stops. It starts again with the next `relay panel` or `relay queue run` once you sign in.
- To keep the numbers current, it reads GitHub for merged pull requests every ten minutes, as the panel does, with the token `gh` or `GH_TOKEN` gives.

## Commands from relayevals.com

With control on, each snapshot's reply can carry commands. The agent applies them in order, through the same functions and ceilings as `relay panel`. These are the commands:
- **Queues:** pause, resume, stop the run, start a run (with hours and a spend cap), quarantine and lift a quarantine, and add a task. A pause drains, as `relay queue pause` does: the queue takes no new task, and the attempt a run is working finishes. Stopping that attempt at the end of its turn is a pause now, from the run's page in `relay panel` or `relay queue pause --now` on the machine; relayevals.com has no command for it yet ([Pausing a run](panel.md#pausing-a-run)). A resume from here also calls off a pause now the attempt has not reached. A run started from here keeps working with nobody at the machine, so it is an unattended run: on Free it is refused, and nothing starts ([Plans](plans.md)).
- **Tasks:**
  - retry, change priority, move, change the budget, split, cancel;
  - message a running attempt. A new budget and a cancel also reach a running attempt.
- **Ceilings:** replace a repository's or the organization's.
- **Learning:** pause or resume.
- **Brakes:** pause every queue (running attempts finish), or stop every queue and run.

A command is refused, with the reason sent back, when:
- control is off on this machine ("This machine does not take commands from relayevals.com. Turn it on with `relay remote on --control`.");
- it was sent more than 10 minutes before the machine received it;
- the repository or task is not on this machine;
- the engine refuses it, for example a budget above a ceiling or a task in the wrong state (the engine's own message is sent);
- it is a message or cancel for a task no run is working.

Every command, applied or refused, is one line in the panel's audit log (`~/.relay/agent/audit.jsonl`). The line has:
- the action as `remote.<action>`, such as `remote.queue.pause`;
- the repository and task;
- the command's id, the GitHub login of the person who sent it, and the result.

The Audit page of `relay panel` shows these lines with the rest. relayevals.com keeps its own record of who sent what.

Each result is kept on disk until a snapshot carries it, so a crash between applying a command and reporting it loses nothing.

## Turning it off

- `relay remote off` stops the agent, and nothing more is sent. What relayevals.com already has stays there.
- `relay remote off --forget` also asks relayevals.com to delete this machine's snapshot and commands, and clears the local state file. You can also remove a machine on the Settings page of relayevals.com/control.
- Turning control off (`relay remote on` without `--control`, or the Settings page) keeps sync on and refuses every command from then on.
