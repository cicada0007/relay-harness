# The local panel: `relay panel`

`relay panel`, or `relay dashboard`, opens a control room for this machine in your browser. It covers:
- setting up Relay (a model, the default model, a Relay account, a repository, a first task and a first run);
- whether the loop is improving, and what it costs;
- the queues, runs and repositories it works on;
- the ceilings, brakes and audit trail that keep a hand on it.

```bash
relay panel
relay panel --port 4500 --no-open
relay dashboard                     # the same command, with the same options
```

It prints a link and opens it. The link signs that browser in. Keep it to yourself, like a password that lasts until the panel stops.

## Opening it again

There is one panel per machine. Run `relay panel` or `relay dashboard` while a panel is running, from any terminal, and it opens that panel rather than starting a second one:

```
Opened the running panel (pid 4242, started 12 minutes ago).

  http://127.0.0.1:4417/login?token=…

That link signs one browser in, once, within 5 minutes. The panel keeps running where it
was started; press Ctrl+C there to stop it. Run this again for another link.
```

- **A new link each time.** It signs one browser in, once, and lapses after five minutes, so a copy left in scrollback is soon worthless. The link the panel printed when it started keeps working until the panel stops.
- **The command exits at once.** The panel stays with the terminal that started it, and so do the runs it started on Free ([Runs on Free](#runs-on-free)).
- **`--no-open`** prints the link without opening a browser. **`--port`** only matters when a panel starts: if the running one is on another port, the command says so and opens it anyway.
- **How it finds the panel.** A running panel keeps two files in `~/.relay/agent`, both readable by you alone and both removed when it shuts down: `panel-running.json` (its pid, port and start time, never its link) and `panel-running.key` (a random key, new at each start). A second start opens the panel only when that pid is alive and the port answers as that panel. Otherwise the files are left over from a panel that was killed, and they are removed and a new panel starts as usual.
- **If the running panel gives no link**, for example because its key file was deleted, the command says why and starts another panel on a free port.

## The Relay window

Behind `RELAY_WINDOW=1` (off by default; D-82), `relay` typed alone at a desktop terminal opens the Relay window instead of the terminal: the panel's window pages, in relayevals.com's look, in the default browser.

- **When.** Only `relay` with nothing after it, at an interactive terminal, on a macOS desktop or a Linux session with `DISPLAY` or `WAYLAND_DISPLAY`, not over SSH and not in CI. Anything else is the terminal as before.
- **The terminal says one line:** "Relay opened in your browser. Press Enter to stay here instead." Enter closes the window and goes on in the terminal; Ctrl+C or closing the terminal closes it too.
- **What serves it.** A panel server that `relay` starts for itself on a free loopback port, signed in by the panel's own link (which lands on `/window`). It is not the machine's panel: `relay panel` still starts or opens that one, and serves the window's pages too while the switch is on.
- **Its look.** The site's tokens, square corners and buttons, its logo, and its fonts (Geist, Geist Mono, Geist Pixel), served by the panel at `/assets/fonts/` with their licence. Nothing loads from another host.
- **Keys.** Every choice is a button. Up and down move between choices, Enter does the highlighted thing, Esc goes back, ? shows the keys.
- **The first run.** Welcome, sign in to Relay (its device sign-in), connect your AI, about you, your idea. The answers are kept in `~/.relay/agent/about-you.json`, which the window's About you page shows and changes (D-82).
- **Setup and the first plan.** Relay sets the project up (a folder saved with git, a memory in its AGENTS.md, its checks and a spending limit), then plans the first version with the queue's planner; Start runs the queue (D-83).
- **Home.** The checklist: NOW, NEEDS YOU, DONE and NEXT, built from Relay's self record (`GET /api/self`), each line opening to where it came from (D-83). With the router on, the week's "What Relay learned" note for the project is under its name, once ([The router](queue.md#the-router), D-101).

## What it is, and what it is not

- **It runs on your machine.** The server listens on `127.0.0.1` only, and nothing in it loads from another host.
- **It is its own process.** Queue runs and the daemon never wait on it, and `relay queue` works without it. On a paid plan, closing the panel, or pressing Ctrl+C where it runs, stops nothing else. On Free, a run started from the panel stops with it ([Runs on Free](#runs-on-free)).
- **It keeps nothing of its own** beyond its audit log, one preference (the benchmark folder, in `~/.relay/agent/panel.json`), the items you tick off a report's Needs you (a note beside their run, [Reports](#reports)), and, while it runs, the two files a second start finds it by ([Opening it again](#opening-it-again)). Every page is read from the files the engine writes: each queue's `queue.json`, control channel and run logs, the run reports, your saved sessions, the policy, settings, sign-in, learning and account files, and git for a task branch's commits. Change something from the terminal and the panel shows it within a second.
- **It reads each run log once.** At start it reads every run log, and after that only the lines appended since, so listing thousands of runs costs a look at each file rather than a read of it. A line still being written waits for its end. A log that shrank or was replaced is read again from the start. There is no database: the logs are the only record, as in the terminal.
- **It changes things only the way the CLI does.** Every button calls the same engine function as a `relay` command, and every change is written to the audit log. Nothing the panel does is out of reach of the terminal, with one exception: ticking a report's Needs you items, which only keeps a note for you and changes nothing a run or the terminal reads.
- **It is held to your plan, as the terminal is.** On Free, adding work is refused while another repository's queue has work in it, and starting a run while another repository is being worked ([Plans](plans.md)). A run it starts on Free works while the panel is open, as a run in a terminal does.

## Pages

The left navigation follows the brief's order, with Reports after Runs and Usage after Repos. Every page is there on every plan. `g` then a letter goes to a page: `o` Overview, `q` Queue, `r` Runs, `t` Reports, `p` Repos, `c` Usage, `f` Fleet, `h` Schedules, `m` Models, `b` Budgets & Policies, `l` Learning, `e` Experiments, `x` Brakes, `u` Audit, `s` Settings, `n` Get started. In a table, `j` and `k` move through the rows and Enter opens one. `/` searches where a page has a search box.

Every page reads in the light and the dark theme, which follows your system. Text meets WCAG AA contrast against what it is drawn on (4.5:1), and focus rings and the bars that carry numbers 3:1; a test computes both from the stylesheet's own colours, in both themes. Every control can be reached and used from the keyboard, with a visible focus ring (`test/panel-a11y.test.ts`).

Every number that sums runs opens the runs behind it: a spend tile, a row by repository or by model, a day on Usage, a count on the status card. Every page that shows spend says the date of the price sheet it was worked out with, "Prices as of …". The prices are those of the model catalogue this build of Relay ships, and of your own `models.json` when you have one; the page names that file and when it last changed.

### Get started

The page opens with Relay's version and "This uses your own account, so Relay bills nothing for it." (Relay's own models are paid from credits.) Six steps follow, each ticked from what is on disk, not from what you clicked:
1. sign in to a model provider;
2. choose the default model;
3. sign in to Relay (free; Relay needs it before any work);
4. add a repository;
5. add the first task;
6. start a run.

- **Signing in** offers the subscriptions first: ChatGPT and GitHub Copilot, then Claude Pro/Max, your Claude plan, while that route is on (the default). The Claude plan signs in from a terminal with `relay login claude`, so its row shows that command and says its usage counts against your Claude plan's limits ([providers.md](providers.md#claude-plan)).
  - **API key — bills your platform account** comes after them and is never offered first. It opens a masked field for an Anthropic, OpenAI or Google Gemini key. The key is saved where `/connect` saves keys and tested like a sign-in. It never comes back to the page, and the audit log records only the provider. Other providers' keys are one `/connect` away in the terminal.
  - **Skip** leaves the step unticked and moves on to the steps that need no model.
  - A sign-in that does not finish shows the provider's error and **Use an API key instead** in the same place.
- **After a sign-in or a key** the page tests it with one short request and shows the time, for example "Testing… ok (claude-haiku-4-5 responded in 1.2 s)". **Skip the test** stops waiting for it. If the test fails or gets no answer in 20 seconds, the page quotes the provider's error with any key or token removed, keeps the sign-in or key, and offers **Test again** or **Keep it and continue**. See [providers.md](providers.md#testing-a-connection).
- **A Claude sign-in stored by an older Relay** is deleted on the first start of 0.6.103; Anthropic then shows as not connected until you add an API key ([providers.md](providers.md#claude)).
- **Adding a repository** works out how to install, test, lint and build it, as `relay queue run` does on first use, on a setup screen:
  - the repository, its base branch, and whether its working tree is clean;
  - one line saying what it found (the runtime, package manager, test runner and CI workflows);
  - one timed line per command as it completes, the same line the terminal prints, with test counts from JUnit output; the command running now shows how long it has run;
  - a command your model proposed, for a field the files left empty or in place of one that failed, marked `(proposed)` or `(proposed fix)`, with the model's reason under it (see [queue.md](queue.md#the-blueprint));
  - build put off by the ten-minute guard, as not yet verified;
  - the file it saved and what the file holds;
  - when setup wrote the blueprint and ended with a gate, the one offer to commit it: the question, the file it would commit, **Commit it** and **Don't commit**. Commit it commits `.relay/blueprint.yaml` alone on the branch the repository has checked out, whatever else is staged or changed, and never pushes. Either answer is kept beside the queue and in the audit log, so the offer is not made again, here or in the terminal; `relay blueprint commit` commits it later.
- **Cloning from GitHub.** Beside the folder of a git repository on this machine, Add a repository takes the address of a public GitHub repository: `owner/name`, `https://github.com/owner/name` or `git@github.com:owner/name.git`. A clone runs `relay init --repo <owner/name> --yes` as a job the page follows, into `~/.relay/agent/repos/<owner>/<name>`: the latest commit first, the rest of its history in the background. A clone already there is used as it is. An address that is not a public GitHub repository's is refused before anything runs, and the audit log records each clone as `repo.clone` with its owner and name ([Connect a repository](queue.md#connect-a-repository-relay-init)). Once cloned, the clone is added like a folder.
- **A command that did not pass** can be edited in its own line and tried again, or tried again as it is ("Try it now" for one put off). It runs once in a clean checkout of the base branch, after the install commands that passed, and its result replaces its line. The blueprint takes it only if it passes. Only a line the screen shows that did not pass can be tried this way, as one line of shell under that line's field; a command that passes is changed in the blueprint's editor on the Repos page. Each try is in the audit log with the command it ran.
- **Adding the first task** opens on [first tasks](#first-tasks) for the repository, then the field for your own task. They are read again once a repository's setup finishes.

#### First tasks

Three things Relay could do first on the repository, the same three `relay queue suggest` prints ([Suggest a first task](queue.md#suggest-a-first-task)): the test and lint commands setup found failing, one each, then small open issues labelled `good first issue`, `help wanted` or `bug` with no open linked pull request, coverage gaps from a report the repository already has, and TODO notes. Each shows where it came from, the files it touches, and **What the task will say**, its brief word for word. A task added from a failing command is linked to it: the command is one of the task's own gates, so the task is verified only once the command passes on its branch, and it becomes a gate for other tasks once that branch is merged ([When a fix becomes a gate](queue.md#when-a-fix-becomes-a-gate)). The run's page shows the command's pass on the branch.

**Add to the queue** adds it with that brief, and the audit log records it as a `task.add` with the kind of suggestion. Nothing starts. When it is the queue's first task, its [contract](#the-contract) follows under the suggestions on a repository's page; on Get started the page moves on to the run step, which shows it. A suggestion already in the queue is not offered again, and one the page still shows after that is refused with a line saying so.

Without a GitHub token, or when origin is not on GitHub, a line under the suggestions says issues are not among them. The suggestions are kept for ten minutes per repository, and read again at once when setup runs again or the queue changes.

#### The contract

Before a queue's first task runs, the panel shows the lines the terminal shows ([The contract before the first task](queue.md#the-contract-before-the-first-task)): the task, what makes it done (the test, lint and build commands verified on this machine, the command a fix task fixes, and the files it may not change), its budgets, its branch, what comes back, and how long the run lives. The first task is the one task waiting in a queue that has never started one.

- **Where.** Get started's run step shows it for a queue at its first task, in place of the start controls, and a repository's page shows it under a suggestion added there.
- **Run** starts the queue's run as the run step does. On Free the run is attached to the panel, and Run takes a second click ([Runs on Free](#runs-on-free)).
- **Edit** changes the brief and the budgets, held to the ceilings like any budget. The audit log records a brief change as `task.brief` with its length, never its words, and a task that has started keeps its brief.
- **Not now** leaves the task in the queue. Nothing starts, and Get started shows the usual start controls.
- **Result** is a pull request only when origin is on GitHub and GitHub says your token can push there; otherwise a branch only, and why.

### Overview

- **Learned this week:** with the router on, each repository's weekly "What Relay learned" note not shown yet, under its name ([The router](queue.md#the-router), D-101). A note is shown once, here, in the Relay window or in the chat, wherever you look first; it stays while the page is open. The page asks for the notes with `POST /api/learned-notes`, which marks them shown.
- **Status:** how many tasks wait in a backlog, run now, are parked, and were verified today (since 00:00 UTC, as spend's "today" is). Each opens what it counts: the Queue's column, or the runs.
- **Is it improving:** four indicators, each with its counter-indicator beside it.
  - **Cost per resolved task.** Model spend in the last 30 days, failed attempts and the Decider included, divided by the tasks verified. Shown with its change against the 30 days before, a daily trend, and a breakdown by worker model. Its counter is the number of tasks resolved.
  - **Unattended share.** Merged pull requests the queue opened whose head is still the commit Relay pushed, over all pull requests merged in the connected repositories. Its counter is the share of those reverted within 14 days. It needs a GitHub token; without one, the tile says so.
  - **Task horizon.** The length of task, in a person's working time, that your queues finish at 50% and at 80% success, from the tasks verified or parked in the last 30 days. Each task is sized from its turns and the files and lines it changed, by a size function whose calibration times were estimated, not measured. The tile says so, with the function's version, how many tasks are behind the numbers, and a 95% band around each.
    - It says **not yet measurable** below 30 sized tasks with at least 5 verified and 5 parked, and how many more finished tasks it needs. It says so too, and why, when success is not clearly seen to fall as tasks grow, or when the 50% point lies more than ten times past every task behind it.
    - Tasks that finished before attempts recorded what they changed cannot be sized, nor can a task that changed nothing. They are counted apart and left out.
    - Its counter is the parked-task rate. [How the horizon is measured](task-horizon.md).
  - **Continual learning.** How many points more the learning-on arm resolves than the learning-off one, from the standing three-arm ablation. It says **not yet measurable** while the ablation is off, and **not enough data yet** with how many more finished tasks each arm needs while an arm is short of 20. The tile says in the same sentence whether the two arms' 95% intervals are clear of each other. Its counter, refinements written, is shown either way. [How the ablation is measured](learning-ablation.md).
- **Running now:** a card per running task, with its repository, turn, time, spend, model, the last thing it did, and when its run stops starting tasks.
- **Needs you:** the "Needs you" list of the newest run report, item for item, each opening the report. The panel gathers it from the run's log with the report's own code, so it lists what the report lists. The error that stopped a run is in no log, so it is read back from the written report. If the repository cannot be read, the Overview leaves the list out rather than fail.
  - Each item has a checkbox. Tick it once you have dealt with it: it is struck through, with when, and the count above the list ("3 open, 2 done") leaves it out. Untick it to show it as open again. A tick here and a tick on the [Reports](#reports) page are the same note.
- **Stopped mid-attempt** (resumes when its queue runs) and **parked, waiting on you** (with Retry).
- **What it cost:** today, 7 days and 30 days against the ceilings, by repository and by model. Each tile and row opens the runs that spent it.

### Queue

Every task on the machine in four columns: backlog, running, parked, and done in the last seven days. Filter by repository.

- **Reorder** a waiting task by dragging it onto another in the same repository, or with its arrows and Top. The run still takes higher priorities first, and nothing can be dragged into Running: the scheduler decides.
- **Bulk:** add a task, import the open issues with a label (repositories with a GitHub origin), start the backlog for a number of hours (unattended on a paid plan, while the panel is open on Free), and pause or resume the queue. The pause drains: a running attempt finishes, and no new task starts ([Pausing a run](#pausing-a-run)). A task given as `#123` imports that issue — its title, body and link — as `relay queue add '#123'` does.
- A card opens the task in its repository's queue page. The task drawer has three tabs:
  - **Task:** its details, its budget bars while it runs, why it stopped, and **Resume with the fix applied** for a parked task (more turns, a spend budget, a note).
  - **Changes:** the task's commits, the files it changed and the patch, against the branch it started from.
  - **Controls:**
    - for a waiting or parked task: priority, order, edit the budget, **split into narrower tasks**, and cancel;
    - for a running task: send a message, change the budget of this attempt, cancel, and its latest checkpoint;
    - every command sent to the task, and when the run applied it.

A queue's page follows the queue over its own live stream: a task's turns and spend, its state and every command's progress arrive within a second or two, without the page asking again. While you type in a field, the page waits and catches up when you leave it.

A running attempt is reached through the queue's control channel (`control.jsonl`). The run reads it as each turn ends and logs `control.applied`, so the drawer shows when a command took effect, not just when it was sent. A command reaches an attempt only while a run works it. For a task that stopped mid-attempt, the panel refuses a message or cancel, and saves a new budget for the next attempt. The channel also carries the pause a run page's Pause sends, and the resume that calls it off.

### Runs

Every queue run on the machine, filterable by repository, state, model, date and the budget that bound.
- **Model** matches any model the run paid, the Decider included, so a Decider's row of spend opens the runs that consulted it.
- **When** is a window by start date, or the days a link names: a run counts for every day it was active, from its start to its end or, for a run that stopped without finishing, its last record. Days are UTC.
- **Budget that bound** is a column too: how many of the run's attempts each budget stopped (turns, spend or time).
- `GET /api/runs` takes the same filters as query parameters (`repo`, `state`, `model`, `window`, `from`, `to`, `bound`).

The page has three views, and each has its own link:
- **Runs** (`#/runs`, the default): one row per queue run.
- **Task sessions** (`#/runs?view=sessions`): one row per attempt, since each attempt at a task is one agent session, grouped under its run. A row shows the task, the attempt, the model it was paid to, its turns and spend, the budget that bound, how it ended and how long it took. The numbers are the attempt's own record in the run's log, the one the run's report counts, so a run's rows add up to its turns. The Decider's routing, consults and reviews are the run's spend, not a session's. A session still working shows its turns and spend so far; one whose run stopped under it, or whose task started a later attempt, shows **stopped**. The spend at the top sums the attempts that ended, as the report does. A row opens its run's timeline on that task, and **Open session** opens the attempt's session ([An attempt's session](#an-attempts-session)). The run filters apply to the rows' runs, and **Model** and **Budget that bound** narrow the sessions too. `GET /api/runs?view=sessions` adds the rows as `taskSessions`.
- **Interactive sessions** (`#/runs?view=interactive`): your own sessions with relay, the ones its session picker lists, saved in `~/.relay/agent/sessions/`. Newest first, 50 to a page, each with whether a daemon holds it now. A session a daemon holds that has no file there is listed under them. Subagents' sessions are not listed.

An interactive session opens read-only (`#/sessions/<id>`):
- **What it shows.** The session's messages, tool calls, tool results, `!` shell commands and notes (a model change, a name, a summary of earlier turns), in the order they were written. A tool call, a result or a command opens for its full text.
- **What it leaves out.** A model's thinking is never shown. Images are counted, not shown. A long text is cut to fit, and says so. A record over 1 MB, such as a tool that printed a whole log, is named with its size and not read.
- **Paging.** A long session is read a page at a time (100 entries, or about 2 MB of the file; a record over 1 MB is passed over, not kept). **Show the next page** reads the next from where the last stopped, and at the end **Look for newer records** reads what was written since.
- **Read-only.** Nothing on the page can change, continue, rename or delete the session: the panel has no route that writes to one, and it opens the file for reading only. Nothing is sent anywhere.
- `GET /api/sessions?offset=&limit=` lists them and `GET /api/sessions/<id>?after=<byte>` reads a page; `after` is the `next` the last page gave.
- **A chat's own link.** `http://127.0.0.1:4417/sessions/<id>` opens the same view; it is where **Open in Relay panel** on relayevals.com's chat list goes ([Remote sync](remote.md#opening-a-chat-from-relayevalscom)). In a browser the panel signed in, it goes straight to the chat. In one it never signed in, it says so: "Relay's panel is locked to the browser you opened it from. Run `relay panel` on this Mac, then click the link again." Once `relay panel`'s link signs that browser in, it lands on the chat. The link works on the panel's own port, 4417 unless that was taken when it started.

A run opens on:
- **Timeline:** every event in words, newest last, followed live. It scrolls in its own pane and draws only the lines in view and a few dozen either side, so a day-long run of 15,000 events opens and scrolls like a short one (DASH-05). It opens on the newest 200 events; scrolling to the top, or **Show 200 earlier events**, loads the 200 before, keeping your place. The run's own live stream adds each event within a second or two of the run writing it, and the pane follows them while it is at the bottom. The turns of one attempt fold into one line, across pages as they load, and checks, consults and Decider reviews open for detail.
  - **Filters.** A chip for each type of event the run wrote, with how many: press one or several to see only those, or All for every type. The task menu and the search narrow it too. Each filter asks the panel for pages of what it keeps, so a search looks through the whole run, not only what is loaded, and new events that match keep arriving.
  - **Go to turn.** Type a turn and press Enter: the timeline goes to that turn of the latest attempt that reached it (of the task chosen, when one is), loading the pages in between, and marks its line. **Latest** goes back to the end and follows new events again.
  - **By keyboard.** Every control is a button, link, field or menu. The arrow keys move between the Timeline, Tasks, Changes and Report tabs. The pane takes focus, so the arrow keys, Page Up and Home scroll it.
  - **Open session.** An attempt's started and ended lines open the session it worked in ([An attempt's session](#an-attempts-session)).
  - **A check's files.** A line for a gate's tests or a browser result the check kept (a trace, a screenshot, a video, the console) has a button, **Show the test results** or **Show the screenshot**, that opens the file under the line and closes it again ([A check's files](#a-checks-files)).
  - `GET /api/queues/<owner>/<name>/runs/<id>/events` pages a run's events, each with its index in the log: `before=<index>` gives the newest events below it (without a cursor, below the end), `after=<index>` the oldest above it, and `type` (comma-separated or repeated), `task` and `q` keep only what the timeline's filters keep. `limit` is at most 200; `turn=<n>` also answers where turn n is. The answer counts the matching events on either side of the page and each type the run wrote. It pages the events the panel already holds, so asking never reads the log again. `…/tasks` sums what each task used in the run, for the Tasks tab.
- **Tasks:** the run's tokens by bucket (input, output, cache read, and cache write, drawn apart), then each task's turns and spend against its budget, its attempts, fresh sessions, consults and commands, how it ended, the budget that bound each attempt a budget stopped, and the Decider's review. **Open session** opens the session of its latest attempt in the run.
- **Changes:** each task the run attempted, with its branch, the branch it started from, and the commits on it since then, newest first. A commit an attempt of this run recorded is marked with that attempt, and a timeline's attempt line names its commit too. Opening a commit reads its diff, one commit at a time: its message, the files it changed with the lines added and removed, and the patch, with each file's header set apart and added and removed lines in green and red. A diff over 256 KB is cut after its last whole line, and says so. A branch deleted since, after a merge, is marked gone.
- **Report:** the run report, with a link to it on the [Reports](#reports) page, where its Needs you can be ticked off.

Its header says how many tokens the run used and which budgets bound, and a timeline's attempt line says its tokens and when its budget ran out. On Free, a run this panel started is marked **attached to the panel**.

### An attempt's session

Each attempt at a task is one agent session, and its page shows what the agent did in it (`#/queues/<owner>/<name>/runs/<id>/sessions/<task>/<attempt>`). Open it from an attempt's line on the run's timeline, a task on the run's Tasks tab, or a row of the Runs page's task sessions.
- **What it shows.** The session as a timeline, in these kinds of line:
  - **Context built:** the session starting, each prompt the agent was given, a change of model, thinking level or service tier, and the queue's own records of an attempt starting or a person's message;
  - **Model call:** each reply, with its turn, its model, its tokens and cost when the session recorded them, and how many tools it called; its text and its tokens by bucket open under it;
  - **Action:** each tool call, with its name and a short summary of its arguments (the command, the file, the pattern); the arguments open under it;
  - **Observation:** each tool's result, with its size; the output opens under it;
  - **Commit**, **Check:** the commit an attempt ended with and a `git commit` a tool ran; the gates, tests and verdicts the queue recorded, with each gate's result;
  - **Compaction**, **Checkpoint:** earlier turns summarised to save room; a mark, going back to an earlier point, or an attempt paused or put back in the queue, which the next run resumes from;
  - **Subagent:** a child session started, with its name and task, a child's model call counted in this session, and messages between agents.
  A line the page does not know says what it is, and a line of the file that is not a record says so.
- **What it leaves out.** A model's thinking is never shown. Images are counted, not shown. A long text is cut to fit and says its size, and **Show more** reads the rest of that one record, up to 256 KB. A record over 1 MB is named with its size; Show more reads it too, up to 16 MB.
- **The same timeline as a run's.** It opens on the newest 200 lines and loads 200 earlier ones as you scroll up, or with **Show 200 earlier events**. A chip for each kind of line, the search and **Go to turn** ask the panel, so they look through the whole session. A turn is the attempt's Nth model call, counted from where the attempt started in the session; **Start of attempt N** goes to that line. The keyboard works as it does on a run's page.
- **Several attempts, several files.** A retry, and an attempt a stopped run cut short, go on with the task's session, so one file can hold several attempts, each starting with the queue's line for it. An attempt whose session was stuck starts a fresh one (a fresh start in the run's timeline); its page links each of its files.
- **Live.** While the attempt works, the page asks every two seconds, and whenever the disk changes, for the lines written since the ones it holds, and never reads again what it has.
- **Older runs.** A run logged before relay recorded which session an attempt wrote shows the task's latest session instead, and says it may hold the task's other attempts too. With none, the page says so.
- **Read-only.** Nothing on the page can change the session. The panel opens only the files the run's own log names for that attempt (or the task names, for an older run), and only when the file is a plain file inside that queue's `sessions` folder or relay's sessions folder: never through a link, never with `..`, never another queue's session. The page asks for a file by its place in the attempt's list, never by its path.
- **A check's files.** The queue's check lines in the session open the file the check kept, as on the run's timeline ([A check's files](#a-checks-files)). They are the run's files, so a line from an attempt in another run says the run shown does not name it.
- **Subagents.** Above the timeline, the agents the session started with `rlm(...)`, and the ones they started, as a tree: parent, children, grandchildren. Each shows its name, model, turns, tokens and cost (its own model calls, not its children's) and how its last model call ended (ended, failed, cancelled, or stopped mid-turn), and what its parent's session says when a child failed, was cancelled or ended without replying. Each opens its own session in this same view (`?agent=sub-…/sub-…`), with the tree to go back up, so a subagent's session reads like the attempt's. They are read from where the harness keeps them: each in a folder of its own beside the session (`session-artifacts/<session>/sub-…/`, and a child's own children below its folder), which is also where the terminal's context tree reads them. The panel lists up to 200 agents, eight levels deep, and says when it left some out. A child whose folder or session file is a link, or is not inside its parent's folder, is listed with why and never opened.
- `GET /api/queues/<owner>/<name>/runs/<id>/sessions/<task>/<attempt>` lists the attempt's session files by name. `…/events?file=<n>` pages one as a run's events are paged (`before`, `after`, `type`, `q`, `turn`, `limit`), with where each attempt starts and whether the page should follow it. `…/record?file=<n>&at=<byte>&part=<k>` reads the rest of one line. `…/tree?file=<n>` is that file's subagent tree, and `events` and `record` take `agent=sub-…/sub-…` to read one subagent's session instead.

### A check's files

A gate's JUnit results and a browser check's traces, screenshots, videos and console output are kept in the run's folder by the SHA-256 of their bytes ([Queue](queue.md)). A line that names one opens it in place, and the same button closes it; the keyboard goes to what it opened.
- **A text** shows in a terminal block with its size, its lines, **Copy** and **Download**. The page holds the first 256 KB and says when there is more; Download has all of it.
- **JUnit results** show as their tests, failing ones first, with each test's result, time and first line of failure, and the counts, as the report reads them. The XML opens under the list.
- **Anything else** (a trace, a screenshot, a video) is offered as a download only: the page never draws it. A trace opens with `npx playwright show-trace <file>`.
- `GET /api/queues/<owner>/<name>/runs/<id>/artifacts/<digest>/view` is what the page shows. `…/artifacts/<digest>` is the file: a text as `text/plain` (HTML and XML too), cut at 256 KB with `x-relay-truncated: true` when it is; anything else as a download. `…?download=1` is the whole file as a download. The digest is 64 lower-case hex characters.
- **What is refused.** Only a digest the run's own log names, at the path its record gives, is opened, and only when that path is the run's `artifacts/` folder, the file is a plain file (not a link) inside the run's folder, it is no bigger than the 50 MB a check keeps of one file, and its bytes still match the digest. A file changed since the check kept it is refused, not shown.

A run's tokens are summed from its attempts' records, as its spend is, so a running attempt's count once it ends. A run logged before attempts recorded tokens says its tokens are unknown rather than showing none, and one that resumed an attempt from an older checkpoint counts the rest and says how many attempts it left out.

`GET /api/queues/<owner>/<name>/runs/<id>/commits` lists the branches and commits, and `GET …/runs/<id>/diff?commit=<sha>` gives one commit's diff. The sha is 7 to 40 hexadecimal characters, or 64 for a SHA-256 repository; anything else is refused before git sees it. The commit must be on one of that run's task branches, as the run's own log names them: any other commit in the repository is refused.

### Pausing a run

A queue pauses two ways:
- **Drain** lets the running attempt finish. The queue takes no new task, the attempt the run is working goes on to its end and is verified as usual, and then the run stops with "the queue was paused". The queue page's **Drain**, the board's **Pause queue**, Fleet's **Drain**, **Pause all**, signing a provider out, `relay queue pause` and a pause from relayevals.com drain.
- **Pause now** stops the running attempt at the end of its current turn: never inside a turn, and only once that turn's checkpoint is written. It pauses the queue too, so the run does not take the task straight back. The attempt keeps its session and goes back to the queue without spending the attempt, the run stops with "the queue was paused", and the next run resumes the session where it stopped, with the turns, spend and time it had used ([When a run stops](queue.md#when-a-run-stops)). A run page's **Pause** and `relay queue pause --now` pause now.

**Resume**, from the queue page, the run page, `relay queue resume` or relayevals.com, lifts either. An attempt paused now that has not reached the end of its turn yet is told to go on, and does not stop.

A run's header has **Pause**, **Resume**, **Message** and **Stop**, held to the run the page shows:
- **Pause** pauses now. On a draining run it stops the attempt at the end of its turn instead of letting it finish.
- **Resume** lifts the drain or the pause. When no run is working the queue, the page offers **Start a run**; on Free that run is attached to the panel ([Runs on Free](#runs-on-free)).
- **Message** tells the running attempt something, as the drawer does. With more than one attempt running, you choose which.
- **Stop** stops the run now, as the queue's Stop does: its attempts go back to the queue and resume on the next run.

A draining run shows **draining: the running attempt finishes**, and Message stays on: the attempt reads messages until it ends. A run paused now shows **pausing at the end of the turn** until its attempts get there, and says which ones are pausing. Pause is then off, since it was asked, and so is Message, since a session about to stop would not read it. A message to a pausing attempt from the queue drawer, `relay queue message` or relayevals.com is refused for the same reason. A control that cannot act says why when you hover over it: Pause, Message and Stop need a live run, and Resume needs a paused queue that is not quarantined.

`POST /api/queues/<owner>/<name>/runs/<id>/pause`, `resume`, `message` (`{text, taskId?}`) and `stop` are the header's routes, and `POST /api/queues/<owner>/<name>/pause` is the queue's drain. Each needs the panel's session like every other route.

There is no pause now from relayevals.com: its Drain and Pause all, on the Queue page (`/control/queue`), drain, and the running attempt finishes, as their copy says. A remote pause now is a later option: it needs a new command on relayevals.com.

### Runs on Free

On Free, work runs only while something you have open is running it: a terminal, or the panel.

- **Before it starts.** Every control that starts a run — Start a run on a queue, the last step of Get started, a first task's contract, Resume on the Overview, and the board's run button — says: "On Free, this run works while the panel is open. Closing the panel stops it and puts its task back in the queue." It needs a second click. If your plan changed to Free after the page loaded, for example when a trial ended, nothing starts: the page says so and asks again.
- **While it runs.** The queue page says the run is attached to the panel, and the run's page marks it.
- **Closing the panel stops it.** Ctrl+C, closing its terminal, or stopping the process any other way — even a `kill -9` — stops the run, and its running attempt goes back to the queue and resumes on the next run, exactly as after `relay queue stop`. When the panel shuts down it stops the run itself; when it cannot, the run notices within a few seconds that the panel is gone.
- **Pro, Team and Enterprise** start the same controls detached: the run keeps going after the panel closes.
- **From relayevals.com**, nobody is at the machine, so a run started there is unattended and refused on Free ([Remote](remote.md)).

### Reports

Every report on the machine, newest first: each run's report, from its queue's `reports/` folder, and each finished task's report, read with git from the task's branch ([Reports](queue.md#reports)). Filter by repository, by kind (run or task) and by when it was written. Each row shows when it was written, its title, its run or its task and branch, and how its tasks ended (verified, parked, taken off the queue). A task whose branch has been deleted has no report to read, so it is not listed.

A report opens rendered as the run page renders it, with **Needs you** as a checklist in its place:
- **Ticking an item** keeps a note beside its run, in `runs/<id>/notes.jsonl`: when, which item, whether it is done, and any words you gave with it. Unticking it adds another note; nothing is ever rewritten. The report file, the branch and the repository do not change.
- **One item, one note.** An item is known by a key made from its words, so the same item on a run's report, on a task's report from that run, and on the Overview is ticked once for all three.
- **A task's report** takes its notes to the run its header names. When that run is not on this machine, or did not work the task, the report is shown and its items cannot be ticked.
- **Links:** a run's report links to each of its tasks' reports, and a task's report to its run's. Both open their run, and a task's report opens its task.

The notes stay on this machine. They are not synced to relayevals.com, and no run, report or command reads them; retention deletes them with their run. The audit log records each tick as `report.needs-you` with the item's key and whether it is done, never the item's words or yours.

`GET /api/reports` lists them, with `repo`, `kind` (`run` or `task`), `since` (a UTC day, `YYYY-MM-DD`) and `window` (days) as filters. `GET /api/reports/<kind>/<owner>/<name>/<id>` renders one, and `POST /api/reports/<kind>/<owner>/<name>/<id>/needs-you/<key>/done` ticks an item, or unticks it with `{"done": false}`, and can carry `text`.

### Repos

Each repository with a queue:
- whether its blueprint is verified, stale (changed since its commands last passed) or missing;
- its open pull requests, spend and autonomy level.

A repository opens on:
- **Its autonomy level,** with its parked rate beside it (see [Budgets & Policies](#budgets--policies)), and its spend in the last 30 days.
- **Blueprint:** its commands, its package manager and its browser tests (recorded, not run: a browser suite is a gate only when it is also under test), with an editor that checks the YAML before saving (the file is not committed), and **Verify now**, which runs every command in a clean checkout of the base branch and shows each result as the terminal's timed line, with test counts from JUnit output. Both name any field the blueprint's reader passed over. Verify now runs the same code as `relay blueprint verify`, and the result of either is kept in `setup.json`: the page shows the newer of the two, marked "kept on this machine" when it comes from there, so it outlives the hour the panel holds its own.
- **Latest gate timings:** each gate the latest queue run ran here, whether it passed, how long it took and where it ran, with a link to that run.
- **Setup on this machine:** the latest line of each command setup tried, the commit it ran on, whether the working tree was clean, and the commands that are not gates here yet, with **Try them now**, which runs the setup screen again for what is waiting;
- **First tasks:** the three [first-task suggestions](#first-tasks), with **Add to the queue**;
- **Secrets:** names only;
- **Scope:** the files a task may change;
- **Worktrees:** with prune for those whose folders are gone;
- **Knowledge:** `AGENTS.md` and `CLAUDE.md`, with who last changed them;
- **Triggers:** which exist, and which do not yet;
- **Blueprint history:** from git.

### Usage

Model spend between two days, grouped by day, by repository or by model. It opens on the last 30 days by day; **7 days**, **30 days** and **90 days** set the range, and From and To choose any other, up to two years.
- **Spend:** what the runs spent, and apart from it what `queue plan` spent planning before a run.
- **Cost per resolved task:** all spend in the range over the tasks verified in it.
- **Budgets that bound:** of the attempts that ended in the range, how many each budget stopped, each opening those runs.
- **Tokens:** every token of the attempts that ended in the range, and how many were cache writes.
- **Tokens by bucket:** a small bar chart for each bucket (input, output, cache read, cache write) across the groups: a bar per day, or the largest repositories or models. Cache writes are the last chart, set apart and hatched: providers bill them apart from input, and above it, so the page never folds them in.
- **The rows:** each group's spend, share, runs and planning, opening the runs behind it. Grouped by day, every day of the range has a row.

It sums the same events the run reports sum: each attempt's own spend, and the Decider's for routing, consults and reviews. A range that holds whole runs comes to their reports' totals to the cent. Planning is in no run's report, so a row with planning in it opens runs whose reports add up to less. Days are UTC.

Tokens come from the same attempt records, each counted on the day it ended, for its repository and its model. The Decider's calls record their spend but not their tokens, so they are in no bucket. An attempt logged before attempt records carried tokens is unknown: the page says how many there were, and counts none of them as zero.

`GET /api/usage?from=2026-09-01&to=2026-09-18&group=model` answers the same; `group` is `day`, `repo` or `model`. The range and each row carry `tokens`: `buckets` (absent when no attempt there recorded any), `counted` and `unknown`.

With [remote sync](remote.md) on, relayevals.com/control/usage shows this page's last 30 days by model, with the price sheet, and its Agents page, under Done (`/control/agents?show=done`), shows each run's turns, budgets that bound and tokens: the figures this machine sends, never worked out again.

### Fleet

This machine:
- its Relay and Node versions;
- the queue runs working it, with their heartbeats, and Drain (pause its queue: the running attempt finishes) or Stop;
- its daemons, with Restart or Shut down;
- runs that stopped on a provider's usage limit, and when the limit lifts;
- what the history takes on disk.

A view across machines is on relayevals.com, once a machine turns on [remote sync](remote.md).

### Schedules

What runs later or on a timetable on this machine, on every plan:
- **Scheduled prompts and heartbeats**, as the daemons hold them (`relay schedule list --all`): the label you gave each, or "no label", with its prompt under it; its schedule as written; whether it is active, paused, done or cancelled; when it fires next and fired last; how many times it has; and its last 50 fires, each with what came of it, how long it took and the session it prompted. The agent's own heartbeats for its subagents are left out.
- **Unattended queue runs:** each repository a run worked with nobody at a terminal (`relay queue run --unattended`, or a run the panel or relayevals.com started on a paid plan) in the last 30 days, whether one is working now and when it stops starting tasks, and its runs as its fires.

When no daemon is running, the page says no scheduled prompt can fire until one starts. When a daemon does not answer, it says the list may be missing its schedules. The prompts are shown because this page is the machine's own; with [remote sync](remote.md) on, relayevals.com sees the times, counts and labels, never a prompt. Name a schedule with `relay schedule add --label` or `relay schedule edit --label`.

### Models

- **Providers:** how each is connected (a subscription, a key or the environment; never the value).
- **Default model.**
- **The queue's tiers** (Decider, strong, fast), which can be changed for tasks routed from now on, and the table that routes tasks between them. A task already routed keeps its model; the panel never routes on its own.
- **Tiers, best first:** each tier's model, whether you set it, Relay chose it from the tier's list, or it is the default model, and the list best first with the model in use marked. On a plan without the router every tier is the default model, and the page says so ([model-team.md](model-team.md#spend-by-role)).
- **Spend by role:** the last 30 days (UTC) split between the Decider (routing, consults, reviews and planning) and the workers, adding up to the Overview's 30-day spend, and the same split for the newest 20 runs, each adding up to its report. Beside it, what the same tokens would cost at the frontier model's list prices: a comparison, never a saving. A run logged only as a total is "not attributed", and a call that recorded no tokens is left out of the comparison; both show as a dash, never a zero.
- **The price sheet,** with the date its prices were read.
- **How each model did here:** its tasks, verified tasks, resolved rate, cost per resolved task and median turns.

`GET /api/router` answers the tiers and spend by role (DASHBOARD §10), behind the session like every route.

### Budgets & Policies

Ceilings in layers: a team's, if there is one (published on relayevals.com and pulled into `~/.relay/agent/team-policy.json`), the organization (kept on this machine, in `~/.relay/agent/policies.json`), each repository (in its `queue.json`), then each task.
- **Team:** turns per task, spend per task, per day and per month, and an autonomy level. It can only LOWER what this machine already allows, never raise it, and it reaches this machine only once its person has agreed on relayevals.com. See `relay queue` docs, "A team's ceilings".
- **Organization:** turns per task, spend per task, per day and per month, the highest autonomy level, and how many days of history to keep.
- **Repository:** turns per task, spend per task and per day, and autonomy. It can never be above the organization's.
- **Every table cell** shows the ceiling that applies, then the team's (when there is one), the organization's and the repository's.
- **Refusals and stops:**
  - `relay queue add`, `plan`, `retry` and `budget`, and the panel, refuse a budget above a ceiling.
  - A run holds each attempt to the ceilings in force.
  - A run stops starting tasks once a daily or monthly ceiling is reached (stop reason `ceiling`, exit code 4).
- **Autonomy:**
  - Beside each autonomy control, the organization's and each repository's, is its counter-indicator: the parked rate, how many of the tasks that finished in the last 30 days were parked rather than verified, read from the queues' task records. Reverted pull requests are not in a queue's history; the Overview reads them from GitHub.
  - `propose` opens draft pull requests, and `deliver` (the default) opens a draft and marks it ready once Relay's checks pass (L1).
  - `observe` and `merge` are shown and refused: the engine does not enforce them yet.
  - Merge on green is off everywhere.
- **Scope:** each repository's allow and deny lists, with the warning when its blueprint has fields this version passes over, or the reason the blueprint was refused, which also stops its queue.

The same settings from the terminal:

```bash
relay policy --turns 120 --day-usd 25 --month-usd 400 --autonomy propose --retention-days 90
relay queue policy --turns 80 --usd 5
```

### Learning

- **What refine has written:** each entry with its kind, scope and source, and Forget, which takes a snapshot first.
- **What each refinement expected:** labelled as expected, because no run records an observed outcome yet.
- **Snapshots:** take one, or restore one. Restoring takes a snapshot of the current state first, so it can be undone.
- **Pause learning:** refine stops writing, and sessions still read what it wrote.
- **Share what Relay learned** (D-94), only while teaching is switched on (`RELAY_TEACHING=1`; off by default): the words that say exactly what is sent, the person's switch (off until they turn it on), each lesson a send would carry exactly as it would carry it, the request itself, the lessons not proven yet, and the ones never sent with why. Nothing is sent until the person presses **Share now**; **Delete what was shared** asks relayevals.com to delete everything this machine's sign-in sent. Each is written to the audit log (`learning.share`, `learning.share-now`, `learning.share-delete`).
- **The learning ablation:** each arm (off, on, frozen) with its resolved rate, 95% Wilson interval, turns per task and spend per task. The interval is shown only once an arm has 20 finished tasks; below that the row says how many more it needs. **Did it help** shows the difference in points between the learning-on and learning-off arms, or says the ablation is off, or that there is not enough data yet. [How the ablation is measured](learning-ablation.md).

### Experiments

Benchmark studies read from the folder set in Settings (each study's `results.jsonl`, schema `relay.bench.reliability/1`).
- **Each arm:** its resolved rate with a Wilson 95% interval, its cost per resolved task, and its runs that were not scored.
- **Separated arms:** two arms count as different only when their intervals do not overlap.
- **Re-run:** each study offers the command that re-runs five of its tasks, picked at random, with the bench in relay_reliable. The panel does not run it.

### Brakes

Pause all and Stop all are in the top bar on every page; the Brakes page has four:
- **Pause all:** every queue stops taking tasks, and running attempts finish.
- **Stop all:** every queue pauses and every queue run stops. Attempts go back to their queues and resume on the next run.
- **Quarantine a repository:** its run stops, its queue pauses, and nothing runs there, from the panel or the terminal, until the quarantine is lifted on its queue page (`relay queue quarantine`, `relay queue unquarantine`).
- **Sign a provider out:** removes this machine's sign-in or stored key and pauses the queues whose last run used it. Relay cannot revoke a key at the provider; do that in the provider's console.

Each brake asks for a second click and is written to the audit log.

Below them is the **standing safety view:**
- the autonomy level in force in each repository, and what set it;
- quarantined repositories;
- pull requests the queue opened that were reverted;
- tasks that got stuck or parked in the last 24 hours;
- policy blocks.

### Audit

Every change made from the panel, newest first, with before and after where there is one. Filter by area, search, and export as CSV or JSONL.

### Settings

- The Relay account, with sign-out, which asks relayevals.com to revoke the machine's token as `relay logout` does.
- The plan this machine is on, as `relay plan` says it, and where it changes. On Free, **Upgrade** opens the page `relay upgrade` opens, in a new tab; on a paid plan, **Your plan** opens relayevals.com's Billing page (`/control/billing`), which `relay downgrade` opens too. The panel names no price and takes no payment ([Plans](plans.md)). On a machine not signed in to Relay, Upgrade signs it in first, on the page: the code, a button that opens the sign-in page and one that copies the code, and the wait. Once it is signed in, the Upgrade link takes its place. A machine that has not yet heard from Relay which plan its account is on says so under the link.
- The relayevals.com control room (relayevals.com/control): whether this machine syncs with it and takes its commands, the last sync and its error, and switches for both. See [Remote sync](remote.md).
- Retention, and what is older than it in each repository, with Prune now.
- Integrations: GitHub, sandboxed checks, environment keys.
- Notifications: what exists, and what does not yet.
- The benchmark folder.

## Safety

- **Sign-in.** The link carries a random token. Opening it once swaps the token for an `HttpOnly`, `SameSite=Strict` cookie, so the token leaves the address bar. The token is never written to disk.
- **A chat's link.** `/sessions/<id>` answers without the cookie, and says nothing of the chat: a browser holds a `SameSite=Strict` cookie back on a link followed from another site, so the first answer is a page that opens the link once more from the panel itself, and the second, still without the cookie, is the page that says how to open the panel. That page also sets a cookie naming the chat, for 10 minutes, so the panel's own link lands there; it names a place to go, and signs nothing in. Only a chat's id matches, so anything else under `/sessions/` gets the usual answers.
- **A second start.** Two more routes answer without the cookie, besides the link itself and the stylesheet. Neither is under `/api`, whose every route needs it. `/local/health` says the server is a panel, and its pid. `/local/login-link` gives a one-time link only to a caller that proves it holds the key in `panel-running.key`: it sends an HMAC of a fresh nonce, never the key, and the panel signs its answer with the same key, so a program that took the port of a dead panel neither learns the key nor gets a browser sent to it. Reading that file already takes your user account, which could start a panel of its own. Both routes refuse any request a browser sends (one with an `Origin` or `Sec-Fetch-*` header), and the panel's terminal prints a line for each link it gives.
- **Host check.** The server answers only requests addressed to its own loopback name and port. A page elsewhere that points its own name at `127.0.0.1` gets nothing.
- **Changes.** A change must come from the panel's own page.
- **Live streams.** The streams a page follows need the same sign-in as every other request, and each sends only what the page could ask for itself.
- **Content policy.** The page allows scripts, styles and requests from the panel only.
- **Sessions and diffs.** A session's text and a commit's patch are shown as text only, never as HTML. A session is opened only from the sessions folder, by a name that is a session's, and never through a link out of the folder. An attempt's session is opened only when its run's log names it for that attempt, and its real path is a plain file inside that queue's `sessions` folder or relay's sessions folder; the page never sends a path. A diff is given only for a commit on the run's own task branches. Neither leaves the machine: relayevals.com gets titles and numbers only ([Remote sync](remote.md)).
- **A check's files.** Only a file the run's own log names by its digest, inside that run's folder, not a link, and still matching its digest. Text is sent as `text/plain`, and anything else, SVG included, only as a download, so nothing a check wrote runs in the panel's page; each answer also carries a sandbox policy of its own. The page shows the text as text.
- **Subagents.** A subagent's session is opened only from its parent's folder, a folder at a time by the name the harness gave it (`sub-` and eight hex digits), never through a link, and the page never sends a path.
- **Reports.** They are shown with any HTML turned into text. Links other than http(s), mailto and in-page ones are dropped, and images show as their alt text, so a report never makes the browser fetch anything. A task's report is read only from the branch the queue made for that task, at the path it recorded, never from another branch or file, whatever `queue.json` says.
- **Secrets.** Keys, tokens and account files are never sent to the page. It says only whether something is connected.

## Performance

The panel has no database. It reads the run logs the engine writes: every one when it starts, then only the lines each log gains. Listing runs reads 16 logs at a time, and a log that did not change costs one look at the file. These targets hold on a machine with 5,000 runs and one day-long run of 15,000 events:

| What | Target | Measured on 19 Sep 2026, on a laptop |
|---|---|---|
| The Runs list, once the logs are read | under 300 ms | about 70 ms; the first read, at start, about 300 ms |
| The Reports list, 5,000 run reports | under 300 ms, as the Runs list | about 60 ms once each report's heading was read; the first read about 160 ms |
| A run page's first data | under 1 s | about 20 ms for a log not read yet, 3 ms for one already read: the newest 200 events, then the run's summary |
| A run page's first paint | under 1 s | about 120 ms |
| A new record reaching an open page | under 2 s | held by a test |

Tests hold every target (`test/panel-perf.test.ts`; the last one is in `test/panel.test.ts`):
- Each timing is the median of several tries against a real panel server on a loopback port, over a scratch folder of runs made by the test.
- First paint runs the page's own script, the one the panel serves, in Node, over a minimal stand-in for the browser's document. Every request, every parse and every element the page builds is real. The browser's own layout and painting are not measured, and the repository has no headless browser to drive. That part stays small: a run page asks for its newest 200 events and draws only the lines in view and 25 either side, however long the run (DASH-05).
- The same tests check each run's summary against values counted by hand: turns, spend, tokens by bucket, and which budget stopped an attempt. The fixture runs are:
  - a 30-turn run;
  - a 2,000-turn run with a fresh session part-way;
  - a five-task queue run with one task parked;
  - a run whose subagents' spend and tokens land in one turn;
  - a run stopped mid-attempt;
  - a run stopped by each budget: turns, spend and time;
  - a run logged before attempts recorded tokens, whose tokens are unknown, and one with a single attempt like that.
- Usage's token sums by day, repository and model are checked against counts made by hand too (`test/panel-token-buckets.test.ts`).
- A compaction or a subagent happens inside an attempt's session, and the run log has no record of either. The log shows only the turns and spend around them. An attempt's session page shows them ([An attempt's session](#an-attempts-session)); it is read from the session file, a page at a time, and the tests page a session of 1,357 lines.

If a target is missed on a real machine, the measurements go to a decision first. A database is not the default fix.

## The audit log

Every change made from the panel, and every command from relayevals.com that [remote sync](remote.md) applied or refused, is one line in `~/.relay/agent/audit.jsonl`. Each line holds:
- who made it (the machine's user);
- what it was and what it touched;
- when.

Each line also carries the SHA-256 of the line before it, so the Audit page says "chain broken" when a line was edited or removed. That makes the log tamper-evident, not tamper-proof: whoever can write the file can rebuild the chain.

## The same controls from the terminal

```bash
relay queue pause "reviewing spend"   # drain: take no new task; running attempts finish
relay queue pause --now               # also stop running attempts at the end of their turn; the next run resumes them
relay queue resume
relay queue stop                      # stop the run working this queue; its attempts go back to the queue
relay queue retry t0003 --turns 120 --usd 5 --note "The staging key is set now"
relay queue priority t0004 high
relay queue move t0006 --before t0004
relay queue budget t0005 --turns 60   # a running task gets it at the end of its turn
relay queue split t0007 "Move the loader" "Test the loader"
relay queue message t0005 "Use the fixture in test/data"
relay queue cancel t0008 --note "Not needed"
relay queue quarantine "a leaked key"
relay queue suggest --pick 1          # add the first of the three first-task suggestions
relay queue prune --days 90
relay learning snapshot "before the refactor"
```

See [Working a backlog](queue.md).
