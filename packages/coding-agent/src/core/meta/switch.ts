/**
 * THE META-HARNESS'S ONE SWITCH (D-98, D-103).
 *
 * `RELAY_META=1` turns the meta-harness on for `relay queue run`, and `=0` off; unset takes META_DEFAULT, which is
 * false. A person turns on the whole of it with that one variable: with it on, every part is on unless its own variable
 * says off (`RELAY_META_UNDERSTAND=0`, `RELAY_META_ROUTER=0`, `RELAY_META_VERIFY=0`), and a part that is off is replaced
 * by its plain stand-in. With it off, no queue task is worked by the meta-harness, whatever the parts' variables say; a
 * part's own variable then turns on only what it turned on before (its own command, background job or note).
 *
 * The rule is `metaPartEnabled`, and every part's switch (`understand/switch.ts`, `router/switch.ts`,
 * `verify/switch.ts`) is it. Run arms has no switch of its own: it is the meta-harness.
 */

/** What the switch is when RELAY_META does not say. Off until the founders turn it on. */
export const META_DEFAULT = false;

export const META_ENV = "RELAY_META";

/** A yes or a no in a switch's variable, with the queue's usual words; undefined when it says neither. */
export function switchWord(value: string | undefined): boolean | undefined {
	const word = value?.trim().toLowerCase();
	if (word === "1" || word === "true" || word === "yes" || word === "on") return true;
	if (word === "0" || word === "false" || word === "no" || word === "off") return false;
	return undefined;
}

/** Whether queue tasks are worked by the meta-harness: RELAY_META, else META_DEFAULT. */
export function metaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return switchWord(env[META_ENV]) ?? META_DEFAULT;
}

/**
 * Whether one part of the meta-harness is on: its own variable when it says yes or no, else on when the meta-harness
 * is, else the part's own default. So `RELAY_META=1` turns every part on that its own variable does not turn off, and
 * with `RELAY_META` off a part is what its own variable and default made it before.
 */
export function metaPartEnabled(partEnv: string, partDefault: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
	return switchWord(env[partEnv]) ?? (metaEnabled(env) || partDefault);
}

/** One part of the meta-harness, as relay.arch and `relay arch` list it. */
export interface MetaPartEntry {
	id: "understand" | "route" | "run-arms" | "verify" | "record";
	decision: string;
	/** The part's own variable, which can turn it off while RELAY_META is on. Absent: on whenever the meta-harness is. */
	switch?: string;
	/** What it does, in plain words. */
	words: string;
	/** Where it is made. */
	file: string;
}

/** The meta-harness's parts, in the order a task goes through them (`types.ts`). */
export const META_PARTS: readonly MetaPartEntry[] = [
	{
		id: "understand",
		decision: "D-100",
		switch: "RELAY_META_UNDERSTAND",
		words: "Says what kind of task it is and how hard, by plain rules first and the fast model only when they are not sure, what the repository is written in and how big it is, and whether the repository's own checks run in a clean machine.",
		file: "packages/coding-agent/src/core/meta/understand/understand.ts",
	},
	{
		id: "route",
		decision: "D-101",
		switch: "RELAY_META_ROUTER",
		words: "Chooses which attempts work the task and what each may spend, by its kind and difficulty and the repository's language and size, from the starting table until this repository's own outcomes say otherwise.",
		file: "packages/coding-agent/src/core/meta/router/route.ts",
	},
	{
		id: "run-arms",
		decision: "D-98",
		words: "Works every attempt at once, each in its own copy of the repository: Relay's own worker, or the person's Claude Code or Codex on their own install and login.",
		file: "packages/coding-agent/src/core/meta/arms/run-arms.ts",
	},
	{
		id: "verify",
		decision: "D-99",
		switch: "RELAY_META_VERIFY",
		words: "Checks every finished attempt on a clean copy and keeps the proven one, or none; a close one gets one more try with what failed, and the pull request carries the proof.",
		file: "packages/coding-agent/src/core/meta/verify/verify.ts",
	},
	{
		id: "record",
		decision: "D-101",
		switch: "RELAY_META_ROUTER",
		words: "Writes down what every attempt did, picked or not, and later what became of the pull request, for the router to learn from.",
		file: "packages/coding-agent/src/core/meta/router/store.ts",
	},
];

/** The one-switch rule, in plain words, as relay.arch and `relay arch` say it. */
export const META_SWITCH_WORDS =
	"Off unless RELAY_META=1. With it on, every part is on unless its own variable says off (RELAY_META_UNDERSTAND=0 and so on), and a part that is off is replaced by its plain stand-in; with it off, no queue task is worked by the meta-harness, whatever the parts' variables say.";

/** The parts that are on, by id, for a process with this environment while the meta-harness is on. */
export function metaPartsOn(env: NodeJS.ProcessEnv = process.env): Record<MetaPartEntry["id"], boolean> {
	const on = (entry: MetaPartEntry) => (entry.switch ? metaPartEnabled(entry.switch, false, env) : true);
	return Object.fromEntries(META_PARTS.map((entry) => [entry.id, on(entry)])) as Record<MetaPartEntry["id"], boolean>;
}

/** The line a run logs once while the meta-harness is on: what it does, and which of its parts are off. */
export function metaRunNote(env: NodeJS.ProcessEnv = process.env): string {
	const on = metaPartsOn(env);
	const off = [
		on.understand ? undefined : "sizing up each task first (RELAY_META_UNDERSTAND)",
		on.route ? undefined : "choosing its attempts by what won here before (RELAY_META_ROUTER)",
		on.verify ? undefined : "checking every attempt and keeping only a proven one (RELAY_META_VERIFY)",
	].filter((part): part is string => part !== undefined);
	const what = `the meta-harness is on (${META_ENV}): each task is ${on.understand ? "sized up first, then " : ""}worked by ${on.route ? "the attempts that suit it" : "its attempts"} at once, each in its own copy of the repository, and ${on.verify ? "only the attempt its checks prove is kept, with the proof on its pull request" : "the first whose change passes the checks is kept"}`;
	return off.length > 0 ? `${what}; off here: ${off.join("; ")}` : what;
}
