import { APP_NAME } from "../config.js";
import { clientModelEnabled } from "../core/client/switch.js";
import { metaRouterEnabled } from "../core/meta/router/switch.js";
import { understandEnabled } from "../core/meta/understand/switch.js";
import { signInFirstEnabled } from "../core/relay-account/sign-in-first.js";
import { selfModelEnabled } from "../core/self/self-model-switch.js";
import { teachingEnabled } from "../core/teaching/switch.js";
import { workflowsEnabled } from "../core/workflows/switch.js";

/** Sign in first (D-81) changes when Relay asks for the account, so the help says what this process does. */
const SIGN_IN_FIRST = signInFirstEnabled();

export interface CommandSpec {
	path: readonly string[];
	usage: string;
	summary: string;
	/** A shorter summary for the core help, when `summary` would pass 80 columns there. */
	brief?: string;
	description?: string;
	options?: readonly string[];
	examples?: readonly string[];
}

/** `panel` and `dashboard` are one command (D-64), so their help shows the same options. */
const PANEL_OPTIONS = [
	"--port <n>     Port to listen on when it starts one (default: 4417; another is chosen when it is busy)",
	"--no-open      Print the link without opening a browser",
] as const;

const PANEL_DESCRIPTION = `Starts a small server on 127.0.0.1 and opens a link that signs your browser in. The panel reads this machine's queues and run logs, and every change it makes goes through the same commands as ${APP_NAME} queue. It is its own process: closing it stops nothing, except on Free, where a run started from the panel stops with it and its task goes back in the queue. When a panel is already running on this machine, it opens that one with a new one-time link rather than starting another.`;

/**
 * One word for one thing (D-81, amended 24 Oct 2026): `relay login` is the Relay account, and connecting a model is
 * "Connect AI", /connect inside relay (or `relay login claude` for a Claude plan). Said the same way in `help login`,
 * `help login claude` and a mistyped `login`, now that the words no longer need a table of three sign-ins.
 */
export const CONNECT_AI_ELSEWHERE = `To connect AI, use /login inside ${APP_NAME}, or run ${APP_NAME} login claude for a Claude Pro or Max plan.`;

/** `relay arch` (D-91), which exists only while the self model is on: with it off, `relay arch` is a prompt as before. */
export const ARCH_COMMAND_SPECS: readonly CommandSpec[] = [
	{
		path: ["arch"],
		usage: "arch [diff <a> <b>] [--json]",
		summary: "Show how this Relay is put together: its prompts, tools, routing, memory, agents, checks and budgets",
		description:
			"Reads relay.arch, the one versioned file that describes Relay's own architecture, as it was built into this version. Every change to the architecture is a change to that file. --json prints the file itself.",
	},
	{
		path: ["arch", "diff"],
		usage: "arch diff <a> <b>",
		summary: "Say what changed in the architecture between two relay.arch files",
		description:
			"Each of a and b is a relay.arch.json file, a git revision of the harness that has one at its root, or installed for this Relay's own.",
		examples: ["arch diff origin/main HEAD", "arch diff installed relay.arch.json"],
	},
];

/** `relay skills` (D-94), which exists only while teaching is switched on: with it off, `relay skills` is a prompt as before. */
export const SKILLS_COMMAND_SPECS: readonly CommandSpec[] = [
	{
		path: ["skills"],
		usage: "skills pack <name> [--skill <name>]... [--out <dir>] [--json]",
		summary: "Build a skill pack any agent can load",
	},
	{
		path: ["skills", "pack"],
		usage: "skills pack <name> [--skill <name>]... [--out <dir>] [--json]",
		summary: "Build a skill pack, in the Agent Skills format, from accepted skills",
		description:
			"Writes <name>/ here, or in --out: skill-pack.json, which lists each skill with its files' sha256, and skills/<skill>/SKILL.md with every file the skill ships. Without --skill it packs Relay's base skills; --skill names one (repeatable), your own skill by that name when you have one. Relay loads a pack with package install <dir>; any agent that reads Agent Skills loads a folder under skills/.",
		options: [
			"--skill <name>  Pack this skill (repeatable); without it, every base skill",
			"--out <dir>     Write the pack in this folder instead of here",
			"--json          Print the pack's folder and manifest as JSON",
		],
		examples: [
			"skills pack relay-base",
			"skills pack my-tools --skill websearch --skill skill-creator --out ~/packs",
		],
	},
];

/** `relay me` (D-96), which exists only while the client model is on: with it off, `relay me` is a prompt as before. */
/** `relay queue runnable` (D-100), only while RELAY_META_UNDERSTAND is on. */
export const QUEUE_RUNNABLE_SPECS: readonly CommandSpec[] = [
	{
		path: ["queue", "runnable"],
		usage: "queue runnable [--rebuild] [--json]",
		summary: "Show whether this repository's own checks run in a clean machine, and try it again",
		description:
			"Relay sets the repository up once in a clean E2B machine, keeps a snapshot of it, and runs each of its checks there: in your own E2B account when E2B_API_KEY is set, otherwise in Relay's sandboxes when you are signed in and your plan includes them. A check that needs your relay env values, the blueprint's secrets or its services is tried once more in a clean checkout on this machine, with them; no value is written down. When the setup or a check fails, the fast model reads the output and repairs the setup once. The checks that pass are the clean checks each task's attempts get; one that fails is left out with its reason. It is tried again when a lockfile, a setup file or the blueprint's setup changes, and one older snapshot is kept. Without flags, prints what was found, where, what it cost, and whether it is still up to date.",
		options: [
			"--rebuild  Try it again now, whatever changed, on the models and sandboxes your plan gives",
			"--json     Print what is kept, as JSON",
		],
		examples: ["queue runnable", "queue runnable --rebuild"],
	},
];

export const ME_COMMAND_SPECS: readonly CommandSpec[] = [
	{
		path: ["me"],
		usage: "me [--all] [--json]",
		summary: "Show what Relay knows about you, each fact with where it came from",
		description:
			"Relay learns how you like to work from what you tell it in chat, your About you answers, and what happens to its pull requests. It gives the facts it is surest of to its plans and chats. Everything stays on this computer.",
		options: [
			"--all   Every project's facts, and the ones replaced by something newer",
			"--json  Print the facts as JSON",
		],
		examples: ["me", "me forget 2", "me keep 1", "me forget --all"],
	},
	{
		path: ["me", "keep"],
		usage: "me keep <n>",
		summary: "Let Relay use a fact that waits for you",
	},
	{
		path: ["me", "forget"],
		usage: "me forget <n|--all>",
		summary: "Forget one fact, or everything Relay knows about you",
	},
];

/** `relay workflow` (D-97), which exists only while workflows are switched on: with them off, it is a prompt as before. */
export const WORKFLOW_COMMAND_SPECS: readonly CommandSpec[] = [
	{
		path: ["workflow"],
		usage: "workflow <list|add|run|show|history>",
		summary: "Saved workflows: plans that run again on a schedule, on an issue label, or when you ask",
		description:
			"A workflow is a file in .relay/workflows/<name>.yaml: when it runs, what each run does (a request to plan, tasks as written, or the open issues with a label), its budget, the checks it adds and how its pull requests open. Each run becomes an ordinary queue plan whose tasks name the workflow. After a few runs Relay may propose a change to the file; it waits on the panel's Learning page for Keep or Forget. /workflow in the chat takes the same verbs.",
	},
	{
		path: ["workflow", "list"],
		usage: "workflow list [--json]",
		summary: "List the repository's workflows, when each runs next and how its last run went",
	},
	{
		path: ["workflow", "add"],
		usage: "workflow add <name> (--template <nightly|weekly|on-label> | [--schedule <when> | --label <label>] <what each run asks>)",
		summary: "Write a new workflow from a template or a short prompt",
		options: [
			"--template <name>  nightly, weekly or on-label",
			'--schedule <when>  Run it on a cron schedule such as "0 2 * * *", or "every 6h"',
			"--label <label>    Run it when open issues get this label",
		],
		examples: [
			"workflow add nightly --template nightly",
			'workflow add flaky --schedule "0 3 * * *" Find a flaky test and make it reliable',
		],
	},
	{
		path: ["workflow", "run"],
		usage: "workflow run <name> [--no-start]",
		summary: "Run a workflow now: its tasks join the queue, and the queue starts",
		options: ["--no-start  Add its tasks and leave them queued"],
	},
	{
		path: ["workflow", "show"],
		usage: "workflow show <name> [--json]",
		summary: "Say what a workflow does, and the change Relay proposes to it",
	},
	{
		path: ["workflow", "history"],
		usage: "workflow history <name> [--json]",
		summary: "List a workflow's runs and how their tasks went",
	},
];

/** `relay router` (D-101), which exists only while the router is switched on: with it off, it is a prompt as before. */
export const ROUTER_COMMAND_SPECS: readonly CommandSpec[] = [
	{
		path: ["router"],
		usage: "router [--json]",
		summary: "Show how Relay starts tasks here: one attempt or several at once, and what it learned about which win",
		description:
			"Relay can work a task with one attempt or several at once, its own and Claude Code's, and keep the result that passes its checks. The router decides which, from what tasks of the same kind and difficulty did in this repository, and from Relay's starting table until enough have finished. It relearns every week, and says what it learned once: in the chat, the Relay window or the panel, wherever you look first. Everything stays on this computer.",
		options: ["--json  Print the table, and which harnesses can be used here, as JSON"],
		examples: ["router", "router learn", "router learn --import bench-outcomes.jsonl", "router allow codex"],
	},
	{
		path: ["router", "learn"],
		usage: "router learn [--import <file>]...",
		summary: "Rebuild this repository's router table now, after importing benchmark results",
		options: [
			"--import <file>  A JSONL file of results from Relay's benchmark runs, kept for every repository here and counted for less than this repository's own (repeatable)",
		],
	},
	{
		path: ["router", "allow"],
		usage: "router allow <claude-code|codex|a harness you declared>",
		summary:
			"Let Relay start Claude Code, Codex or a harness you declared on this machine before it has won on Relay's exam",
	},
	{
		path: ["router", "disallow"],
		usage: "router disallow <claude-code|codex|a harness you declared>",
		summary: "Take back what router allow let Relay start",
	},
];

/** How every task verb's help says a task is named. */
const TASK_NAMES = `A task is named by its id, its name, its issue number or its pull request's number, as ${APP_NAME} status shows it.`;

/**
 * The task verbs (V1 of the redesign, Main §10): one thing each, plain output, --json on every one. `stop` keeps its
 * place among the agent commands, since it stops either.
 */
export const TASK_VERB_SPECS: readonly CommandSpec[] = [
	{
		path: ["status"],
		usage: "status [--json]",
		summary: "Show this repository's tasks: what needs you, then what runs, waits and is queued",
		brief: "What needs you here, then what runs, waits and is queued",
		description: `One row per task, the ones that need you first, each with the command that moves it on. The background service moved to ${APP_NAME} service status.`,
	},
	{
		path: ["watch"],
		usage: "watch [task] [--json]",
		summary: "Follow a task's log as it happens, until it needs you or is done",
		description: `${TASK_NAMES} Without a task it follows every running task here, until none is running. --json prints one JSON object a line.`,
	},
	{
		path: ["log"],
		usage: "log <task> [--json]",
		summary: "Show everything a task did, with every command Relay ran and its exit code",
		description: TASK_NAMES,
	},
	{
		path: ["answer"],
		usage: "answer <task> <text> [--json]",
		summary: "Answer the question an agent asked on a task",
		description: `${TASK_NAMES} A number picks that choice of the question. The answer is kept beside the queue, on this machine.`,
		examples: ['answer 230 "UTC, and say so in the export header"', "answer upload-limits 1"],
	},
	{
		path: ["why"],
		usage: "why <task> [--json]",
		summary: "Say why these agents, why this pick, and what was proven and what was not",
		brief: "Why these agents and this pick; what was proven, what was not",
		description: `${TASK_NAMES} Every line comes from the task's records; --json prints them.`,
	},
	{
		path: ["diff"],
		usage: "diff <task> [--json]",
		summary: "Show a task's change against the base branch",
		description: `${TASK_NAMES} A stopped task shows the closest work Relay kept.`,
	},
	{
		path: ["open"],
		usage: "open <task> [--json]",
		summary: "Open a task's pull request in the browser",
		description: TASK_NAMES,
	},
	{
		path: ["merge"],
		usage: "merge <task> [--json]",
		summary: "Merge a proven task's pull request, squashed",
		description: `${TASK_NAMES} Only a proven task with a pull request is merged, with your GitHub sign-in (gh, GH_TOKEN or GITHUB_TOKEN); GitHub says when it will not.`,
	},
	{
		path: ["retry"],
		usage: "retry <task> [--limit <usd> | --no-limit] [--json]",
		summary: "Run a stopped task again",
		description: `${TASK_NAMES} --limit goes on from a task's spend limit on Relay's models with a higher one, and --no-limit with none; either holds for this task only (paid plans).`,
	},
	{
		path: ["resume"],
		usage: "resume <agent> [--json]",
		summary: "Start a stopped agent again, in the background",
		description: `The agent goes on from its saved chat. ${APP_NAME} attach <agent> opens it.`,
	},
	{
		path: ["snapshot"],
		usage: "snapshot [--rebuild | --add <package> | --allow-failing [test ...]] [--json]",
		summary: "Build or check the clean machine this repository's checks run in",
		description: `The same as ${APP_NAME} queue runnable: whether the repository's own checks run in a clean machine, and --rebuild to try again now. --add puts a package in it (an apt-get package, or webkit, chromium or firefox); --allow-failing lets the tests that fail on main fail, or the ones named. Both are written into .relay/blueprint.yaml.`,
		examples: ["snapshot", "snapshot --add webkit", "snapshot --allow-failing"],
	},
	{
		path: ["lessons"],
		usage: "lessons [accept <n> [new wording] | drop <n>] [--json]",
		summary: "Accept or drop what Relay learned",
		description:
			"Lists the lessons waiting for you, numbered, then the active ones. accept lets a waiting one in, in your own words when you add them; drop takes one out (remove does too). With the meta-harness on, this repository's active lessons are written to its AGENTS.md, with CLAUDE.md kept in sync, and every agent on every task here is told them.",
		examples: [
			"lessons",
			"lessons accept 1",
			'lessons accept 2 "Use the Redis client from lib/redis."',
			"lessons drop 3",
		],
	},
];

/**
 * What `relay help` shows first: the eight commands of a task's whole life, then signing in, the checks and the update
 * (decision 20, 1 Nov 2026: the shell's core matches the chat's command set). Everything else is in `relay help --all`.
 */
export const CORE_COMMAND_NAMES: readonly string[] = [
	"init",
	"queue",
	"status",
	"watch",
	"answer",
	"why",
	"merge",
	"retry",
	"login",
	"doctor",
	"update",
];

export const COMMAND_SPECS: readonly CommandSpec[] = [
	{
		path: ["help"],
		usage: "help [command]",
		summary: "Show command help",
	},
	{
		path: ["agents"],
		usage: "agents",
		summary: "Search and open sessions",
	},
	{
		path: ["list"],
		usage: "list [--all] [--json]",
		summary: "List agents",
		options: ["-a, --all  Include saved agents", "--json      Print JSON"],
	},
	{
		path: ["attach"],
		usage: "attach <agent> | attach <task> [agent]",
		summary: "Attach the interactive UI to an agent, or follow a task and open one of its agents' own screen",
	},
	{
		path: ["stop"],
		usage: "stop <task|agent> [--json]",
		summary: "Stop a task, its branch kept, or an agent",
		description: `${TASK_NAMES} A running task stops at the end of its agents' turns and comes off the queue; its branch is kept. A word that names no task here stops the agent of that name, as before.`,
	},
	{
		path: ["rename"],
		usage: "rename <agent> <name> [--json]",
		summary: "Rename an agent",
	},
	{
		path: ["send"],
		usage: "send [--from <agent>] <agent> <message>",
		summary: "Send a message to an agent",
		options: [
			"--from <agent>  Identify the sending agent",
			"--steer         Deliver as steering when the agent is busy",
			"--follow-up     Queue the message after the current turn",
			"--json          Print JSON",
		],
	},
	{
		path: ["schedule"],
		usage: "schedule <list|add|edit|cancel>",
		summary: "Manage prompts that run later or on a recurring schedule",
	},
	{
		path: ["schedule", "list"],
		usage: "schedule list [--all] [agent] [--json]",
		summary: "List scheduled prompts",
	},
	{
		path: ["schedule", "add"],
		usage: "schedule add <agent> <schedule> [--label <text>] -- <message>",
		summary: "Schedule a prompt",
		description:
			"The schedule may be a cron expression or a supported one-time schedule. A label names it in schedule list, relay panel and, when sync is on, relayevals.com, which sees the label and never the message.",
		options: ["--label <text>  One line of at most 200 characters naming the schedule"],
		examples: [
			`schedule add worker "0 9 * * 1-5" -- "Check open work"`,
			`schedule add worker "0 9 * * 1-5" --label "Morning check" -- "Check open work"`,
		],
	},
	{
		path: ["schedule", "edit"],
		usage: "schedule edit <job-id> --label <text>",
		summary: "Name a scheduled prompt, or clear its name",
		description:
			"Sets the label schedule list shows. An empty label clears it. The label is sent with sync (relay remote on); the message never is.",
		options: ["--label <text>  One line of at most 200 characters; empty clears it"],
		examples: [`schedule edit 0f8b5a52-3c1e-4b9e-9a51-2f1f0c7d9e11 --label "Morning check"`],
	},
	{
		path: ["schedule", "cancel"],
		usage: "schedule cancel <job-id>",
		summary: "Cancel a scheduled prompt",
	},
	{
		path: ["init"],
		usage: "init [--repo <owner/name | url>] [--blueprint] [--yes]",
		summary: "Connect a repository, cloning a public GitHub one when asked, then set it up",
		brief: "Connect a repository and set it up",
		description:
			"At a terminal it asks which repository: this directory, when it is a git repository, or a clone from GitHub. A clone goes to ~/.relay/agent/repos/<owner>/<name>: the latest commit first, the rest of its history fetched in the background. A clone already there is used as it is, and a folder there that is not that repository is refused. Then it offers to set the repository up as the first queue run does: work out how to install, test, lint and build it, try each command once, and write .relay/blueprint.yaml. Only public repositories on github.com can be cloned for now.",
		options: [
			"--repo <repo>       Clone owner/name, https://github.com/owner/name or git@github.com:owner/name.git",
			"--blueprint         Set it up without asking",
			"-y, --yes           Ask nothing: without --repo, use this directory's repository",
		],
		examples: ["init", "init --repo acme/api", "init --repo https://github.com/acme/api --blueprint --yes"],
	},
	{
		path: ["queue"],
		usage: "queue <add|suggest|plan|list|rm|run|stop|pause|resume|retry|priority|move|budget|split|cancel|message|quarantine|unquarantine|policy|prune>",
		summary: "Turn a backlog of tasks into verified branches and pull requests",
		description:
			"Each task runs on its own branch, relay/<slug>. The repository's test, lint and build are re-run on the final commit, in a fresh Relay sandbox when this machine is signed in and in a clean checkout otherwise; a task that fails twice is set aside and the queue moves on.",
	},
	{
		path: ["queue", "add"],
		usage: "queue add <text | #issue | --from-label <label>> [--priority high|normal|low] [--after <id>] [--turns <n>] [--usd <amount>]",
		summary: "Add a task, a GitHub issue, or every open issue with a label",
		options: [
			"--priority <p>      high, normal (default) or low; issues read priority:high and priority:low labels",
			"--after <id>        Start from that task's branch once it is verified",
			"--turns <n>         Assistant turns per attempt (default: 80)",
			"--usd <amount>      Model spend per attempt, in US dollars",
			"--from-label <l>    Import every open issue carrying the label",
		],
		examples: [
			'queue add "Fix the session expiry off-by-one"',
			"queue add '#42' --priority high",
			"queue add --from-label relay",
		],
	},
	{
		path: ["queue", "suggest"],
		usage: "queue suggest [--pick <n>]",
		summary: "Suggest three first tasks for the repository, and add the one you choose",
		description:
			"Suggestions come from what setup found (failing tests, lint errors), open GitHub issues labelled good first issue, help wanted or bug without a linked pull request, a coverage report the repository already has, and TODO and FIXME notes. Anything touching a path the blueprint's scope denies is left out. At a terminal it asks which to add, or takes your own task instead; the choice is only queued, and nothing runs until `queue run`.",
		options: ["--pick <n>          Add the nth suggestion without asking"],
		examples: ["queue suggest", "queue suggest --pick 1"],
	},
	{
		path: ["queue", "plan"],
		usage: "queue plan <request | --file <path>> [--dry-run] [--verbose] [--priority high|normal|low] [--after <id>] [--turns <n>]",
		summary: "Have the planner split a request into tasks, then add them",
		description:
			"The planner (models.tiers.decider in settings) reads the request, the blueprint, AGENTS.md and the tracked files, and answers with tasks: each has a brief, done-criteria, a size, a risk and the model it suggests. The plan is printed, then added. --verbose also prints why each task would get its model.",
		options: [
			"--file <path>       Read the request from a file",
			"--dry-run           Print the plan and add nothing",
			"--verbose           Also print why each task would get its model",
			"--priority <p>      high, normal (default) or low",
			"--after <id>        Start the plan's first tasks from that task's branch once it is verified",
			"--turns <n>         Assistant turns per attempt (default: 80)",
		],
		examples: ['queue plan "Add rate limiting to the public API"', "queue plan --file overnight.md --dry-run"],
	},
	{
		path: ["queue", "list"],
		usage: "queue list [--json] [--verbose]",
		summary: "List the queue in the order it runs",
		options: ["--json     Print JSON", "--verbose  Also show the model size each task was given"],
	},
	{
		path: ["queue", "rm"],
		usage: "queue rm <id>",
		summary: "Take a task off the queue",
	},
	{
		path: ["queue", "run"],
		usage: "queue run [--unattended] [--until <time>] [--spend-cap <usd>] [--verbose]",
		summary: "Work the queue until it is empty, the time is up, or the spend cap is reached",
		description:
			"At a terminal, a queue's first task shows its contract before it runs: what makes it done, its budgets, its branch and what comes back. Before its first try, each task is given the strong or the fast model by the suitability table, and keeps it (models in settings). The planner is asked at decision points and reviews each verified task and the run, spending up to models.deciderShare of --spend-cap, 15 percent by default.",
		options: [
			"--unattended        Keep working in the background after this terminal closes",
			"--until <time>      Start no new attempt after 07:00, 8h from now, or 2026-09-16T07:00",
			"--spend-cap <usd>   Start no new attempt once model spend reaches this",
			"--verbose           Also print why each task got its model, the policy version, and where its files are",
		],
	},
	{
		path: ["queue", "stop"],
		usage: "queue stop",
		summary: "Stop the run working the queue; its running attempts go back to the queue",
	},
	{
		path: ["queue", "pause"],
		usage: "queue pause [--now] [reason]",
		summary: "Stop the queue taking new tasks; a running run finishes its current attempts",
		options: [
			"--now               Also stop each running attempt at the end of its turn; the next run resumes its session",
		],
	},
	{
		path: ["queue", "resume"],
		usage: "queue resume",
		summary: "Let a paused queue take tasks again; an attempt still pausing goes on",
	},
	{
		path: ["queue", "retry"],
		usage: "queue retry <id> [--turns <n>] [--usd <amount>] [--note <text>]",
		summary: "Give a task that was set aside one more try, optionally with more budget and a note",
		options: [
			"--turns <n>         Raise the turn budget for the attempt",
			"--usd <amount>      Set a spend budget for the attempt",
			"--note <text>       What changed, told to the attempt",
		],
		examples: ['queue retry t0003 --turns 120 --note "The staging key is set now"'],
	},
	{
		path: ["queue", "priority"],
		usage: "queue priority <id> <high|normal|low>",
		summary: "Change a waiting task's priority",
	},
	{
		path: ["queue", "move"],
		usage: "queue move <id> (--before <id> | --top | --bottom)",
		summary: "Reorder a queued task",
		description:
			"--before puts the task just ahead of another queued task and gives it that task's priority; --top and --bottom move it within its own priority.",
		options: [
			"--before <id>       Run just before that queued task",
			"--top               Run first among tasks of its priority",
			"--bottom            Run last among tasks of its priority",
		],
		examples: ["queue move t0007 --before t0003", "queue move t0004 --top"],
	},
	{
		path: ["queue", "budget"],
		usage: "queue budget <id> [--turns <n>] [--usd <amount>]",
		summary: "Change a task's turn or spend budget; a running attempt gets it at the end of its turn",
		options: [
			"--turns <n>         Assistant turns per attempt",
			"--usd <amount>      Model spend per attempt, in US dollars",
		],
		examples: ["queue budget t0003 --turns 120 --usd 4"],
	},
	{
		path: ["queue", "split"],
		usage: "queue split <id> <part> <part> [<part>...]",
		summary: "Replace a waiting task with parts that run one after another",
		description:
			"Each part becomes a task with the original's priority and budgets, told it is one part of the original. Tasks that built on the original build on the last part.",
		examples: ['queue split t0005 "Add the CSV export" "Add the JSON export"'],
	},
	{
		path: ["queue", "cancel"],
		usage: "queue cancel <id> [--note <text>]",
		summary: "Take a task off the queue; a running attempt is stopped at the end of its turn",
		options: ["--note <text>       Why, kept with the task and in the run report"],
	},
	{
		path: ["queue", "message"],
		usage: "queue message <id> <text>",
		summary: "Tell a running task's session something; it reads it at the end of its turn",
		examples: ['queue message t0003 "The staging key is in .env.staging now"'],
	},
	{
		path: ["queue", "quarantine"],
		usage: "queue quarantine [reason]",
		summary: "Stop the queue and keep it stopped until the quarantine is lifted",
		description:
			"Pauses the queue, stops the run working it (its running attempts go back to the queue), and refuses resume and run until relay queue unquarantine.",
	},
	{
		path: ["queue", "unquarantine"],
		usage: "queue unquarantine",
		summary: "Lift a quarantine, so the queue can run again",
	},
	{
		path: ["queue", "policy"],
		usage: "queue policy [--turns <n>] [--usd <amount>] [--day-usd <amount>] [--autonomy <level>] [--clear]",
		summary: "Show or set this repository's ceilings, which stay at or below this computer's limits",
		description:
			"Without flags, prints the ceilings in force and the layer that sets each. Flags change only what they name. Budgets above a ceiling are refused, and a run stops starting tasks once today's spend reaches the daily ceiling (UTC). Autonomy propose opens draft pull requests; deliver, the default, opens ready ones.",
		options: [
			"--turns <n>         Most assistant turns an attempt may have",
			"--usd <amount>      Most an attempt may spend, in US dollars",
			"--day-usd <amount>  Most this repository's runs may spend in a UTC day",
			"--autonomy <level>  propose or deliver",
			"--clear             Remove this repository's ceilings",
		],
		examples: ["queue policy --turns 100 --day-usd 20", "queue policy --autonomy propose"],
	},
	{
		path: ["queue", "prune"],
		usage: "queue prune [--days <n>] [--dry-run]",
		summary: "Delete finished runs, their reports, and the sessions of finished tasks older than a number of days",
		description:
			"The newest run, runs that never finished, and the sessions of tasks that were set aside are kept. Without --days, this computer's retention (relay policy --retention-days) is used.",
		options: [
			"--days <n>          Delete what is older than this",
			"--dry-run           Say what would go, and delete nothing",
		],
	},
	...(understandEnabled() ? QUEUE_RUNNABLE_SPECS : []),
	{
		path: ["blueprint"],
		usage: "blueprint [verify|edit|commit]",
		summary: "Show the repository's .relay/blueprint.yaml and what this machine has verified of it",
		description:
			"Without a command, prints where the file is, whether it is committed, what it holds, and which of its commands have passed on this machine. The blueprint is the main checkout's, the one relay queue run reads. Browser tests listed in it are recorded, not run: a browser suite is a check only when it is also listed under test.",
	},
	{
		path: ["blueprint", "verify"],
		usage: "blueprint verify",
		summary: "Run every command in a clean checkout of the base branch, as the panel's Verify now does",
		description:
			"Prints one timed line per command as it completes and stops at the first that fails. The result is kept in setup.json beside the queue. A command that passes counts as verified on this machine; one that fails stays a check until you change it.",
	},
	{
		path: ["blueprint", "edit"],
		usage: "blueprint edit",
		summary: "Open the blueprint in $VISUAL or $EDITOR, then say whether it still loads",
		description:
			"Without an editor set, prints the file's path. After the editor closes, names any field the file's reader passed over, or why it refuses the file, and which commands are not checks here until they pass.",
	},
	{
		path: ["blueprint", "commit"],
		usage: "blueprint commit [--yes]",
		summary: "Commit .relay/blueprint.yaml alone on the current branch, after showing the change",
		description:
			"Commits only the blueprint, whatever else is staged or changed, with the repository's own hooks. It never pushes. It refuses on a detached HEAD, when git ignores the file, when the file has no changes, and when it does not load.",
		options: ["-y, --yes  Commit without asking, for scripts"],
	},
	{
		path: ["policy"],
		usage: "policy [--turns <n>] [--usd <amount>] [--day-usd <amount>] [--month-usd <amount>] [--autonomy <level>] [--retention-days <n>] [--learning-ablation on|off] [--clear]",
		summary: "Show or set the limits every queue on this computer is held to",
		description:
			"Without flags, prints the policy. Flags change only what they name. Days and months are UTC. A repository's own ceilings (relay queue policy) may only be lower.",
		options: [
			"--turns <n>             Most assistant turns an attempt may have",
			"--usd <amount>          Most an attempt may spend, in US dollars",
			"--day-usd <amount>      Most every queue together may spend in a day",
			"--month-usd <amount>    Most every queue together may spend in a month",
			"--autonomy <level>      propose (draft pull requests) or deliver (ready ones)",
			"--retention-days <n>    Days a queue keeps finished runs and sessions; runs prune at start",
			"--learning-ablation on|off  Split each task between the learning arms (off, on, frozen) to measure whether learning helps",
			"--clear                 Remove every ceiling",
		],
		examples: ["policy --day-usd 50 --month-usd 500", "policy --autonomy propose --retention-days 30"],
	},
	{
		path: ["learning"],
		usage: "learning <list|history|snapshot|snapshots|restore|forget|pause|resume>",
		summary: "Read and manage what refine has learned on this machine",
		description:
			"Covers the global harness state in the agent directory. Nothing records whether a refinement helped, so history shows what each one expected.",
	},
	{
		path: ["learning", "list"],
		usage: "learning list [--json]",
		summary: "List the prompt notes, memories, skills and subagents refine has written",
	},
	{
		path: ["learning", "history"],
		usage: "learning history [--json]",
		summary: "List recent refinements, newest first, with what each expected",
	},
	{
		path: ["learning", "snapshot"],
		usage: "learning snapshot [label]",
		summary: "Save a copy of what has been learned, to go back to later",
	},
	{
		path: ["learning", "snapshots"],
		usage: "learning snapshots",
		summary: "List saved snapshots, newest first",
	},
	{
		path: ["learning", "restore"],
		usage: "learning restore <id>",
		summary: "Put a snapshot back; what it replaces is snapshotted first",
	},
	{
		path: ["learning", "forget"],
		usage: "learning forget <prompt|memory|skill|subagent> <id>",
		summary: "Remove one learned entry",
	},
	{
		path: ["learning", "pause"],
		usage: "learning pause",
		summary: "Turn automatic refinement off; what was learned stays in use",
	},
	{
		path: ["learning", "resume"],
		usage: "learning resume",
		summary: "Turn automatic refinement back on",
	},
	...(selfModelEnabled() ? ARCH_COMMAND_SPECS : []),
	...(teachingEnabled() ? SKILLS_COMMAND_SPECS : []),
	...(clientModelEnabled() ? ME_COMMAND_SPECS : []),
	...(workflowsEnabled() ? WORKFLOW_COMMAND_SPECS : []),
	...(metaRouterEnabled() ? ROUTER_COMMAND_SPECS : []),
	{
		path: ["plan"],
		usage: "plan [--json] [--refresh]",
		summary: "Show the plan this machine is on, what it allows and its cloud time",
		description: SIGN_IN_FIRST
			? `The agent asks relayevals.com which plan your Relay account is on, keeps the answer for an hour, and keeps using it for three days when it cannot ask. Sessions ask in the background when they start and before a turn, whenever the answer is older than that, and never wait for it. A machine that is not signed in runs as Free, and is asked to sign in before its first task (${APP_NAME} login). Besides the sign-in and the plan, Relay sends only anonymous usage counts; see relayevals.com/privacy.`
			: `The agent asks relayevals.com which plan your Relay account is on, keeps the answer for an hour, and keeps using it for three days when it cannot ask. Sessions ask in the background when they start and before a turn, whenever the answer is older than that, and never wait for it. A machine that is not signed in runs as Free, and is asked to sign in once it has done $20 of model work (${APP_NAME} login). Besides the sign-in and the plan, Relay sends only anonymous usage counts; see relayevals.com/privacy.`,
		options: [
			"--json     Print the answer, and how old this machine's copy of it is",
			"--refresh  Ask now rather than using the hour-old answer, e.g. right after paying",
		],
		examples: ["plan", "plan --refresh", "plan --json"],
	},
	{
		path: ["plans"],
		usage: "plans [--json] [--refresh]",
		summary: "The plan you're on this month, and every plan side by side",
		description:
			"Prints the plan this machine is on with this month's cloud time (sandbox minutes on older plans), your credits when your account has them, and your own Claude and ChatGPT plan usage as %, then Free, Pro, Team and Enterprise side by side with Relay's prices. At a terminal on Free it ends with one choice, Upgrade or stay; a script gets the command to run instead. Columns drop from the right in a narrow terminal. relay plan is the longer account of the same answer.",
		options: [
			"--json     Print the plan, every plan's limits, minutes and price, and the AI usage %",
			"--refresh  Ask relayevals.com now rather than using the hour-old answer",
		],
		examples: ["plans", "plans --json"],
	},
	{
		path: ["upgrade"],
		usage: "upgrade [pro|team] [--yearly|--monthly] [--pack] [--no-wait] [--json]",
		summary: "Pick a plan, open checkout in your browser, and wait for it to start",
		description:
			"At a terminal, a bare relay upgrade lists Pro yearly, Pro monthly and Team with Relay's prices; the pick opens checkout on relayevals.com, and the command waits, asking for the plan every few seconds, until it changes (Esc stops waiting), then prints what the new plan changed. A machine not signed in to Relay is signed in first, in the terminal, so the plan reaches it; a script or CI is refused instead. Nothing is bought in the terminal: the page states the price, takes the payment through Polar, and starts the free trial instead when the account has never used it. For two hours afterwards the machine asks for its plan again whenever its answer is more than a minute old, so the new plan applies as soon as the checkout is done.",
		options: [
			"--yearly   Ask for the yearly price (monthly otherwise)",
			"--monthly  Ask for the monthly price",
			"--pack     A one-time cloud pack: the $10 top-up ($10 of credits, 70 cloud minutes) once credits are on, else 500 sandbox minutes",
			"--no-wait  Open the page and end, without waiting for the plan to change",
			"--json     Print the link and the plan this machine is on now; never waits",
		],
		examples: ["upgrade", "upgrade pro --yearly", "upgrade team", "upgrade --no-wait"],
	},
	{
		path: ["team"],
		usage: "team [--json] [--refresh]",
		summary: "Your team: seats, the cloud pool this month and the limits every member is held to",
		description:
			"Read-only. Prints what this machine already asks relayevals.com for: the team's name and seats, the pooled cloud time this month, and the team's limits, which no member can loosen. The roster, caps, the policy and invites are changed on relayevals.com, and the command prints the link.",
		options: [
			"--json     Print the team, its pool, its limits and the answer's age",
			"--refresh  Ask relayevals.com now rather than using the hour-old answers",
		],
		examples: ["team", "team --json"],
	},
	{
		path: ["agents", "list"],
		usage: "agents list [--json]",
		summary: "The agent CLIs Relay can run here: claude, codex and your own",
		description:
			"Lists claude and codex, installed or not and signed in or not, with each plan's usage as %, and every CLI you declared (meta.harnesses). Relay never reads, stores or proxies these logins. `agents` on its own still opens the sessions view.",
		examples: ["agents list", "agents list --json"],
	},
	{
		path: ["agents", "add"],
		usage: "agents add [claude|codex] [--json]",
		summary: "Install an agent CLI after asking, then run its own login in this terminal",
		description:
			"Without a name, the first of claude and codex that is not connected. A missing one is installed with npm after asking; then the vendor's own login runs in this terminal and Relay only waits for it to end. With nobody at the terminal it prints the commands to run and changes nothing. A CLI of your own is declared, not added: docs/queue.md.",
		examples: ["agents add", "agents add codex"],
	},
	{
		path: ["topup"],
		usage: "topup [--no-wait]",
		summary: "Add credits for Relay's models: opens the top-up page and waits for them to arrive",
		description:
			"Opens relayevals.com/topup in your browser, where you pick $10, $25, $50 or $100 of credits (a credit is a dollar; top-ups never expire and are used after your monthly credits). Credits pay for Relay's models; each top-up also adds 70 minutes of cloud time for every $10. Nothing is bought in the terminal and nothing about this machine is in the link. The command waits until the credits arrive (Ctrl+C stops waiting; a top-up paid later still arrives), says how much was added, and starts a task that was waiting for credits.",
		options: ["--no-wait  Open the page and end, without waiting for the credits"],
		examples: ["topup", "topup --no-wait"],
	},
	{
		path: ["downgrade"],
		usage: "downgrade",
		summary: "Open your Billing page on relayevals.com, where invoices and cancelling are",
		description:
			"Cancelling keeps the plan until the period already paid for ends, and the agent keeps working afterwards on Free.",
	},
	{
		path: ["login"],
		usage: "login [claude]",
		brief: "Sign in to your Relay account (free)",
		summary: SIGN_IN_FIRST
			? "Sign this machine in to your Relay account (free; asked for before your first task)"
			: "Sign this machine in to your Relay account (free; asked for after $20 of work)",
		description: SIGN_IN_FIRST
			? `Your Relay account. ${APP_NAME} login opens the sign-in page on relayevals.com with a one-time code filled in, for signing in with GitHub, Google, Agent ID or an email link, on this or any other device. It links this machine to your account, so your plan and machines show up at relayevals.com. It is free, and Relay asks for it before your first task; a machine that already used Relay has seven days. Signed in or not, Relay sends only anonymous counts; see relayevals.com/privacy. A script or CI is told what to run instead. ${APP_NAME} logout signs the Relay account out.\n\n${CONNECT_AI_ELSEWHERE}`
			: `Your Relay account. ${APP_NAME} login opens the sign-in page on relayevals.com with a one-time code, for approving with GitHub on this or any other device. It links this machine to your account, so your plan and machines show up at relayevals.com. It is free, and Relay asks for it once this machine has done $20 of model work, counted on the machine. Signed in or not, Relay sends only anonymous counts; see relayevals.com/privacy. A script or CI is told what to run instead. ${APP_NAME} logout signs the Relay account out.\n\n${CONNECT_AI_ELSEWHERE}`,
		examples: ["login", "login claude"],
	},
	{
		path: ["login", "claude"],
		usage: "login claude",
		summary: "Connect AI: your Claude Pro or Max plan",
		description: `Runs Claude models on your Claude Pro or Max plan. Uses Claude's own sign-in on this computer when there is one, and opens Claude's sign-in page otherwise. Relay stores only a note that the plan is in use; Claude keeps the sign-in. /logout inside ${APP_NAME} stops using it.\n\nThis connects AI, the same as choosing Claude Pro/Max in /connect inside ${APP_NAME}. Your Relay account is ${APP_NAME} login.`,
	},
	{
		path: ["logout"],
		usage: "logout",
		summary: "Sign this machine out of Relay and revoke its token",
		description:
			"Asks relayevals.com to revoke this machine's sign-in token, then removes the account and its cached plan from this machine whatever the answer, and says whether the token was revoked. A signed-out machine runs as Free. Model providers stay signed in: /logout inside the agent removes those.",
	},
	{
		path: ["panel"],
		usage: "panel [--port <n>] [--no-open]",
		summary: "Open the local control panel: setup, queues, runs, spend and brakes",
		description: PANEL_DESCRIPTION,
		options: PANEL_OPTIONS,
	},
	{
		path: ["dashboard"],
		usage: "dashboard [--port <n>] [--no-open]",
		summary: "The same as panel: open the local control panel, or the one already running",
		description: `Another name for ${APP_NAME} panel, with the same options. ${PANEL_DESCRIPTION}`,
		options: PANEL_OPTIONS,
	},
	{
		path: ["remote"],
		usage: "remote <on|off|status>",
		summary: "Sync this machine with relayevals.com's control room, and optionally take commands from it",
		description:
			"Off until turned on. A background agent sends task titles, statuses, budgets, spend, run outcomes, a one-line reason for each task set aside, and indicators about every 30 seconds, and which AI providers, MCP servers and environment variables this machine has, by name and status; never a brief, a log, a diff, a file path, a command, a report, a prompt, a key or a value. With --control, commands sent from relayevals.com are applied through the same checks as relay panel, and each is written to the audit log; a key, token or variable typed there arrives encrypted so only this machine can read it. With --share-chats, it also lists this machine's chats: each one's title (from its name or first line), folder name, model, status, cost and times; never its messages, tool output, code, diffs or paths. relay panel and relay queue run start the agent again when sync is on.",
	},
	{
		path: ["remote", "on"],
		usage: "remote on [--control] [--share-chats] [--label <name>]",
		summary: "Turn sync on and start the background agent; without --control, commands are not applied",
		options: [
			"--control           Apply commands sent from relayevals.com",
			"--share-chats       Also list this machine's chats there, titles and numbers only",
			"--label <name>      How this machine is shown there, up to 60 characters",
		],
		examples: ["remote on", 'remote on --control --label "build box"', "remote on --share-chats"],
	},
	{
		path: ["remote", "off"],
		usage: "remote off [--forget | --share-chats]",
		summary: "Turn sync off and stop the background agent, or with --share-chats stop only the chat list",
		options: [
			"--forget            Also ask relayevals.com to delete this machine's snapshot and commands",
			"--share-chats       Stop listing this machine's chats; sync stays as it is",
		],
	},
	{
		path: ["remote", "status"],
		usage: "remote status",
		summary: "Show whether sync, control and the chat list are on, the last sync and its error, and the agent",
	},
	{
		path: ["test"],
		usage: "test browser <init|verify>",
		summary: "Set up and check deterministic browser tests",
	},
	{
		path: ["test", "browser"],
		usage: "test browser <init|verify>",
		summary: "Relay's deterministic Playwright profile",
		description:
			"Under the profile, every browser test runs with a fixed viewport, locale, time zone and colour scheme, no animations, a frozen clock, seeded random numbers, recorded third-party responses and no retries, so the same test gives the same result on every run.",
	},
	{
		path: ["test", "browser", "init"],
		usage: "test browser init [--no-install]",
		summary: "Add the profile to the Node project in this folder",
		description:
			"Writes playwright.config.ts, e2e/relay/profile.ts and an example test, pins @playwright/test with a test:browser script, and adds that script to the blueprint's tests.",
		options: ["--no-install  Change package.json without running the package manager"],
	},
	{
		path: ["test", "browser", "verify"],
		usage: "test browser verify [--runs <n>]",
		summary: "Run the browser suite several times and check that every run agrees",
		options: ["--runs <n>  How many runs, from 2 to 20 (default: 5)"],
	},
	...TASK_VERB_SPECS,
	{
		path: ["service"],
		usage: "service status [--json]",
		summary: "Show the background service",
	},
	{
		path: ["service", "status"],
		usage: "service status [--json]",
		summary: "Show background service status, and this repository's queue",
		description: `What ${APP_NAME} status showed before it showed the tasks: the background services on this machine, then this repository's queue. --json prints the services.`,
	},
	{
		path: ["doctor"],
		usage: "doctor [--fix] [--all] [--json] [--verbose]",
		brief: "Check installs, the background service and sign-ins",
		summary: "Check installs, the background service and sign-ins, and fix what it safely can",
		description:
			"Shows the copies of Relay on this machine, the background service (its version, its lock and who holds it, its socket), the sign-ins and where the logs are, with one line and one command for each problem. --fix ends a service that holds its lock but no longer answers, removes a dead socket, restarts an older idle service with this version, removes a second npm copy of Relay, and cleans up leftover services.",
		options: [
			"--fix   Fix what can be fixed without losing work",
			"--all   With --fix, also clean up after other Relay setups on this machine",
			"--json  Print JSON",
			"--verbose  Also list every background-service socket on this machine",
		],
	},
	{
		path: ["shutdown"],
		usage: "shutdown [--all] [--force] [--json]",
		summary: "Stop this Relay's agents and background service",
		description:
			"Stops the background service this Relay connects to, with its agents. Services from other Relay setups on this machine (another agent folder or temp folder) keep running unless you pass --all, which lists them and asks first. Without --force, an interactive confirmation is required. --force also kills unresponsive workers.",
		options: [
			"--all    Also stop background services from other Relay setups on this machine",
			"--force  Skip confirmation and kill unresponsive processes",
			"--json   Print JSON",
		],
	},
	{
		path: ["trust"],
		usage: "trust [dir] [--revoke]",
		summary: "Let a folder's own extensions, packages and command settings run",
		description:
			"A repository can name code in its .relay/agent: extensions, packages, and the npmCommand, shellPath and shellCommandPrefix settings. None of it runs until the folder is trusted. An interactive start asks; relay -p, the daemon and relay queue do not ask and leave it out. Trust is kept for the folder and that exact code: when any of it changes, it is asked about again. Trusting a repository also covers the copies relay queue checks out for its tasks, while their code is the same.",
		options: ["--revoke  Forget the trust for this folder"],
		examples: ["trust", "trust ~/src/api", "trust --revoke"],
	},
	{
		path: ["mcp"],
		usage: "mcp <add|login|logout|list|get|remove>",
		summary: "Manage user MCP servers",
	},
	{
		path: ["mcp", "add"],
		usage: "mcp add [<name>] --url <url> [--bearer-token-env-var <env>|--oauth|--no-auth] [--force]",
		summary: "Add an HTTP or stdio MCP server",
		description:
			"The name is optional: without one, it is made from the address (mcp.deepwiki.com → deepwiki). An older SSE address (…/sse) is swapped for the server's current one (…/mcp) when it answers there. With only --url, the server is asked what it needs before it is saved: one that answers is added as it is, one that offers a sign-in is added and signed in to here (the page opens in your browser; from a script, /mcp login does it later), and one that wants a token, or does not answer, is not added, with the reason. --bearer-token-env-var, --oauth or --no-auth says it instead. For stdio, use: mcp add <name> [--cwd <dir>] [--env CHILD=SOURCE] -- <command> [args...]",
	},
	{
		path: ["mcp", "login"],
		usage: "mcp login <name>",
		summary: "Sign in to an MCP server: opens its sign-in in your browser and waits",
		description:
			"The same sign-in relay mcp add runs for a server that signs in: it waits up to 10 minutes, Ctrl-C stops waiting and keeps the server, and it ends with the server's tools once it is connected. Run it at a terminal; a script is told to.",
		examples: ["mcp login higgsfield", "mcp login linear"],
	},
	{
		path: ["mcp", "logout"],
		usage: "mcp logout <name>",
		summary: "Remove an MCP server's sign-in, keeping the server",
	},
	{
		path: ["mcp", "list"],
		usage: "mcp list",
		summary: "List user MCP servers",
	},
	{
		path: ["mcp", "get"],
		usage: "mcp get <name>",
		summary: "Show a user MCP server",
	},
	{
		path: ["mcp", "remove"],
		usage: "mcp remove <name>",
		summary: "Remove a user MCP server",
	},
	{
		path: ["env"],
		usage: "env <set|list|rm>",
		summary: "Environment variables your product needs (DATABASE_URL…), for every chat and queue run",
		description:
			"Saved on this machine in environment.json (private to you), for all repositories or for one (--repo owner/name). Every chat and unattended queue run for the repository gets them from its next command: the Python kernel, its shell commands and the MCP servers it starts, with the repository's value over the global one and either over your shell's. They are never sent to a sandbox, and never used for Relay's own model sign-ins. relayevals.com's Connections page shows their names and can add or remove them; values never leave this machine unencrypted.",
	},
	{
		path: ["env", "set"],
		usage: "env set NAME [--repo owner/name]",
		summary: "Save a variable; the value is asked for, hidden, or read from stdin",
		description:
			'The value is never an argument, so it stays out of your shell\'s history. Pipe it in from a script: printf %s "$VALUE" | relay env set NAME.',
		options: ["--repo owner/name  Only for this GitHub repository (default: all repositories)"],
		examples: ["env set DATABASE_URL", "env set STRIPE_SECRET_KEY --repo octo/app"],
	},
	{
		path: ["env", "list"],
		usage: "env list",
		summary: "Show each variable's name, scope and when it was set; never its value",
	},
	{
		path: ["env", "rm"],
		usage: "env rm NAME [--repo owner/name]",
		summary: "Remove a variable",
		options: ["--repo owner/name  Remove it from this repository's scope (default: all repositories)"],
	},
	{
		path: ["package"],
		usage: "package <install|remove|list|update>",
		summary: "Manage capability packages",
		description: "Packages can provide extensions, skills, prompts, and themes.",
	},
	{
		path: ["package", "install"],
		usage: "package install <source> [--local]",
		summary: "Install a capability package",
		options: ["--local  Install into the current project instead of the user configuration"],
	},
	{
		path: ["package", "remove"],
		usage: "package remove <source> [--local]",
		summary: "Remove a capability package",
		options: ["--local  Remove from the current project configuration"],
	},
	{
		path: ["package", "list"],
		usage: "package list",
		summary: "List installed capability packages",
	},
	{
		path: ["package", "update"],
		usage: "package update [source]",
		summary: "Update capability packages",
	},
	{
		path: ["update"],
		usage: "update [--force]",
		summary: "Update Relay",
	},
	{
		path: ["model"],
		usage: "model list [search]",
		summary: "Inspect available models",
	},
	{
		path: ["model", "list"],
		usage: "model list [search]",
		summary: "List available models",
	},
	{
		path: ["session"],
		usage: "session export <file> [output]",
		summary: "Manage saved sessions",
	},
	{
		path: ["session", "export"],
		usage: "session export <file> [output]",
		summary: "Export a saved session to HTML",
	},
	{
		path: ["export"],
		usage: "export [path]",
		summary: "Save all your Relay data on this machine to one .tar.gz, without any sign-in or key",
		description:
			"Writes sessions, unsent drafts, global and this folder's settings, queues with their runs, events and reports, schedules, model health, plan and panel records to one owner-only .tar.gz. Every credential stays out: auth.json, the Relay account and its device key, the Claude plan runtime and custom provider keys, as do caches, logs and programs Relay rebuilds. Key-shaped strings inside a session are blanked. manifest.json inside lists each file and each thing left out, with the reason. Without a path it writes relay-export-<time>.tar.gz here; a folder puts it there.",
		examples: ["export", "export ~/Backups", "export ~/Backups/relay.tar.gz"],
	},
	{
		path: ["config"],
		usage: "config",
		summary: "Configure package resources",
	},
	{
		path: ["telemetry"],
		usage: "telemetry [show|on|off] [--json]",
		summary: "Show exactly what Relay sends, or turn its anonymous counts on or off",
		description:
			"show (the default) prints whether the anonymous counts are on, where they go, the hashed name they go under, whether the one notice was shown (nothing is sent before it), and every count waiting to be sent, in the exact JSON that will be sent. on and off change it for this machine; DO_NOT_TRACK=1 and RELAY_TELEMETRY=0 still turn it off.",
		examples: ["telemetry show", "telemetry off", "telemetry show --json"],
	},
	{
		path: ["uninstall"],
		usage: "uninstall [--yes] [--export|--no-export] [--keep-data|--remove-data]",
		summary: "Remove Relay from this computer: the app, its background service, its Python runtime and PATH lines",
		description:
			"Lists exactly what it will remove, then asks once whether to export your local history first and once whether to keep ~/.relay (your settings, history and sign-ins). It stops only Relay's own background service, removes uv and Python only when Relay installed them, and never touches your repositories or their relay/* branches. --yes takes the defaults (no export, keep ~/.relay) without asking.",
		examples: ["uninstall", "uninstall --export --remove-data", "uninstall --yes"],
	},
];

export const PUBLIC_COMMAND_NAMES = new Set(
	COMMAND_SPECS.filter((spec) => spec.path.length === 1).map((spec) => spec.path[0]!),
);

export const REMOVED_COMMAND_NAMES = new Set(["app", "daemon", "install", "manage", "remove"]);

type TopLevelOption = readonly [option: string, summary: string];

const TOP_LEVEL_OPTION_GROUPS: ReadonlyArray<{ heading: string; options: readonly TopLevelOption[] }> = [
	{
		heading: "Run options",
		options: [
			["-p, --print", "Print a response and exit"],
			["--mode <text|json|rpc|acp|daemon>", "Select the output mode (default: text)"],
			["--cwd <dir>", "Use a specific working directory"],
			["--offline", "Disable startup network operations"],
			["--verbose", "Force verbose startup"],
			["--no-color", "No colour on any output (also NO_COLOR)"],
			["--ascii", "ASCII only: no box drawing or Unicode marks"],
			["--fullscreen", "Draw on the whole terminal for this run (inline is the default)"],
			["--motion <full|reduced|off>", "How much moves: reduced freezes the spinner, never timers"],
			["--reduced-motion", "The same as --motion reduced"],
			["--screen-reader", "Append-only output for screen readers, with no motion"],
			["--daemon-socket <path>", "Use a specific daemon socket"],
		],
	},
	{
		heading: "Model options",
		options: [
			["--provider <name>", "Select a model provider"],
			["--model <id>", "Select a model"],
			["--api-key <key>", "Use an API key for this run"],
			["--models <patterns>", "Set comma-separated models for cycling"],
			["--thinking <level>", "Set reasoning: off, minimal, low, medium, high, xhigh, max"],
		],
	},
	{
		heading: "Session options",
		options: [
			["-c, --continue", "Continue the previous session"],
			["-r, --resume [path|id]", "Open the agents view, or resume a saved session"],
			["--fork <path|id>", "Fork a saved session into a new session"],
			["--session-dir <dir>", "Use a custom session directory"],
			["--no-session", "Do not save the session"],
			["--goal <objective>", "Seed a persistent goal for a new root session"],
			["--goal-token-budget <n>", "Set a positive token budget for --goal"],
		],
	},
	{
		heading: "Tool and resource options",
		options: [
			["-t, --tools <list>", "Allowlist comma-separated tool names"],
			["-nt, --no-tools", "Disable all tools by default"],
			["-nbt, --no-builtin-tools", "Disable built-in tools by default"],
			["-e, --extension <source>", "Load an extension (repeatable)"],
			["-ne, --no-extensions", "Disable extension discovery"],
			["--skill <path>", "Load a skill (repeatable)"],
			["-ns, --no-skills", "Disable skill discovery"],
			["--prompt-template <path>", "Load a prompt template (repeatable)"],
			["-np, --no-prompt-templates", "Disable prompt template discovery"],
			["--theme <path>", "Load a theme (repeatable)"],
			["--no-themes", "Disable theme discovery"],
			["-nc, --no-context-files", "Disable AGENTS.md and CLAUDE.md discovery"],
		],
	},
	{
		heading: "Prompt options",
		options: [
			["--system-prompt <text>", "Replace the default system prompt"],
			["--append-system-prompt <text>", "Append to the system prompt (repeatable)"],
			["--", "Treat all following arguments as messages"],
		],
	},
	{
		heading: "Autonomous options",
		options: [
			["--autonomous", "Continue until the checks pass or a limit is reached"],
			["--autonomous-gate <command>", "Run a check before finishing (repeatable)"],
			["--autonomous-gate-retries <n>", "Set positive retries per failed check (default: 3)"],
			["--autonomous-gate-timeout-ms <n>", "Set positive per-check timeout in ms (default: 300000)"],
			["--autonomous-max-continuations <n>", "Set positive follow-up limit (default: 3)"],
			["--autonomous-max-turns <n>", "Set positive assistant-turn limit (default: 12)"],
			["--autonomous-max-tokens <n>", "Set positive token limit (default: 80000)"],
			["--autonomous-timeout-ms <n>", "Set positive wall-clock limit in ms (default: 1800000)"],
		],
	},
	{
		heading: "Help",
		options: [
			["-v, --version", "Show version and exit"],
			["-h, --help", "Show this help"],
		],
	},
];

export function getCommandSpec(path: readonly string[]): CommandSpec | undefined {
	return COMMAND_SPECS.find(
		(spec) => spec.path.length === path.length && spec.path.every((segment, index) => segment === path[index]),
	);
}

export function getChildCommandSpecs(path: readonly string[]): CommandSpec[] {
	return COMMAND_SPECS.filter(
		(spec) => spec.path.length === path.length + 1 && path.every((segment, index) => segment === spec.path[index]),
	);
}

export function isHelpCommandRequest(path: readonly string[]): boolean {
	if (path.length === 0 || getCommandSpec(path)) {
		return true;
	}
	if (REMOVED_COMMAND_NAMES.has(path[0]!)) {
		return true;
	}
	if (getCommandSpec(path.slice(0, 1))) {
		return true;
	}
	const parent = path.slice(0, -1);
	const candidates = getChildCommandSpecs(parent).map((spec) => spec.path.at(-1)!);
	return findCommandSuggestion(path.at(-1)!, candidates) !== undefined;
}

export function findCommandSuggestion(input: string, candidates: readonly string[]): string | undefined {
	let closest: { candidate: string; distance: number } | undefined;
	for (const candidate of candidates) {
		const distance = editDistance(input, candidate);
		if (!closest || distance < closest.distance) {
			closest = { candidate, distance };
		}
	}
	if (!closest || closest.distance > Math.max(2, Math.floor(input.length / 3))) {
		return undefined;
	}
	return closest.candidate;
}

/** What `relay --help` says Relay is, in the website's words. */
export const HELP_TAGLINE =
	"coding agents that learn from every run and re-test every pull request. Free, on your machine, with your models.";

/**
 * `relay help` and `relay --help`: the eight core commands (`CORE_COMMAND_NAMES`), short enough for 80×24. With
 * `all`, `relay help --all`: every option and every command, as help was before.
 */
export function formatTopLevelHelp(show: { all?: boolean } = {}): string {
	if (!show.all) {
		const core = CORE_COMMAND_NAMES.map((name) => getCommandSpec([name])).filter(
			(spec): spec is CommandSpec => spec !== undefined,
		);
		const width = Math.max(...core.map((spec) => spec.path[0]!.length));
		return `${APP_NAME} - ${HELP_TAGLINE}

Usage:
  ${APP_NAME}                     Open the chat
  ${APP_NAME} <command> [args...]

Commands:
${core.map((spec) => `  ${spec.path[0]!.padEnd(width)}  ${spec.brief ?? spec.summary}`).join("\n")}

Every command and option: ${APP_NAME} help --all
One command in detail:    ${APP_NAME} help <command>`;
	}
	const commands = COMMAND_SPECS.filter((spec) => spec.path.length === 1);
	const commandWidth = Math.max(...commands.map((spec) => spec.path[0]!.length));
	const options = TOP_LEVEL_OPTION_GROUPS.map((group) => formatOptionGroup(group.heading, group.options)).join("\n\n");
	return `${APP_NAME} - ${HELP_TAGLINE}

Usage:
  ${APP_NAME} [options] [@files...] [message...]
  ${APP_NAME} <command> [args...]

Options:
${options}

Commands:
${commands.map((spec) => `  ${spec.path[0]!.padEnd(commandWidth)}  ${spec.summary}`).join("\n")}

Run "${APP_NAME} help <command>" for command details.`;
}

function formatOptionGroup(heading: string, options: readonly TopLevelOption[]): string {
	const width = Math.max(...options.map(([option]) => option.length));
	return `${heading}:\n${options.map(([option, summary]) => `  ${option.padEnd(width)}  ${summary}`).join("\n")}`;
}

export function formatCommandHelp(path: readonly string[]): string | undefined {
	const spec = getCommandSpec(path);
	if (!spec) {
		return undefined;
	}
	const children = getChildCommandSpecs(path);
	const sections = [`Usage:\n  ${APP_NAME} ${spec.usage}`, "", `${spec.summary}.`];
	if (spec.description) {
		sections.push("", spec.description);
	}
	if (children.length > 0) {
		const width = Math.max(...children.map((child) => child.path.at(-1)!.length));
		sections.push(
			"",
			"Commands:",
			...children.map((child) => `  ${child.path.at(-1)!.padEnd(width)}  ${child.summary}`),
		);
	}
	if (spec.options && spec.options.length > 0) {
		sections.push("", "Options:", ...spec.options.map((option) => `  ${option}`));
	}
	if (spec.examples && spec.examples.length > 0) {
		sections.push("", "Examples:", ...spec.examples.map((example) => `  ${APP_NAME} ${example}`));
	}
	return sections.join("\n");
}

function editDistance(left: string, right: string): number {
	const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
	for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
		let diagonal = previous[0]!;
		previous[0] = leftIndex;
		for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
			const above = previous[rightIndex]!;
			previous[rightIndex] = Math.min(
				previous[rightIndex]! + 1,
				previous[rightIndex - 1]! + 1,
				diagonal + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
			);
			diagonal = above;
		}
	}
	return previous[right.length]!;
}
