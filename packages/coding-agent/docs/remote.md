# Remote sync: `relay remote`

`relay remote` connects this machine to your control room at [relayevals.com/control](https://relayevals.com/control). There you can see your machines, their queues and what they spend, and, if you allow it, send them commands.

It is off until you turn it on, and it is off for each machine separately. Control (applying commands sent from the website) is a second, separate switch, also off until you turn it on. Listing your chats there is a third, also off until you turn it on.

```bash
relay remote on                     # send this machine's snapshot
relay remote on --control           # also apply commands sent from relayevals.com
relay remote on --share-chats       # also list this machine's chats there, titles only
relay remote on --label "build box" # the name the machine is shown under
relay remote status
relay remote off --share-chats      # stop listing chats; sync stays on
relay remote off                    # stop sending
relay remote off --forget           # stop, and ask relayevals.com to delete what it has
```

The same switches are on the Settings page of [`relay panel`](panel.md), under **relayevals.com control room**.

## Before you start

Remote sync uses the Relay account this machine is signed in to. `relay remote on` refuses until it is signed in. To sign in, do one of these:
- run `relay login` in your terminal;
- start `relay` and run `/account login`;
- use **Sign in to Relay** on the Get started page of `relay panel`.

`/login` inside `relay` is a different thing: it connects a model.

Each signed-in person sees the machines they signed in. A team owner also sees the machines of the team's members, but only a machine's own account can send it commands. A machine's chat list is seen by its own account only: a team owner does not see members' chats.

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
- **Chats**, only with `relay remote on --share-chats`: with `--share-chats`, each chat's title (from its name or first line), folder name, model, status, cost and times are sent; messages, tool output, code, diffs and paths never are. In more detail, for each of your own chats (not a subagent's) active in the last 14 days, newest first, up to 100:
  - its id, the one `relay panel` opens it by;
  - its title: the name you gave it, or else the first line of its first prompt, with anything that looks like a path, a key or an email address replaced by "…", at most 120 characters;
  - its folder: the GitHub `owner/name` of the repository it worked in, or else the folder's own name (`~` for your home folder), never its path;
  - the model it uses now, as `provider/id`;
  - its status: **working** (a turn is running), **needs you** (the agent stopped for a question, an approval or an error), **idle** (ready for your next message) or **closed** (no daemon holds it);
  - its spend so far and how many prompts you sent;
  - when it started and when it was last active (its newest message), and whether it is archived;
  - and, once for the list, how many subagent sessions those chats ran.

## What is never sent

- a task's brief, done-criteria or failure output;
- a run's log lines;
- a diff, a commit, a branch name or a file's contents;
- a file path or folder path;
- a blueprint command or a failing command;
- a run report;
- a prompt, a message sent to a task, or anything a session wrote, apart from a chat's title with `--share-chats`: never a chat's messages, its other lines, tool output, code or diffs;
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
  - `remote-nudge`: an empty file whose time says something changed, so a sync does not wait for the timer.
- `relay remote status` shows whether sync and control are on, whether chats are shared (`chats    shared (titles only)` or `not shared`), the account, whether the agent is running, when the last sync was, the last error, and how many command results are waiting to be sent.
- **It also syncs when something happens**, not only every 30 seconds: when a session ends, when `/refine` writes, when a schedule is added, named or cancelled, and, while chats are shared, when a chat starts, stops or changes status, or sharing is turned on or off. Those happen in other processes, so each touches `remote-nudge` in the agent folder and the agent notices. A machine with no sync agent running writes nothing at all.
  - **A burst is one sync.** The file says "something changed", never how often, so ten events while the agent is waiting wake it once.
  - **And never faster than every 20 seconds.** relayevals.com takes 20 syncs per 5 minutes from a machine; the floor holds this agent to 15, whatever happens on the machine. An event under the floor is not lost: the next sync carries it, because a snapshot is the whole machine and not a list of changes.
  - **While the site is down, the timer is the only clock.** Events do not shorten a backoff, so an outage and a busy machine together cannot become a tight retry loop.
- **When the site cannot be reached**, the agent waits and tries again: 30 seconds, then 1, 2 and 5 minutes. It never stops a run or the panel.
- **When the sign-in is revoked** on relayevals.com, the agent stops and turns sync off. `relay remote status` then says: "The Relay sign-in was revoked; run relay remote on after signing in again."
- **When you sign out** of Relay on this machine, the agent stops. It starts again with the next `relay panel` or `relay queue run` once you sign in.
- To keep the numbers current, it reads GitHub for merged pull requests every ten minutes, as the panel does, with the token `gh` or `GH_TOKEN` gives.

## Commands from relayevals.com

With control on, each snapshot's reply can carry commands. The agent applies them in order, through the same functions and ceilings as `relay panel`. Some of them carry text you typed on relayevals.com — a new task's brief, a message to a running attempt, a scheduled prompt — and relayevals.com keeps that text until the machine has it, because the machine has to receive it. That is your own text, given for that purpose; it is not text this machine sent. These are the commands:
- **Queues:** pause, resume, stop the run, start a run (with hours and a spend cap), quarantine and lift a quarantine, and add a task. A pause drains, as `relay queue pause` does: the queue takes no new task, and the attempt a run is working finishes. Stopping that attempt at the end of its turn is a pause now, from the run's page in `relay panel` or `relay queue pause --now` on the machine; relayevals.com has no command for it yet ([Pausing a run](panel.md#pausing-a-run)). A resume from here also calls off a pause now the attempt has not reached. A run started from here keeps working with nobody at the machine, so it is an unattended run: on Free it is refused, and nothing starts ([Plans](plans.md)).
- **Tasks:**
  - retry, change priority, move, change the budget, split, cancel;
  - message a running attempt. A new budget and a cancel also reach a running attempt.
- **Ceilings:** replace a repository's or the organization's.
- **Learning:** pause or resume.
- **Brakes:** pause every queue (running attempts finish), or stop every queue and run.
- **Schedules:** add a scheduled prompt, name one, or cancel one. An add names the agent to prompt (its name, as `relay agents` lists it), when it fires (a cron expression, `every 30m`, `in 2 hours` or `at <ISO date>`), the prompt itself and, if you like, a name for it. It goes to the agent daemon running that agent, exactly as `relay schedule add` does. **The prompt is stored, not run:** it is sent to the agent when the schedule fires, never when the command arrives. Naming and cancelling take a schedule's id and reach whichever daemon holds it, as `relay schedule edit` and `relay schedule cancel` do. A heartbeat and an unattended queue run are not `relay schedule` entries and are not offered.
- **Tiers:** set the decider, strong and fast tiers, through the same function as the panel's Models page, with the same refusal for a model this machine cannot use. A tier sent empty goes back to the default model. Tasks routed from then on use the new tiers; a task already routed keeps its model.

A command is refused, with the reason sent back, when:
- control is off on this machine ("This machine does not take commands from relayevals.com. Turn it on with `relay remote on --control`.");
- it was sent more than 10 minutes before the machine received it;
- the repository or task is not on this machine;
- the engine refuses it, for example a budget above a ceiling or a task in the wrong state (the engine's own message is sent);
- it is a message or cancel for a task no run is working;
- it names a schedule no daemon here has, which is what happens when it was cancelled on the machine after relayevals.com last saw it ("No schedule &lt;id&gt; on this machine. It may have been cancelled since this page last saw it."), or no agent daemon is running at all.

Every command, applied or refused, is one line in the panel's audit log (`~/.relay/agent/audit.jsonl`). The line has:
- the action as `remote.<action>`, such as `remote.queue.pause`;
- the repository and task;
- the command's id, the GitHub login of the person who sent it, and the result.

The Audit page of `relay panel` shows these lines with the rest. relayevals.com keeps its own record of who sent what.

Each result is kept on disk until a snapshot carries it, so a crash between applying a command and reporting it loses nothing.

## Reading your machines from a program

Everything the control room shows is also a read-only JSON API, in the same shapes `relay panel` answers on this machine. A tool written against the local panel reads relayevals.com with the same field names and the same meanings.

```
GET https://relayevals.com/api/machines      your machines, their daemons and queue runs
GET https://relayevals.com/api/queue         every queue, its tasks and its runs   (?repo= ?machine=)
GET https://relayevals.com/api/runs          queue runs, newest first              (?repo= ?state= ?model= ?since= ?machine= ?limit=)
GET https://relayevals.com/api/usage         the last 30 days, grouped by model
GET https://relayevals.com/api/schedules     each machine's schedules and unattended runs
GET https://relayevals.com/api/router        each machine's tiers and spend by role
GET https://relayevals.com/api/sandboxes     your sandbox templates, where checks ran, and each sandbox run
```

**Two ways in.** Signed in to relayevals.com in a browser, or with this machine's Relay token as a bearer token — the same credential the machine already syncs and reports usage with, which `/account login` wrote to `~/.relay/agent/auth.json`:

```bash
curl -H "Authorization: Bearer $RELAY_TOKEN" https://relayevals.com/api/machines
```

A token sees what its own account sees: that account's machines, and for a team owner the accepted members' too. Signing the machine out (`relay logout`, or the machine's row on relayevals.com/control/machines) ends its reading the same second it ends its syncing.

**Read only.** Nothing here starts, stops or changes anything. Commands still go the other way, on the machine's next sync.

**Where it differs from the panel, and why.** The panel reads one machine's own files; this reads every machine you can see, so each answer says which machine a row came from. And a snapshot carries titles and numbers only, so a brief, a path, a branch, a process id, a schedule's expression and the rest are not there: each answer lists them under `absent`, by the panel's own name for the field, with the reason. Fields that are answered but read differently are listed under `differences`. Nothing is ever filled in with a zero or an empty list to stand in for something that was never sent.

## Being offered sync

Sync is off until you turn it on, and Relay asks about it at most once in a machine's life: when you run `relay upgrade`, or when `relay plan` finds your Pro trial has begun. The question says what is sent and what is not, and either answer is remembered, so you are not asked again.

- **Yes** turns sync on, as `relay remote on` does. Control stays off.
- **No** leaves everything off and says how to turn it on later. Nothing about your plan changes.
- **In CI, behind a pipe, or anywhere nobody can answer**, nothing is printed and nothing is remembered: the question waits for the first time you run the command yourself.
- **A machine that already syncs** is not asked at all.

The answer is kept in `~/.relay/agent/remote.json`, beside your other choices.

## Opening a chat from relayevals.com

A chat on relayevals.com's list has **Open in Relay panel (on the Mac running it)**. It opens `http://127.0.0.1:4417/sessions/<id>`, the chat's read-only page in [`relay panel`](panel.md) on the machine that ran it, so the chat is read from that machine and never from relayevals.com.

- With the panel running and this browser signed in to it, the chat opens.
- In a browser the panel never signed in, the panel says: "Relay's panel is locked to the browser you opened it from. Run `relay panel` on this Mac, then click the link again." Run it: when its link opens in that browser, it goes straight to the chat.
- With no panel running, the browser cannot reach `127.0.0.1:4417`. Run `relay panel` on that machine, then click again.

## Turning it off

- `relay remote off` stops the agent, and nothing more is sent. What relayevals.com already has stays there.
- `relay remote off --forget` also asks relayevals.com to delete this machine's snapshot and commands, and clears the local state file. You can also remove a machine on the Settings page of relayevals.com/control.
- Turning control off (`relay remote on` without `--control`, or the Settings page) keeps sync on and refuses every command from then on.
- `relay remote off --share-chats` stops listing chats and keeps sync on. The next snapshot goes without them, at once rather than at the next timer. Running `relay remote on` again, with or without `--control` or `--label`, keeps the chat list as you left it.
