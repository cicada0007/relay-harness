# The local panel: `relay panel`

`relay panel` opens a control panel for this machine in your browser. It covers:
- setting up Relay: a model, the default model, a Relay account, a repository, a first task and a first run;
- following your queues and runs as they happen;
- pausing or stopping any of them.

```bash
relay panel
relay panel --port 4500 --no-open
```

It prints a link and opens it. The link signs that browser in. Keep it to yourself, like a password that lasts until the panel stops.

## What it is, and what it is not

- **It runs on your machine.** The server listens on `127.0.0.1` only, and nothing in it loads from another host.
- **It is its own process.** Queue runs and the daemon never wait on it. Closing the panel, or pressing Ctrl+C where it runs, stops nothing else. `relay queue` works without it.
- **It keeps nothing of its own.** Every page is read from the files the engine writes: each queue's `queue.json`, each run's `events.jsonl` and report, and the settings, sign-ins and account files. Change a queue from the terminal and the panel shows it within a second.
- **It changes things only the way the CLI does.** Adding a task, pausing, resuming, retrying, changing a priority, removing a task, starting or stopping a run, and planning a request all go through the same engine calls as `relay queue`. Nothing the panel does is out of reach of the terminal.

## Pages

- **Get started.** Six steps, each ticked from what is on disk, not from what you clicked:
  1. connect a model;
  2. choose the default model;
  3. sign in to Relay (optional);
  4. add a repository;
  5. add the first task;
  6. start a run.
  - **Connecting a model** offers subscription sign-ins only: Claude, ChatGPT and GitHub Copilot. A key still works from the terminal (`relay`, then `/login`).
  - **Signing in with a Claude subscription:** the panel says, before and after, that a third-party harness draws from extra usage, billed per token.
  - **Adding a repository** works out how to install, test, lint and build it, as `relay queue run` does on first use, and shows each command as it is tried.
- **Overview.** It shows:
  - what is running;
  - what stopped mid-attempt (it resumes when its queue runs again);
  - what is parked and why, with a Retry button;
  - spend for today, 7 days and 30 days, by repository and by model;
  - cost per verified task.
- **Queue** (one per repository). It shows:
  - the run working it, with Start, Stop, Pause and Resume;
  - a box to add work as one task or plan it into several;
  - the tasks in the order they run;
  - past runs.

  Clicking a task opens its detail, where a parked task can be sent back with more turns, a spend budget and a note.
- **Run.** Every event of the run, in words, followed live. Turns are grouped, and the checks, consults and Decider reviews open for detail. The **Report** tab shows the run report.
- **Account.** Which model providers are connected and how (a subscription, a key, or the environment; never the value), the default model, and the Relay account with sign-out.
- **Audit.** Every change made from the panel, newest first (see below).

**Brakes.** The top bar has two:
- **Pause all** pauses every queue. Running attempts finish, and nothing new starts.
- **Stop all** pauses every queue and stops every run working one. Their attempts go back to the queue and resume on the next run.

Both ask for a second click.

**Keyboard shortcuts:** `g` then `o` for Overview, `q` for the first queue, `s` for Get started, `a` for Account, and `u` for Audit.

## Safety

- **Sign-in.** The link carries a random token. Opening it once swaps the token for an `HttpOnly`, `SameSite=Strict` cookie, so the token leaves the address bar.
- **Host check.** The server answers only requests addressed to its own loopback name and port. A page elsewhere that points its own name at `127.0.0.1` gets nothing.
- **Changes.** A change must come from the panel's own page.
- **Content policy.** The page allows scripts, styles and requests from the panel only.
- **Run reports.** They are shown with any HTML turned into text. Links other than http(s), mailto and in-page ones are dropped, and images show as their alt text, so a report never makes the browser fetch anything.
- **Secrets.** Keys, tokens and account files are never sent to the page. It says only whether something is connected.

## The audit log

Every change made from the panel is one line in `~/.relay/agent/audit.jsonl`. Each line holds:
- who made it (the machine's user);
- what it was and what it touched;
- when.

Each line also carries the SHA-256 of the line before it, so the Audit page says "chain broken" when a line was edited or removed. That makes the log tamper-evident, not tamper-proof: whoever can write the file can rebuild the chain.

## The same controls from the terminal

```bash
relay queue pause "reviewing spend"   # take no new task; running attempts finish
relay queue resume
relay queue stop                      # stop the run working this queue; its attempts go back to the queue
relay queue retry t0003 --turns 120 --usd 5 --note "The staging key is set now"
relay queue priority t0004 high
```

See [Working a backlog](queue.md).
