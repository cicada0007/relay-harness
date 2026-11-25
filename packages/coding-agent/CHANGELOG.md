# Changelog

## [0.6.138] - 2026-11-25

- Fixed "proven" meaning nothing in a Python repository with pytest-style tests: setup chose `python3 -m unittest`, which finds no tests in them, prints "Ran 0 tests ... OK" and passed, so main showed green and a task was "proven" while tests failed. Tests written for pytest now run with `python3 -m pytest`, and any check that runs no tests is a failure that says "ran no tests", on the setup screen, in the queue, in sandboxes and in the proof.
- After a chat reply that changed files, Relay now runs the repository's own test command and says what it saw under the reply ("✗ Relay ran `python3 -m pytest`: 2 failed, 2 passed · test_text.py::test_punctuation"), so a reply that says "all tests pass" is never the only word. A new message stops a check still running.
- Fixed the line under a chat reply saying "nothing was changed" after Relay's models had edited a file with plain Python: files are now compared with git against how they stood when the reply began, and files a run leaves behind (`__pycache__`, `.pytest_cache`) are not counted.
- Task branches no longer commit `__pycache__`, `.pyc`, `.pytest_cache` and other files running code leaves behind, whatever the repository's `.gitignore` says.
- The first-run screen in a repository speaks of Relay's models and credits when no claude or codex is signed in, instead of 5-hour windows and "no API bill", and only promises to keep the machine awake on a Mac.
- With no browser on this machine, the sign-in code says any browser on this computer or your phone works, and that the terminal goes on by itself once you approve.
- The credits balance on the status line no longer goes back up when a slower answer with an older balance comes back last.
- The task log words a skipped request check plainly instead of "The answer holds no JSON object", and no longer tells you to swap model tiers you never set.
- Fixed "No AI connected yet" right after signing in with credits: Relay's model service can take over 10 seconds to answer, and Relay gave up after 5, decided its own models were off and asked you to connect Claude or ChatGPT. It now waits up to 20 seconds; if they still have not answered it says so, keeps asking for a few minutes, and switches the chat to them when they do, also when you send a message first.
- Fixed Relay's Python setup putting uv, uvx and a `python3.11` link in `~/.local/bin`, Python in `~/.local/share/uv` and a line in `~/.bashrc` and other shell files: uv, its Python and its cache now stay in `~/.relay/agent/uv`, nothing goes on your PATH or into your shell files, and `relay uninstall` removes them. A uv an earlier Relay put in `~/.local/bin` stays and is still used.
- Fixed installing on Alpine 3.20 and other musl Linux whose packages have Node older than 22.8: the installer put the glibc build of Node.js there, which cannot run, and then said to open a new terminal. It now uses the musl build of Node 22 (checksum-verified), or stops before downloading anything and says which Node this Linux offers and what to do. When installing Node.js needs sudo, the header says so instead of "no sudo".
- `relay` is now found in non-interactive shells too (`ssh host relay …`, scripts, cron, CI): the PATH line goes at the top of `~/.bashrc`, above Ubuntu's interactive-only check, and into the login profile bash reads. An earlier installer's line at the end of `~/.bashrc` is moved up; `relay uninstall` takes it out exactly.
- The installer's header no longer goes back to "step 1 of 5" between steps.
- The first `relay` in a repository is now a few plain rows: how the tests stand on main, which AI does the work and who pays, and the rules that protect you. The six numbered sections are gone.
- Relay asks before it writes `.relay/config.toml`. `y` saves it; `n` or Esc writes nothing, and Relay remembers that on this machine so the question does not come back every time. Without the file, Relay still finds the test command on its own.
- A test tool that is not installed is no longer reported as failing tests or "main is red". Relay says, for example, "pytest isn't installed here, so the tests can't run yet · → pip install pytest".
- Real test failures on main keep their counts: "2 of 4 pass on main right now".
- `relay init` says "✓ Saved .relay/config.toml. Commit it to share with your team." in the same words.
- Changed: under a reply there is now at most one quiet row, merging the answer line, the test check and the change total: "● Running your tests…", then "✓ Tests pass (5) · textutil.py +4" or "✗ 2 of 4 tests fail: test_punctuation, test_spaces · textutil.py +6 −2". A reply that changed nothing shows no row, unless it ran out of credits or used a noticeable share of your plan's 5-hour window.
- Changed: the model's raw thinking is hidden by default (unless you chose otherwise); the busy line says "Thinking" instead, and Ctrl+T shows or hides the full thinking. The Ctrl+T hint appears once per machine.
- Changed: the busy line reads "Working · 1m 06s": elapsed time only after 5 s, no token counts (/context has them), and "Writing code" only while a file edit is being written. "You can close the terminal…" is said once per machine.
- Fixed: a saved chat that cannot be opened no longer quits Relay. A fresh chat opens in the same folder and the old one is kept (renamed to end in .broken when its file is unreadable); the error goes to the log. A resumed chat says "Back in “<title>”, from <ago>."
- The welcome says one thing from the first frame: it no longer swaps its words once Relay's models answer, says "checks the work with your tests" in place of "proves the result", and drops "You can walk away" and "any key skips".
- Signing in to Relay shows one code line ("Your browser is open at relayevals.com/device." / "Approve the code"), "● Waiting for you…" with its keys said once, and how long the code works on a quiet line; with no browser here, "Open relayevals.com/device on any device and approve the code". No "one click" promise. Signed in, it says "✓ Signed in as <first name>." (or "✓ Signed in."), never the machine's id.
- The AI picker asks "Which AI should do the work?" and lists Relay's models first whenever they are on for the account, then Claude, ChatGPT, an API key and Something else, with no "unconfigured" or "(Codex Subscription)"; keys "enter choose · esc decide later". With credits on Relay's models at first run there is no picker at all.
- After setup with credits: "✓ You have $9.55 in credits. Relay picks a model for each task.", and one pointer (/model) instead of four commands.
- The chat greets by first name with no "@" ("Good morning, Sathwik.") and an empty chat asks "What should we work on?".
- Connecting a provider says "✓ Connected to Anthropic." without the credentials file's path, and every pointer says /login, never /connect. "Not signed in to Relay yet" now says what really happens next: "Sign in to start."
- Changed: each finished step in the chat now says what it did, in plain words taken from what it ran: "Read textutil.py", "Listed the folder", "Searched for slug", "Ran the tests", "Ran `git status`", "Edited textutil.py +5 −1". It no longer names the tool ("Ran ipython", "Ran bash", "bash · python"). Python that does nothing easy to name says "Ran Python".
- Changed: when a step's label is the model's own words, stray tags such as `<think>` and `</think` and a trailing colon are taken off.
- Changed: a folded step says "1 call" no more, and its time only from 5 s. The key that opens it is said once a chat, on the first folded step, as "Option+U shows details" (your own key if you changed it).
- Changed: a finished step is marked ✓ everywhere, and a Python cell's line no longer carries ↑/↓ line counts.
- Changed: a Python cell says "Writing…" before its code arrives, "Running…" while it waits for output, and "Output from earlier" for output a previous cell left behind. Messages one agent sends another are hidden unless you show agent messages, where they read "Sent to the other agent".
- Changed: the tips shown while Relay works each name a key or a command ("Press … to …", "Type /… to …"); the tips about kernel memory and the ones that only described Relay are gone.
- Changed: the first task's lines read "● Working: <title> · 2m 05s" ("· try 2" only after a second try), "✓ Done: <title> · 6m 10s · $0.84", "✓ Checked", and "✗ Not done: <title> · …" with "→ relay queue retry <id> tries again with what failed".
- Changed: the status line says money in one fixed phrase on its right. On Relay's models: "$9.55 credits", and while a task runs "$1.80 of $5 this task · $9.55 credits" ("$1.80 this task, no limit" when the limit is off). On a Claude or ChatGPT plan: "Claude 12% of 5h". On an API key: "$0.42 at list price". Nothing shows until the chat's model is known, so the phrase no longer changes while it loads.
- Changed: the line above the status line no longer repeats the money ("limit $5 a task", "cap $25 a task", "task 25% of 5h · 20% wk kept" are gone); /settings still shows and changes a key's per-task limit.
- Changed: the left of the status line says where you are and what waits for you: "1 needs you" for a question or a stop, and a finished task as "1 ready for review" instead of counting it as needing you.
- Changed: cloud time reads "4h 55m of cloud time left" and shows only while a cloud check runs or when less than an hour is left. The welcome line says "2h of cloud time this month".
- Changed: plainer words in the agent tray: "2 repeating instructions · 1 paused" (was heartbeats), "Working toward: <goal>" (was "Pursuing goal"), "Goal paused at its limit" (was "Goal budget limited"), and "a helper agent" / "a helper, 3 levels down" (was "depth 3").
- Changed: the task board uses one glyph and word per state at every width: ● working, ✓ done, ? needs you, ✗ stopped, ○ waiting. The narrow board no longer marks stopped and finished tasks with "!", a running task reads the same way wide and narrow ("working · 6m 10s · 2 agents · Claude 4% · ChatGPT 3% of 5h") and never repeats its name, and a question's second row says when it was asked instead of "parked … nothing else waited on it · bell sent".
- Changed: a finished task says what was checked, never a proof level: "✓ Done · tests pass · ready for your review", with "your CI passed" once it has. Your own review is the next step, not a gap: "Not verified" is gone, and only what the checks did not cover is listed, as "Not checked". The race, sandbox and "understanding the task" rows are gone, and the command log is behind "l". Below 140 columns the card offers one next step, "o open the PR" (d, m and l still work).
- Changed: a stopped task says what failed, what is kept and one next step: "✗ Not done: … The changes are saved on relay/214-codex; main is untouched." and "r try again with what failed". The "Whose" field and every "not Relay, not yours, not a provider" clause are gone, and a provider's failure is said in the chat's own words ("Anthropic is busy right now"), never its raw error.
- Changed: from "said done" until Relay's checks end, an agent's row says "Checking the work…" everywhere (never "Verifying" or "said done · not verified yet"). The agents' rows no longer show token counts, and the plan share and rule use one wording: "Claude 12% of 5h", "12% of your Claude 5-hour window", "a task pauses at 25% of a 5-hour window", "keeps 20% of each week for you".
- Changed: the morning report uses the terminal's words: a task is done, needs you or stopped, never "verified" or "parked".
- Money, a plan's share, the task rule, the weekly reserve and cloud time now come from one place, so the status line, the board, the cards, first run, `relay why`, `relay plans` and `/settings` say each fact the same way: "Claude 12% of 5h", "a task pauses at 25% of a 5-hour window", "Relay keeps 20% of each week for you". A plan is named as you know it ("ChatGPT", not "codex"); a spending limit is "$25" or "no limit", never a "cap".
- The card shown while Relay checks an agent's work says "Checking the work…", that Relay runs your tests itself, and what you will see next (your tests, then your CI, then your review), instead of "Verifying", "the proof" and L1/L2/L3.
- A task that stops after its checks fail says what failed in plain words ("2 tests still fail after the changes (test_punctuation, test_spaces)"), and the card says where the changes are kept, instead of "Relay made 2 attempts at once …".
- Follow-ups and race rows say Relay "runs your tests itself" or "checks the work with your tests", never "proves the result".
- The watch view, the walk-away card and `relay log` no longer put a token count on a working row or title; the log spells it "tokens".
- The morning report and the task report say done, needs you and stopped in their timelines, and "try" instead of "attempt"; the table of tries is headed "Tries" (older reports' "Attempts at once" tables are still recognised).
- Every key that shows more in the chat reads "<Key> shows details" / "<Key> hides details", said once a session (or on the latest tool row), instead of "(Ctrl+O to expand)" on every row. Diff counts use the real minus sign everywhere ("+3 −3").
- A Python cell that edited one file names it once, with its counts, on its own line ("✓ Edited app.py +3 −3"), instead of again on a "╰─ app.py +3 -3" row under it.
- The plan's first-task row reads "Checks" and the offer "checked by your tests", instead of "Proof" and "proven by your tests".
- `relay status`, `relay watch` and `relay why` say done · tests pass, Checking the work… and ✗ checks failed, never proven L1/L2, Verifying or "proof failed"; merge and retry say a task is done, not proven.
- First run's "How a task runs" says ✓ done or ✗ checks failed, and "try" instead of "attempt".
- The race rows name the agents (codex / claude) instead of sandbox letters, show "Setup" instead of the snapshot's id, and "/why shows details"; an agent's transcript has a "checks" tab instead of "proof".
- The checking card is plain rows under its ● line, no longer a box around a status.
- The pull request's table of tries reads "| Try | Agent |", the walk-away ping says a task is done, and the plan screens' status line separates parts with " · ".
- `relay queue run` at a terminal now says one calm line per phase instead of printing its log: "● Checking shop-ux's tests on main…", "✓ Tests run on main · 4 pass", "● Working: <task>", the same done, stopped and needs-you words the chat uses, then one summary line ("1 done · 0 need you · relay status shows them") and how to see everything (`relay log <task>`). No timestamps, paths or model names. `--verbose`, `--unattended`, CI, piped output and anything not at a terminal keep the log as it was.
- A test runner that isn't installed is said as missing, never as failing tests: "✗ pytest isn't installed here, so the tests can't run yet · → pip install pytest", then "Nothing ran: Relay checks every task with your tests. Install pytest, then run relay queue run again." Setup no longer asks a model to rewrite a command whose only problem is a missing runner (it answered with `pip install -e .`, which installs packages and failed anyway), and the command now waits for the tool, so the next `relay queue run` tries it first.
- `relay status` shows one row per task, its glyph, title and state words (● working, ○ waiting, ✓ done, ? needs you, ✗ stopped), with the task's name only in the command you type, which stays on the row whenever a few words still fit. "Background service: relay service status" is gone; the service is named only when it holds its lock and does not answer, with `relay doctor --fix`.
- `relay queue list` starts with "shop-ux · main · not running" instead of the queue's internal name, counts tries as "0 of 2 tries", and uses the words `relay status` uses: queued, working, done, needs you.
- A queued task whose model calls keep failing no longer says "● Working" for as long as they fail. Its log says so once per streak ("Relay's models aren't answering (unreadable answers) · trying again"), `relay queue run` and `relay status` show it as "○ Waiting: Relay's models aren't answering · trying again" until a call answers, and after 10 minutes of the same failures the try stops with what failed, what is kept and `relay retry <task>` to try again.
- The card before a queue's first task speaks plainly: done when the tests pass and it never touches .git, .env files or keys; its limit in credits on Relay's models ("$0.50 of credits this task") or on your provider's account; its branch; what comes back ("a branch, not a PR: this repo has no GitHub remote"); and the keys "enter run · e edit · q not now". Where the run lives is said once.
- The one-time question about the test setup file now reads "Save the test setup to .relay/blueprint.yaml on main so your team and CI use it too? Commits only that file, pushes nothing.   y yes · n no". Enter still means no.
- A repository whose saved `.relay/blueprint.yaml` left a test command out because its runner was not installed ("No module named pytest") gets that command tried again at the start of the next run, as a newly saved one does, instead of being told to edit the file. A test command that then runs but fails its tests on main is kept as the check, as setup keeps one.
- When Relay's model service fails outright (an error page instead of an answer), a chat or task now says "Relay's model service had an error (HTTP 500). Relay tries again in a moment." and retries, instead of failing every call with "JSON Parse error: Unexpected identifier". A queued task shows it as waiting.
- A task stopped by the run's own spend cap (`relay queue run --spend-cap`) now says so ("It used the $0.47 this run of the queue could spend on it…"), instead of claiming it reached the task's $5.00 limit.
- `relay log` says a task is done, needs you, working or stopped, and that a try ended "done", instead of the record's own words ("proven", "needs-answer", "verified").
- Relay's Python setup uses a uv cache or Python folder you already name (`UV_CACHE_DIR`, `UV_PYTHON_INSTALL_DIR`) instead of downloading again into its own folder; with neither set, everything stays in `~/.relay/agent/uv`.

## [0.6.137] - 2026-11-24

- Fixed Claude Pro/Max saying Claude was signed out, or "had a problem answering", when Claude was only too old to run: Relay now says "Claude needs an update. Run `relay update` to get the newer Claude this Relay uses." (or, for your own Claude Code set with `claude.executable`, "Your Claude Code needs an update: run `claude update`."). This covers chat, one-off calls such as compaction, the connection check, `relay login claude` and /login, and the reply is no longer retried or treated as a sign-in problem.
- Changed Claude Pro/Max to Claude Agent SDK 0.3.331 (Claude Code 2.1.331). The first Claude reply after updating Relay downloads it once (about 165 MB on a Mac with Apple silicon).
- Fixed `/effort` and `/thinking`: pressing Enter on either put `/model` in the prompt and the next Enter opened the model menu, so neither reached the thinking levels on any model. They now open the levels. `/fast`, `/scoped-models` and the other older names that run a verb of a command run that verb too.
- Fixed `/effort` on Relay's models, which always said "Current model does not support thinking". Kimi K3.1, GLM-4.7, GLM-5, DeepSeek V3.2, Kimi K2.5 and Nemotron 3 Super now offer off and high: off answers with no reasoning, and high reasons first. These are the two settings Amazon Bedrock was measured to change on them. Relay's default level, medium, runs them at high, so GLM-4.7 and the other four now reason by default where they did not before; `/effort off` runs them as before. Kimi K3 and the MiniMax models reason the same whatever is set, so `/effort` says that and names the models where it works. Your level carries over when you switch between models that take one, and tasks that Auto runs on Relay's models use it too.
- `/model` has an effort row under the chat's model, showing its level, and `/help` mentions `/effort` on the `/model` line.
- Fixed `/` showing no command list. One suggestion lookup that failed or never answered, or a model list that failed to load at startup, left `/` showing nothing for the rest of the chat. The list now opens every time.

## [0.6.136] - 2026-11-22

- Changed first run to set itself up: the Relay sign-in starts by itself and opens the browser, and after one approval there Relay picks the AI with no question (claude when it is signed in, else Relay's own models, else ChatGPT or a key found on this computer), uses the folder it was started in, and opens the chat.
- Changed the end of first run to one line saying what was set up, with the credits the account has ("You have $10 in credits, for 30 days. Auto picks the model for each task."), and where to change it: relay agents, /login, /model, /settings.
- Removed the installer's "Set up now?" question: in a terminal, relay starts right after the install (`RELAY_INSTALL_SETUP=later` still skips it).
- Removed first run's stepper and its Connect agents, Pick a repo, rules and found-AI screens; Connect AI is shown, as one list, only when there is no AI to use.
- Every Relay model is on every plan: Free can now use Kimi K3.1 and Kimi K3 in `/model`, and auto writes hard tasks and plans long requests on Kimi K3.1 on Free too. Easy and medium work keep their cheaper picks. A model relayevals.com still says this account may not use stays out of the list.
- `relay plans` shows Pro's monthly credits as $12 and Team's as $15 a seat, and "all" of Relay's models on every plan. On Pro your own column says what relayevals.com said this month included.
- While a task runs on Relay's models, the status line shows what it has spent against its limit, such as `task $1.80 of $5`, updated after each turn, and goes back to the plan's limit when it ends.
- A task stopped at its spend limit goes on with one key: `G` goes on with the same limit; on Pro and Team, `r` doubles this task's limit and `o` takes it off for this task. Free keeps $0.50 a task and says so. `relay retry <task> --limit <usd>` now changes that task's limit only, and `relay retry <task> --no-limit` takes it off.
- `credits.taskLimitUsd` takes `"off"` on a paid plan for no spend limit on a task (your credits still stop it at zero).

## [0.6.135] - 2026-11-20

- Changed first run to name Relay's own models: the installer asks "Set up now? About 2 min: sign in, Relay's models or claude/codex, pick a repo.", and the welcome says Relay "works with Relay's own models or your claude or codex".
- Fixed the sign-in screen saying "Relay never sees your code, prompts or files", which is not so on Relay's models. It now says that on your own plan or API key Relay never sees your code or prompts, and that on Relay's models they go via Relay to Amazon Bedrock and Relay keeps no text. The same goes for the Relay account step and the sign-in prompt after $20 of work.
- Fixed Connect AI saying "Relay never bills for models": it now says an AI of your own uses your own account, so Relay bills nothing for it.
- Fixed Connect your agents hiding Relay's models when they are on for your account but you have no credits yet: it now shows "Relay's models ✗ no credits yet → no key needed · add credits: relay topup" beside claude and codex, and keeps that line above Connect AI. With credits, the ready path is as before. Relay now reads the site's `balance_cents` and its switch for Relay's models.
- Fixed "No AI connected yet" after setup naming only /login when Relay's models are on for your account: it now adds "Or use Relay's own models, no key needed: add credits with relay topup."
- Fixed Esc ("not now") on Connect AI skipping Pick a repo and the first task: it now leaves Connect AI only and goes on to Pick a repo.
- Fixed long choices in first run's boxes (such as "needs Node.js to install claude · …") running past the box so its right border landed mid-line: they now wrap inside the box, under their own column, at any width.
- Fixed: a repository whose tests already fail on main can now take tasks. Setup keeps the test command (for example `python3 -m unittest`) in `.relay/blueprint.yaml`, marked as failing already, instead of leaving it out, and while no other check passes it is the check of every task: a task that makes the tests pass is proven, and one that leaves them failing is not, and says they were failing on main before it. A test command that cannot run at all is still refused, and the message now says how it failed instead of asking you to add a command that is already there.
- Fixed: the first run's banner, opened in a folder that was not the chosen repository with no claude or codex connected, was an empty box around the folder's path. The first run now shows the same banner as every other start: the capsule, Relay and its version, "Good evening, @name", the agents and the folder (and branch, in a repository).
- Fixed: the status line said "cap $25 a task" in one folder and "limit $5 a task" in another for the same account. When the chat's AI is Relay's own models, or nothing of your own is connected and Relay's models are on, it says the plan's limit ("limit $5 a task" on Pro) in every folder; "cap $25 a task" is only for your own provider.
- Changed: on the task card, `n` (no) now starts nothing and sends nothing; your words wait in the prompt to edit or send. Sending them to the chat as a message is `c` ("c send as chat" on the card). In /chat, `n` still means "keep chatting".
- Fixed: a task on Relay's models said "Start 2 agents" over two identical "relay  Relay's own agent, on the AI this chat uses" lines. The card now asks "Start it", names the model Relay's agent works on, and shows a second row only when a different model tries again if a check fails.
- Fixed: `relay topup` printed no link when no browser could open. It now always prints the full link on its own line, and says "Couldn't open a browser. Open this link:" when opening one fails, or why none opens here (SSH, CI, no display).
- Fixed: a chat reply refused because the Relay credits ran out was followed by "answered by relay · nothing was changed". The line under it now says "not sent · out of credits".
- `relay plan` no longer says credits pay for cloud time once credits are on for your account: credits pay for Relay's models, and cloud time comes with your plan and top-ups. `relay upgrade --pack` says it buys the $10 top-up ($10 of credits and 70 cloud minutes) once credits are on, and 500 sandbox minutes otherwise; the help for `relay plan`, `relay plans`, `relay upgrade`, `relay team` and `relay topup` says cloud time where it said sandbox minutes.
- The model picker names NVIDIA's model "Nemotron 3 Super", as AWS does.
- The docs page on the model team now describes Relay's own models: the ten, which plans get which, what they cost, the spend limit per task, `relay topup`, and where your prompts go.

## [0.6.134] - 2026-11-20

- Added Relay models: ten models (Kimi K3.1, Kimi K3, GLM-4.7, MiniMax M2.5, DeepSeek V3.2, MiniMax M2, Kimi K2.5, GLM-5, MiniMax M2.1, Nemotron 3 Super), the ten best of 21 on Relay's own exam of real small projects, that you can run with no key of your own, paid from your Relay credits. They are used only when nothing of your own can run, and only once Relay's model service offers them to your account (or with `RELAY_MODELS=1`). Free plans use all but the two Kimi K3 models.
- Auto now picks a Relay model for each job of a task, with nothing to set up: GLM-4.7 answers in the chat and writes easy and medium tasks, Kimi K3.1 writes hard ones and plans long requests (GLM-4.7 on Free), MiniMax M2.5 tries again only if a check fails, and a model of another family reviews. A long request's pieces each get their own pick, and the run ends with how the models were combined ("planned by Kimi K3.1 · 4 pieces: 3 on GLM-4.7, 1 on Kimi K3.1 · reviewed by DeepSeek V3.2 and GLM-5").
- Out of credits, a plan's tier, or a task's spend limit on Relay models now stops the run with your work kept and one line saying what to do. A model that cannot be reached or is busy is answered by another model of the same tier from a different family, never a dearer one; a model you picked with /model is never swapped.
- Added credits for Relay's own models, shown only once relayevals.com turns them on for your account: your balance and cloud time on the status line ("credits $27.40 · cloud 5h"), a line when the $10 welcome bonus lands, one line when you are running low, and `relay plans` with each plan's monthly credits and cloud hours and this month's refill and top-ups.
- Added `relay topup`: it opens relayevals.com/topup in your browser, waits for the credits to arrive (Ctrl+C stops waiting), says how much was added, and starts a task that was waiting for credits. Nothing is bought in the terminal and nothing about your machine is in the link.
- A task on Relay's models now shows the model, about what it will cost, and the spend limit it stops at: $0.50 on Free, $5 on Pro, $10 on Team (`credits.taskLimitUsd` changes it on a paid plan). A task expected to cost more than $1 asks before it starts (`credits.askOverUsd`). At the limit the task stops with its work kept on its branch, says what it spent, and offers to go on or to run it on your own Claude or ChatGPT plan.
- When your credits are at zero, a task on Relay's models is saved instead of started, and you pick: run it on your own plan, top up and run it, or leave it for later. Nothing is charged.
- People who sign in with Google or Agent ID now see their name on the status line and in the greeting, as GitHub sign-ins always have.
- The first start after an update shows the usual banner with "What's new" as three short lines under it, in place of the old update box.
- First run and the task card no longer say claude and codex race: a task starts with one of them, and the other tries only if it fails Relay's checks. Racing both is the `meta.race` setting.
- First run no longer asks you to install claude or codex or paste a key when your Relay account has Relay's models: the "connect your agents" step shows "Relay's models ✓ ready · runs on your Relay credits", Enter goes on, and your first task runs right away. claude and codex stay optional (`relay agents` adds them any time).
- Fixed "Set up now" right after `curl … | bash` on macOS: the sign-in screen that followed ignored every key, Ctrl+C included, because the installer started Relay on the `/dev/tty` alias, which the native build cannot read on macOS. It now starts Relay on the terminal's own device.
- Fixed `relay plan` once credits are on for your account: it now shows your cloud hours (used of those included this month), the cloud time left from top-ups, and your credits by kind (this month's with their refill date, the bonus with its end date, and top-ups), instead of sandbox minutes and packs. Accounts without credits see the same output as before.
- Fixed the start date in `relay plans`: a trial's month now starts the day the trial started, not the 1st of the month, and a paid plan's month starts on its billing day, including on the billing day itself.
- On Relay's own models, the status line now shows the limit a task stops at ("limit $0.50 a task" on Free, $5 on Pro, $10 on Team) instead of "cap $25 a task", which still shows for your own provider.
- On a computer without Node.js, connecting claude or codex now says plainly that installing it needs Node.js (nodejs.org), runs nothing, and offers to skip. Before, it offered the install and then showed an "Executable not found" error from npm. `relay agents add` and /login say the same.
- Fixed Relay's own models, and Amazon Bedrock with your own key, in the native build: the first request crashed the session worker inside Bun's HTTP/2 client, and the chat showed no answer and no error. The native build now talks to Bedrock over HTTP/1.1.
- Fixed the stop card of a task on Relay's models that reached its spend limit: it now names the limit the task card showed ("$0.50"), not a smaller share of it ("$0.40"), says "Go on with a $1.50 limit · on your Relay credits" and "To go on", marks the agent "stopped at the spend limit" instead of "proof failed", and no longer mentions a 5-hour window or `relay queue budget`, which could not raise the limit.
- Added `relay retry <task> --limit <usd>`: goes on from a task's spend limit on Relay's models with a higher one, which then becomes your limit for each task (paid plans).
- Fixed the proven card listing the proof command Relay had just run and seen pass (`python3 -m unittest`) under "Not verified".
- Fixed the line under a chat reply saying "nothing was changed" right above "1 file changed" when the reply edited a file through the Python kernel; it now says "1 file changed".
- Relay's own files in `.relay/` (its blueprint and .gitignore) no longer count as your uncommitted changes, so tasks stop asking about "2 uncommitted changes" after the first one.
- First run: a long repository path no longer runs into its branch in Pick a repo, and "Relay's models · ready" is said once.
- Python projects with `test_*.py` files and no pyproject or setup.cfg now get `python3 -m unittest` as their test command, and when no test command is found Relay says no tests were run instead of "setup found no failing tests".
- Out of Relay credits in the chat now reads "Out of Relay credits · relay topup adds more · your own plan or key still works", and the status line shows the empty balance at once instead of the last one read.
- Fixed: when Relay's models are paused mid-task (the gateway's `models_off` at the day's cap, or `models_busy`), the task now waits in the queue with its work kept and no try used, and the chat and the task's log say so: paused for today (and when they are back, when the site says), how to run it now on your own Claude or ChatGPT plan or key (`relay agents`, then `relay queue run`), or that it goes on once they are back. The provider no longer asks every other model of the tier on `models_busy`, and the task is routed again on its next run, so a plan connected meanwhile takes it.
- Fixed: going on after a task's spend-limit stop on Free ("Go on for another $0.50", `relay retry`) was refused at once, because Relay's gateway counted every try of a task under one key. Each try now has its own (`<task>.try<n>` from the second), so the limit is per try, as the queue's own spend budget already was; a raised paid-plan limit holds for the new try.
- Fixed: `relay plan` showed the next credits to end (often this month's) as the bonus's end ("bonus $9.97 · ends Nov 20" for a bonus ending Dec 19). The bonus line now reads the site's `gift_expires_at`, else the welcome grant's own end, else shows no date.

## [0.6.133] - 2026-11-19

- Fixed the macOS install on macOS 27: the native Mac builds are now signed (ad hoc) after they are compiled, and each signature is checked before the release is packed. 0.6.132's Mac build carried an invalid signature, which macOS 26 accepted and macOS 27 refused, so the installer stopped with "didn't install". The installer also says why when a build is stopped before it prints anything.

## [0.6.132] - 2026-11-17

- Relay no longer says "done" when it is not. A run that worked a planned request checks the combined result against the whole request and ends with "Done" or "Not done: 5 of 6 requirements proven", naming each requirement not proven. A task whose change still has a requirement marked not met is "partly proven" in its log, the queue and the pull request's proof, and the change is kept.
- The request check runs on every attempt, whichever agent made it.
- A task starts one attempt. A second starts only when the first fails Relay's own checks. Set `meta.race` to `true` to have a hard task's attempts work at the same time, as before.
- A reviewer who would not merge no longer sends a change back by itself. A repair starts when a check Relay ran failed, a requirement was marked not met, or the request check found something missing; the reviewer's notes stay in the proof. A change still refused after one repair is sent back once more, and a failing check still ends the repairs.
- A task that is one piece of a planned request is reviewed as that piece, with the whole request only as background.
- Fixed the test-integrity check throwing away good work: a name added to a test's `import` line, or a later task editing a test written earlier in the same run, no longer counts as changing a test. Deleting or loosening an assertion in a test that was there when the run started, adding a skip, or deleting a test file still fails.
- Fixed a billing quota on a Chat Completions provider being retried like a rate limit.
- Fixed verified work being parked by a BLOCKED.md that says the checks cannot run when those checks just passed on a clean copy.
- A planning or review prompt a provider flags by mistake is sent again, unchanged, after 3 s and then 10 s.
- On a machine that is already a sandbox (`RELAY_EXTERNAL_SANDBOX=1`), Codex runs without its own sandbox, so a repository's tests can start other programs.
- The sign-in wait screen names GitHub, Google and Agent ID, and `relay upgrade` on a machine that is not signed in says "Sign in to Relay first, so the plan reaches this machine."

## [0.6.131] - 2026-11-12

- Relay opens with a banner: its capsule logo in violet with the baton inside, a greeting with your name, your agents and the folder you are in. The baton slides in once as Relay opens (not under reduced motion). A terminal under 64 columns or 30 rows keeps the one quiet line.
- Signing in lists the ways in by name: Continue with GitHub, Google or Agent ID. Pick one with ↑↓ or its number and Enter opens the browser on that way. It is the same on first run and on the sign-in a returning person sees, and the keys under it say what they do (no more "esc back" where there is nothing to go back to).

## [0.6.130] - 2026-11-09

- Relay needs a free account to use. Anyone not signed in now sees the sign-in as soon as Relay opens, new or not. There is no "Not now" and no seven-day grace; Ctrl+C quits. Work already running still finishes, and being offline holds nothing up.
- The status line shows who is signed in, at its right end (`@yourname`).

## [0.6.129] - 2026-11-09

- `relay` opens in the folder you start it in, every time. Started in your home folder it no longer jumps to your most recent repo.
- A simpler status line, the same at every width: the repo and branch, how many tasks are running, how many need you, and one number per plan (`claude 6% · codex 0%`, the higher of its 5-hour and weekly use). The queued, waiting and idle words, the `5h`/`wk` split and the `? keys` label are gone; the `?` key still works.

## [0.6.128] - 2026-11-06

- Tasks start on their own. The chat's task card still reads your request and shows its requirements, then starts the task without waiting for Enter. The card says it started on its own, how to stop it, and where to change this. To be asked first, set `/settings › ask to start` to `hard` (only hard tasks ask) or `every` (`[tasks] ask_to_start` in `.relay/config.toml`). A request with nothing Relay can test still gets its one question, a folder that is not ready still says what to fix, and a task said in `/chat` still asks.
- Auto model: Relay picks each agent's model for the task. Claude Code runs Sonnet on easy tasks and Opus on medium and hard ones. Codex keeps its own model and thinks harder on harder tasks (medium effort on easy tasks, high otherwise). The task card's route shows the model each agent will run on, and the plan's reason says why. A model you set with `/model claude …` or `/model codex …` always wins, now also when the agent runs on your plan.
- `relay` started in your home folder opens your most recent repo straight away, instead of a screen asking you to pick one. In any other folder that is not a repo, the chat opens right there.
- `/resume` lists every chat on this machine: this folder's first, then the others with the folder each belongs to. Before, it listed only chats started in the exact folder Relay was in, so most chats (started in `~`) never showed. A chat from another folder works in that folder once resumed, and Relay says so.

## [0.6.127] - 2026-11-03

- Fixed pressing Y on the chat's task card in the native build (`~/.relay/bin/relay`): the card folded and nothing started, and the task stayed queued, because the run the chat starts refused its own `--attached-to` option. Every process Relay starts of itself (the task's run, the background service, the remote agent, workflow runs, `/update` and its relaunch) now gets exactly the arguments meant for it in the native build.
- When the run a task card starts stops before it takes the task, the chat now says so in one line: the cause, that the task is still queued, and where the run's log is; `y` tries again without adding the task twice. A run that stops later, after the card folded, is said under the request.

## [0.6.126] - 2026-11-02

- Fixed the chat's prompt and status line floating mid-screen: they are now always the terminal's last rows, at every size and after resizes, with the past in the terminal's own scrollback.
- Fixed the header and Home being printed two or three times; stray stderr output during the chat now goes to `~/.relay/agent/logs/chat-stderr.log` instead of the screen.
- Home rows at wide terminals show whole titles and put their keys next to the row instead of at the far right edge.
- Fixed typing "yes" at a question in the chat: the task card started the task on the `y`, then sent "es" to the chat. Every question in the chat (the task card, a card's "What now?" menu, a parked question, a stop, the plan-limit and main-is-red cards, the stop-an-agent question, the recap's choices, "Keep this lesson?") now answers to what you type: `y`, `yes`, `yeah`, `sure`, `ok` for yes, `n`, `no`, `nope` for no, a digit shown, a letter shown, or a choice's own word (`queue`, `edit`, `retry`), pressed as a key or typed into the prompt and sent with Enter. The rest of a word whose first key already answered, and its Enter, are not typed into the prompt.
- The task card's keys answer even after the prompt took the keyboard back, and what you type while Relay is still reading a task goes into the prompt instead of being dropped. A question or a `/command` sent while the card asks goes where it would; the card keeps asking.
- A message that points at something said earlier ("update it in github", "fix that please") no longer becomes a task whose only requirement is the sentence: after a conversation it goes to the chat, which knows what "it" is; said first, Relay asks what "it" should be. A task whose requirements name nothing Relay could check ("fix the bug") asks what done looks like instead of showing a card.
- A task said in a folder that is not a git repository says so and keeps your words, instead of a card that fails on start.
- A start or queue that fails no longer prints git's raw output: one sentence says what went wrong and what fixes it (a repository with no commits: make a first commit), and the card asks again, so `y` retries. After a start, the line that says how to follow the task (`/watch <task>`, `/status`) is never cut.
- The home folder is never taken for a project, even when it is a git repository (a `git init` in ~ by accident): `relay` in ~ shows the recent repos, the status line says `~ · not a repo` instead of your user name and a branch, and folders under ~ that are not repositories are not read as part of one.
- Reopening Relay in a folder says where you left off under the header while the chat is new: "Last chat here: “…” · 2h ago · /resume picks it up". Home still shows the tasks.
- `[Y/n]` and `[y/N]` questions at a plain terminal read yes and no the same way (Enter is the default shown).
- The command set is designed for developers (decision 20): `/`, `/help` and completion show the same four groups (Chat, Tasks, Account and models, Relay), each command with the `relay <verb>` that does the same; commands with no customer value are off the list and still run when typed (`/help all`).
- `/login` is one list again: your Relay account, claude's and codex's own logins (installing one after asking) and the chat's AI. `/logout` lists what is signed in, Relay account included.
- `/model` shows the chat's model and the model each agent runs tasks on, with the plan each pays with; `/model claude opus` sets claude's for every repo on this machine, used from its next task.
- `/resume` picks one of this repo's past chats inline, with when and its first line; `/resume all` is every repo's. `/clear` is a command of its own.
- `/settings` is the one place for settings (this machine, then this repo's `.relay/config.toml`, saved as you go); `m` on an agent picks its model instead of saying to change it elsewhere. `/status` adds the background service and the sign-ins under the tasks; `/doctor` prints `relay doctor` in the chat.
- Typing the space after a command's name opens its completion: the tasks a verb can act on, `/model`'s places and models, `/resume`'s chats.
- Fixed: `/settings` (`/config`) said a repository had no `.relay/config.toml` when it had one, because its first frame was drawn before the file was read and scrolled out of reach.
- Fixed the background service hanging forever while it stopped for an update: it held its lock with nothing listening, so every later start said "did not answer in 5 seconds". A stop now always finishes (its socket server closes within seconds, and a stop that still overruns exits after 90 s), and a start that finds a service stuck like this from an older version ends it and starts a new one.
- Fixed updates stranding open chats: the window now reconnects to the restarted service by itself, and reopens its chat there when the update did not bring it back.
- Fixed two copies of Relay (the native one and an older npm one) taking turns replacing each other's background service: a newer service is never replaced by an older Relay, and Relay says once that two copies are installed.
- Changed `relay doctor` to show this Relay's installs, background service, lock owner, socket, versions, sign-ins and logs, with one line and one command per problem; `relay doctor --fix` ends a stuck service, removes a dead socket, restarts an older idle service, and removes a second npm copy.
- Changed starting a task in a folder that isn't ready (not a git repository, no commits yet, a detached HEAD, uncommitted changes) to say so in one sentence with a one-key fix (`g` git init, `c` first commit or commit the changes) instead of git's raw error. Nothing is committed without the key.
- Changed errors when a chat loses the background service, or a task cannot start, to one sentence with the command that carries on; the session file, the log paths and the raw error go to the client log.
- Changed `/doctor` in the chat to run `relay doctor`'s own checks in the chat (no second process), and `/doctor --fix` to fix what it safely can, asking in the chat before it removes a second copy of Relay.
- Changed error lines in the chat to show a plain sentence as it is, without "Error:" in front.
- Fixed `/resume` listing sub-agent and archived chats, so the chat the "Last chat here" line names is always its first row.
- Fixed typing y, "yes" or Enter at "This repo has no commits yet" doing nothing: it now says which key makes the first commit (and "commit", "no" typed in the prompt answer it).
- Fixed "yes" typed fast at the task card adding the task twice and putting the "s" into the first requirement: the card takes the answer the moment it is given, before it checks the folder.
- Fixed words typed at a menu (/login, /model, /resume, a Yes/No question) being ignored, so Enter took the first row: a number picks its row, yes and no pick the rows that say so (no backs out of a menu without one), a row's name picks it, and other words say so instead of acting.

## [0.6.125] - 2026-11-01

- Pull requests open as drafts and are marked ready for review once Relay's own checks prove L1 (K10); a `propose` run or a workflow asking for drafts keeps them drafts.
- The return recap (P3) says "review from @api-team" for a proven pull request that waits on a reviewer and offers to read its proof instead of merging it; "Read the proof for PR #…" opens the proof card (P4), and "Merge PR #…" chosen there merges at once.
- `relay merge` says what P4 draws: "✓ Merged PR #233 · <title> · squash into main".
- P4's "Fine as is — merge once @api-team approves" no longer merges before the approval: Relay turns on GitHub's auto-merge (squash) and says "PR #231 is waiting on @api-team. Relay will merge it when they approve and CI is green." (P5's first line).
- `relay team` lists people by name, never by how many tasks they proved (K13).
- Fixed `relay queue "<text>"` in a shell printing "Theme not initialized" after it had already queued the task.
- Fixed the live rows cutting an agent's state word ("◌ no output …"): a long word is now whole, and an agent Relay is verifying shows "Verifying" with a moving spinner.
- Home, narrow: a row that needs your answer keeps the question in quotes; with nothing else going on, "Nothing running. Nothing queued." is said in one quiet line.
- Finished steps (Understood, Snapshot, Route, Started) and "Queued" are a quiet "●", not green: green only ever means Relay's own check passed.
- `?` keys: "Y    default · N if risky", since a destructive question defaults to N.
- Watch, diff and /lessons hide the needs-you count at 0 and draw it as the inverse chip otherwise; watch's stop question spells out "esc cancel".
- /config's key row stands in the prompt's place while it has the keyboard.
- `relay status` in a shell ends with how to re-attach to what runs ("Re-attach  relay attach <task> …"), and hides "0 need you".
- The installer and first run follow the written design spec (O01–O09): the install block draws the master logo, the install's 25×5 capsule on its band of dots with one violet arrow and its trail moving only while work runs (still at frame 14 under reduced motion), and the header beside it; the welcome draws the same capsule, its title and arrows in Relay's violets rather than blue and green. While it installs the window title says "1 working", and "1 needs you" while "Set up now?" waits.
- When the shell that ran the installer cannot find `relay` yet, the summary now says how: "new terminals will find relay; in this one, run exec $SHELL first".
- First run's rules (O08) are one block again, with a blank row between groups only. The proof commands (O07) say what each runs, from package.json ("vitest run", "tsc --noEmit"), line up past a long command, keep both choices once answered, and a passing test run says "0 failed" (and how many were skipped, when the runner says).
- The first-task offer (O09) names a file's one TODO where it is and quotes it: "Finish the TODO in src/api/export.ts:88" over "\"TODO: stream rows instead of buffering the whole file\"".
- The window title keeps its counts with motion off, and says "1 needs you" for one (design spec K15, M01).
- "0 need you" is no longer drawn: the status line, the watch view, an agent's transcript and `relay status` hide the needs-you count at 0 (K17).
- A read or search names its first two targets and "+N" for the rest ("Read src/api/upload.ts, src/lib/redis.ts +3"), in the chat and in the agents' rows; an edit's diff folds unchanged lines as "⋯ 15 unchanged lines".
- Setup steps, a queued task, a new session and a written debug log are a quiet ● instead of a green ✓: green is only for Relay's own checks (K18).
- The first task's receipt shows no dollars when the task ran on a Claude or ChatGPT plan (H1).
- The status line ends with the Relay plan's cloud time, "cloud 9h 12m", once some has been used this month.
- `relay watch` without a terminal (piped, TERM=dumb, CI) prints one plain line per state change and a heartbeat every 60 s, as M01 draws them.
- The "Update available" hint is one quiet line, shown once per version.
- After ^D^D the shell is told only T11's "Detached. …" note; the "Resume this session with: …" line is gone (`/resume` still works).
- No "Continue “…” (←)" tip under the header at rest (H13).
- The status line, first run's agent check and `relay plans` read plan usage from one source.
- Fixed the chat showing a task as working, with a spinner, while its only agent waits on your answer: the agent that parked a question is now drawn still, as `? needs your answer "…"`, and the task leaves the live lines until someone works on it again.
- Fixed an agent stopped because another was proven first being called "failed" or "proof failed" on the proven card, in the race and in `/why`; it now reads stopped, not verified, unless a check Relay ran on it really failed.
- Fixed "main is red" losing its `y allow` choice when the stop's next step was not a plain command; allowing the failing tests is always offered.
- Typing a sentence while a parked question is open now answers it in your own words (`/answer`), as "or just type below" says; the own-words choice reads "Write my own…".
- While Relay verifies, the chat shows each agent's "said done" claim, the remaining checks of the candidate behind (`claude 1 of 7`), requirement words on every requirement check, and one live line for the task instead of two.
- The proven card opens with each agent's claim and what Relay's check made of it, then "Relay ran the proof itself, on a clean copy".
- Your messages in the chat sit on their own ground with no clock time, as the design draws them; agent lanes and the plan-limit card name models as `opus-5.5`, not `claude-opus-5-5`.
- New `/chat`: talk about the code, change nothing. The chat's own model answers with read-only tools only (read a file, search, list a folder, git log/show/diff/blame/status/ls-files); it has no tool that edits, writes, runs a command, commits or starts a task, so it cannot change the repository. Reads collapse to one line naming the files (`ctrl+o` lists every call); the status line says `chat` and `esc leave chat`.
- In `/chat`, a message that reads as a task is offered, not answered: "That's a task, not a question. From this conversation:", its requirements, proof, scope and size, then "? Start it as a task?   Y start   e edit requirements   n keep chatting". Nothing starts until Y.
- The `/` palette's `/chat` row opens `/chat` instead of waiting for words.

## [0.6.124] - 2026-10-31

- The installer matches the design canvas (O01, O02, O10, the top of O03): each step is named as drawn ("Check this Mac", "Downloading relay 0.6.123 · 18.4 MB  ▓▓▓▓░░  62% · 11.4 MB · 6.1 MB/s · ~1s", "Verified checksum and signature · sha256 … · signed by Relay"); the finished checklist collapses to the summary, then "Set up now?" asks in a green box with where its answer is read from; answering redraws the block as one line with the answer before first run starts under it. A stop names the step by what it was about to do, sits right under the command, and leaves a blank row before the prompt. CI's plain log says the download's size, ends "next: relay --version · relay ci --help", and gives the `$GITHUB_PATH` line with `$HOME`.
- `/lessons` is printed into the chat as the design draws it (T16): proposed lessons with where each came from, the active ones with when they were accepted or "imported from CLAUDE.md", the question in the prompt's place (`a accept both` for two), and "3 active lessons · 2 proposed" on the status line while it asks.
- The "Relay learned" card after a merge is drawn as the design draws it (C12): a box with the outcome ("merged after 1 edit you asked for"), the router's bars with plan usage per proven task, the lesson beside them, and `Keep this lesson?` in its own box, with its keys on the status line.
- `relay merge` (and /merge) on a proven task with no pull request merges its branch into the base branch on this machine, squashed, so the learned card works without GitHub too.
- The result cards in the chat are drawn as the canvas draws them: the question card (C06) is an amber box with what the agent wants to run, the rule it ran into, why, what another agent did meanwhile and the choices inside it; verifying (C07) shows each candidate's checks side by side with a live line ("codex 7 of 9 · claude 1 of 7"); proven (C08) is a green box with How, Tests, Reproduced, each requirement with its test, Not verified, Scope, Review, Log, the race and the pull request with its CI, then "What now?" in its own box; the honest stop (C10) is a red box with what each agent tried, any provider error it rode out, and the command that gets it proven with what it costs. Below 140 columns the same cards are the wireframes' flat rows (T12 with the clean copy of the snapshot and its timings, T13 with "o open the PR · d review the diff here · m merge when CI passes · /why", T15 with "Sent once, bell"), and the plan-limit (T21: "Y wait · c let codex finish alone · x stop the task") and main-is-red (T22, with each snapshot step's result) cards ask with one row of keys. A stop for a package your rules don't allow has its own card (P5), and `/merge <task>` on a proven task shows the proof once more before it merges (P4). The asking card's keys are on the status line. The board reads each proven task's level from its pull request's record, so cards and Home show L2 and L3.
- The ctrl+c ladder says what each press did in the canvas's words (M04): an interrupted reply ends with "● Interrupted · resumable" rather than a red "Operation aborted", the exit arm reads "ctrl+c again to exit", and closing while agents still work says "relay closed · 2 agents running" and how to come back.
- A provider outage shows one box with a 1 Hz countdown and no spinner: who waits, the provider's trouble ("Anthropic overloaded (529)"), "retrying in 27s · attempt  5/10 · nothing lost", whose side it is, and `r retry now` / `esc stop retrying`. Retries now wait 8 s, 16 s, then 30 s, for up to 10 attempts (`retry.maxRetries`, `retry.baseDelayMs`, `retry.maxDelayMs`).
- `/undo` offers three scopes: turn (retract your last message and the reply, through `/rewind last`), files (restore the worktree to the snapshot taken when that message was sent, Bash edits included) and effects (listed, never reverted, such as a push).
- `/theme auto | light | dark | high-contrast | colour-blind | default` switches the palette or the diff colours at once and saves the choice (M05).
- `/why` and `/config` match the canvas (T17, T24): both print into the chat under the command instead of opening an overlay at the bottom. `/why` and `relay why` now show the router's group and, for each agent, how often it was proven here, the usage per proven result and the median time (from the repository's `arm-outcomes.jsonl`), why it was started, the budget, why this pick, and what it used with totals. `/config` shows AGENTS, BUDGETS, TASKS, GITHUB, TERMINAL and LEARNING from real state, keeps the keyboard until Esc, and saves each change to `.relay/config.toml` as you make it, adding a setting the file does not have yet under its section.
- Changed the meta-harness to on by default: tasks race codex and claude, each signed in as you (one agent on easy and medium tasks, both on hard ones, the first proven stops the other), and Relay's own agent works a task only when neither is connected. `RELAY_META=0` turns it off.
- Changed the task card in the chat to the design: a card with a numbered question after a conversation ("1. Yes, start both", "2. Edit the requirements first", "3. Just codex", "4. Queue it and keep chatting"), a hand-off with your plans' 5-hour and weekly bars for a task said first ("1. Go — I'll be away"), and the labelled fields on narrow terminals. Each agent's row shows its model, its share of a 5-hour window and how it did here; editing the requirements says what changed and that the changed line is still testable; ctrl+g opens them in your editor.
- Added one quiet line under each chat answer: who answered, how many tool calls, the share of your plan's 5-hour window, and whether anything changed.
- Changed the `@` file list in the prompt to show each file's whole path, its length and when it last changed, a folder's file count, and "↑↓ choose ⇥ insert esc close".
- `relay plans`, `relay upgrade` and `relay team` are drawn as the design draws them (RT01, RT03, RT07): the plans in the design's layout and colours, each choice in a box with the status line under it ("enter upgrade · esc close", your Claude and ChatGPT usage as %, cloud time left), the upgrade picker keeps "✓ chosen" and its wait line, and the limits that changed are listed under "Pro is on".
- `relay upgrade` no longer asks about remote sync after checkout; `relay plan` still asks once when the trial begins, and `relay remote on` turns sync on at any time.
- `relay team` shows your role, the people table (proven, cloud used and cap, plan usage %), the approvers and Slack when relayevals.com answers the roster (`GET /api/team/roster`), and gives an admin a menu that opens the Team page for caps, the policy and invites.
- `relay` typed alone outside a git repository now lists the repositories Relay already works in, each with where its tasks are (T01): ↵ opens the chat in one, i makes this folder a repository, Ctrl+C twice leaves. With none, the chat opens as before.
- The first `relay` in a repository this machine has not set up (no `.relay/config.toml`, first run done) shows "first run in <repo>" (T02): the agents, proof, scope, budget, a snapshot of the repo's install, test and build run once in a clean copy in the background, and the GitHub app question where there is an app to install. The defaults are saved as it opens; Esc goes on with them.
- `relay init` inside a repository is now the "Set this up once" screen (P0): one boxed choice saves `.relay/config.toml` (and a `CLAUDE.md` that imports `AGENTS.md` where there is none), or opens it in your editor; Esc saves nothing. `--repo`, `--blueprint` and `--yes` work as before.
- While a task runs the chat matches the canvas: the agents race as rows in the chat (C04) with "Working on …" above the prompt, or as one row each on shorter terminals (T08); `s` or esc asks which agent to stop and stops only that one, its work kept on its branch (T10).
- The first ^D while agents work shows what keeps going without you (P2); the second leaves and says how you will hear (T11). `relay queue "<text>"` and `relay queue "#219"` add a task.
- `/watch` (T09) and ctrl+o (C05, one agent's transcript with its diffs) are full screen with their own status line; `ctrl+]` then `d` goes back. `relay attach <task> [agent]` follows a task, or opens a stopped agent's own screen in a real PTY with Relay's one row at the bottom (M06).
- Changed the chat's front door to match the design canvas: the top is one quiet line, Home's sections sit at the left edge with T04's rows (state word first, keys from the right, the asking agent's parked line, Since yesterday and This week), the narrow 80-column rows of T23, "From this repo" suggestions on an empty Home (1–3 put one in the prompt), and C01's boxed welcome banner with Needs you, Running and What's new inside.
- Changed the bottom of the chat to T00's three rows: the prompt between two rules with its keys in the placeholder, and the status line "acme-app main · 1 running ·  3  need you … claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%    ? keys"; the model name and token count no longer show under the prompt, and proven tasks count among those that need you again.
- Changed "While you were away": back in an open chat it is one line that clears on the next key (M03); opening relay again after time away with news shows P3's recap with its choices in the prompt's place.
- The `/` palette matches the canvas (C11, T18): it lists exactly the commands the canvas draws, in its groups and words. With no task in focus it is T18's two columns, ON TASKS and ON THIS REPO, just above the prompt, so Home and the status line stay in view; once the chat has turned to a task (a card about it, or a task verb run on it here) it is C11's ON THIS TASK · <name>, TASKS and THIS REPO under the prompt, each row with what it does now (the pull request, its proof level, a stopped task to retry, how many lessons wait) and its shell form, and the status line says `↑↓ choose · tab complete · enter run · each works from your shell`. What you type to filter is in the prompt; every command the palette does not list (`/new`, `/rewind`, `/compact`, …) still works when typed.
- New commands from the palette: `/queue <what>` hands a task to Relay and keeps going (added to the queue, not started here), `/open [task]` and `/snapshot` are `relay open` and `relay snapshot`.
- `?` (and `/keys`) shows T19's keys just above the prompt, built from your own `~/.relay/keys.json`: a rebound key shows as rebound, and a row whose action has no key is left out.
- First run matches the design canvas (O03–O09): full width and flush left, newest lines at the bottom, the keys on the last row with where Relay is on the right; each finished stage stays above the next, folded. The welcome is the capsule on its grid of dots; Enter signs in on relayevals.com's page (the code in its box, "c copy link · enter open again", how long it has waited); agents' questions in boxes; how a task runs is the race of claude and codex; the repo list stays with the picked repo marked; the rules, "✓ Saved to .relay/config" and the counts' one question in a box; the first task's starters with minutes and each agent's % of the 5-hour window. No skip on signing in (decision 9) and no phone yet (decision 11).
- Changed the asking card's choices to stand where the prompt is, as the design draws them: the "What now?" box, or the row of keys between two rules; typing anything else brings the prompt back with what you typed.
- Changed the / palette to turn to the task of the latest card in the chat.
- Fixed the running agents' rows drawing again under Home's own Running section, and Home going still when the chat opens with tasks already running.
- Changed "Stop which agent?" so its question row stands where the prompt is.
- Fixed the diff review's status line counting the task under review among those that need you.
- Changed the first task's offer: the prompt says "describe a task, or type 1–3 to pick one · @ to mention a file", and the row under it says where plan usage lives from now on.
- The status line takes the T-pages form on every screen, the chat's cards too: a card's key hint sits after the plan meter, which narrows to its compact form to make room and never drops off the line (the hint's last items go first when even that is not enough); a verifying or stopped task in focus is named where "1 running" or "idle" would be ("upload-limits ⠧ verifying · 0 need you", "#214 stopped").
- The chat's own answers are drawn as the canvas draws them: each reply starts with "●" and its words sit two columns in; a finished kernel cell of one shell command is a tool row ("● Read src/api/upload.ts  142 lines", "● Search "shareToken" in src/  6 matches · …", "● Bash git log …" with its first line of output and "… +2 lines · ctrl+o full transcript").
- "yes do that, …" after the chat offered to turn something into a task now opens the task card (C03), reading the offer and your reply together.
- After an update, What's new ends with the ^D tip: "^D detaches from a task; Relay keeps every agent running (leave the laptop plugged in)".
- The proven card's Tests row now shows how many tests passed and failed, read from the test run's own summary (vitest, jest, pytest, mocha, cargo, TAP); reviewers and models are named short ("opus-5.5").
- Fixed a stop for a package missing from Relay's sandbox (C10's WebKit) drawing as flat rows: it is the red box at 140 columns, as drawn; only a package your rules don't allow (P5) keeps its own rows.
- When you start a task from the chat, its card folds to your request and the race block shows the rest: on tall terminals "● Task … (ctrl+t to expand)" above the agents (ctrl+t shows its steps), on shorter ones the steps Understood, Snapshot, Route and Started (C04, T08, T10). Agents already racing when the chat opened show up in the chat as soon as you say something.
- `/stop` in the watch view asks "Stop which agent?" in the chat, with the agent you were watching chosen (T10). Esc's question there no longer swallows the next key you type.
- ctrl+o opens the agent still at work, not the one waiting for its proof (C05). A removed line's tint now reads red on dark terminals, at higher contrast.
- `/diff` is drawn as T14: the file column (sizes, what it proves and via which test, scope, what was not verified, the review note's line), one hunk at a time with long unchanged runs folded (`z` unfolds them), the change you are on tinted with its changed words, and the comment written under its hunk.
- `relay queue "<text>"` says "✓ Queued <name> … starts now in its own sandbox / next / starts after …" (T11).
- The first ^D's walk-away card says when the board should be done and where each plan will be at its reset, when the board has enough to say it (P2).
- ctrl+r searches your prompt history: the newest earlier prompt with what you typed, again for older ones (T19). ctrl+l clears the screen and keeps the scrollback (T19). The model picker (`/model`) and heartbeats (`/heartbeats`) no longer have a default key; bind one in keys.json if you want it.
- The status line follows the T pages: the task in front of you in place of the counts ("upload-limits ⠧ verifying", "#214 stopped", "tests failing on main"), "0 need you" while something runs, "1 verifying" for a task Relay is checking, "needs your answer" when main's tests wait on you, and "enter send · ctrl+j newline" while you type.
- The @ file list sits right above the prompt, so the header and Needs you stay in view while you pick a file (T05).
- The task card's question, its editing keys (T06, T07) and the /lessons question (T16) stand in the prompt's place, between its rules; the chosen lesson's tint is drawn as wide as the canvas draws it.
- The task card says what reading the request used of your plan ("under 1% of Claude") when it ran on one, and /why's "What it used" shows it with each agent's share of its 5-hour window, now recorded when each agent ends.
- A stop because Relay's snapshot lacks a package (no WebKit) shows the honest stop card's rows again, not the "a package your rules don't allow" card.
- The verifying card shows each attempt's checks as they run (✓, ⠼, ○), from the task's log.
- `relay plans`, `relay upgrade` and `relay team` draw their status line in the T-pages form ("acme-app main · enter upgrade · esc close"), also after an upgrade and for a team member.
- First run is drawn inline: it takes the chat's place in the terminal's own flow, under the installer's answered "Set up now?" or the shell's `relay`, as tall as its rows, and its folded steps stay above the chat when it finishes (O03–O09). Keys reach relay when the installer starts it with `exec relay </dev/tty`.
- After first run the status line and Home follow the repository it picked ("acme-app main · idle"); one starter says "type 1", not "1–1"; no "cap $25 a task" row while claude or codex races on a plan (decision 10); no welcome banner and no "Nothing needs you" under the first task (O09).
- The "how should claude sign in?" question has two rows, as drawn; "Skip <agent> for now" shows only once another agent is connected (`s` still skips). Detected rows stay as found, and an agent's own sign-in keeps its head row above "✓ <agent> signed in" (O05, O06).
- While P1's hand-off asks, its box stands where the prompt would be, with only the status line under it; the prompt comes back once it is answered. `relay init`'s foot row says "acme-app main · enter save · esc cancel" (P0).
- Home's This week and Since yesterday count tasks that have left the board: a small per-repository file of finished tasks under the agent folder (never in the repository, five weeks kept), so T23's "… N more proven this week · /status shows all" shows with real history (T04, T23).
- A card's or menu's keys are back on the left of the status line, after the needs-you count and in place of the counts and the task's own words, with the plan meter whole on the right and no "? keys" (C03, C06, C08, C10–C12, P1, P3–P5 as drawn). The meter still narrows first, then the hint's last items go. Only the prompt's own keys while something is typed stay between the meter and "? keys" (T05).
- When the counts are too long for even the compact plan meter (lessons beside a busy board, T16), they take their short form ("1 running · 3 need you") instead of the meter dropping off the line.
- At 139 columns a stop for a package Relay's sandbox lacks asks in an accent box ("Add WebKit and retry", "enter choose · esc decide later", P5); at 137 it keeps its row of keys (T15) and from 140 its boxed card (C10).
- ctrl+o opens on the agent still at work only once it has something to show; until then it opens on an agent that has, and ← → still reach the other (C05).

## [0.6.123] - 2026-10-30

- Changed the installer to ask nothing: one line per step with its time, ending with "✓ Relay <version> installed · <time> · run: relay". It installs Node.js only when missing or too old (asking once, in a terminal, only when that needs sudo), adds the PATH line itself and names the file, hides npm's notices, and leaves the Python runtime for the first task that needs it. RELAY_INSTALL_INTERACTIVE=1 brings the questions back.
- Added `relay uninstall`: it lists what it will remove (the app, the background service, the Python runtime Relay set up, the PATH lines Relay added), asks once whether to export your history first and once whether to keep ~/.relay, then says what it removed. It never touches your repositories, their relay/* branches, or a uv or Python you installed yourself.
- Changed the errors a new person meets in the first session to one plain sentence and the next step, such as "No AI connected yet. Type /connect to connect Claude, ChatGPT or an API key.", with no file paths; a provider's raw error is one key away.
- Fixed a blank screen when the temp folder is deep: sockets move to a short folder when their path would be too long, and when the background service does not answer in 5 seconds the chat says why and runs in the terminal without it.
- Changed the license: Relay is closed source, under the Relay Terms; the notices for the third-party code it includes now ship in THIRD_PARTY_NOTICES.
- Changed first run to the fewest steps from `relay` to a first task: a free Relay account is asked for first ("Welcome to Relay. Sign in to start, free:", with GitHub, Google, Agent ID or an email link on `g`, `G`, `a` and `e`), the browser opens relayevals.com/device with the code filled in and the chosen way shown first (`?via=`), and the short code is on screen for a machine with no browser. The email way asks for your address, emails a 6-digit code and a link, and takes the code right in the terminal; until relayevals.com offers it, it says so and offers GitHub. Sign in first (`RELAY_SIGN_IN_FIRST`) is now on by default and retires the $20 rule while it is on; `RELAY_SIGN_IN_FIRST=0` keeps the $20 rule exactly as before.
- Changed Connect AI to find the AI this computer already has (Claude Code signed in with a Claude Pro or Max plan, ChatGPT or a Codex login, or a provider's key in the environment) and ask one question: "Found Claude Max signed in on this computer. Enter use it · o other AI". Otherwise it shows three choices and Other…, and picks the AI's recommended model for you.
- Removed the spend-cap question from first run: the cap is set to $25 a task and $100 a day unless one is set, the status line shows `cap $25 a task`, and **/settings → Spending limit** changes it.
- Added a first task at the end of first run, in the chat: three suggestions from the repository (failing tests, small issues, TODO notes), or setting an empty folder up so Relay can test every change. Typing 1–3 runs it as a queue task right there, with the plan first, a working line, and a receipt with what changed and the checks that passed; typing anything else is a prompt as always.
- Changed the words: `/connect` is the command for connecting AI (`/login` still works), "Relay account" is `relay login`, and the "three sign-ins" table is gone. Fixed `relay plan --help` ("Nothing but the sign-in leaves the machine"), the messages that sent people to `/account login` from the shell, the quickstart's "Claude Pro/Max sign-in has been removed", and "organization" ceilings in what a person on their own reads.
- Fixed `relay router learn` learning from no task when tasks have no spend limit: such outcome lines are now written without a limit and read back, including the ones already on disk.
- Fixed the meta-harness picking a single attempt that fails the test written from the request: with one attempt the test stays a gate, and the attempt gets its repair try, then an honest stop.
- Fixed the meta-harness picking, or recording as proven, an attempt whose session failed.
- Fixed the meta-harness's record and report saying "default" for the model that ran, and the report counting 0 turns for a meta-worked task.
- Fixed exploring replacing an easy task's only attempt with an unproven harness: it now adds a second attempt within the budget, or does not explore.
- Fixed a lockfile an install made landing in the change of a repository that has none, and the "No attempt is good enough" message repeating a sentence.
- Added the task view (D-104), the one shape the redesigned chat, board, status line and shell verbs read a task through, with a mapping from today's queue and meta-harness records and fixtures for every canvas sample. Nothing a person sees changes yet.
- Added colour off per output stream (`NO_COLOR`, `--no-color`, `TERM=dumb`, or not a terminal), `--ascii`, a colour-blind diff palette (`"diffColors": "colour-blind"`, blue added and orange removed), and a built-in `high-contrast` theme. Bold and reverse survive colour off.
- Changed diff backgrounds to a tint blended from the terminal's own background (OSC 11), asked again when the window regains focus; with no reply there is no tint.
- Added short themes in `~/.relay/themes`, which build on a built-in with `"extends"` and may set `diff.added`, `diff.removed`, `diff.addedWord` and `diff.removedWord`.
- Changed the window title to OSC 2 with counts only ("1 working — acme-app — relay"); the previous title comes back on exit.
- Added a bell, and a desktop notification (OSC 9 or OSC 777, wrapped for tmux) while the terminal is unfocused, for task transitions, plus focus reports and a "While you were away" trigger after three minutes away.
- Changed ctrl+c to one step per press: cancel the running work (the draft stays), clear the prompt into history (up brings it back), arm exit for one second, then exit. Presses within a second of an interrupt are absorbed.
- Changed ctrl+j to insert a newline on every terminal; toggling edit diffs moved from ctrl+j to alt+e.
- Added `~/.relay/keys.json`, read as an alias of `keybindings.json`, and reserved ctrl+] as the leader key for attaching to an agent.
- Added the plan meter: the status line's right side shows how much of your Claude and ChatGPT plans' 5-hour windows and weeks are used ("claude 5h 34% · wk 52% │ codex 5h 18% · wk 30%"), read from Claude's own rate-limit events and Codex's session files, never a model name or dollars.
- On a Claude or ChatGPT plan, a task's budget is now a share of the plan: up to 25% of each 5-hour window, with the last 20% of the week kept for you. First run no longer writes "$25 a task / $100 a day" or shows "cap $25 a task" for you; a dollar cap is for API keys only.
- With the meta-harness on, a Claude Code or Codex attempt that hits its plan's limit now pauses with its work committed on `relay/<task>-<attempt>`, waits for the reset with the machine kept awake, and goes on from there. It never falls back to another model.
- Changed Claude Code and Codex attempts (with `RELAY_META=1`) to run sandboxed in their own copy: a clean environment from an allow-list (no tokens, API keys or `.env` values from your shell; `meta.armEnv` lets more names through), a port of their own (`PORT`, from 4101, never shared by two attempts on this machine), Claude Code's own sandbox (no network, no web tools, writes only in its copy, your credential files and `.env` unreadable), and Codex with no network or web search unless your global settings say `meta.armNetwork`.
- Changed the starting table so a hard task also starts Codex, beside Relay and Claude Code, once it is installed and signed in, without `relay router allow codex`.
- Changed the verifier's one more try to go only to an attempt with at most one failed check, as the design has it.
- Changed the chat to draw inline by default: everything goes into your terminal's scrollback and stays there, and no redraw clears the screen or the scrollback any more (a resize repaints the last screenful in place). Fullscreen is opt-in with `/screen fullscreen`, `--fullscreen` or `RELAY_SCREEN=fullscreen` (`/fullscreen`, `RELAY_FULLSCREEN` and `terminal.fullscreen` still work), and after two failed starts in a row Relay goes back to inline and says so in one line.
- Added one motion clock for everything that moves (spinner up to 10 frames a second, timers once a second, counters twice) and `/motion full|reduced|off`, `--motion`, `--reduced-motion`, `RELAY_MOTION` and `terminal.motion`, with macOS Reduce motion as the fallback. Reduced shows a still `●` and keeps every timer counting; off also drops the terminal progress bar.
- Added the stalled mark: a working line silent for 90 seconds shows `◌ no output for 1m30s`, still counting.
- Added `--screen-reader` (or `RELAY_SCREEN_READER=1`): the chat prints line by line and never moves the cursor up, with motion off.
- Added a startup check of what the terminal supports (one write, 200 ms at most, remembered per terminal), a once-ever tmux hint for `allow-passthrough`, `extended-keys` and `focus-events`, and a copy chain of system clipboard, then tmux buffer, then OSC 52 (wrapped for tmux) that names where the copy went.
- Added the task verbs: `relay status` now shows this repository's tasks, the ones that need you first, and `relay watch`, `log`, `answer`, `why`, `diff`, `open`, `merge`, `retry`, `stop <task>`, `resume <agent>`, `snapshot` and `lessons` each do one thing, with `--json` on every one. The chat has the same verbs as /status, /watch, /log, /answer, /why, /diff, /merge, /retry, /stop and /lessons. `relay help` shows the eight core commands; `relay help --all` shows everything. The background service's state moved to `relay service status`.
- Added each task's own log, `tasks/<id>/log.jsonl` beside the queue: every command an agent or Relay ran with its exit code, every edit, each "said done" claim and verdict, and each state change, written by the queue's own runner and by the meta-harness's arms as they work. A task back at a provider's usage limit is now marked waiting until its next attempt. The redesign's task view reads states, phases (said done, stalled), steps, tokens and changes from it (E1, D-104).
- With the meta-harness on, Understand writes each task's requirements (R1 to Rn, with inferred ones marked by file and line), its assumptions, similar earlier tasks and the repository's relevant lessons before any agent starts, and keeps them for the task's card; the verifier checks exactly that list. The verifier adds a test-integrity check (an attempt that changes, skips or deletes existing tests is not proven), has Claude Code's and Codex's changes reviewed by the other vendor's model, lists what was not verified, and the proof carries its level: L1 Relay's checks, L2 once the pull request's CI passes, L3 once it is approved. One repair try now needs at most one failed check, to match the design.
- Changed the installer to draw inline under the command (at most 12 rows, nothing cleared): a small logo whose arrows move only while work runs (still under `RELAY_MOTION=reduced`), five steps with a download bar showing %, MB/s and seconds left, and a summary with the install path, the checksum and the one PATH line it added. It then asks "Set up now?" in your terminal, which works under `curl | bash`. A failure says what happened, whose it is and what to do next; network steps try 3 times; macOS 12 and older, 32-bit systems and Windows outside WSL 2 are stopped at the first step. With no terminal, or in CI, it prints plain `relay-install:` lines, leaves your PATH alone and prints the line to add (`$GITHUB_PATH` on GitHub Actions).
- Changed anonymous counts so nothing is sent during install and nothing before Relay has shown its notice: the installer leaves its one count for Relay to send. Added `relay telemetry show`, which prints exactly what is waiting to be sent, and `relay telemetry on` / `off`.
- Changed first run to four stages on one stepper (Sign in, Connect agents, Pick a repo, First task) with a once-only welcome banner. Signing in to Relay is required and cannot be skipped. Connect agents finds claude and codex, installs codex after asking, runs each vendor's own login in your terminal, and checks each one's model and plan usage. Pick a repo lists repos under ~/code and runs their proof commands once on main in a clean copy, stopping on a red main unless you mark the failures as known. Your rules, a budget in % of each plan's 5-hour window, and notifications are saved to the repo's `.relay/config.toml`, followed by the one telemetry question.
- Changed the first task offer to show "Setup done in …", each starter's reason, and how long and how much of each agent's 5-hour window it is likely to take. A plan sign-in no longer gets a silent $25-a-task cap; the cap stays for an API key.
- With the meta-harness on, Relay proposes one-sentence lessons after a task is proven or merged: from your edit to its pull request, its revert, or what the checks caught. Nothing applies until you accept one with `relay lessons accept <n>` (add words to reword it) or drop it with `relay lessons drop <n>`. Accepted lessons are written to the repository's AGENTS.md, with CLAUDE.md kept in sync, in one marked section that never touches your own text, and Claude Code, Codex and Relay are told them on every task there.
- Each task's outcome, one line per agent, is kept in `.relay/outcomes.jsonl` in the repository, and stays on your machine.
- Added an honest stop with a reason, a side and a next step, behind `RELAY_META`: when nothing can be proven, the task says why, whether it is Relay's snapshot, the agents' changes, the model provider or your repository, and the one command that gets it going again (`relay snapshot --add webkit && relay retry 214`). Every agent's attempt is kept on its own local branch, `relay/<task>-<agent>`, so nothing is deleted. Tests that already fail on your main stop a task before any agent starts, and `relay snapshot --allow-failing` lets them fail, listed in every proof that relies on them; `relay snapshot --add <package>` puts a missing package (or a Playwright browser) in the clean machine (E6, D-98, D-99, D-100).
- Changed the top of the chat to one line, `relay 0.6 · claude ✓ Claude Max · codex ✓ ChatGPT Pro · ~/code/acme-app · main`, with a short welcome banner (your agents, their plans, the per-task share of a plan, and what is new) only on the first run and the first start after an update.
- Added Home inline in the chat: this repository's tasks under Needs you, Running, Waiting and Queued, most urgent first, live until you say something. ↓ on an empty prompt moves into it; each row's keys answer, show why, open, diff, merge, watch, stop or retry through the slash commands the chat already has, and the selection stays on its task when rows move.
- Changed the status line under the prompt: the repository, branch and task counts on the left, never cut, and plan usage on the right, with dollars only when the chat runs on an API key. The window title counts the repository's tasks too ("2 need you · 1 working — acme-app — relay").
- Changed `relay status --json` and the task views to carry the plan meter's latest readings, and a waiting task with no reset time of its own now resumes at its plan's reset.
- With the meta-harness on, an attempt that needs your answer asks instead of guessing, and nothing waits on you: it writes its question (or Claude Code is refused a permission, or Codex asks for an approval), the task shows "needs your answer" with the choices, the other attempts keep going, and the question closes itself if one of them is proven first. `relay answer <task> <text or number>` gives the attempt your answer and it goes on; allowing a command has Relay run exactly that command once in the attempt's copy. Attempts are also told your `never` rules from `.relay/config.toml`.
- Added `relay plans`: the plan you're on this month (sandbox minutes used and left, and your own Claude and ChatGPT usage as %), then Free, Pro, Team and Enterprise side by side with Relay's prices, and at a terminal on Free one choice, Upgrade or stay. Columns drop from the right in a narrow terminal. `--json` prints the numbers.
- Changed `relay upgrade` at a terminal: a bare `relay upgrade` lists Pro yearly, Pro monthly and Team with their prices, opens checkout in your browser, waits for the plan to change (Esc stops waiting) and prints what the new plan changed. Scripts, CI, `--no-wait` and `--json` open the page and end, as before. Nothing is bought in the terminal.
- Added `relay team`, read-only: your team's seats, the sandbox pool this month and the limits every member is held to, with a link to the Team page for the roster and changes.
- Added `relay agents list` and `relay agents add`: the claude, codex and your own declared CLIs Relay can race here, with each plan's usage as %; `add` installs a missing one after asking and runs its own login in your terminal. A bare `relay agents` still opens the sessions view.
- The installer now installs one native binary into `~/.relay/bin`, with no Node.js or npm: the release's `relay-<version>-<platform>.tar.gz` for macOS (Apple silicon, Intel) and glibc Linux (x86_64, arm64), checked against the same SHA256SUMS and signatures as before (without Node, the signature is checked with `ssh-keygen`). Each version lives in `~/.relay/versions`; `relay update` installs the next one beside it and moves the link, and `relay uninstall` removes both. npm stays as the fallback for one release: a release or machine with no native build, or `RELAY_INSTALL_METHOD=npm`, installs with npm as before (I2, D-55 and D-78 amendments).
- Added the task card in the chat: a message that reads as a task ("add rate limiting to @src/api/upload.ts, 10 req/min per user") shows how Relay will test it before anything starts: kind, difficulty, the requirements R1..Rn with the ones inferred from the code marked by file and line, assumptions, lessons, similar tasks, and the agents that would work it with their likely share of your plan's 5-hour window. `Y` starts it, `q` queues it, `e` edits the requirements in place, `r` says how the agents are chosen, `n` sends the message to the chat instead, and Esc puts it back in the prompt. Nothing starts by itself, and Relay's own checks are held to exactly the list you said yes to.
- Added the agents at work above the prompt while a task runs: a block per agent with its model, plan, sandbox, last edits and commands and a live line (one row per agent on narrow terminals), with `s` to stop, `w` to watch, `ctrl+o` for one agent's transcript and `ctrl+d` to leave while they keep running. The chat stays open for questions meanwhile.
- Changed `relay status` and the chat's task board to read each running task's own log, so agents show their plan step, tokens and changes instead of only "Working".
- Added the "While you were away" recap to the chat: after three minutes or more away, one block with what was proven, what stopped and what needs you while you were gone, plan usage since you left, and numbered choices to answer, merge or read why. Esc or any other key clears the choices.
- Added the "Relay learned" card after a merge in the chat: the task's outcome, each agent's proven count on that kind of task before and after it, the router's next pick, and each proposed lesson with keep, reword or drop keys.
- With GitHub tasks on (`RELAY_GITHUB_TASKS=1`), the issue now hears what Relay will prove (R1 to Rn, the kind of task, the agents on it and the most of a 5-hour window it may use) and, at the end, the proof (its level, each requirement's result, the checks) or the honest stop with the one reply that gets it going again. A reply saying `@relay` on the issue corrects the requirements: Relay writes them again with it and the issue hears the new list, or why it could not (it is already verifying). Usage counts now include when a task starts, is proven (and its level rises) or stops honestly, as counts only, after the notice (D-102, D-72).
- Added task cards in the chat: when a task here parks a question, waits at a plan limit, finds main red, is being verified, is proven or stops, one card for that moment goes into the chat with its facts (the question and its choices, the reset and the work kept, the failing tests on main, each check as it runs, the proof level and what was not verified, the cause and every kept branch).
- Added "What now?" menus on proven and stopped tasks, and choices on questions, plan limits and a red main: ↑↓ or a digit on an empty prompt, Enter to do it, Esc for later. Every choice runs a command the chat already has (`/answer`, `/diff`, `/why`, `/retry`, the stop's own `relay snapshot` command, the pull request's link); a merge is put in the prompt to send.
- Added overlays that close with Esc. `/` on an empty prompt opens a command palette over every built-in command, grouped and fuzzy, each with its shell command; `?` and `/keys` show every key from your own keys file; `/watch` shows a task's log as it happens, with filters by agent and a composer to steer it; `/diff` reviews a task's change here, file by file, and a comment on a line becomes a follow-up that Relay proves before the pull request updates; `/why`, `/lessons` and the new `/config` (this repository's `.relay/config.toml`, saved as you go) open the same way.
- In the chat, `w` on the agents at work opens the watch overlay, and a card's "Review the diff here" opens the diff review, instead of printing. With lessons for every agent on, `e` in `/lessons` rewords a proposed lesson before accepting it.
- Fixed what the redesign's audit found: "Yes, do that and retry" on a stopped task's card now starts the task's run in the chat instead of leaving it queued; a proven task's card and the diff review show each requirement as the verifier judged it, not "not checked"; a stop with one attempt no longer says it became a pull request; an agent's row names the model it runs on instead of "default"; the diff review leaves out the task's run report; and a question from a queue the background service works rings the open chat once.
- Fixed the first task after onboarding: it now runs on the model the chat is connected to, waits for Python with a line that says the size and the step, and, if its run ends early, says why in the chat.
- Changed Claude Pro/Max sign-in to ask before it downloads Claude's runtime (about 95 MB) or opens the browser.
- Changed the budget shown on a plan to "task 25% of 5h · 20% wk kept"; dollars only with an API key.
- Fixed first-run screens cutting lines with "..." and wrapping keys mid-phrase, the repo count, and "1 tests passed".
- Fixed the first task's receipt: the repo's own test command, no setup lockfile in the change, and "1 proven" instead of "1 need you".
- Fixed a second HOME reaching the first HOME's background service; a service that doesn't answer is now one line, not a stack trace.
- Changed "Don't share" to also stop your account's session cost reports; the ripgrep notice is one quiet line; the welcome only promises racing claude and codex when RELAY_META is on.
- Workers are told the rules in `.relay/config.toml` from your working tree, even before you commit it.

## [0.6.122] - 2026-10-24

- Added Relay's self record: the local panel's `GET /api/self?path=<repository>` returns one record of what Relay knows about a project right now (its blueprint and setup findings, the tasks being worked, what needs you, the last 30 days' spend and pull requests, suggested first tasks, and saved lessons), with every value naming where it was read and when, and every source it could not read named with why.
- Added release signature checks to `relay update` and the installer: once Relay's release keys are pinned, a release signed by both founders shows "✓ Verified: signed by Relay", and `RELAY_REQUIRE_SIGNATURE=1` refuses one that is not. No key is pinned yet, so nothing changes until then.
- Added a two-step release path: a version can go to the beta channel first and reach stable only after a set number of days there, or with a written reason. Off until turned on.
- Added Relay's highest limits, shipped inside each release above team, organization and repository ceilings; as shipped they are today's limits, including the 12 hours a queue attempt has.
- Added a signed switch-off list that tells a withdrawn version, at start, why and which version to update to. Off until switched on.
- Added the Relay window, behind `RELAY_WINDOW` (off by default): typed alone at a desktop terminal, `relay` opens a window in the browser in relayevals.com's look, and Enter in the terminal stays there instead.
- Added sign in first, off unless `RELAY_SIGN_IN_FIRST=1`: a new person signs in to Relay as the first step of first run, then connects a model, and a machine that already uses Relay gets seven days with a daily reminder; offline, with nobody at the terminal and in CI it only warns. Off, nothing changes.
- Added the Relay window's first run, behind `RELAY_WINDOW`: welcome, sign in to Relay, connect your AI, about you and your idea, kept in a small About you record of your own that the window shows and lets you change.
- Added the Relay window's setup, first plan and Home, behind `RELAY_WINDOW`: Relay sets the project up in plain words, plans the first version from your words, and Home shows what it is doing, what needs you, what is done and what is next, each line with where it came from.
- Changed what the terminal says to plain words: the planner (not the Decider), a task's branch (not its worktree), set aside (not parked), checks (not gates), first try and second try (not attempt 1 of 2), and waiting on you for a task blocked on something only a person can give; `relay --help` now says what Relay is in the website's words.
- Changed `relay queue run`, `relay queue plan` and `relay queue list` to show tiers, routing rows, the policy version and task folders only with the new `--verbose`.
- Changed the line first run leaves when it is put off to "No model yet. Connect one with /login." when there is no model yet.
- Added a first step for a brand-new project, off unless `RELAY_FRESH_SETUP=1` or the Relay window is on: a plan for a project with nothing in it starts with "Set up the project so I can test every change", which picks a simple stack, makes the first files and a passing test, and the window's Start works on it. If it fails twice, Home says so in one sentence with Try again.
- Added Claude's sign-in to the Relay window, behind `RELAY_WINDOW`: choosing Claude opens Claude's sign-in page in your browser, and the window goes on by itself once you're signed in, with nothing to type in a terminal.
- Added safe local learning behind a new switch that is off by default (`learning.proposals` in the global settings, or `RELAY_LEARNING_PROPOSALS=1`). With it on, a lesson for every session on this machine is a proposal recorded with the model that wrote it, its session, task and what it read, and an expiry of 28 days unless it was used in a task that passed its checks; it goes live at once when its session read nothing untrusted (issue text, web pages, email, MCP output, files outside the repository, pull request comments, other agents) and it passes the checks (no secret, no instruction to skip checks, lift limits or send data away, not too long, not a change to a lesson you kept), and otherwise waits as one line with Keep and Forget under "What Relay learned · personal" on the panel's Learning page. Learning's model calls spend from their own ceilings ($0.25 a session, $1 a day by default) and, in a queue task, count as the task's spend. Replay against recent verified tasks runs only under `learning.replay.capUsd`. The Python kernel's writes to the machine's store become proposals too. With the switch off, learning works exactly as before.
- Added pinning each queue task to the Relay release and lessons it started with, off unless `RELAY_PIN_TASK_RELEASE=1`: an attempt after an update to Relay is held with one plain sentence instead of finishing on a different version, every attempt is given the lessons the task started with and its model's catalogue entry as it was then, and the pull request names the release in one Release line. Off, the pin and any update are only recorded, and nothing a person sees changes.
- Added the Relay version to every new session's header.
- Added relay.arch, one versioned file that describes how Relay is put together (its prompts, skills, tools, model tiers and routing, sub-agent, memory and queue rules, checks and budgets), which Relay reads its model tiers, routing table, request-check limits and sub-agent defaults from, and which a check keeps in step with the code.
- Added the self model, off unless `RELAY_SELF_MODEL=1`: the self record says which relay.arch Relay was built with, how often each kind of task passed on this computer (or that it does not know yet), and what it cannot measure; `relay queue plan` says how often tasks like each one passed here; and `relay arch` and `relay arch diff <a> <b>` show the architecture in plain words.
- Added queue tasks in E2B, off by default (`RELAY_E2B_TASKS=1` or `"e2bTasks": true`, with `E2B_API_KEY`): each task attempt's kernel, commands, edits, subagents and gates run in its own sandbox in your E2B account with no keys or tokens, model calls stay on this machine, the work comes back to the task's branch, its checks run in a fresh sandbox, and the sandbox is killed when the attempt ends (D-89).
- Added what each attempt's E2B sandbox ran and cost, by E2B's published prices, to the run's log and the panel's timeline, and a cost estimate when a run starts (D-89).
- Fixed subagents of a queue task running as if each were the task: they now work their prompt with autonomous mode off, without the task's checks, goal or turn and time budget, and keep the task's model, pinned lessons, sandbox and learning accounting.
- Added the adapter, off unless `RELAY_ADAPTER=1`: before a queue task starts, Relay fits it to this repository and its budget from how tasks like it did here on each tier (which tier and model, a single run or a checked plan, how deep its sub-agents go, and whether the Decider looks at it when it says it is done), and the report says each choice and why. It never raises a budget or a ceiling. Off, nothing changes.
- Added model watch, off unless `RELAY_MODEL_WATCH=1`: a model the catalogue adds is not chosen by the model team until relay-bench's exam has passed it, and the run, its report and the self record say "New model: X. Relay will use it after it passes the exam." A model you set in `models.tiers` never waits. Off, nothing changes.
- Added teaching, off unless `RELAY_TEACHING=1`: the panel's Learning page gets a "Share what Relay learned" line, off until you turn it on, that says exactly what is sent and shows each lesson as it would be sent. Only lessons the learning gate let in, that no untrusted input reached and that were used in at least 3 tasks that then passed their checks qualify, and only after redaction: a lesson with a file path, a name Relay cannot rule out, code or anything like a key is never sent. A send carries each lesson's words, its kind, the model tag, its pass count and a random id for the machine, and happens only when you press Share now; Delete what was shared asks relayevals.com to delete it. Also `relay skills pack <name>`, which builds a skill pack, a folder of Agent Skills with a manifest, that Relay loads as a package and any agent that reads Agent Skills can use.
- Added several `--after` tasks to `relay queue add` and `relay queue plan` (repeated, or as `t0001,t0002`) while saved workflows are switched on (`RELAY_WORKFLOWS=1`); off, `--after` takes one task as before.
- Added the client model, off unless `RELAY_CLIENT_MODEL=1`: Relay keeps what it learns about you and each of your projects (preferences, goals, rules, budget habits and dislikes) from what you say in chat, corrections you make twice, your About you answers and what you do with its pull requests, each fact with its source; gives the surest of them to plans and sessions in a short "About the person" block; and shows them with `relay me`, `/me`, the panel's Learning page and the self record, each with Forget, and Keep for one that may have come from someone else. It stays on this computer. Off, nothing changes (D-96).
- Added saved workflows, off unless `RELAY_WORKFLOWS=1`: `.relay/workflows/<name>.yaml` says when a plan runs again (on a schedule, when issues get a label, or by hand), what each run does (a request to plan, tasks as written, or the labelled issues), its budget, the checks it adds and how its pull requests open. `relay workflow list|add|run|show|history` and `/workflow` in the chat manage them, three templates (nightly, weekly, on-label) start one, each run becomes an ordinary queue plan whose tasks and report name the workflow, and after five runs Relay may propose one change to the file, which waits on the panel's Learning page for Keep or Forget.
- Added Understand, off unless `RELAY_META_UNDERSTAND=1`: before a task's attempts start, Relay says what kind of task it is and how hard, from plain rules first (what the planner already said, the request's words, the files and names it gives) and the fast model only when the rules are not sure, and whether the repository's own checks run in a clean machine. That is found once per repository in a clean E2B machine with your `E2B_API_KEY`, repaired once by the fast model when the setup or a check fails, kept in `runnable.json` beside the queue, and made again only when a lockfile or a setup file changes. `relay queue runnable [--rebuild] [--json]` shows it and makes it again. What it spends counts against the task's budget. Off, nothing changes.
- Added the meta-harness's router that learns, off unless `RELAY_META_ROUTER=1`: it decides which attempts work a task (one Relay attempt for easy and medium tasks; two at once for hard ones, Relay and Claude Code when Claude Code is installed and signed in with a Claude account, else two Relay attempts that go about it differently), keeps a fifth of the task's budget for checking the results, records every attempt's outcome beside the repository's queue, fills in what became of its pull request, and every week relearns which attempts win which kinds of task here once 5 have finished, counting imported benchmark results (`relay router learn --import`) for a quarter of a local one. Every plan says why. `relay router` shows the table, `relay router allow codex` lets a new harness in, and the chat shows one note a week on what Relay learned (D-101).
- Added the meta-harness verifier, off unless `RELAY_META_VERIFY=1`: when several agents work one task, Relay checks each result on a clean copy before it hands one over. For a bug it first writes a test from the request alone that fails before the fix, and runs it on every result; it runs the project's checks, judges each result against the request's requirements, has each change reviewed without saying which agent made it, gives a close result one more try, and picks the proven one, or none. The pull request says which checks ran and passed, the test, which agent's result was picked and why, and what each cost and took (D-99). Off, nothing changes.
- Added several attempts at once for `relay queue`, off unless `RELAY_META=1`: each task is worked by its attempts at the same time, each in its own copy of the repository, the first whose change passes the task's checks is kept, and its pull request says which attempts there were and why that one was kept. `meta.attempts` (1 to 5) sets how many Relay attempts, each with an equal share of the task's budget. Attempts can run on your own Claude Code or Codex, with your own install and login; in E2B their model calls come back to this machine so no key enters the sandbox, and each is stopped at its budget. Off, nothing changes (D-98).
- Added GitHub tasks, off unless `RELAY_GITHUB_TASKS=1` in the environment of `relay remote`: an issue assigned to Relay, or a comment saying `@relay` on it, that relayevals.com's GitHub App hands this machine through remote sync (`github.issue`, with control on) is recorded, the repository found or cloned with the App's token for that one repository, the issue added to its queue as `relay queue add #<n>` adds one, and a run started on it; its pull request, opened by the run or with the App's token, links the issue, and the snapshot's new `github` block tells relayevals.com how it ended so the issue hears it. `cloneRepository` takes a token for this.
- Wired the meta-harness's parts into `relay queue run`, off unless `RELAY_META=1`: one variable now turns on all of it, each task sized up first, worked by the attempts the router chooses, checked on a clean copy with the proven one kept, a close one sent back once to the attempt that made it (a Relay session goes on, Claude Code or Codex gets a follow-up), the proof on the pull request, and every attempt written down for the router. A part's own variable (`RELAY_META_UNDERSTAND=0`, `RELAY_META_ROUTER=0`, `RELAY_META_VERIFY=0`) turns just that part off; with `RELAY_META` off nothing changes. Where the repository was not tried in a clean machine, the queue's own checks stand in. `relay arch` lists the parts and the rule (D-103).
- Understand (on with `RELAY_META=1`, or `RELAY_META_UNDERSTAND=1`) now finds whether a repository runs in a clean machine without your own E2B key: a signed-in machine whose plan includes Relay's sandboxes is tried there, on the plan's sandbox minutes, and your own key is still used first. A check that needs your `relay env` values, the blueprint's secrets or its services is tried once more in a clean checkout on this machine, with them, and kept when it passes; no value is ever written down. The cost is measured from the size E2B reports for each machine, or marked as an estimate. The snapshot is made again when the blueprint's setup or checks change, and one older snapshot is kept, the one before deleted from your E2B account. `relay queue runnable` says where it was tried, which checks ran only here and whether the cost is measured, and `--rebuild` asks your plan's model. Off, nothing changes.
- The meta-harness's router now tries other ways on about one task in ten (relay.arch's `router.exploreShare`), adding or swapping one attempt for a set with too few results here, and says so in the plan; never on a Claude plan task, which runs one attempt at a time, nor on one too small for another attempt. It reads what became of its pull requests from GitHub itself when the client model is off, by the same rules, so `RELAY_META=1` alone fills them in. The weekly "What Relay learned" note now shows once in the Relay window's Home and the panel's Overview too, never twice across them and the chat. relay.arch now says which router values the central improvement loop's routing lane may change (D-101).
- Added follow-ups to GitHub tasks, still off unless `RELAY_GITHUB_TASKS=1` in the environment of `relay remote`: a comment saying `@relay` on a pull request Relay opened, or a review asking for changes on it, reaches this machine as `github.pull_request`, is worked on that pull request's branch and pushed to it, so the same pull request carries it (a queue task's new `followsUp`: it starts from the branch as GitHub has it, and the publisher pushes there rather than opening another pull request, never over someone else's push). A task relayevals.com gave to another machine because this one went quiet is stopped here and its queue task cancelled (`github.stop`); one handed back later is taken afresh.
- Several attempts at once (`RELAY_META=1`, off by default) now: tell every agent the same way of working when the router chooses one (test first: a failing test that shows the problem, then the fix, with the test kept; plan first: a short plan in the agent's own notes, which stay out of the change); go on after `relay queue run` or the daemon stops, or a person pauses, with the attempts that had already finished, starting only the others; show each attempt in a table on the task's report and once on its pull request (harness, model, way of working, where, how it ended, cost with its E2B sandbox, time, which was kept), with E2B sandboxes counted in the task's spend; give your Claude Code and Codex attempts a message you send as one more round, and stop them when you lower the budget below what they spent; stop Codex on this machine on time, since it says what it spent only when its turn ends; and write down cancelled and paused attempts for the router without counting them as failures (D-98).
- Closed the gaps in the meta-harness verifier, still off unless `RELAY_META=1` (or `RELAY_META_VERIFY=1`): the test written to show a bug now goes into the pull request's change when the picked result passes it and nothing of the result's is replaced; a test every result fails, while one passes every check and requirement, is taken to be wrong and blocks nothing; the one more try works in a fresh copy of the result, so a try that does worse never replaces it; that try's cost is counted once; a refused model's re-ask and each E2B check are held against the budget before they start, so the verifier never spends past it; with your own runner, checks run over ssh one command at a time, or in a clean checkout here with the reason said, and no branch is pushed for a result; and a pull request opened later for a GitHub task carries the proof too (D-99, D-103).
- With the meta-harness on (`RELAY_META=1`), Understand now says what each task's repository is written in and how big it is: its main languages, weighed by the size of their files with vendored and generated folders left out, and small, medium or large by its files and lines (relay.arch's `router.repoSizes`). The router's starting table can match a row on them, every attempt's outcome records them, and the router learns from tasks in repositories of the same language and size first, falling back to wider groups until there are 5 results to choose by, and says in the plan which group it chose from. Imported benchmark results may carry `language` and `repoSize` (D-100, D-101). Off, nothing changes.
- Several attempts at once (`RELAY_META=1`, off by default) can now use a coding agent of your own with a command line: declare it in your settings (`meta.harnesses`) or `~/.relay/agent/meta/harnesses.json` (its command, how it takes the prompt, how its output and cost are read, how to ask whether you are signed in, its time limit), and the router starts it once you allow it (`relay router allow <name>`) or it wins in imported benchmark results. New versions of Claude Code, Codex and your own agents wait until Relay's benchmark results include that version, unless you allowed the agent (`RELAY_HARNESS_WATCH=0` turns this off), and `relay router` shows which versions are in use and which wait. Every attempt Relay writes down now says the agent's version, how many of the request's requirements it met, and whether its checks proved it, which the router learns from (D-93, D-98, D-101).
- Closed four gaps in the meta-harness, still off unless `RELAY_META=1`: every attempt and every check now starts from the repository's runnable snapshot while it is current (in E2B from the snapshot, on this machine with its setup), and says why when it cannot; the first attempt proven stops the ones still working, which the report shows as "stopped: another attempt was proven first"; when nothing is proven, the closest attempt's work is kept on the local branch `relay/<task>/best-attempt` (never pushed) and as a patch, with one sentence on the report saying what was tried and where the work is; and every E2B machine and every model call of an attempt in E2B, across all tasks on this machine, takes a place in a shared pool (20 machines and 8 calls a provider to start, `meta.machines` and `meta.providerCalls` to change them), waiting rather than failing when none is free (D-98, D-99, D-100, D-103).

## [0.6.121] - 2026-10-18

- Every released package now includes its LICENSE file.
- The README, docs and changelog now say who builds Relay: Relay, an independent company. Questions go to arnav@relayevals.com.

## [0.6.120] - 2026-10-18

- Fixed one mistaken `BLOCKED.md` parking a task and every task after it: an agent's first report now gets the task's second attempt, told that `BLOCKED.md` is for what is outside the repository, and a planned task whose earlier task was parked now builds on the task before that one and is told what is missing.
- Added a check of each finished `relay queue` task against the request, on every plan: before verification, the task's own model checks each detail the request states exactly, such as a message's wording or an output format, and sends back the ones the changes miss, at most twice per attempt.

## [0.6.119] - 2026-10-17

- Fixed a run ending on a reply cut off at the output limit: when the model ran out of room before acting, often while thinking, Relay took the reply for a finished run. It now tells the model so and lets it go on. Claude models with adaptive thinking also get their full output limit (128,000 tokens for Claude Haiku 5.5), where every request was capped at 32,000.
- Fixed a command that never finishes holding an unattended run for hours: a Python cell is now stopped after 10 minutes with no output and nothing running for it (a sub-agent counts), or after the seconds its own `timeout` names, up to an hour. Its foreground commands stop with it, and the model is told why and how to run long work in the background.
- Fixed `relay queue plan` refusing a whole request when the Decider gave one task more than 8 done-criteria: the extra criteria are now kept, joined into the eighth.

## [0.6.118] - 2026-10-16

- Fixed queue tasks planned from a long request losing its details: each task's agent now also sees the original request, and is told to follow it exactly where it states behaviour, wording, formats or examples.
- Fixed `relay queue plan` leaving out parts of a request made of numbered parts: each planned task now names the parts it covers, the Decider is asked again when a part is in no task, and the printed plan shows each task's parts.
- Fixed task and run reviews cutting a long request off at 12,000 characters: they now see a request of up to 200,000 characters whole.
- Fixed setup missing a test, lint or build command that only the README names: when setup asks your model for commands, it now shows it the README too (README.md or README, up to 12,000 characters, with secrets taken out).

## [0.6.117] - 2026-10-15

- Added Claude Haiku 5.5 (`claude-haiku-5-5`) for the Claude API: $0.10 / $0.50 per million input / output tokens, with "off" and every effort level up to max. A request whose prompt passes 100,000 tokens is priced at Haiku 5.5's higher long-context rates, as Anthropic bills it.
- Fixed the price of a Claude Sonnet 5.5 cache hit: $0.10 per million tokens, as Anthropic bills it, where Relay showed $0.20. A newer downloaded model list no longer puts the old price back.
- The bundled model list now includes GPT-6.1 Sol, so it is there on a fresh install before the model list downloads.

## [0.6.116] - 2026-10-14

- Fixed the installer leaving the retired relayevals CLI in charge of `relay`: its old installer had linked `~/.local/bin/relay` to `relayevals` and put that folder first on PATH, so after installing Relay, typing `relay` still started relayevals 0.6.70, and the installer welcomed you anyway. The installer now removes that one link (the `relayevals` command stays), says so, and asks you to open a new terminal window. When somebody else's `relay` comes first on PATH, it is left alone, and the installer names both instead of a welcome.

## [0.6.115] - 2026-10-14

- Fixed a Claude Pro/Max sign-in from `/login` that failed and looked like it did nothing: the menu stayed over the chat, where the reason was written. The reason is now said in the sign-in dialog, with Try again, Use an API key instead and Close, and, when Claude on the computer is signed in some other way (an API key, a gateway or a cloud provider), Use your Claude account first, which opens the Claude sign-in page and signs in again.

## [0.6.114] - 2026-10-14

- Added anonymous usage counts: every machine, signed in or not, sends relayevals.com a few counts (the Relay version, the OS family, each day a person sends a prompt or starts a queue run, with the spend rounded down to whole dollars and how models are paid for, first-run progress, spend milestones, the $20 sign-in moments, and which errors stopped it), named by a hash of a random install id, never joined to a Relay account and never carrying code, prompts, files or repositories. They wait in `~/.relay/agent/counts.json` and are sent in the background; `DO_NOT_TRACK=1`, `RELAY_TELEMETRY=0`, `telemetry.enabled: false` or offline mode send nothing.
- Added one count from the installer when it ends, installed or the step that failed (Ctrl+C sends it in the background and still exits at once), with one line saying so; it creates the install id Relay then reuses, and honours the same switches.
- Added a one-time notice of the counts, under the first-run welcome or as a note in the chat.
- Fixed session costs no longer reaching a signed-in account when telemetry was turned off: the two are separate channels, as the settings docs said.
- Changed `relay login --help`, the settings and plans docs and the README, which said a machine that is not signed in sends nothing, to say Relay sends only anonymous counts.

## [0.6.113] - 2026-10-13

- Added "sign in after $20 of work": Relay stays free, and asks for a free account once a machine has done $20 of model work through it. The count is kept on the machine in `~/.relay/agent/spend.json` at the list price the footer shows, the same with telemetry off, and past sessions are added up once in the background; a machine already past $20 gets seven days with one reminder a day. A chat shows `$<n> of $20 before sign-in` from $10, a heads-up once at $15, and at $20 keeps a new prompt and asks you to sign in with GitHub, sending it the moment you are back. Work in progress always finishes, and nobody is held up while relayevals.com is not answering.
- Changed `relay -p`, `--mode json`, ACP and SDK sessions to stop a new run with two lines and exit code 5 when a person is at the terminal past $20 without a sign-in, and to warn once on stderr and run when nobody is; a new `relay queue run` is refused with "Your queue is waiting where you left it", and scheduled check-ins wait for the sign-in.
- Changed the sign-in copy that called a Relay account optional: first-run's "Your Relay account" step, `relay login` and its help, `relay plan`, the sign-in screen and the panel's Get started now say it is free and asked for after $20 of work.
- Added a `reason` to sign-in code requests, so relayevals.com can count which moment brought someone in; a site that does not know the field is asked again without it.

## [0.6.112] - 2026-10-12

- Added checks on GitHub Actions for Team and Enterprise: `runner: {github_actions: relay-checks.yml}` in `.relay/blueprint.yaml` pushes each queue task's commit to its branch, starts that workflow on it, and takes the verdict from the run on exactly that commit, with its `relay-results` artifact's test results in the report; when the workflow cannot be started, the checks run on this machine and the report says what to fix.

## [0.6.111] - 2026-10-11

- Added checks on your own runners for Team and Enterprise: `runner: {ssh: <host>}` or `runner: {command: <command>}` in `.relay/blueprint.yaml` runs each queue task's checks on your own host over ssh, or through your own command (such as `modal run ci/relay_checks.py`), instead of in a Relay sandbox, with no sandbox minutes; off Team, or when the runner cannot be used, the checks run on this machine and the report says why.
- Added `limits.runners` to `relay plan --json`, read from relayevals.com's plan answer; an older answer or `plan.json` reads as no runners.

## [0.6.110] - 2026-10-03

- Added `relay mcp login <name>`, the sign-in `relay mcp add` runs, for a server already added (Linear and Notion too): it opens in your browser, waits up to 10 minutes (Ctrl-C stops waiting and keeps the server), and ends "Connected <name>. It answers with N tools."; a script is told what to run instead. Added `relay mcp logout <name>`, which removes the sign-in and keeps the server.
- Changed `relay mcp` with a command it does not know to list every subcommand with an example, and the replies that said to run `/mcp login <name>` in relay to say `relay mcp login <name>`.

## [0.6.109] - 2026-10-03

- Changed `relay mcp add --url <url>` and `/mcp add --url <url>` to need no name: it is made from the address (`mcp.deepwiki.com` → `deepwiki`) and said first ("Adding it as deepwiki."). A taken name, a missing address or a name Relay cannot use is refused with the exact command to type instead.
- Changed adding an older SSE MCP address (ending in `/sse`), from the terminal or from relayevals.com, to use the same server's current address (`…/mcp`) when it answers there, and say so: "Using https://mcp.deepwiki.com/mcp: …/sse is the older kind of MCP address, which Relay does not use." A server that offers only the older kind is not added: "<host> only offers the older SSE kind of MCP address, which Relay does not support yet."
- Fixed signing in to an MCP server whose sign-in is run by a shared service (Higgsfield's Clerk): Relay asked for every access that service lists, and was refused (`invalid_scope`). It now asks for what the MCP server itself names (its 401 challenge, then its protected-resource metadata), registers with that, and uses the service's whole list only when the server names none, as for Linear and Notion. A refused sign-in now says so in plain words in the browser and the terminal: "Higgsfield refused the sign-in: it does not allow the access Relay asked for (invalid_scope)."

## [0.6.108] - 2026-10-03

- Changed adding an MCP server from relayevals.com or `relay mcp add --url` to work out by itself whether it needs a sign-in: only a name and the server's address are needed. A server that answers is added and checked; one that offers OAuth is added and its sign-in opens in this machine's browser, from relayevals.com or right in `relay mcp add` and `/mcp add` inside relay, which wait for it and say "Connected <name>. It answers with N tools." (a script is told to run `/mcp login` instead); one that wants a token, cannot be reached or is not an MCP server is not added, and the answer says why without repeating the address's path or query. `--oauth`, `--bearer-token-env-var` and the new `--no-auth` still say it outright.
- Changed relayevals.com's answers to arrive within a few seconds of the Mac applying a change: a sync that brought commands is followed at once by one that carries their results, instead of waiting for the next regular sync (about 40 seconds). At most once every 100 seconds, so a busy machine stays at 18 of relayevals.com's 20 syncs per 5 minutes; a second batch within that time is answered at the 20-second floor. The site's sync interval is honoured down to that floor and never below it.
- Changed `/mcp add` in the terminal to end with "Connected <name>. It answers with N tools." for a server that needs no sign-in, as `relay mcp add` and relayevals.com say.

## [0.6.107] - 2026-10-03

- Added `relay remote on --share-chats`, which lists this machine's chats in the relayevals.com control room: each chat's title (from its name or first line), folder name, model, status, cost and times, never its messages, tool output, code, diffs or paths. `relay remote off --share-chats` stops it, and `relay remote status` shows it.
- Added a link to each chat in `relay panel` (`http://127.0.0.1:4417/sessions/<id>`), which relayevals.com's chat list opens; a browser the panel has not signed in is told to run `relay panel` and then lands on the chat.
- Changed the titles, reasons and labels `relay remote` sends to also blank anything that looks like a key, a token or an email address, as they already did paths.
- Fixed titles sent to relayevals.com hiding plain file names: "Update SECURITY.md" now arrives whole, while anything with a folder in it is still blanked.
- Added Connections from relayevals.com: with `relay remote on --control`, the dashboard can save an AI provider's API key, add or remove an MCP server (with a token or a sign-in that opens in this machine's browser, including Linear and Notion), and add or remove environment variables. Each secret is encrypted in your browser so that only this machine can read it; relayevals.com never has the plaintext.
- Added `relay env set|list|rm`: environment variables your product needs (DATABASE_URL, STRIPE_SECRET_KEY…), for all repositories or one (`--repo owner/name`). Every chat's kernel, shell commands and MCP servers, `!command`, and unattended queue runs get them, a running chat from its next command. Sandboxes never get them, so a repository's queue checks run on this machine once it has any (a variable for all repositories counts for every one). The value is typed at a hidden prompt or piped in, never an argument; names that change how programs start (`NODE_OPTIONS`, `LD_*`, `DYLD_*`…) are refused.
- Added real connection checks: a key saved from the dashboard is checked with the provider's model list (no tokens spent), and each http MCP server with `initialize` and `tools/list` when it changes, after its sign-in and every 15 minutes; the dashboard says "connected" only on that answer.
- Added notices in the terminal: a change made from relayevals.com shows once in every running `relay` ("relayevals.com: OpenAI key saved and working"), and the session picks it up without a restart. A change made in the terminal (`/login`, `relay login claude`, `/mcp`, `relay mcp`, `relay env`) reaches the dashboard within about 30 seconds.
- Changed `relay remote` to also send which AI providers, MCP servers and environment variables this machine has, by name and status only: never a key, a token, a value, an MCP server's path or query, or a stdio server's command.
- Changed `relay mcp remove` to also remove the token a server added from relayevals.com kept in the environment store.

## [0.6.106] - 2026-10-02

- Fixed new sessions starting on a model you did not pick: a new session now starts on the model you last chose with /model while it can run, instead of the model team's planner choice.
- Fixed sessions starting on a model that cannot answer here (no credential, too new for the Claude plan's Claude Code, or refused recently): Relay starts on the best model you can use, preferring the same provider (Claude Sonnet 5.5 on your Claude plan), and says in one line which model and why.
- Fixed a saved Anthropic model with no Anthropic credential: new and restored sessions now run the same model on your Claude plan when you are signed in to it.
- Fixed resumed and update-restarted sessions, drafts included, so each keeps its own model.
- Fixed unsent prompts being lost on a crash, a closed terminal, a quit or an update restart: what you typed, with pasted text and images, comes back when the session opens again, and text from a chat that never sent anything comes back in the next new chat in that folder.
- Fixed the first prompt of a new session being lost when Relay was killed before the reply: the session is saved as soon as the prompt is accepted.
- Added a "Continue “<title>” (←)" line to a new chat when your last session in that folder was active in the last 12 hours.
- Fixed empty sessions piling up from chats that were opened and left or from update restarts; `--continue` now skips empty sessions.
- Fixed the terminal staying on "Daemon connection lost; reconnecting…" for a minute and then giving up after a session worker was killed; it now relaunches the session and reattaches within a few seconds.
- Fixed the background session worker crashing (`write EPIPE`) when its Python kernel had already stopped; the next Python cell starts a fresh kernel, restores saved variables and shows "The Python kernel stopped; restarting it."
- Fixed updates failing with "Cannot prepare update restart while resident worker … is failed and disconnected"; a session whose worker had already died is skipped and reopens when you open it.
- Changed starting Relay while a busy background service from an older version is running: pressing Enter now restarts it with the new version and brings its sessions back, instead of exiting. An older Relay no longer offers to replace a newer one.
- Changed `relay login --help` and `relay help login` to name all three sign-ins in one place: the Relay account (`relay login`), a Claude Pro or Max plan (`relay login claude`) and model providers (`/login` inside relay). `relay login <word>` for a word it does not know lists the same three instead of a bare usage line.
- Fixed a Relay account sign-in that relayevals.com stopped accepting still showing as signed in: `/account status` now says the sign-in expired, the session shows one notice saying so, and `relay login` signs in again.
- Changed what a prompt says when Claude on this computer is signed out to one plain sentence and the fix: "Claude isn't signed in on this computer. To sign in again, choose Claude Pro/Max in /login (or run `relay login claude` in a terminal)." instead of "Provider authentication failed (authentication_failed, 401): …" with Claude Code's own "Please run /login".
- Fixed `/login` silently not saving a sign-in: `auth.json` is now written atomically, so a crash mid-write can no longer leave it unreadable; a failed save says "Relay couldn't save your sign-in: <reason>. You're signed in for this session only."; and an unreadable `auth.json` is kept as `auth.json.corrupt-<time>` and reported once instead of blocking every later sign-in.
- Fixed `/login` sign-ins being lost when saved while another Relay process was refreshing a token, and a new Relay process seeing no sign-ins at all during one.
- Fixed `/logout`, `/mcp logout` and the panel's sign-out silently leaving a sign-in on disk: when `auth.json` cannot be written they say "Relay couldn't remove the saved sign-in: <reason>.", and `relay login claude` fails with the reason instead of reporting a sign-in that was not saved.
- Added `relay export [path]`, which saves your sessions, drafts, settings, spend caps, queues, schedules and other Relay records to one owner-only .tar.gz with a manifest, leaving out every sign-in and key.
- Changed `relay shutdown` to stop only the background service this Relay connects to (its agent folder and temp folder); background services from other Relay setups on the machine keep running unless you pass `--all`, which lists them and asks first.
- Changed `relay doctor --fix` (and `relay daemon ps --reap`) the same way: it cleans up only this Relay's own background services and says how many from other setups it left alone; `--all` includes them.
- Changed `relay panel` the same way: its Runs page reads sessions only from this Relay's own background service, and Fleet restarts or stops only this Relay's; services from other Relay setups are listed there and nothing more.
- Fixed idle sessions appending the same status entry to their session file every 25 seconds, which made session files grow and old sessions look recently active.
- Fixed repeated "could not apply a roster frame: ENOENT" warnings after the background service's worker folder was removed.
- Fixed idle sessions being killed mid-shutdown, and logged as "Idle eviction sweep failed", when closing them took more than two seconds.
- Fixed the agent's common slips with Relay's Python helpers: `websearch.search(...)`, `from edit import edit`, `goal.create(prompt=...)`, `rlm_heartbeat.create(prompt=...)`, `compact.run(note=...)`, `refine.run(note=...)`, and a subagent's `.name` now work, and an unknown helper name says which call to use.
- Added a `role=` filter to `agent_observe.recent_messages`, so the agent can read only a session's user or assistant messages.
- Changed the error for a call to a tool that does not exist: calling `websearch`, `edit`, or `goal` as a tool now shows the exact `ipython` call to use instead, and any other unknown tool lists the available tools.
- Changed the error for an unsupported `rlm.run` argument to list the arguments it accepts.
- Fixed the `relay panel` Runs page taking about 5 seconds to load every 10 seconds: it finds this Relay's background service from its own records instead of looking through every background service on the machine (about 15 ms), and the Fleet page shows its last list at once while it refreshes.
- Changed "Restored stashed prompt" to "Your unsent message is back in the editor."
- Fixed first-run setup's summary naming the provider twice for a Claude plan model ("Claude Sonnet 5.5 (Claude plan) (claude-plan)"); it now says "Claude Sonnet 5.5 (Claude plan)".
- Changed what a queue's contract and first result say about spend on the Claude plan: the dollar figures are "an estimate at API list price", counted against your Claude plan's usage limits, instead of "on your provider account".
- Changed routine background-service log lines (started listening, a worker evicted or relaunched, a shutdown or signal) from warnings to info; real problems are still warnings.
- Fixed the Claude Pro/Max row in /login's provider list being cut off in a narrow terminal: when the whole label does not fit (60 columns) it reads "Claude Pro/Max — sign in".
- Fixed a Claude plan conversation sometimes being refused with "open in another Relay process" right after Relay restarted it in the same process (a new system prompt at the date change, or new tools): the restart now waits for the old lock to be released.

## [0.6.105] - 2026-10-02

- Fixed the 0.6.104 package carrying about 200 leftover files from older builds, including an old copy of the Claude provider example; 0.6.105 is built from a clean copy and checked before it is published.

## [0.6.104] - 2026-10-02

- Changed Claude Pro/Max sign-in to one step: choose "Claude Pro/Max — sign in with your Claude account" (first in first-run setup, in /login, or `relay login claude`) and Relay gets Claude ready the first time (one line, about 95 MB), uses the Claude account this computer is already signed in with or opens the browser sign-in, and says "Signed in with your Claude Max plan. Using Claude Sonnet 5.5." There is no download question and no question about using your existing Claude sign-in. A missing or unusable model becomes Claude Sonnet 5.5, and saved Anthropic model choices that have no API key move to your Claude plan.
- Fixed Claude Pro/Max sign-in saying Claude Code is not signed in when it is: Relay now reads Claude's real sign-in answer, and the check after signing in uses the same Claude, settings and folder as chat, so it never fails while chat would work.
- Changed runs without a screen (`relay -p`, the daemon, queues) to get Claude ready on their own when a Claude Pro/Max model needs it, with one line on stderr. `RELAY_CLAUDE_PLAN=0` and the remote switch still stop any download.
- Changed skill warnings to say what to add (a `description:` line in the frontmatter) and to show once per file version instead of at every start.
- Fixed stopping the background daemon with a signal leaving its workers running, which then started a new daemon.
- Fixed a second daemon started at the same moment staying up with no workers after the daemon was stopped.
- Fixed the daemon-shutdown message appearing twice in an attached window.

## [0.6.103] - 2026-10-01

- Removed Relay's old Claude Pro/Max sign-in, which presented Relay to Anthropic as Claude Code. It is replaced by the Claude plan route below, which signs in through Anthropic's official Claude Code; an Anthropic API key (`/login`), Amazon Bedrock or OpenRouter also work. On the first start, Relay deletes a stored Claude sign-in from `auth.json` (an Anthropic API key there is kept), lifts the holds the old sign-in left on Fable 5.1, Opus 5.5 and Sonnet 5.5, and the first interactive start asks once: "Relay's old Claude sign-in was replaced. Continue with your Claude plan through Claude Code?" (or, when Claude Code is already signed in with claude.ai, "Claude Code is signed in as your Max plan — use it?"). Yes signs in through Claude Code right there (Relay still asks before downloading the SDK runtime) and moves your saved `anthropic/<id>` default model, tier pins and the session's model to the Claude plan without a second question, in one line. No shows: "Relay's old Claude Pro/Max sign-in has been replaced. Sign in again with your Claude plan through Claude Code: /login, then Claude plan (or `relay login claude`). An Anthropic API key, Bedrock or OpenRouter also work." `relay update` and the installer print one line on a machine that still has the old sign-in stored.
- Changed a Claude subscription token pasted or set as an Anthropic API key to be refused with a one-line fix that points to `relay login claude` first, instead of failing with a 401.
- Changed `relay -p`, the daemon and queue runs that would have used the removed sign-in (or `ANTHROPIC_OAUTH_TOKEN`, no longer read) to stop at once with "Run `relay login claude` once to keep using your Claude plan." instead of "No API key found". Once the machine is signed in to the Claude plan (`relay login claude` or `/login`), they keep working: saved `anthropic/<id>` choices move to `claude-plan/<id>`, said in one line.
- Changed the `custom-provider-anthropic` example extension to use an API key only.
- Fixed `relay -p`, `--mode json` and `--mode rpc` running the prompt on another configured provider's model when the model named with `--model` could not be used: they now stop before any request, exit 1 and print one line naming the model and why (not found, no credentials, or refused by the Claude sign-in). Daemon-created sessions and `relay queue` tasks pinned to a model refuse the same way.
- Fixed `relay -p`, `--mode json` and `--mode rpc` silently continuing without an extension that failed to load when the session ran in the background daemon: they now print the same "Failed to load extension …" line as a run without the daemon and exit 1 before any request. Startup warnings, such as a custom model id, are printed too, and the run goes on.
- Added the Claude plan route: sign in with your Claude Pro/Max plan through Anthropic's official Claude Code (`/login`, then Claude plan, or `relay login claude`); Fable 5.1, Opus 5.5 and Sonnet 5.5 work on it. It runs on Anthropic's official Claude Agent SDK with your own Claude Code login, counts against your plan's limits, and Relay never holds your Claude credentials or presents itself as Claude Code. First run offers it as "Use your Claude Pro/Max plan — signs in through Claude Code". Relay asks before downloading the SDK runtime. Unattended use (autonomous mode, `/unattended`, `relay queue`) needs `claude.allowUnattended`, queue tasks on the plan run one at a time, a plan limit requeues the task without spending an attempt, and dollar figures are shown as an estimate at API list price. It is on by default; `RELAY_CLAUDE_PLAN=0` turns it off. See docs/providers.md, "Claude plan".
- Changed models that cannot run on the credential in use to stay listed, greyed out with the reason, in `/model`, `relay panel` and `relay model list`, instead of disappearing. Choosing one says why and keeps the current model; the model team and the queue never pick them.
- Changed tool-result images on the Claude plan to be deleted with their session: deleting a Relay session also deletes Claude Code's transcript and saved images for it, unless a fork of the session still uses them.

## [0.6.102] - 2026-10-01

- Fixed paid plans not reaching sessions: interactive, `relay -p` and daemon sessions now ask for the plan in the background when their copy is missing or stale, without delaying a turn, and apply the answer from the next turn (a new session moves to the planning model before its first turn).
- Fixed a plan bought with `relay upgrade` taking up to an hour to apply: for two hours after `relay upgrade` the machine asks again whenever its answer is more than a minute old, and an answer is also asked again once a trial or paid period it names has ended.
- Fixed `relay update` installing a package by name from the public npm registry when relayevals.com could not be reached; it now stops with an error and the installer command instead.
- Fixed `relay update` failing with `EALLOWREMOTE` on npm 12: it now downloads the release tarball, checks its SHA-256 against the release's SHA256SUMS and manifest, and installs the verified local file.
- Changed the model team: Claude Sonnet 5.5 is now the first worker model and Claude Opus 5.5 the planner after Fable; GPT-6 Astra replaces GPT-5.6 Astra, which no catalogue lists.
- Changed `/effort off` and `--thinking off` on models that always think (Fable, Opus 5.5, Sonnet 5.5) to say "Thinking can't be turned off on this model; using low." and use low, instead of rejecting the level.
- Fixed a repository's own code running as soon as `relay` started in it: extensions in `.relay/agent`, project packages and the project's `npmCommand`, `shellPath` and `shellCommandPrefix` now run only in a trusted folder. An interactive start lists the code and asks (this time, always for this folder, or no), and asks again when that code changes; `relay -p`, the daemon and `relay queue` leave it out with one line saying how to trust the folder.
- Added `relay trust [dir]` to trust a folder's own code for non-interactive runs, and `relay trust --revoke` to forget it. Queue task worktrees follow their repository's trust while their code is unchanged.
- Changed the Claude Pro/Max sign-in to take no new sign-ins: `/login`, first run and `relay panel` no longer offer it, and a sign-in already stored keeps working for current models. Use an Anthropic API key, Bedrock or OpenRouter instead; a Claude plan sign-in returns in a later release.
- Changed Fable 5.1, Opus 5.5 and Sonnet 5.5 to show as unavailable on a Claude Pro/Max sign-in, with the reason, instead of failing at Anthropic: `/model` leaves them out, `--model`, `models.tiers` and the default model say why, and the model team takes the next model. With an Anthropic API key they are available as before.
- Added a one-time notice for machines that still have the Claude Pro/Max sign-in, saying it is being retired and which models need an API key.
- Fixed the Python kernel setup so it never installs Relay's Python runtime (`relay-runtime`) from a package index. That name is not Relay's on PyPI, so the old fallback, taken when the copy bundled with Relay was missing, could have installed someone else's package. A missing or broken bundled runtime now stops with a message to reinstall Relay (`curl -fsSL https://relayevals.com/install.sh | bash`), and Python skills that depend on `relay-runtime` get the bundled copy.
- Changed the kernel's third-party Python packages (the runtime's dependencies, `dill` and the default packages such as pandas, numpy and requests) to install at pinned versions with hash checks from a lock shipped with Relay. The kernel environment is rebuilt once on first use after updating.
- Fixed the installer failing with npm's EACCES error when npm's global folder belongs to root (Node from nodejs.org on macOS, distro Node on Linux): it now installs Relay into `~/.relay/npm-global` without sudo and without changing npm's settings, offers to add that folder to your PATH, and `relay update` keeps updating that copy.
- Fixed the installer exiting with no message when Relay's folder is not on your PATH: it now prints the exact `export PATH=...` line, or offers to add it. It no longer runs `npm bin -g`, which npm 9 removed.

## [0.6.101] - 2026-09-25

- New models reach Relay without a release. Relay now asks relayevals.com for the current model catalogue (a copy of a curated public catalogue, updated hourly) in the background when a terminal starts, when a daemon worker starts and when `/model` opens, at most once an hour, and keeps the last good copy in `~/.relay/agent/catalog/models.json`. The request is a plain GET that sends nothing identifying. A download can add models and correct names, prices, context windows and thinking levels; it never removes a model the release ships, and it can never change where credentials are sent, because a downloaded model is used only on a provider endpoint the release already has, with the release's own headers. `models.json` still wins over both. `--offline` or `RELAY_OFFLINE=1` turns it off, and `RELAY_MODEL_CATALOG_URL` reads the file from another https address.
- The price sheet's date (`relay panel`'s "prices as of", and the `pricing.asOf` that `relay remote` sends) is the downloaded catalogue's date while its prices are in use, and the release's otherwise. A copy older than the release's own catalogue is not applied.
- The bundled model list now includes Claude Opus 5.5 (Anthropic, Bedrock, OpenRouter and the Vercel AI Gateway) and GPT-6 Sol and Luna (OpenAI and OpenRouter), GPT-6 Astra, Sol and Luna on ChatGPT (Codex), and the other models the catalogue added since 10 Sep 2026. GitHub Copilot's GPT-6 Astra now uses the Responses API, as Copilot's other GPT-5-and-later models do.
- ChatGPT sign-ins now list GPT-6 Astra, Sol and Luna: the Codex model discovery reports client version 0.153.4, which the Codex catalog requires for them.

## [0.6.100] - 2026-09-25

- Added `relay login`, which signs this machine in to your Relay account from the shell, with a short welcome before it and the next steps after it. It used to reach the agent as a prompt.
- The Relay sign-in now opens relayevals.com with the code already filled in when the site sends that page; the short page and the code are still printed, for another device.
- Added an optional Relay account step to first-run setup, after the spend cap and only on a machine not signed in to Relay. Skip, Esc and a stopped sign-in go on to the last step; a sign-in that fails says why and offers Try again beside Skip for now.
- Changed the installer's last screen to a welcome with the next steps, and `relay login` as the optional one.
- Fixed the first-run Ready screen naming a `/relay` command that does not exist; it names `/account`.

## [0.6.99] - 2026-09-20

- With `relay remote on`, each run now sends its turns, how many of its attempts each budget (turns, time or spend) stopped, and its tokens by bucket, as `relay panel`'s Runs table shows them. The snapshot also carries the last 30 days as the panel's Usage page counts them (spend, tokens by bucket, the budgets that bound) and the price sheet: the model catalogue's date and the per-million-token rates of the catalogue models that spend went to. relayevals.com shows them on its Runs page and a new Usage page, as sent. A model you defined in `models.json` is counted on the price sheet, never named.
- When relayevals.com refuses a snapshot for a field it does not know yet, the machine sends it again at once without the newer fields and keeps syncing everything else, then offers them again an hour later. A relay newer than the site used to be refused on every sync until the site caught up.
- `relay remote` sends a `sandbox` block for relayevals.com's new Sandboxes page: per repository, the sandbox template key a check of the base branch would use now (worked out from this machine's git, never by asking a sandbox) or why there is none, and over the last 30 days how many checks ran in a Relay sandbox, how many ran on this machine instead, and how many of those because the minutes ran out. Keys and counts only; a fallback's reason stays in the run report.
- Added `relay schedule add --label <text>` and `relay schedule edit <job-id> --label <text>`: a one-line name of at most 200 characters for a scheduled prompt, shown in `relay schedule list`. An empty label clears it.
- Added a fire history to each scheduled job: its last 50 fires, each with when it fired, whether it ran, was skipped, failed or was interrupted, how long it took and the session it prompted.
- Added the Schedules page to `relay panel` (`g h`): scheduled prompts and heartbeats with their prompts and fires, and the repositories that ran unattended in the last 30 days, with when a live run stops.
- `relay remote` now sends each machine's schedules to relayevals.com as numbers and the label you typed: never a prompt, its schedule as written, its session or its folder. They are a snapshot extension: a site that does not take them yet is sent the rest of the snapshot, and they are offered again an hour later, so sync never stops over them.
- An unattended queue run now marks its `run.started` record `unattended`, which is how the Schedules pages tell it from a run somebody watched.
- Added the router to the panel's Models page and `GET /api/router` (PRO-04): each tier's model, whether you set it or Relay chose it, and its list best first; and spend split between the Decider and the workers, from the same records as the run reports so the roles add up to the spend to the cent, with what the same tokens would cost at Fable 5.1's list prices as a dated comparison, never a saving.
- The Decider's routing, consults, reviews and plans now record their tokens by bucket beside their spend, as attempts do.
- Remote sync sends the router's tiers (catalogue model ids only) and spend by role to relayevals.com, as a snapshot extension: a site that has not deployed it yet gets the rest of the snapshot, and the router an hour later.
- relayevals.com now answers a read-only JSON API in the same shapes `relay panel` serves on this machine (PRO-07): `GET /api/machines`, `/api/queue`, `/api/runs`, `/api/usage`, `/api/schedules`, `/api/router` and `/api/sandboxes`, so a tool written against the local panel reads your control room with the same field names. Two ways in — signed in to the site, or this machine's Relay token as a bearer token — and a token sees what its own account sees. What a snapshot never carries is listed in each answer under `absent`, with the reason, rather than filled in with a zero or an empty list.
- `relay upgrade`, and the `relay plan` that finds your trial has begun, now ask once whether to turn on `relay remote` sync (PRO-08). Either answer is remembered and you are not asked again; refusing leaves everything off and says how to turn it on later; a machine that already syncs is not asked; and in CI, behind a pipe or anywhere nobody can answer, nothing is printed and nothing is remembered.
- relayevals.com/control keeps every page on every plan. Sandboxes, the Router, Schedules and the Queue now say in one card what your plan does with the feature and what Pro adds, and show everything your machines reported underneath.
- relayevals.com/control/schedules can now add, name and cancel a machine's scheduled prompts, with control on (`relay remote on --control`). Each goes through the same daemon call as `relay schedule add`, `edit` and `cancel` on the machine. A scheduled prompt is stored when the command arrives and sent to its agent when the schedule fires, never on arrival.
- relayevals.com/control/models can now set a machine's decider, strong and fast tiers, through the same function as the panel's Models page: a model this machine cannot use is refused in its own words, an empty tier goes back to the default model, and a task already routed keeps the model it was routed to.
- A command naming a schedule no daemon here has is refused and says so — usually one cancelled on the machine since relayevals.com last saw it — rather than being quietly dropped.
- `relay remote` now syncs when something happens, as well as every 30 seconds: when a session ends, when `/refine` writes, and when a schedule is added, named or cancelled. relayevals.com shows what just happened instead of what happened up to half a minute ago.
- A burst of those events is still one sync, and no two syncs are closer than 20 seconds, so a busy machine stays well inside what relayevals.com takes from it. While the site is unreachable the agent keeps its 30-second-to-5-minute backoff: events never shorten it.
- Measured the continual-learning claim instead of asserting it (TEAM-15). With `relay policy --learning-ablation on`, each `relay queue` task runs in one of three arms: `on` reads and writes what refine has learned, `frozen` reads it and writes nothing back, `off` does neither. A frozen or off task leaves `harness_state.json` and `refinements.jsonl` exactly as it found them.
- The panel's Learning page shows each arm's resolved rate with a 95% Wilson interval — the same function the Experiments page uses — beside its turns and spend per task, and the Overview's Continual learning tile shows how many points more the learning-on arm resolves than the learning-off one.
- Both say "not enough data yet", and how many more finished tasks each arm needs, until every arm has 20: a rate off five tasks has an interval covering most of the range, and showing it would be a number pretending to be a measurement.
- New doc, `docs/learning-ablation.md`: the arms, how a task lands in one, what turning the ablation on costs, and what the number cannot tell you.
- A team can now set the ceilings and the autonomy level its members' machines run under, once, on relayevals.com. Each machine pulls the policy when it starts work and at most once an hour after, and applies it above its own `~/.relay/agent/policies.json`.
- The team's policy can only ever LOWER a ceiling or narrow autonomy. A team asking for more than a machine's own file allows changes nothing: the local file stays the floor. A refusal says which layer set the ceiling, and a team ceiling names the person who can change it instead of a command that cannot.
- Nothing reaches a machine whose person has not agreed to the policy — the team's Policy page on relayevals.com asks, and says who has not. A machine that is offline keeps the last copy it pulled, with no expiry, because forgetting a ceiling would raise it.
- `relay remote` learns the policy's version from the sync reply, so a change an admin publishes reaches a syncing machine within one sync instead of within the hour. Only the version travels that way; the document is pulled.
- A run's `run.started` event records the version of the team policy that bound it, beside the ceilings it produced.
- A machine whose team lowered its autonomy level keeps syncing to a relayevals.com that has not deployed this yet. The snapshot says which layer set the level, and a site that cannot read the new "team" value is sent "org" instead — the level itself is unchanged, so the site is told the truth about what the machine will do, and the real value returns within the hour of the site catching up.

## [0.6.98] - 2026-09-19

- The Free plan's one-repository limit now holds in `relay panel` and for commands sent from relayevals.com, as it already did in `relay queue`: adding a task is refused while another repository's queue has work in it, and starting a run while another repository is being worked.
- Adding `#123` as a task in `relay panel` now imports that issue — its title, body and link — as `relay queue add '#123'` does, instead of adding a task whose text is "#123".
- A command from relayevals.com that adds `#123` as a task is refused with a sentence saying to add it in `relay panel` or with `relay queue add '#123'` on that machine, instead of adding a task whose text is "#123".
- Blueprint detection, which runs on a queue's first `relay queue run` without `.relay/blueprint.yaml` and when you add a repository in `relay panel`, reads more of a repository. It finds runtimes in `.tool-versions`, `requires-python`, `rust-toolchain.toml`, `.ruby-version`, the Gemfile and `global.json`, and package managers in Bundler, pdm, pipenv and the requirements files for development and tests. It also reads pytest, mypy and pyright configuration, pdm and hatch scripts for the checks those leave out, and services from every compose file at the root except a deployment's. A justfile's or Taskfile's targets fill only the gaps the manifests leave. The blueprint's fields are unchanged.
- A Python project with `pdm.lock` or `Pipfile.lock` now installs with pdm or pipenv even when it also has `requirements.txt`, as projects with `uv.lock` or `poetry.lock` already did.
- A CI step that runs the browser suite is no longer proposed as a second test command.
- Before it tries any command, detection logs one line saying what it found, such as `detected: Node 22 (.nvmrc), pnpm (pnpm-lock.yaml), vitest; CI: ci.yml`.
- `/login` shows an API key as `*` while you type or paste it, and a model provider's key prompt notes that the key bills your platform account, not a subscription.
- `relay plan` and the plan a session reads now keep everything the server said for the hour the answer is cached. A cached answer used to lose its trial and renewal dates and its sandbox minutes, so `relay plan` could read "free trial until" with no date and show 0 minutes, and limits the server set came back as the plan's defaults. A cache written by 0.6.97 corrects itself at the next hourly check.
- `relay queue run` and the panel now load a `.relay/blueprint.yaml` that has fields this version does not know, such as one written by a teammate's newer relay. The fields are ignored and left in the file, and one warning names them in the queue log, in the panel's add-repository log and on the Repos page. A field that looks like a misspelling of a known one, such as `tests:` for `test:`, is still refused and named, so a typo can never quietly switch a gate off. A known field with the wrong value is still refused with the same message (D-64).
- Signing out of Relay now revokes the machine's token on relayevals.com as well. `/account logout`, the panel's Sign out and the new `relay logout` ask the server first, wait a few seconds at most, and sign the machine out whatever it answers; if the token could not be revoked they say so, and signing in again on the machine replaces it.
- Added `relay logout`, which signs this machine out of Relay from the shell. Model providers stay signed in; `/logout` inside the agent removes those.
- Signing in to Relay now sends this machine's hostname, cut to 64 printable characters, so relayevals.com can list it by name. Only your own account sees it, on relayevals.com/control. An older server that does not know the field is asked again without it, so signing in never fails over the name.
- A signed-in machine that has fallen back to Free because it could not reach Relay for three days no longer reads as if the account were Free. Queue refusals, and the notes about models and sandbox checks, say Relay could not be reached and that `relay plan --refresh` asks again, instead of offering `relay upgrade`.
- `relay plan` prints the seats a team pays for when the plan comes from a team, and `relay plan --json` includes `seats`.
- An account file that does not record which server it was signed in to is signed out without asking any server, rather than sending its token to whatever `RELAY_SERVER` names today.
- Blueprint detection, on a queue's first `relay queue run` without `.relay/blueprint.yaml` and when you add a repository in `relay panel`, reads GitHub Actions more closely. It reads only the jobs that test, lint, check, type-check or build, splits a multi-line `run:` into its commands, runs each in the folder its `working-directory` or `cd` gives it, and reads a matrix job once rather than once per value. A CI command confirms a command your manifests already name, or fills one they leave empty; it never replaces theirs.
- Detection no longer proposes a CI command that would reach beyond the checkout it is tried in, such as one that uses `sudo`, `curl` or `wget`, publishes, deploys or pushes, or writes outside the repository.
- Signing in or saving a key with `/login`, in first-run setup, or on the Get started page of `relay panel` now tests the connection with one short request before the dialog closes, and shows how long the model took, such as "Testing… ok (claude-haiku-4-5 responded in 1.2 s)". It asks the provider's light model (Claude Haiku 4.5, GPT-5.6 Luna) or its default model, for at most 16 tokens. First-run setup repeats the result on its last screen.
- When that test fails, the dialog stays open and quotes the provider's error with any key or token replaced by `[redacted]`. You can try again, paste a different key or use an API key instead, choose another provider, or keep it and continue. The credential is never removed; the status line says it is still saved. A provider that does not answer within 20 seconds is reported as "no answer". Esc in the terminal, or **Skip the test** in the panel, skips the test.
- Each provider's latest test is kept in `~/.relay/agent/provider-checks.json`, beside `model-health.json`: the model, the outcome, the time taken and the scrubbed error, never a key or token. Print mode, the daemon and queue runs never run this test.
- On Free, a run started from `relay panel` now works while the panel is open, as a run in a terminal does. Every control that starts a run says so first and needs a second click (if the plan changed to Free after the page loaded, nothing starts and the page asks again); the queue and run pages mark the run as attached to the panel. Closing the panel — Ctrl+C, closing its terminal, or even a `kill -9` — stops the run, and its running task goes back to the queue, as after `relay queue stop`. On Pro, Team and Enterprise nothing changes: the run keeps going after the panel closes.
- On Free, starting a run from relayevals.com is refused and nothing starts, since a run nobody is at the machine for is an unattended run. The refusal says what works instead, and a machine that is on Free only because it could not reach Relay is told so rather than offered an upgrade.
- Setting a repository up, on a queue's first `relay queue run` without `.relay/blueprint.yaml` and when you add a repository in `relay panel`, now shows its work. It first says which repository, from which branch, and whether the working tree is clean. Then it prints one timed line per command as it completes, such as `✓ test         npm test   42 passed, 0 failed   18.3 s`, with the test counts from JUnit output. Last, it names the file it saved and what the file holds. The queue log, the terminal and the panel print the same lines.
- The ten-minute guard: when setup would take more than ten minutes, build is put off and marked "not yet verified". A command put off is not a gate. The next `relay queue run` tries it before any task, and adds it to the blueprint only if it passes.
- A blueprint command that is new or changed since setup, edited by hand, in the panel or by a teammate, is now tried once on the base branch before any task, and is a gate only once it passes. What passed on this machine is kept in `setup.json` beside the queue. A blueprint set up before this version is taken as it is.
- In `relay panel`, the add-repository screen follows setup live, and a command that did not pass can be edited in its own line and tried again on its own; the blueprint takes it only if it passes. A repository's page shows what setup verified on this machine and can try what is still waiting.
- Verify now shows each command as the same timed line, with JUnit test counts. It and the Budgets & Policies page now name any blueprint fields this version passed over, or why the blueprint was refused, instead of dropping the warning.
- First-run setup opens with Relay's version and "Relay never bills for models; this uses your own account." It now says "Sign in" for model providers, in the terminal and on the Get started page of `relay panel`.
- First-run setup's provider list has a visible **API key — bills your platform account** row after the subscription sign-ins. It is never the row selected when the list opens. In the terminal it leads to the masked key prompt. In the panel it opens a masked field for an Anthropic, OpenAI or Google Gemini key, which is saved like a `/login` key, tested, and never written to the audit log.
- A **Skip** row puts first-run setup off: "I will sign in later with /login".
- Before a Claude subscription sign-in, the terminal now shows the same notice the panel does: a third-party harness draws from extra usage, billed per token. Enter continues to the browser and Esc cancels.
- A sign-in that fails now stays on its dialog with the provider's error, and offers an API key there, beside trying again or choosing another provider. The panel offers **Use an API key instead** in the same place.
- First-run setup asks one spend-cap question: "Spend cap: $25 per task, $100 per day on your provider account." Enter accepts it. Two amounts change it, and `none` sets no cap. The answer is saved as the per-task and daily ceilings in `~/.relay/agent/policies.json`, where `relay policy` keeps them.
- First-run setup resumes where it was left. Closing the terminal or pressing Ctrl+C part-way brings it back at the same step the next time `relay` starts. Finishing it, **Skip** and Esc ("not now") put it away for good.
- New `relay queue suggest`: three things Relay could do first on a repository, each with a one-line why and the files it touches, or a task of your own. Suggestions come from what setup found (failing tests by name, lint errors and the files they are in), open GitHub issues labelled `good first issue`, `help wanted` or `bug` that have no open linked pull request, a coverage report the repository already has (LCOV or Cobertura; Relay never runs coverage), and TODO and FIXME notes in tracked source files. Tests that already fail come first. Anything touching a path the blueprint's scope denies, and anything already in the queue, is left out. At a terminal it asks which to add; `--pick <n>` adds one without asking. The choice is only queued: nothing runs until `relay queue run`.
- Issues are read with your own GitHub token (`GH_TOKEN`, `GITHUB_TOKEN` or `gh auth login`), as `relay queue add '#123'` reads them, and a chosen issue becomes the same task that command makes. Without a token or a GitHub origin, the suggestions come from the repository alone and a line says why issues are missing.
- A queue's first `relay queue run` now ends setup with the same three suggestions when the queue has never had a task. At a terminal it asks which to add, then stops without running it; `relay queue run` again runs it. A run nobody is at prints them to its log with how to choose.
- In `relay panel`, Get started's "Add the first task" step and each repository's page show the three suggestions, with what each task will say, and "Add to the queue". Adding one starts nothing.
- Setting a repository up now asks your own model for what its files leave out. When they name no `initialize`, `test`, `lint` or `build` command, setup asks the fast-tier model (the default model on Free) once for one command for each of those fields, with a one-line reason; it never asks about a field the files filled. When a command fails, it shows the last 20 lines of its output and asks for one command in its place, once. Either kind is tried once like any other command and kept only if it passes, and its line says so: `✓ test         npm run test:unit   (proposed)   12 passed, 0 failed   4.1 s`, or `(proposed fix)`. The terminal, the queue log and the panel's setup screen print the same line, the panel with the model's reason under it, and the blueprint's header says which commands the model proposed and why.
- A proposal is held to what a CI command is held to: one line, no `sudo`, `curl` or `wget`, nothing that sets the machine up, publishes, deploys, pushes or uploads, nothing written outside the checkout, nothing written so it cannot fail, no code written into the command (`node -e`, `python -c`, `sh -c`), no package fetched to run or added that the project's files do not list (`npx --yes`, `pnpm dlx`, `npm install left-pad`), and commands joined only with `&&`, so its exit code is its check's. Every file it names must be in the checkout. A fix may not check less than the command it replaces, a fix is never fixed in turn, and no fix is asked when a test command's JUnit output shows failing tests. Whatever is dropped is named in the log with why.
- What the model is shown stays between this machine and your provider: the tracked files' names, the manifests and CI workflows detection read, and your AGENTS.md or CLAUDE.md, never a `.env` file or a key, with each line that names one of the blueprint's secrets cut after the name.
- New setting `setupProposals` (default `true`). The pass is skipped, with one line saying why, when it is `false`, when no model is signed in, or in offline mode, and it stops for the rest of setup the first time a request fails. It never runs inside a task.
- New `relay blueprint` commands. `relay blueprint` shows where `.relay/blueprint.yaml` is, whether it is committed, what it holds and what has passed on this machine. `relay blueprint verify` runs every command in a clean checkout of the base branch, as the panel's Verify now does, prints the same timed lines and keeps the result in `setup.json`. `relay blueprint edit` opens the file in `$VISUAL` or `$EDITOR` and then says whether it loads, what it passed over, and what is not a gate here until it passes. `relay blueprint commit` shows the change and commits the blueprint alone on the current branch, with `--yes` for scripts; it never pushes, and refuses on a detached HEAD, an ignored file, a file with no changes or a file that does not load.
- At the end of a setup that wrote the blueprint, relay offers once to commit it: a `[y/N]` question in the terminal, which waits a minute and then carries on, and **Commit it** or **Don't commit** on the panel's setup screen. Either answer is remembered, so it is not asked again.
- The blueprint gains `version`, `package_manager` and `browser_tests`. Setup writes `version: 1` and the package manager it found, and records Playwright and Cypress suites under `browser_tests`, where they are shown but never run as gates unless you also list them under `test`. A file from a newer relay still loads, with one warning that names its version.
- Verify now's result now outlives the panel: it is kept in `setup.json`, and the repository's page shows the newer of the panel's own and `relay blueprint verify`'s. The page also shows the blueprint's package manager, browser tests and version.
- A test or lint command that failed during setup is now one first-task suggestion, "Fix the 3 failing tests in 2 files", with the command and every failing test and its file (or the lint errors) in its brief, and it comes before issues. When every failure is in one file, the file names it. A title never names the command, since titles are what sync sends and blueprint commands stay on the machine; "Make `npm test` pass" is now "Make the test command pass". The task added from it, in `relay queue suggest` or the panel, is linked to the command.
- Such a task is verified only once its command passes on the task's branch, and the run log, the panel's run page and the task's report then say "`npm test` passes on relay/<task>; it becomes a gate once that branch is merged". The command is still not a gate for other tasks: they start from the base, where it still fails.
- Before any task, `relay queue run` now tries a command that passed on a fix task's branch on the base branch, whenever the base has moved since it last failed there. The first time it passes there, which it will once the branch is merged, it is written into `.relay/blueprint.yaml` and is a gate from that run on.
- The report's Needs you now names the task queued to fix a command that is not a gate, or the branch it passes on, including for a command setup left out of the blueprint.
- Before a queue's first task runs, `relay queue run` shows its contract at a terminal: the task, what makes it done (the test, lint and build commands verified on this machine, never one that failed during setup, and the files it may change), its budgets (80 turns, which bind first; 12 hours per attempt; the per-task and daily spend caps from first run's spend-cap question or `relay policy`), the branch it works on, and what comes back: a pull request when origin is on GitHub and your token can push there, otherwise a branch only, and why. Enter runs it, `e` adds to its brief or changes its budgets, and `q` leaves it in the queue with nothing started.
- A new queue's first run no longer stops after the three suggestions: the task you choose or write goes straight to its contract, then runs.
- On Free the contract says the run works while this terminal is open, and that closing it stops the run and puts the task back in the queue. It never says the terminal can be closed. On a paid plan it says the run works in this terminal and that `relay queue run --unattended` keeps one going after the terminal closes.
- When that first task's run ends, one summary says how it went, where the work is (the pull request, or the branch and why), its report, what it spent and which budget bound, then how to queue more and, on Free, how to keep the queue running while your laptop is closed. A machine that could not reach Relay to ask its plan is told that instead.
- A task chosen to fix a command that failed during setup is now verified only when that command passes on its branch, as well as the other checks. A repository whose only test command failed can now run that task: with no check verified on this machine, `relay queue run` works only such tasks and says the others wait.
- In `relay panel`, a first task added from the suggestions shows its contract under them, and Get started's run step shows the contract of a queue's first task, each with Run, Edit (the brief and the budgets) and Not now.
- `relay panel` reads each run log only from where it last stopped, so a machine with thousands of runs lists them about four times faster (5,000 runs: about 100 ms, from 460 ms), and it reads every log once when it starts so the first page opened does not wait. A line still being written waits for its end; a log that was truncated or replaced is read again from the start.
- A run's page and a queue's page now follow their own live stream: new timeline records, turns, spend and commands arrive within two seconds of the run writing them, without the page asking the server again. The timeline keeps growing while you search it, and a queue page waits while you type in one of its fields.
- A run's timeline shows its latest 200 lines, with **Show 200 earlier lines** for more, so a day-long run of 15,000 events opens in a fraction of a second instead of several, and stays responsive while it is live. Search and the task filter still look through the whole run. Each page still holds a single connection to the panel, and every stream needs the panel's sign-in like any other request.
- `relay dashboard` is now another name for `relay panel`, with the same `--port` and `--no-open` options.
- Running `relay panel` or `relay dashboard` while a panel is already running on the machine opens that panel instead of starting a second one. It says "Opened the running panel (pid …, started …)" and prints a new link that signs one browser in, once, within five minutes; the link printed when the panel started keeps working. If the panel it finds was killed without shutting down, the leftover files are removed and a new panel starts as before. While it runs, the panel keeps its pid, port and start time in `~/.relay/agent/panel-running.json` and a random key in `panel-running.key`, both readable by you alone and removed when it stops; the sign-in token is never written to disk.
- The panel's signed-out page now says to run the command again for a new link, rather than to restart the panel.
- `relay panel` lists runs about twice as fast on a busy machine. With 5,000 runs, the Runs page's data takes about 70 ms, and the panel's first read of every log at start about 300 ms. It reads a few logs at a time, and looks for pruned runs only when one has gone.
- In `relay panel`'s run data, each run now says how many turns its attempts used and which budgets (turns, spend or time) stopped them. Both are read from the same records as the run report.
- Tests now hold the panel to its speed targets: the Runs list in under 300 ms for 5,000 runs, and a 15,000-event run page's first paint in under a second.
- `relay panel` has a **Usage** page (`g` then `c`), on every plan: model spend between any two days, by day, repository or model, with planning shown apart, cost per resolved task and the budgets that bound. It sums the same events the run reports sum, so a range of whole runs matches their reports to the cent. `GET /api/usage?from=&to=&group=day|repo|model` answers the same.
- The Overview opens on a status card (backlog, running, parked, done today) and shows **Needs you** from the newest run report, item for item, each opening the report.
- Every spend tile and every row by repository or model now opens the runs behind it. The Runs page, and `GET /api/runs`, filter by the days a run was active and by the budget that bound, and a model filter finds the runs that paid the Decider too.
- The run page, the Runs page and a queue's runs show which budget (turns, spend or time) stopped each attempt that ran out of one.
- Every page that shows spend says the date of the price sheet it was worked out with, and names your `models.json` when you have one.
- A repository's page shows how long each gate took the last time a queue run checked it, and each autonomy control on Budgets & Policies and the repository's page has its parked rate beside it: how many of the tasks that finished in the last 30 days were parked.
- A run's timeline in `relay panel` now scrolls in its own pane and draws only the lines in view, so a day-long run of 15,000 events opens in about a tenth of a second and stays smooth however far you scroll. It opens on the newest 200 events and loads 200 more as you scroll up, or with **Show 200 earlier events**, keeping your place; new events keep arriving at the bottom while you are there.
- The timeline has a chip for each type of event the run wrote, with how many, and **Go to turn**: type a turn and press Enter to go to it, loading the events in between. The type chips, the task menu and the search look through the whole run, not only what is loaded.
- `GET /api/queues/<owner>/<name>/runs/<id>/events` pages a run's events 200 at a time (`before`, `after`, `type`, `task`, `q`, `limit`, `turn`), and `…/tasks` sums what each task used in the run. Both need the panel's sign-in, like every route.
- Faint text in the panel (times, notes, placeholders, inactive tabs) is darker in the light theme and lighter in the dark one, so it meets WCAG AA contrast; the focus ring now shows on buttons inside terminal blocks, and search fields have the panel's own style. The run page's tabs move with the arrow keys, and the run's id has a Copy button.
- `relay panel` shows tokens by bucket: input, output, cache read, and cache write drawn apart. Usage has the range's total and a small bar chart per bucket, by day, repository or model; a run's page has its total in the header and a bar per bucket on its Tasks tab. They are summed from each attempt's record, as spend is. A run logged before attempts recorded tokens says its tokens are unknown rather than showing none. `GET /api/usage` gives `tokens` (`buckets`, `counted`, `unknown`) for the range and each row, and run summaries carry `tokens` and `tokensUnknown`.
- Queue attempts record their tokens by bucket: the attempt's running totals on each turn's `attempt.progress`, the attempt's tokens on `attempt.finished` and its record, and the turn checkpoint, so a resumed attempt counts on. The run report and its spend are unchanged, and remote sync sends no tokens.
- `relay panel` has a **Reports** page (`g` then `t`), on every plan: every run report and every finished task's report, newest first, with when it was written and how its tasks ended, filtered by repository, kind and date. A task's report is read with git from its own branch, and only from there. `GET /api/reports` answers the same.
- A report opens rendered as the run page renders it, with **Needs you** as a checklist. Ticking an item keeps a note beside its run, on this machine only: the report and the repository do not change, unticking adds another note, and the audit log records the item's key, never its words. The same item on a run's report, its task's report and the Overview is ticked once for all three.
- The Overview's **Needs you** has the same checkboxes: a done item is struck through, and the count above the list leaves it out.
- The panel's Runs page has three views, each with its own link. **Task sessions** (`#/runs?view=sessions`) lists one row per attempt, grouped under its run: the task, attempt, model, turns, spend, the budget that bound and how it ended, from the attempt's own record, so the rows add up to the run's report. **Interactive sessions** (`#/runs?view=interactive`) lists your own saved sessions, newest first, and each opens read-only: its messages, tool calls and their results in order, a page at a time, never the model's thinking. Nothing there can change a session or send it anywhere.
- A run's page has a **Changes** tab: each task's branch with its commits, and each commit's diff when you open it, with file headers and added and removed lines coloured. A diff over 256 KB is cut and says so. The queue drawer's patch is coloured the same way.
- New local routes, behind the panel's sign-in like every other: `GET /api/runs?view=sessions`, `GET /api/sessions`, `GET /api/sessions/<id>?after=<byte>`, `GET /api/queues/<owner>/<name>/runs/<id>/commits` and `…/runs/<id>/diff?commit=<sha>`. The diff route refuses a sha that is not 7 to 40 (or 64) hex characters, and a commit that none of the run's task branches reaches.
- `relay queue pause --now` pauses the queue and also stops the attempt a run is working at the end of its current turn: it keeps its session, goes back to the queue without using the attempt, and the next run resumes it where it stopped. A run's page in `relay panel` has the same **Pause**. `relay queue pause` without `--now` still drains: no new task starts, and the running attempt finishes. So do the panel's queue **Drain** (it was labelled Pause), Fleet's Drain, Pause all and a pause from relayevals.com.
- `relay queue resume` lifts either pause, and calls off a pause now the attempt has not reached yet, so it goes on.
- A run's page in `relay panel` has Pause, Resume, Message and Stop in its header. It shows "draining: the running attempt finishes" or "pausing at the end of the turn"; a control that cannot act is off and says why, and a resume with no run working the queue offers to start one (attached to the panel on Free).
- A queue run now reads its control channel as each turn ends rather than just after, so a cancel or a pause now sent during a turn takes effect at that turn's end, and a turn budget raised as the old one runs out lets the session go straight on.
- A message to an attempt that is pausing now (run page, queue drawer, `relay queue message`, relayevals.com) is refused instead of being dropped when the attempt stops. A draining attempt still takes messages. An attempt paused now while it is still being prepared stops before its session makes a model call.
- An attempt's session opens in the panel: **Open session** on an attempt's line in a run's timeline, on each task of its Tasks tab, and on each row of the Runs page's task sessions. The page is the run timeline's, paged 200 lines at a time and windowed, in DASHBOARD §4's words: context built, model calls with their model, tokens and cost, actions with a short summary of their arguments, observations with their size, commits, checks, compactions, checkpoints and subagents. Chips filter by kind, the search looks through the whole session, **Go to turn** finds the attempt's turn, and a working attempt's session is followed as it grows. A long output shows its size, and **Show more** reads the rest of it. A model's thinking is never shown.
- The panel opens an attempt's session only when its run's log names it for that attempt and it is a plain file inside that queue's `sessions` folder or relay's sessions folder: never through a link, with `..`, or from another queue. A run logged before this change opens the task's latest session and says so.
- New local routes, behind the panel's sign-in like every other: `GET /api/queues/<owner>/<name>/runs/<id>/sessions/<task>/<attempt>`, `…/events?file=` and `…/record?file=&at=&part=`.
- A check's files open where their line is, on a run's timeline and in an attempt's session: **Show the test results** opens a gate's JUnit file as its tests, failing ones first, with each test's result, time and first line of failure; **Show the console output** opens a text with its size, lines, **Copy** and **Download**; a trace, a screenshot or a video is offered as a download only and never drawn in the page. The same button closes it.
- An attempt's session shows the subagents it started with `rlm(...)` as a tree, parent above children and grandchildren, each with its model, turns, tokens, cost and how it ended, and what its parent said when one failed or was cancelled. Each opens its own session in the same view.
- The panel opens a check's file only when the run's log names its digest, it is a plain file inside the run's folder, not a link, no bigger than 50 MB, and its bytes still match; text goes to the page as text and anything else only as a download. A subagent's session opens only from its parent's folder, never through a link.
- New local routes, behind the panel's sign-in like every other: `GET /api/queues/<owner>/<name>/runs/<id>/artifacts/<digest>` (and `/view`, and `?download=1`), `…/sessions/<task>/<attempt>/tree?file=`, and `agent=` on a session's `events` and `record`.
- New `relay init`: connect a repository, then set it up. At a terminal it offers this directory, when it is a git repository, or a clone of a public GitHub repository, then asks before running the same setup as a queue's first run. `relay init --repo owner/name --blueprint --yes` does it all without a question, for headless machines.
- A repository cloned by its address goes to `~/.relay/agent/repos/<owner>/<name>`: the latest commit first, so work can start at once, and the rest of its history in the background. A clone already there is used as it is, and a folder there that is not that repository is refused and left alone. Only public repositories on github.com can be cloned for now; other hosts, local paths, credentials in the address and anything starting with `-` are refused before git runs.
- `relay queue run` started outside any repository now offers the same clone at a terminal, then works the clone's queue.
- In `relay panel`, Get started's Add a repository step can clone a public GitHub repository by its address, then sets the clone up on the usual setup screen.
- The services the tests need now run for them. When `.relay/blueprint.yaml` names services with a start command (`- name: postgres` / `start: docker compose -f compose.yaml up -d postgres`, as setup now writes them) and Docker answers (`docker compose version`), setup, `relay blueprint verify`, the panel's Verify now and each task's checks start them in the clean checkout just before the test commands, wait until compose reports them healthy (or a couple of seconds for a service with no healthcheck), and bring them down after, whether the tests pass, fail or are stopped. The lines say so: `✓ services     docker compose -f compose.yaml up -d postgres   up   3.1 s`, then `✓ services     postgres   ready (healthy)   5.0 s`.
- Everything relay starts goes into a compose project of its own (`relay-<id>`, which the test commands see as `COMPOSE_PROJECT_NAME`), and `docker compose down --volumes --remove-orphans` for that project removes it after, never your own containers from the same file. A run forced to quit with a second Ctrl+C still brings them down on its way out, and a relay that is killed outright leaves a small watcher behind that brings them down once it is gone.
- Without Docker, relay says so once, marks each test command `· test         npm test   needs services: not verified here`, keeps it out of the gates, and runs the rest. Setup puts the command off rather than failing it, the next `relay queue run` tries it first, and it becomes a gate once it passes with its services up. A test command verified earlier stays verified, and is left out of the gates only for a run without Docker. A service that does not start (a port already in use, a daemon that is not running) keeps the test commands out of setup the same way, with its reason, and fails a task's check without running a gate.
- Checks that need services run on this machine, not in a Relay sandbox, and the report says why.
- `setup.json` records which services were up for the test commands, or why none were.
- Upgrading starts nobody's containers. Services a blueprint lists the old way, a bare name, `postgres (docker-compose.yml)` as setup used to write them, or a `docker compose ... up` line, are listed and never started, and the test commands run as they did before. Setup and `relay blueprint verify` say so once: `services are listed but not started; write them as {name, start} (or run setup again) to have relay start them before tests`.
- The Runs page's task-sessions view is faster on large histories: it reuses the run logs the listing has just read instead of looking at every file a second time.
- `relay panel`'s Overview measures the task horizon: the length of task, in a person's working time, that your queues finish at 50% and at 80% success, from the tasks verified or parked in the last 30 days. Each horizon has a 95% band and shows how many tasks are behind it. Each task is sized from its turns and the files and lines it changed, by a versioned size function. Version 1's calibration times were estimated, not measured, and the tile says so.
- Below 30 sized tasks with at least 5 verified and 5 parked, the tile still says "not yet measurable", and now says how many more finished tasks it needs. It also says why when success is not clearly seen to fall as tasks grow. Tasks that finished before this version, or that changed nothing, cannot be sized and are counted apart. See `docs/task-horizon.md`.
- `GET /api/indicators`: an indicator's `unit` can be `minutes`, and the horizon tile carries `horizon` (the tasks behind it, the size function's version, `needs`, and `p50` and `p80` with their bands). Remote sync sends the horizon's status and counter without its number, which relayevals.com cannot show yet.
- Over SSH, in CI, or on a Linux machine with no display, `/login` and first run list device-code sign-ins (GitHub Copilot) first, then API keys, then the sign-ins that need a browser, and say why. `/login --device` does the same on any machine. Nothing opens a browser there: the link is shown to open on any device.
- Choosing Claude or ChatGPT on such a machine says plainly that it has no device-code sign-in and offers an API key first. Its sign-in still works from a link opened on another device, and is otherwise unchanged.
- The GitHub Copilot and Relay (`/account login`) device codes are copied to the clipboard as they appear, and the screen says so. Over SSH only your terminal is asked for the copy (OSC 52), never the far machine's own clipboard, and the screen says "Code sent to your terminal's clipboard." Nothing is copied in a script, a pipe or CI.
- When a Copilot or Relay device code expires or is declined, the screen says what it asked for, and `r` or Enter gets a new code without asking anything again.
- Asking for a new Relay code while the last one is still waiting now stops the old one first, so two codes are never polled at once.
- `relay upgrade` on a machine that is not signed in to Relay now signs it in first, in the terminal: it prints the page and the code, copies the code to the clipboard, waits with a countdown (q stops), offers a new code on `r` or Enter when one expires or is declined, and then opens the upgrade page as before. In a script, a pipe or CI it refuses with exit code 1, opens nothing, and names the command to run in a terminal. Over SSH, in CI or with no display it opens no browser.
- The panel's Settings page shows the plan this machine is on, with an Upgrade link on Free (the page `relay upgrade` opens) and a Your plan link on a paid plan. On a machine not signed in to Relay, Upgrade runs the Relay sign-in on the page first.
- New task worktrees can skip `initialize`: `relay queue` keeps what a clean install of the base left (`node_modules`, `.venv`, bundler's `vendor/bundle`) under `~/.relay/agent/cache/<key>`, keyed by the lockfiles, `initialize`, the runtime, this machine and the repository, and gives it to the next worktree whose lockfile matches. It is used only when every `initialize` command is a plain install and the install wrote nothing else, copied as a copy-on-write clone where the disk can (a read-only link for `vendor/bundle`), never shared between repositories, and kept to 10 GB (`dependencyCacheMaxGb`); `dependencyCache: false` turns it off. Verification's clean checkout still installs from scratch.
- An unattended run on a plan with sandbox checks starts building the repository's sandbox image as it begins, in the background: "Building this repository's sandbox image in the background; checks run on this machine until it is ready." Its checks run on this machine until the image is ready, each saying why, and the terminal that starts the first such run says so. A foreground run still builds it at its first check.
- A run now checks the runtime the blueprint names (from `.nvmrc`, `.python-version`, `.tool-versions`, `go.mod` and the like) before it prepares anything. At a terminal, when it is missing, relay offers to install it with the version manager it finds (nvm, fnm, volta, pyenv, uv, asdf or mise), showing the exact command and running it only on a yes. With nobody to ask, the queue is paused with the command to run in its reason, and its tasks stay queued. When nvm or fnm already has the version and the shell runs another, it says to `nvm use` it instead of installing again. Checking a version never installs one.

## [0.6.97] - 2026-09-18

- Relay now has four plans: Free, Pro, Team and Enterprise. The agent itself is free and unchanged — sessions, the daemon, goals and autonomous runs, subagents, memory, skills, MCP, recovery, reports and your own completion gate. Four things are part of a paid plan: `relay queue` across several repositories at once, `relay queue run --unattended`, a model chosen for each task, and running a task's checks in Relay's sandboxes. See `relay plan`, and [relayevals.com/pricing](https://relayevals.com/pricing) for what each plan includes.
- Added `relay plan`, `relay upgrade` and `relay downgrade`. `relay plan` shows the plan this machine is on, where it comes from, what it allows and the month's sandbox minutes; `--json` prints the answer and how old this machine's copy of it is, and `--refresh` asks again.
- A machine that is signed in to Relay asks relayevals.com which plan the account is on, at most once an hour, and keeps the answer for three days when the server cannot be reached. A machine that is not signed in runs as Free and asks nothing. The request carries the sign-in and nothing else, the answer is cached in `~/.relay/agent/plan.json`, and signing out deletes it. Nothing waits on the network: a session reads the file, and a queue run that cannot ask proceeds on what it has.
- On Free, a queue run's checks run on this machine rather than in a Relay sandbox, and the run report says so — as it already did when a sandbox could not be had.
- On Free, every queue tier is your default model and `models.tiers` is ignored, with a note in the run; the Decider is not consulted and does not review. Naming a model yourself still works everywhere: `--model`, `/model`, and `rlm(model="provider/id")`.

## [0.6.96] - 2026-09-17

- `relay queue` now handles a Decider model the provider refuses, as sessions already did. When the model team chose the Decider, the refusal is recorded and the next top model takes over for the rest of the plan or run. The run log, and the run report's Decisions and steering and Timeline, say so. A Decider set in `models.tiers.decider` is kept, and its error is shown.
- The Decider no longer tells a queue worker to stage or commit its changes. The queue commits the worktree itself when the session ends.
- `relay queue plan` now keeps a plan's branches mergeable. The Decider lists the files each task will change. A task that shares a file with an earlier task it does not build on is made to build on it, and the printed plan says which files it shares.
- A failed queue attempt's log line now says which gate failed. Long gate output used to leave only a fragment of the output there.

## [0.6.95] - 2026-09-17

- Fixed sub-agent orchestration: when a child agent finishes while its parent is still working, the parent now hears at its next step instead of only after it stops, so it no longer redoes work its children already finished.
- Improved the delegation guidance: a delegated task belongs to the child until it reports, children get their own files, and parents wait for completion notices instead of polling.
- Added the model team: new sessions plan on a top model (Fable 5.1, then Fable 5, Opus 5 and others) unless you choose one, and child agents run on lighter models (Sonnet 5, then Opus 4.7 and others), or on a fast tier with `rlm(..., tier="fast")` for small work. Unset `models.tiers` now take these lists instead of the default model; `models.autoPlanner: false` restores the old start.
- A model a provider refuses (an unsupported model, a plan that excludes it, a long usage limit) is now set aside and the agent continues on its tier's next model, when the team chose it. A model you chose is never replaced.
- The panel's Models page shows the model team, which tiers were chosen automatically, and each tier's list.

## [0.6.94] - 2026-09-17

- Usage reports now include the relay version, so relayevals.com shows what a signed-in machine runs now rather than what it signed in with. Remote sync's control room moved to relayevals.com/control.

## [0.6.93] - 2026-09-17

- Added `relay queue move`, `budget`, `split` and `cancel` to reorder, re-budget, split and cancel waiting tasks; `budget`, `cancel` and the new `message` also reach a running attempt at the end of its turn.
- Added `relay queue quarantine` and `unquarantine`, which stop a queue and keep it from resuming or running until the quarantine is lifted.
- Added spending ceilings: `relay policy` sets the organization's and `relay queue policy` a repository's. Budgets above them are refused, and a run stops starting tasks once a daily or monthly ceiling is reached (exit code 4).
- Added `--autonomy propose`, which opens draft pull requests, and `relay queue add --usd` for a per-attempt spend budget.
- Added `relay queue prune` and `relay policy --retention-days`, which delete a queue's old runs, reports and finished task sessions.
- Added `relay learning` to list, snapshot, restore and forget what refine has learned, and to pause or resume automatic refinement.
- `relay panel` now has the full control room: Overview with the four loop indicators and their counter-indicators, a Queue board with drag to reorder, Runs, Repos with a blueprint editor and verify now, Fleet, Models, Budgets & Policies, Learning, Experiments, Brakes (quarantine and provider sign-out) and Audit with export. A running task can be messaged, re-budgeted or cancelled from its drawer.
- Added `relay remote on|off|status`, an opt-in background sync that shows this machine's queues, runs and spend (titles and numbers only) on relayevals.com's control room, and with `--control` applies the commands sent from there through the same checks as `relay panel`, each written to the audit log.
- Added a relayevals.com control room section to the Settings page of `relay panel`, with switches for remote sync and control.
- Fixed spend totals, the cost indicator and the daily and monthly ceilings leaving out runs logged before attempts recorded their own cost; those runs now count their recorded total, as the run list already did.

## [0.6.92] - 2026-09-17

- New `relay queue stop`, `pause`, `resume`, `retry` and `priority`. A paused queue claims no more tasks and a run working it stops after its current attempts; a parked task can be sent back for one more attempt with raised budgets and a note.
- New `relay panel` opens a local control panel in the browser: first-run setup (model sign-in, default model, Relay sign-in, adding a repository, a first task and run), live queues and runs, spend, parked tasks with retry, pause-all and stop-all brakes, and an audit log of every change. It listens on 127.0.0.1 only, signs a browser in from the link it prints, and changes nothing the CLI cannot.

## [0.6.91] - 2026-09-17

- Fixed installing 0.6.90: the release now carries `@relay/supervisor` inside the package, as it does the other internal packages. 0.6.90 looked for it on the npm registry, and every fresh install stopped with a 404.

## [0.6.90] - 2026-09-16

- Renamed the last trust-layer wording. A broadcast from `agent_message.send` now lists each message under `deliveries`, and the TypeScript type is `AgentSessionMessageDelivery`. Refinement records keep their justification in `rationale`; a record written by an older version loses that text when read. An autonomous run that stops before showing the task is complete reports `missing_completion_signal`.
- Brought back `/account`. `/account login` signs this machine in to Relay with GitHub, `/account` shows who it is signed in as, and `/account logout` signs it out. A signed-in machine reports what each session costs to its account: counts and money only, never code, file names or prompts. Turn that off with `/account reporting off` or the `relayUsageReporting` setting. Signing in changes nothing else about how Relay runs.
- Added `relay queue`, which works a backlog of coding tasks into verified branches and pull requests. `relay queue add` takes task text, a GitHub issue (`#42`), or every open issue with a label (`--from-label`), with `--priority`, `--after <id>` and `--turns`. `relay queue list` shows the order tasks run in, and `relay queue rm` takes one off. `relay queue run` works the queue, stopping at `--until` or `--spend-cap`; add `--unattended` to keep it going after the terminal closes.
- Each task runs in its own worktree on `relay/<slug>`, as one autonomous session with the task as its goal and a turn budget. The repository's test, lint and build then run again in a clean checkout of the final commit. A verified task is pushed and gets one pull request. A task that fails is retried once with the gate output, then parked with its reason, and the queue moves on.
- How a repository is prepared and verified is read from `.relay/blueprint.yaml`. When the file is missing, `relay queue run` detects the commands, tries each one on the base branch, and writes the ones that pass.
- The `relay-supervisor` command and its interactive onboarding are gone; `relay queue` replaces them. Queues created with `relay-supervisor` are not carried over.
- `relay queue` now checks every file a task changed against the scope in `.relay/blueprint.yaml`. A task that touches a file outside the scope, or changes nothing at all, is not verified: it gets one more attempt, then it is parked with its reason.
- A task whose agent writes `BLOCKED.md` is parked at once with the agent's note as its reason, instead of being verified or retried. The session stops at the end of the turn in which the note appears.
- Each task's report is committed on its branch at `.relay/reports/<date>-<slug>.md`, and the same report is its pull request body. Every run also writes a report under the queue's `reports/` folder, including a run that an error stopped.
- `relay status` shows the queue for the repository you are in: tasks by status, what is running, and the last run report.
- `relay queue run` now resumes an attempt that a crash or a stop cut short. The attempt carries on in the same session, with the turns, spend and time it had already used counted against its budgets. A tool call that was still running gets an "outcome unknown" result instead of running a second time.
- A task whose attempt is cut short three times is parked, so it cannot hold the queue.
- `relay status` and `relay queue list` say when a run's process is alive but has stopped responding.
- Each turn of a queue attempt adds an `attempt.progress` line to the run's `events.jsonl`: turns and spend so far, tool calls, and whether the worktree changed.
- A session now writes each tool call to its session file before the tool starts, so a call cut short by a crash is known on resume.
- `relay queue run` now notices a stuck agent. The signs are three turns in a row without a tool call, the same tool call three times in a row, two calls alternating, or the same error three times within eight turns.
- When it notices one, it asks the task's model whether the task can still be finished. If not, the task is parked with the model's reason. If so, the attempt continues once in a fresh session; if that session gets stuck too, the task is parked.
- The run's `events.jsonl` now records `attempt.stuck`, `attempt.viability` and `attempt.handoff`.
- `relay queue run` now writes a run report in the format of docs/plan.md's "The run report": Summary, Needs you, Tasks, Tests, Changes, Decisions and steering, Cost and models, Learning, and Timeline. Every number comes from the run's event log, its test results and git.
- "Needs you" lists every pull request to merge, every parked task, every `BLOCKED.md` note, every failing test and every budget that ran out.
- A task's report on its branch uses the same format, and its pull request body is that report.
- A task title longer than 72 characters is cut to its first sentence, when that fits, in pull request titles, commit subjects and reports.
- A gate can name the JUnit file it writes under `junit` in `.relay/blueprint.yaml`. The run then lists every test that ran, and keeps the XML with the run's events.
- A blueprint detected for Node's test runner, Vitest or pytest asks the test command to write JUnit output to `.relay/junit/test.xml`. It keeps that only when the file appears on the trial run. `.relay/junit/` is kept out of every commit.
- The run's `events.jsonl` now records `attempt.finished` for every attempt and `check.tests` for every JUnit file.
- `relay queue plan "<request>"` (or `--file <path>`) has the Decider split a request into tasks. Each task gets a brief, done-criteria, a size, a risk and a suggested tier, and builds on at most one earlier task. The plan is printed with the tier each task would run on, then added; `--dry-run` only prints it.
- `relay queue run` routes each task once, before its first attempt. The plan's suitability table sends it to the strong or fast tier, and the task keeps that model for every attempt. A task added as text or from an issue is sized up by the Decider first.
- New `models` settings: `tiers.decider`, `tiers.strong` and `tiers.fast`, a `suitability` table that replaces the default, and `deciderShare`, the Decider's part of `--spend-cap` (15 percent by default). Unset tiers use the default model, and a run where every tier is one model says so once.
- A queue task's subagents use the task's model and no other.
- Run reports show each task's model and tier, how it was routed, the plan it came from, and spend by model and role. When the Decider budget runs out, Needs you says which tasks were routed without it.
- `relay queue list` has a tier column.
- `relay queue` tasks consult the Decider at five points: a design choice the task leaves open (the worker's new `ask_decider` tool), a stuck session, a check failing twice, changes past twice the expected size, and a claim of done. The Decider says to carry on, change approach, split the task, or ask a person. A change of approach is sent to the session, and a split or a question for a person parks the task with the Decider's words.
- The Decider reviews each verified task, and each run once it ends. The task's report and pull request take their summary, Needs you items and major/minor calls from that review, and the run report takes its summary from the run review.
- Consults and reviews share the Decider's budget with routing (`models.deciderShare` of `--spend-cap`), and are off when every tier is one model. Run reports list each consult, with its direction and what followed, and show what the Decider spent on consults and reviews.
- New `relay test browser init` adds a deterministic Playwright profile to a Node project: a fixed viewport, locale, time zone and colour scheme, finished animations, a frozen clock, seeded random numbers, recorded third-party responses, no retries, and a trace, screenshot, video and console log for every failure. It pins `@playwright/test`, adds a `test:browser` script, and adds that script to the blueprint's tests.
- New `relay test browser verify` runs the browser suite five times, or `--runs <n>`, and reports any test whose result changes between runs as flaky.
- Blueprint detection now proposes `<manager> run test:browser`, with JUnit at `.relay/junit/browser.xml`, for a project with that script and a Playwright config.
- When this machine is signed in to Relay, `relay queue run` checks each commit in a fresh E2B sandbox. A repository's template, with `initialize` done, is built once and rebuilt only when `initialize`, the runtime or a lockfile changes. Each check sends only the diff from the template's commit.
- Relay's E2B key stays on Relay's server. The harness gets one sandbox at a time with that sandbox's token, and never sends environment variables or secret values.
- Checks run on this machine, labelled "local, not sandboxed", when the machine is not signed in, `sandboxChecks` is `false`, the blueprint names secrets, the sandbox minutes are used up, or a sandbox cannot be had. The run report lists each such check under Needs you, with its reason.
- Sandbox checks bring back JUnit files and the traces, screenshots and videos under `.relay/browser/results/`, and keep them in the run's `artifacts/` folder by SHA-256. The report lists them by digest.
- Each check's sandbox minutes are added to its task session's `/account` usage report as `sandbox_minutes`, and queue sessions now report their usage as interactive sessions do.
- New setting `sandboxChecks` (default `true`).
- Files written by `relay test browser init` keep every line within 100 columns, so a project's own line-length lint accepts them.
- A usage limit from the model provider no longer keeps an unattended session retrying for two hours: it waits only for a limit that lifts within its retry budget, and an attended session never retries one. `relay queue run` puts the task back without spending its attempt, stops, says in the report when to run again, and exits with 3.
- `relay queue run` runs its workers at the standard service tier. A priority default set with `/fast` no longer doubles an unattended run's cost.
- `relay queue plan` and `relay queue run` warn when a tier's model costs more per token than the tier above it: a strong tier dearer than the Decider makes a run cost more while the Decider's share of spend looks small.
- The run report asks only test commands to name their JUnit output. Lint and build commands are listed without the note.
- A task's review in `relay queue run` is shown the other tasks planned from the same request, and the run's review what each task's review already listed, so Needs you no longer asks about work a sibling task covers or repeats an item.

## [0.6.89] - 2026-09-14

- Removed the `relay ci auth` command and its GitHub OIDC attestation exchange.
- Removed the Relay account: the first-run sign-in step, `/account` and `/relay`, `/connect relay`, session cost reporting, and the `relayUsageReporting` setting.
- Removed the bundled `relayevals` skill.
- Added `retry.provider.idleTimeoutMs` (default 5 minutes): a model response that sends nothing for that long is stopped and retried, instead of waiting on the provider's own timeout.
- Changed retries in autonomous mode and while a goal is active: transient provider failures keep being retried, with the wait capped by `retry.maxDelayMs` (5 minutes), until `retry.unattendedBudgetMs` (2 hours) or an autonomous limit runs out, instead of stopping after `retry.maxRetries`.
- Added `theme`, `openUrl` and `findInitialModel` to the package exports.
- A daemon session with an active goal no longer waits for a client after its worker process crashes. The daemon relaunches the worker and the goal continues. Relaunches wait 2 seconds at first and up to 5 minutes later, and stop after 5 in an hour; the session then waits for a client as before.
- Fixed a subagent whose model request failed being reported to its parent as "completed without sending a reply". The parent now receives a failure notice that includes the error.
- A daemon worker running an active goal that sends nothing for two minutes, with its connection still open, now gets a request. If the request is not answered within 10 seconds, the worker is replaced as if it had crashed.
- Added `rlmChildIdleTimeoutMs` (default 30 minutes, 0 disables). A subagent that sends nothing for that long is stopped. Its parent receives a failure notice saying so, and stops waiting on the subagent, even if the subagent never unwinds.

## [0.6.88] - 2026-09-13

- Fixed every documented install command pointing at the wrong product. The README and all five docs pages fetched the bare `/install.sh` path, which installs the evidence-gate CLI rather than the harness — then handed you `relay` commands that binary does not have. They now fetch the harness installer, and `npm run check` fails if one drifts back.
- The Relay account origin is read from a single constant rather than re-typed in three files. No behaviour change: it is the audience inside a signed device claim and the OIDC audience a CI token is minted for, so the value is unchanged by design.
- Fixed a rare case where cancelling a command left a late-starting background process running.

## [0.6.87] - 2026-09-10

### Fixed

- **A fresh install of 0.6.86 could not run.** `npm install` reported success,
  the installer printed "Relay installed", and the first command died with
  `ERR_MODULE_NOT_FOUND` naming `node_modules/undici/index.js`. Reported from a
  clean Google Cloud Shell and reproduced here from the published bytes.

  0.6.86 bundled the internal `@relay/*` packages to get past npm 12 refusing
  HTTPS-URL dependencies. That opened two holes, neither of which makes npm
  exit non-zero. First, npm treats a bundled package's whole subtree as
  arriving inside the tarball, so it installed **none** of their dependencies —
  `openai`, the Anthropic, Bedrock, Google and Mistral SDKs, `proxy-agent`,
  `mime-types` — and the tarball did not carry them either. Second, any name
  declared by both the CLI and a bundled package got a directory created under
  `relay-worker/node_modules` with nothing extracted into it: an empty
  directory, which Node resolves and then fails on. That was `undici`, `chalk`,
  `marked` and `typebox`, with `undici` first because the CLI imports it on
  every run.

  Only a *fresh* install broke. Where an earlier version had already populated
  those directories npm left the contents alone, which is why every upgrade
  looked healthy and the first pristine container did not.

  The packer now hoists each bundled package's dependencies onto the CLI, where
  they have to be installed anyway for a bare import inside
  `node_modules/@relay/ai` to resolve, and empties the bundled packages' own
  dependency maps so npm has nothing left to mistake for bundle content. A pack
  now fails if a bundled package declares a dependency again.

- **`@opentelemetry/api` and `@opentelemetry/semantic-conventions` are declared.**
  The bundle imports both directly and neither was in any dependency field, so
  they resolved only by accident on machines where another package happened to
  hoist them. Unrelated to the install bug above and reachable on any machine.

### Changed

- **The installer runs what it just installed.** Success was gated on
  `command -v relay` — whether a file is on PATH, which was true the whole time
  0.6.86 was broken. It now runs `relay --version` and, on failure, prints the
  interpreter's own error and exits non-zero instead of leaving the crash for
  the user's first real command.

## [0.6.86] - 2026-09-05

### Fixed

- **The installer works again on current npm.** Since 0.6.85 the published CLI
  declared its three internal packages as remote HTTPS tarballs, and npm 12
  refuses those outright — `EALLOWREMOTE`, "Fetching packages of type remote
  have been disabled". The documented install died before it started on every
  machine with npm 12, which is every machine on Node 24 and up:

      npm error Refusing to fetch "@relay/agent-core@https://…-0.6.85.tgz"

  The CLI now bundles those packages inside its own tarball and declares them
  in `bundledDependencies`, so npm unpacks them and resolves nothing. Their
  specs are the exact release version rather than a URL — a statement about
  what is inside the tarball, not an address to fetch. Verified against npm
  12.0.2 rather than assumed. The standalone `relay-core`, `relay-ai` and
  `relay-tui` tarballs are still published, because installers already in the
  wild fetch them by URL.

  The CLI tarball grows from 9.0M to 13.1M, against roughly 10M previously
  pulled across four requests.

## [0.6.85] - 2026-09-04

- A first run no longer asks for an API key. The connect dialog offers
  subscription sign-ins only — Anthropic, ChatGPT and Copilot — so nothing you
  have to look after is requested before you have seen the product work. A key
  is still reachable: the full provider list is one keypress away, and
  `--api-key` still works for CI, where no browser can finish a sign-in.

## [0.6.84] - 2026-09-04

- Fixed the upgrade from 0.6.81 and 0.6.82, which failed with `EEXIST: file already exists … bin/relay`. Those releases created the `relay` alias themselves; 0.6.83 made it a real entry in the package, and npm will not overwrite a file it did not create. Both `/update` and the install script now remove that alias before npm runs — and only when it is a symlink to `relay-worker`, so a `relay` belonging to any other tool is left where it is.

## [0.6.83] - 2026-09-04

- Fixed 0.6.82, which announced the command as `relay` and shipped a tarball
  still calling itself `relay-worker`. The release packer rewrites the command
  name at pack time from constants of its own, so renaming it everywhere else
  changed nothing a user would ever see. `relay` is the command now, in the
  artifact as well as the source, and `relay-worker` remains as a second name so
  nothing already typed or scripted breaks.

## [0.6.82] - 2026-09-04

- The command is `relay`. One product, one name — being told to type
  `relay-worker` while a second binary called `relayevals` also existed read as
  two things to keep straight rather than one to trust. `relay-worker` still
  works, so nothing you have typed or scripted breaks, and the npm package and
  the SDK import specifier are unchanged: a command name is not a package
  identity. `~/.relay/agent` and every `RELAY_` variable stay exactly where they
  are.
- The name change reaches the help text, the prompt, the identity an ACP editor
  sees, and the lifecycle reported to herdr — all from one place, so they cannot
  drift apart.

## [0.6.81] - 2026-09-04

- `relay` opens Relay again. The command is still `relay-worker`; this is the short name people actually type, created by the installer when nothing else on your PATH is called `relay` — and never over a `relay` that belongs to some other tool. It is deliberately not declared in the package's `bin`, because then npm would own the name and would either overwrite somebody's existing `relay` or refuse to install at all. Existing installs get it on upgrade.

## [0.6.80] - 2026-09-04

- Added a bundled `relayevals` skill. In a repository set up for the Relay merge gate, the agent now produces signed evidence through the gate's own loop instead of running the suite itself and reporting what it saw, and it is told the four things it must never do — edit the policy, fabricate a receipt, approve this machine's signing key, or call the work done without a PASS. Where `relayevals` is not installed, nothing changes and nothing is said about it.
- A machine signed in to a Relay account now reports what each session costs when the session ends: how long it ran, prompt, run, tool-call and model-call counts, tokens in each direction, and the cost. Counts and money only — every field is a number apart from an opaque session id, so a path, a prompt, a branch, a repository name or a model cannot travel in it. It exists so a team paying per seat can see what its agents cost, which nothing else could tell them. It never blocks, never retries and never delays a turn; if the report cannot be sent it is dropped. A signed-out machine reports nothing.
- Added `/account reporting on|off` to turn that off and on again, per machine. Named `reporting` rather than `usage` because `/usage` already means the tokens and cost of the current chat.
- Fixed the signed-out account screen, which said signing in recorded which team the machine belongs to "and nothing else". It now says what a signed-in machine sends and names the command that stops it, and the status screen says which of the two is true on the machine you are reading it from.
- Fixed four strings that told you something untrue: three notes named `/relay login` and `/relay refresh` for commands now called `/account`, and `/logout` was advertised as signing you out of the Relay account, which it does not do — `/account logout` does.
- Added a clearer message when a machine's producer has already been claimed by another account, instead of printing the server's raw error string.

## [0.6.79] - 2026-09-03

- Made daemon shutdown wait for Bash completion without polling.
- Fixed `bash()` to capture all foreground command output before finalizing results by using an ordered per-command completion marker; output written after the marker (e.g. by `EXIT` traps or background jobs) is not in the awaited result but stays visible via `handle.output()`/`tail()`.
- Collapsed ipython cells that call the bash skill with a literal command now preview as `bash · <command>` instead of the python wrapper.
Agent messages now use core session admission to choose immediate or queued delivery.
- Kept available model lists in sync with the current catalog and configured providers.
- Kept heartbeat lists current when session or subagent scope changes.
- Fixed daemon session create when the worker process cannot be spawned (e.g. EMFILE from fd exhaustion): the create now fails with the real spawn error plus a resident-worker/ulimit hint, and the CLI prints a one-line error instead of crashing with a TypeError stack dump.
- Fixed `relay list` pinning an abandoned empty session at "working" forever; an empty session with nothing in flight now reports "idle".
- Fixed saved-session resume when its resident worker is still recovering after a daemon restart.
- Made the daemon supervisor own an event-driven agent roster: workers push roster deltas on session events and `list` is served from the supervisor's ledger with zero worker round-trips. Rows are as fresh as the owning worker's last delta; a silent worker's rows are annotated (recovering, last-heard-from) rather than dropped, and the surfaces that display those annotations ship in the follow-up PR.
- Tracked admitted subagent runs in the supervisor roster from the moment they are queued (they appear in `list` once their session exists), and kept passivated or evicted agents listed as inactive rows instead of disappearing (client-owned workers stay private: their rows are dropped when the worker goes away).
- Tracked worker liveness in the supervisor roster: a dead worker's rows are flagged "recovering" the moment its socket closes, and rows of silent workers carry a last-heard-from time. These fields are supervisor-internal here; the roster surfaces that display them ship in the follow-up PR.
- Replaced the agents view's 1-second polling with a subscription to the daemon's agent roster: the supervisor pushes coalesced roster updates, scope transitions reuse one shared connection and store without refetching, and rows render the ledger's statuses and lifecycle labels (queued, recovering, failed, last-heard-from staleness). Removed the poll path: the agents view now requires the daemon's agent_roster capability and fails fast against a daemon lacking it (unreachable in practice, since launch replaces daemons on any schema mismatch); the chat subagents bar degrades to snapshot-driven counts.
- Loaded the saved-session catalog only when a search query needs deep message text, once per view, instead of on every navigation.
- Fixed the agents view hiding running subagents whose worker is starting or recovering; the worker state now shows as the row's status label.
- Made spawned subagent sessions visible from creation, before their first message lands.
- Renamed the subagent summary bar label from "agents" to "subagents" and unified the status formula behind both surfaces.
- Fixed a reconnect deadlock where a daemon socket close during recovery or post-update restore parked the reconnect loop's own attach, snapshot, and list requests behind a hello that the stuck loop could never produce.
- Added a direct session transport: the TUI now talks to its session's worker over a supervisor-issued single-use ticket, falls back to supervisor routing on any direct-path failure, and keeps the session streaming while a lost supervisor socket reconnects in the background.
- Workers bind their identity to a fresh per-process instance id, enforced only when the authenticating supervisor presents one, so a downgraded supervisor can still adopt live workers.
- Evict an empty, unnamed session's worker as soon as its last client disconnects, instead of parking it for the idle sweep; the on-disk draft session is preserved.
- Fixed concurrent `execute_bash_and_wait` commands sharing one bash abort controller: each `executeBash` invocation now gets its own controller, so a finishing command no longer clears a still-running command's abort state and `abortBash` cancels every in-flight command.
- Namespaced kernel host handler results so handler fields cannot overwrite host reply protocol metadata.
- Render Mermaid code blocks in assistant messages as inline Unicode diagrams, with a "Mermaid diagrams" setting (off/final/streaming, default streaming).
- Fixed graceful Python kernel disposal so timed-out final snapshots are cancelled before teardown.
- Fixed passive RLM child metadata recovery from legacy registries without a session directory.
- Made cross-worker agent lists current without broadcasting duplicate peer rosters.
- Fixed a race where a concurrent open of a session already being opened by another client bypassed the session ownership check instead of failing with session-already-active.
- Removed the delay before continuing sessions after compaction.
- Tell the model explicitly to run shell commands through `bash()` instead of `subprocess`/`os.system`.
- Fixed invalid kernel protocol frames hanging requests by rejecting the affected request and replacing the kernel from its latest state snapshot.
- Fixed remote agent messages being delivered twice when the daemon request timed out or the response was lost: the message is now sent exactly once per call, and post-send failures surface as errors instead of triggering a resend.
- Removed internal test-only configuration cache reset hooks.
- Removed the test-only daemon active-session lookup override.
- Removed delayed cancellation callbacks from empty interactive selectors.
- Stopped treating `NODE_ENV=test` as an implicit telemetry opt-out.
- Removed unused host-request capability helpers and the `kernelManagerRef` option from `IpythonToolOptions`.
- Added an async-by-default `bash()` callable to the kernel runtime: it returns a live handle immediately (pid/tail/poll/kill/await), bounds in-memory output, and enrolls children in the orphan-process journal so kernel teardown reaps them.
- Fixed bash() orphan-journal writes marking a child inactive even when the kill signal was not delivered; the record now stays active on delivery failure so the host reaper still owns the process (on Windows a shell that already exited counts as delivered, so clean exits still retire their record).
- Changed the kernel to run on a minimal CPython REPL runtime speaking JSON lines over stdio.
- Changed the kernel to a minimal Python REPL: `%%bash` cells, `%cd`, `%env`, and `!` escapes were replaced by `bash('cmd')` and `os.chdir(...)`/`os.environ[...]` (magic-style cells fail with a plain Python `SyntaxError`); startup is faster and memory use is lower.
- Removed the Jupyter/ipykernel kernel client; existing kernel venvs are rebuilt once (slimmer, no ipykernel) on next start.
- Wait for RLM session activity changes without zero-delay polling.
- Fixed reattached sessions omitting queued child agents or showing the wrong child activity.
- Made session path detection consistent across direct and daemon commands.
- Fixed kernel teardown so session cleanup and signal handling share one bounded graceful shutdown path.
- Fixed queued-message editing so duplicate prompts always target the selected queue entry.
- Fixed supervised session renames failing after the supervisor approved an available name.
- Simplified model resolution and feature hint shuffling internals.
- Fixed new-chat hints to use the session message count.
- Accept contributions from sirouk as a vouched external contributor.
- Added Relay's identity to the system prompt, so an agent asked who it is answers Relay. Which model is running is still reported truthfully, and `/model` still names it.
- Changed `/share` to print the gist URL. It used to advertise a session viewer on a domain Relay does not run; set `RELAY_SHARE_VIEWER_URL` to point at a viewer you do run.
- Changed `/changelog` to show Relay's own releases only.
- Fixed user-visible text that named another product: the extensions migration warning, the refused model switch, the self-update location line, the tmux keys notice, the missing-ripgrep offline reason, and the `$schema` line in the bundled themes and the theme docs users copy.
- Removed `/update pi` as an undocumented alias for updating Relay itself.
- Removed `PRIME_API_KEY` from the documented environment variables. Nothing has read it since the provider was dropped.
- Fixed the temp file `bash` spills into when output is too long to show. Its path is printed to you and handed to the model; it is now `relay-bash-<id>.log` under the system temp directory.
- Changed the documented command list to the one the editor actually offers, with a table of every older name and the command it now runs. Nothing was removed: `/fork`, `/login`, `/effort`, `/resume`, `/hotkeys` and the rest all still work.
- Fixed install instructions in the Termux and development guides that had stopped saying how to install anything, and bug-report instructions that sent Relay users to another project's tracker.
- The palette is Relay's own: green for work and for success, amber for anything
  waiting on you, an orange chevron for what you typed. Violet has left the
  terminal. Two new theme roles, `successDim` and `prompt`, are optional and fall
  back, so a theme you wrote before today still loads.
- The dark bar behind your messages is gone. A prompt is `› what you asked`, with
  the time you asked it set quietly at the right margin, and the prompt you type
  into is a hairline box rather than two rules.
- A status line in the dock says what this session is and how far into it you
  are: session, branch, how long this run has been going, how full the context
  is, and what it has cost. It gives up its own identity before it gives up the
  context meter, because at thirty columns that is the number that changes what
  you do next.
- Finished turns collapse to the line that says what they were —
  `▸ Added the limiter. · 6 calls · 2 files · 3m 10s` — so the history of a long
  run is something you can scan. `alt+u` opens them all. A turn that called no
  tools never folds: that one is the answer.
- A running command shows the last few lines it has printed. Output used to
  appear only when a cell was expanded, so a seven-minute command showed a
  spinner, an elapsed time and nothing else at the one moment you most want to
  know what is happening.
- The subagent tray names the agents instead of only counting them:
  `● codex  reviewing diff for auth regressions  2m 04s`.
- Fixed: a call that took longer than a minute reported "780.0s" instead of
  "13m 00s" — the unit a long run is actually read in, on the row it repeats
  most.
- Fixed: every shell command was painted in the colour that means "this passed",
  including commands that had not run yet. Colour on that row belongs to the
  status glyph; the command is content.
- Fixed: a queued call was a diamond in one renderer and a circle in the other,
  and the diamond was the shape the working pulse is made of.
- Fixed: the shell's prompt zones (OSC 133, which terminals use to jump between
  turns) were emitted end-before-start on every single-line prompt.
- Fixed: the bundled themes all failed the schema they name — it had never
  learned four roles added in the previous release — and that schema, which
  ships to you, still carried another product's name.

## [0.6.78] - 2026-09-03

The conversation itself is redesigned. Relay's palette, its own diff colours,
one grammar for every tool, and one shape for every menu.

- Tool rows lead with their state and say how long they took: `✓ bash · 3.1s`.
  The words "queued", "running", "done" and "error" are gone — the glyph said it
  already. Rows that are still working pulse in violet, whatever tool is running.
- Bash used to report every command faster than a second as "0.0s". It can say
  milliseconds now, like the Python cells always could.
- Edits no longer paint a full-width box that flips green on success and red on
  failure. The diff behind Ctrl+J is the rich one, in Relay's own sage and rose
  rather than the greens and reds of another product.
- Your own `!` commands are no longer fenced between two coloured rules, and
  there is one spinner in the product instead of two.
- A Python traceback used to render in the quietest colour on the screen. It is
  in the error colour now, and stderr is no longer dimmer than stdout.
- The dark bar behind a message means you typed it, and now only means that:
  command output, compaction notices and unreadable records used to wear it too,
  which put Relay's words and Relay's failures in your mouth.
- Every menu — settings, models, themes, thinking level, skills, the session
  tree — is the same menu, with a title that says what you are choosing. Several
  had no title at all.
- Warnings and links stopped shouting; the accent is spent on what you have
  selected, not on headings and borders.
- Fixed: a single mistyped colour name in a theme file used to swap the whole
  palette for another theme with no explanation. It now says which theme failed
  and why.

## [0.6.77] - 2026-09-03

- Typing `/` now shows thirteen commands with names you already know — /new,
  /resume, /rewind, /compact, /usage, /login, /account, /logout, /model, /mcp,
  /settings, /help, /quit — in one flat list. /login connects a provider the way
  it does everywhere else; /account is your Relay sign-in. Older names run
  silently: typing /chats simply offers /resume, with no row telling you where
  to go. Nothing you could type before has stopped working.
- /help fits on one screen: three groups, the less-used commands by name, and a
  single line noting that older names still work. /help all keeps the full table.
- The start screen draws the Relay mark with two quiet lines beside it, and the
  "Try …" hint appears once instead of twice.
- Thinking traces rest as a single dim line; Ctrl+T expands them, as before.
- The provider list shows one row per provider. It no longer showed Anthropic
  twice with an orange "subscription configured" on the row you did not use.
- Fixed a startup crash and a "built-in skills directory not found" warning that
  appeared only in released layouts: a package.json inside dist made the agent
  look for its own files in dist/dist. Four resolvers shared the flaw; the walk
  that caused it is fixed at the source.

## [0.6.76] - 2026-09-03

- Typing `/` now answers with twelve rows in four groups instead of about fifty.
  Typing a space after one offers its verbs, so the short list carries the whole
  product without a menu to drill through. Nothing you could type was removed:
  every older name still runs, and now shows as a row when you search for it.
- `/help` lists every command, including the ones off the front page, and says
  what each older name runs today.
- Relay says what it is. Asked "who are you", the agent used to answer that it
  was another company's CLI, because that was the only sentence in the prompt
  that named a product. It still tells you truthfully which model is running.
- Removed three easter eggs: two behind commands, and one that needed no command
  at all — it fired when you selected a particular model and painted someone's
  photo into your terminal.
- The published packages now name Relay as their author and point at Relay's
  repository.
- The compiled binary is now named after the command you actually type.
- Fixed a startup crash that only appeared in the layout a release builds: with a
  package.json inside `dist`, the theme loader looked in `dist/dist` and the agent
  died with a stack trace before it could draw anything.
- The release now runs the test suite before publishing. It previously gated on
  lint and types alone while the test job raced it in another workflow, which is
  how a suite that had been failing since 0.6.72 shipped three times. Those tests
  are fixed and the gate now waits for them.
- The npm tarball no longer carries 30 compiled Python files stamped with a
  developer's home directory.

## [0.6.75] - 2026-09-03

- Fixed advice that named the wrong program. When a daemon from an older version
  could not be stopped, the error said to run `relay shutdown` — but this command
  has been `relay-worker` since 0.6.72, and `relay` is a different product on the
  same machine. Following the instruction ran relayevals, which answered `unknown
  command 'shutdown'`, and the agent stayed unstartable. Fourteen strings named
  the old command; all of them now derive it from the one place that declares it.
  `relay-worker shutdown --force` is what stops a stuck daemon.
- The installer splash draws a relay instead of a particle field. Six lanes carry
  packets across the frame and two of them thread the carabiner — a thing handed
  along and clipped in.

## [0.6.74] - 2026-09-03

- First run now opens on signing in with GitHub, before connecting a provider.
  The machine mints an Ed25519 keypair, signs a claim over the server origin and
  a single-use nonce, and polls until the browser approves it — the same shape as
  GitHub's own device flow, so nothing is typed into the terminal that a phisher
  could ask for. The step is optional and says so; nothing in the agent needs an
  account, and skipping it leaves everything working.
- A signed-in machine now shows which team and plan it belongs to, in the setup
  summary, in `/session`, and in a new `/relay` command. It is display only. No
  behaviour anywhere branches on the plan, the feature list or the entitlement:
  the agent runs identically on every plan, offline, and with no account at all.
  Relay's pricing promises that the CLI never phones home to check a licence, and
  a feature that quietly made that untrue would be worth less than the promise.
- `/relay login` and `/relay logout` exist because the first-run flow marks
  onboarding as shown before it opens the screen. A single "Skip for now" was
  permanent, and so was a revoked token — there was no second chance at either.
- Signing out clears the cached team as well as the account, and a machine can no
  longer show one person's team above another person's name after a re-login on
  a shared laptop.

## [0.6.73] - 2026-09-02

- The installer splash draws the Relay carabiner, on the first screen anyone
  sees when they install. The art is generated from the brand asset by
  scripts/render-relay-mark.py rather than drawn by hand.


## [0.6.72] - 2026-09-02

- Renamed the command from `relay` to `relay-worker`. Relay is the harness that
  drives coding agents; this is a coding agent, so it is one of the things Relay
  drives and could not keep the same name — the word was naming both sides of the
  relationship. 0.6.71 remains published as `relay`.
- Everything else stays where it is on purpose. Configuration and credentials are
  still `~/.relay/agent`, and the 54 `RELAY_*` environment variables keep their
  names: a rename should move the thing it names, not silently break every shell
  profile and CI job that sets one. The env namespace is now declared in
  `piConfig.envPrefix` rather than derived from the command.
- The installer now requires Node 22.8, the version the agent itself requires. It
  previously accepted 20.6, so a machine between the two installed cleanly and
  then could not start.


## [0.6.71] - 2026-09-02

Relay's first release. The version line starts at 0.6.71 to match the relayevals
CLI it ships alongside.

- Named the harness Relay: command, config directory (`~/.relay/agent`),
  environment prefix, theme, wordmark and OAuth pages.
- Telemetry, update checks and trace uploads send nothing unless explicitly
  configured, and the release channel is stamped into the package at pack time
  rather than hardcoded in source.
- Fixed the kernel test suites, which had been silently skipping on CI while
  reporting success — the only coverage that boots a real kernel.
- Fixed the config-dir, theme, provider and cron fixtures, which pointed at names
  and offsets that no longer existed.
