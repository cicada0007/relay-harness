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

`/connect` inside `relay` is a different thing: it connects a model.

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
  - its id, the first line of its title (with anything that looks like a path replaced by "…": anything holding a `/` or a `\`, or starting with `~`; a bare file name such as `SECURITY.md` is kept), its status and priority;
  - its attempts, budgets, spend and turns, and the tier and model it runs on;
  - its pull request link, and the task it builds on or was split from;
  - how its last attempt ended, and why it was parked, as one line with anything that looks like a path replaced by "…";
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
- **Connections** (see [Connections](#connections-keys-mcp-servers-and-environment-variables)): names and statuses only.
  - each AI provider: its id and name, whether it is connected and how (a subscription sign-in, a saved key or an environment variable, and that variable's NAME), whether a key can be saved for it from relayevals.com and whether its sign-in can be opened on this machine, and its latest real check (worked or not, when, and the provider's words with anything that looks like a key replaced by "…");
  - each MCP server: its name, http or stdio, its ORIGIN (scheme, host and port, never the path or query, where tokens hide), whether it signs in, uses a token or neither, its status from a real check, its number of tools, and when it was checked. A stdio server's command and arguments are never sent;
  - each environment variable: its name, its scope (all repositories, or one `owner/name`) and when it was set;
  - while control is on, the public half of this machine's connections key, signed by the key this machine signed in with.
- **The router:** whether this machine's plan includes it; for each tier, whether you set it, Relay chose it or it is the default model, the model it uses and its list best first; and spend by role, the Decider's and the workers', for the last 30 days and the last 50 runs (by run id), with what the same tokens would cost at the frontier model's list prices (dated by the price sheet). Model names here are only ids from Relay's own model catalogue: a model you define in `models.json` is sent as "set" without its name. No token counts are sent, only dollars.
- **Learning:** whether it is on, and how many entries, snapshots and recent refinements there are.
- **Experiments:** each study's id, task count, dates, and each arm's runs, resolved rate and interval, and spend.
- **Command results:** for each command applied or refused since the last snapshot, its id, the result, and a one-line message in Relay's words.
- **Sandboxes:** for each repository, the key of the sandbox template a check of its base branch would use now (a SHA-256 of its lockfiles, `initialize` and runtime, worked out from this machine's git, never by asking a sandbox), or why there is none (no blueprint, no base branch here, a blueprint that does not read); and, over the last 30 days, how many checks ran in a Relay sandbox, how many ran on this machine instead, and how many of those because the minutes ran out. relayevals.com's Usage page (`/control/usage`) uses them to mark a stored template stale. Why a check ran on this machine is not sent.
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
  - its status: **working** (a turn is running), **needs you** (only on evidence: its last reply asks you a question, or an error stopped its turn), **idle** (ready for your next message, including a chat with nothing to go on) or **closed** (no daemon holds it);
  - its spend so far and how many prompts you sent;
  - when it started and when it was last active (its newest message), and whether it is archived;
  - and, once for the list, how many subagent sessions those chats ran.

- **GitHub tasks**, only with `RELAY_GITHUB_TASKS=1` (see [GitHub tasks](#github-tasks)): for each issue or pull request follow-up relayevals.com handed this machine in the last week, the id the site gave it, whether it is being worked, opened (with its pull request's link) or stopped (with why, as one line with anything that looks like a path, a key or an email address replaced by "…"). Never the issue's title or text, a comment's or a review's words, the repository's folder, the queue or the branch.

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
- a key, token or password, an environment variable's value, an MCP server's URL path or query, or a stdio server's command.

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
  - `notices.jsonl`: one line per connection change it applied, which every running `relay` shows once;
  - `mcp-checks.json`: each MCP server's latest real check (a hash of the credential, never the credential);
  - `connections.json`: Linear or Notion added from the site and waiting for a sign-in, and when the connections block last changed;
  - `relay-account/connections-key.pem`: the private half of the connections key (mode 0600).
- `relay remote status` shows whether sync and control are on, whether chats are shared (`chats    shared (titles only)` or `not shared`), the account, whether the agent is running, when the last sync was, the last error, and how many command results are waiting to be sent.
- **It also syncs when something happens**, not only every 30 seconds: when a session ends, when `/refine` writes, when a schedule is added, named or cancelled, when a connection changes in a terminal (`/connect`, `relay login claude`, `/mcp add|login|logout|remove`, `relay mcp add|remove`, `relay env set|rm`), and, while chats are shared, when a chat starts, stops or changes status, or sharing is turned on or off. Those happen in other processes, so each touches `remote-nudge` in the agent folder and the agent notices. A machine with no sync agent running writes nothing at all.
  - **A burst is one sync.** The file says "something changed", never how often, so ten events while the agent is waiting wake it once.
  - **And never faster than every 20 seconds.** relayevals.com takes 20 syncs per 5 minutes from a machine; the floor holds this agent to 15, whatever happens on the machine. An event under the floor is not lost: the next sync carries it, because a snapshot is the whole machine and not a list of changes.
  - **A command's answer goes at once.** A sync whose reply carried commands is followed straight away by one that carries their results, so the page hears within seconds rather than at the next regular sync. At most once every 100 seconds: a second batch within that time is answered at the 20-second floor. That is 15 syncs from the floor plus at most 3 of these in any 5 minutes, 18 of relayevals.com's 20, which leaves room for the hourly retry described above. The site's own interval is honoured down to the floor and never below it.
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
- **GitHub tasks:** an issue relayevals.com's GitHub App hands this machine, a follow-up on a pull request Relay opened, or word to stop a task another machine now has, sent by the site itself and never by a person, only with `RELAY_GITHUB_TASKS=1` ([GitHub tasks](#github-tasks)).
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

## GitHub tasks

With relayevals.com's GitHub App installed on a repository, an issue assigned to Relay, or a comment saying `@relay` on it by the repository's owner, a member or a collaborator, goes to a machine of the person who installed the App, and a pull request comes back; `@relay` on that pull request, or a review asking for changes, comes back as more commits on it. It is off on each machine until its sync runs with `RELAY_GITHUB_TASKS=1` in its environment, and it needs control on (`relay remote on --control`).
- **Off,** the snapshot says nothing about GitHub tasks, so relayevals.com hands this machine none; one that arrives anyway is refused: "This machine does not take GitHub tasks. Turn them on with RELAY_GITHUB_TASKS=1 in the environment of its sync."
- **The command** (`github.issue`) carries ids only: the task's id on relayevals.com, the repository's `owner/name`, the issue's number, the comment that asked, and who asked. The agent records it in `github-tasks.json` in the agent folder and answers at once; the work happens on its next turns, in the background, so a clone never holds up a sync.
- **The work.** The agent asks relayevals.com for a token for that one repository, from the GitHub App and good for an hour (it stays in memory, and git gets it only through the environment of the one command that needs it). It works in the repository's checkout when this machine already has a queue for it, and otherwise clones it into `repos/` in the agent folder, private ones too. It reads the issue and the comment that asked from GitHub, adds the issue to the repository's queue as `relay queue add #<n>` would, and starts a run on it, as relayevals.com's Run does; on Free, a run nobody is at is refused and the issue says why. The run works it like any task: through the meta-harness when `RELAY_META` is on, otherwise the normal queue.
- **The pull request** is the task's: the run opens it with this machine's GitHub token when it has one that can push there, and otherwise the agent opens it with the App's token. Either way its description is the task's report and it says "Closes #<n>". The agent then tells relayevals.com, which comments the link on the issue; a task set aside, taken off the queue or finished with nothing changed is reported as stopped, with the queue's own reason.
- What may pass (relayevals.com or GitHub out of reach) is tried again on later syncs, five times.
- **A follow-up on a pull request** (`github.pull_request`): a comment saying `@relay` on a pull request Relay opened, by the same people, or a review asking for changes on it. It carries the pull request's number and the comment or review that asked, and nothing they say. The agent reads the pull request from GitHub (it must be open, and its branch in the same repository), fetches its branch with the App's token, and adds a task that starts from that branch as GitHub has it, with what was asked as its brief: the comment, or the review and its comments on lines. The run works it as any task; once verified, its commit is pushed to the pull request's branch, so the same pull request carries it, and no other one is opened. If someone pushed to that branch while it worked, Relay does not push over them, and says so.
- **A machine that goes quiet.** relayevals.com gives a task back when the machine that took it does not acknowledge it within 15 minutes, or says nothing about it for 2 hours while working (asleep, offline, or it lost the task), and another of the account's machines takes it. When the quiet machine syncs again: while the task still waits, it takes it back; once another machine has it, the site tells it to stop (`github.stop`), and the agent marks the task stopped and cancels its queue task, as the panel's Cancel does. A pull request it opened meanwhile is the task's answer, and the other machine is told to stop instead.
- **What the issue hears** (30 Oct 2026). Each task in the snapshot's `github` block may also carry four fields, read from the same records `relay status` reads: `requirements` (R1 to Rn as Understand wrote them, each one line of at most 300 characters with path-like words replaced, at most 20, and a revision that starts at 1), `approach` (the task's kind and difficulty, the agents on it, and 25, the most of a 5-hour window it may use, when an agent runs on a subscription plan), `proof` once its pull request is open and the meta-harness proved it (the level, the full commit the checks ran on, the agent, each requirement's result, the checks passed and failed, the existing tests the change touched, how many things are not verified, how long it took) and `stop` for an honest stop (whose side, the agent closest to done, the one command that gets it going again). The requirements are the only text a request shaped that leaves the machine; relayevals.com posts them to the issue they came from and keeps none of them. Nothing else about the task is sent: no brief, no check's words, no path.
- **A reply that corrects the requirements** (`github.requirements`, 30 Oct 2026): a comment saying `@relay` on the issue, by someone who may ask Relay, once the issue was told the requirements. It carries the task's id, the comment's id and who wrote it. While the requirements can still change, the agent records it; on its next turn it reads the comment from GitHub, adds it to the queue task's brief, forgets the attempt's kept plan (and a list you edited by hand), and pauses an attempt under way, which goes back to the queue without spending the attempt. Understand writes the requirements again from the corrected request, and the issue hears them with the next revision. Once Relay is verifying, or the task finished, it is refused with one line that the issue shows: "Relay is already verifying the work against these requirements, so they can no longer change."

## Connections: keys, MCP servers and environment variables

The Connections page at relayevals.com/control shows this machine's AI providers, MCP servers and environment variables, and, with control on, changes them. A change made there shows in every `relay` running on this machine within about a minute, and a change made in a terminal shows there within about 30 seconds.

### How a secret gets here

A key, an MCP server's token or address, or an environment variable's value is typed in your browser and **sealed there to this machine**:
- This machine has its own key for this, an X25519 key pair made the first time it is needed. The private half stays in `relay-account/connections-key.pem` (mode 0600) and never leaves this machine.
- The public half goes in the snapshot, signed with the key this machine registered when it signed in to Relay. relayevals.com checks that signature against the key it registered, and your browser checks it again before sealing, so someone holding only a stolen sign-in token cannot swap in a key of their own.
- Your browser encrypts the secret to that public key (X25519, HKDF-SHA256, AES-256-GCM), bound to what it is for: the provider, the variable and its scope, or the MCP server. A secret sealed for one cannot be opened as another.
- relayevals.com stores and relays the sealed secret only. It never has the plaintext, and it clears the sealed copy once the machine has answered or the command expired.
- This machine opens it, saves it where it belongs (the provider's key in Relay's sign-in store, the rest in [`environment.json`](environment.md)), and never writes it to a log, the audit log, a command result or a notice. If it does not open, the command is refused: "That secret was encrypted for a different key on this Mac. Reload the page and send it again."

**What this does not protect against.** It keeps your secrets off relayevals.com's servers and out of its database. It is not a defence against a relayevals.com that has been taken over completely and serves your browser altered JavaScript, which could read what you type before it is sealed. If that is in your threat model, type secrets on the machine instead: `/connect`, `relay env set`, `relay mcp add`.

### The commands

All are refused while control is off; none depends on the plan.

| Command | What this machine does | What it answers |
|---|---|---|
| Add or replace an AI provider's key (Anthropic, OpenAI, Google) | opens it, saves it as `/connect` would, and asks the provider for its model list with it (no tokens spent) | "OpenAI key saved and working." or "Saved, but OpenAI refused it: …" |
| Disconnect a provider | removes the saved key, never a sign-in | "OpenAI key removed." |
| Sign in to a provider on this machine | opens the provider's sign-in page in this machine's browser; only for a sign-in that needs nothing else (ChatGPT's). Claude Pro/Max signs in through Claude's own program in a terminal (`relay login claude`), and a device-code sign-in needs its code read off the screen, so neither is offered. | "Opened … sign-in in the browser on studio. Finish it there." |
| Add an MCP server (https, or http to this machine): a name and its address, nothing else | its address arrives encrypted like a key, since an address can carry a secret in its path or query; the page shows and sends only its origin, and an address whose origin is not that one is refused ("That address does not match what the page showed. Reload the page and send it again."). Then this machine asks the server `initialize` with no credential (relay 0.6.108 and later); an older SSE address (`…/sse`) is swapped for the server's current one (`…/mcp`) when that answers, and the answer says so with the origin only ("Using https://mcp.deepwiki.com/mcp: …/sse is the older kind of MCP address, which Relay does not use."), or, when nothing answers there, "<host> only offers the older SSE kind of MCP address, which Relay does not support yet.": one that answers is saved as it is and checked; one that answers 401 or 403 and offers OAuth (metadata and client registration) is saved and its sign-in opens in this machine's browser; one that wants a token, cannot be reached or is not an MCP server is not saved, and the answer says why. A token sent with it makes it a token server: the token goes to `environment.json` as `RELAY_MCP_<NAME>_TOKEN` and the server reads it through `bearerTokenEnvVar` | "Added docs. It answers with 12 tools." / "Added docs. Opened docs sign-in in the browser on studio. Finish it there." / "docs asks for a token. Add it again with its token." / "Could not reach mcp.example.com: nothing is listening there. Check the address." |
| Connect Linear or Notion | opens the built-in integration's sign-in here; Relay knows their addresses, so none is sent | "Added Linear. Opened Linear sign-in in the browser on studio. Finish it there." |
| Sign in to an MCP server | runs its OAuth sign-in (the browser comes back to this machine on localhost); it waits up to 10 minutes and never holds up syncing | "Opened … sign-in in the browser on studio. Finish it there." |
| Remove an MCP server | removes it, its sign-in and its saved token. A stdio server was added in a terminal and is removed there. | "Removed docs." |
| Add, replace or remove an environment variable | saves or removes it in `environment.json` | "DATABASE_URL saved for octo/app." |

Each one is a line in the audit log as `remote.<action>`, with the provider, server or variable's name as its target and nothing else.

### Real checks, never a guessed status

- A provider is "connected" when this machine holds a sign-in, a key or an environment variable for it, or `models.json` gives it a key ("other"). Its check is the latest real one: the model-list request after a key arrives from the site, or the test `/connect` and the panel run.
- A key that fails its check is kept, so you can see it and replace it, but it changes nothing about which model runs: its provider's models are set aside for the model team and for a new chat's model until a check of that provider passes or the key is removed. Pinned tiers and the default model are never changed by a key.
- An http MCP server is asked `initialize` and `tools/list` with the credential a chat would send: when it is added or changed, after its sign-in, and at most every 15 minutes after that, in the background. Its status is "connected" (with its tools) only on that answer; "needs sign-in" when it has no sign-in or refused it; "failed" with the reason otherwise; "unchecked" until a check has run. A stdio server is never started to check it, so it stays "unchecked".

### Telling the terminal

An ack or a notice names this machine as the page does: the label you gave it (`relay remote on --label`), else the name its Relay sign-in registered.

Every change applied from the site, and every sign-in it started that finishes, is one line in `notices.jsonl`. Every running `relay` shows each line once ("relayevals.com: OpenAI key saved and working") and picks the change up without a restart: a provider's sign-ins are read again, MCP servers reload (after the running turn, if one is running), and environment variables reach the next command on their own.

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

Sync is off until you turn it on, and Relay asks about it at most once in a machine's life: when `relay plan` finds your Pro trial has begun. (`relay upgrade` asked too until 30 Oct 2026; it now ends at what changed, as the design draws it.) The question says what is sent and what is not, and either answer is remembered, so you are not asked again.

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
