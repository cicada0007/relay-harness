/**
 * "What Relay knows about you" (D-96): the client model as the person sees it (`relay me`, `/me`, the panel's
 * Learning page), as Relay's self record holds it, and as the prompts and the queue use it.
 *
 * Every fact is shown with where it came from and a Forget; a held fact also has a Keep, and is never used until it is
 * kept. Reading writes nothing.
 */

import type { PanelClient, PanelClientFact, SelfClient } from "../../panel/api-types.js";
import { tildePath } from "../../panel/state.js";
import { type AboutThePersonAudience, aboutThePersonBlock, blockFacts, usedWords } from "./block.js";
import {
	type ClientFact,
	type ClientModel,
	type ClientProjectRef,
	clientFactsFor,
	clientModelPath,
	clientProjectOf,
	readAboutYouQuietly,
	readClientModel,
	storedFacts,
	sureWords,
} from "./model.js";

const KIND_WORDS: Record<ClientFact["kind"], string> = {
	preference: "preference",
	goal: "goal",
	constraint: "rule",
	dislike: "dislike",
};

/** Where every fact stays, said the same way on every surface. */
export const CLIENT_PRIVACY_WORDS =
	"Kept on this computer only, and never sent anywhere: not with shared lessons, counts or pull requests.";

/** One numbered line of the list: the number Keep and Forget take, and where the fact is. */
export interface ListedFact {
	n: number;
	fact: ClientFact;
	group: "held" | "person" | "project";
	/** The project's key, for a project's fact. */
	project?: string;
}

/**
 * The facts as the list numbers them: those that wait for the person first, then the person's, then the project's,
 * each group by how sure Relay is. Only `project`'s facts are listed, unless `all` asks for every project.
 */
export function listClientFacts(
	model: ClientModel,
	options: { agentDir: string; project?: ClientProjectRef; all?: boolean },
): ListedFact[] {
	const { person, project } = clientFactsFor(model, readAboutYouQuietly(options.agentDir), options.project);
	const projectFacts: Array<{ fact: ClientFact; project?: string }> = options.all
		? storedFacts(model).filter((each) => each.project !== undefined)
		: project.map((fact) => ({ fact, ...(options.project ? { project: options.project.key } : {}) }));
	const strongest = (left: { fact: ClientFact }, right: { fact: ClientFact }) =>
		right.fact.confidence - left.fact.confidence || right.fact.confirmedAt - left.fact.confirmedAt;
	const all = [...person.map((fact) => ({ fact })), ...projectFacts];
	const held = all.filter((each) => each.fact.held).sort(strongest);
	const mine = all.filter((each) => !each.fact.held && !("project" in each && each.project)).sort(strongest);
	const theirs = all.filter((each) => !each.fact.held && "project" in each && each.project).sort(strongest);
	let n = 0;
	return [
		...held.map((each) => ({ ...each, group: "held" as const })),
		...mine.map((each) => ({ ...each, group: "person" as const })),
		...theirs.map((each) => ({ ...each, group: "project" as const })),
	].map((each) => ({ n: ++n, ...each }));
}

/** The listed fact a number or an id names. */
export function findListed(listed: readonly ListedFact[], which: string): ListedFact {
	const number = /^\d+$/u.test(which) ? Number(which) : undefined;
	const found = listed.find((each) => (number !== undefined ? each.n === number : each.fact.id === which));
	if (!found) {
		throw new Error(
			listed.length === 0
				? "Relay knows nothing about you yet, so there is nothing to keep or forget."
				: `There is no ${number !== undefined ? `number ${number}` : which} in the list. Run it without arguments to see the list.`,
		);
	}
	return found;
}

export function sourceSentence(fact: ClientFact): string {
	const words = fact.source.words.charAt(0).toUpperCase() + fact.source.words.slice(1);
	const confirmed =
		fact.confirmations > 0 ? `, and ${fact.confirmations === 1 ? "once" : `${fact.confirmations} times`} since` : "";
	return `${words}, ${dayWords(fact.at)}${confirmed}.`;
}

/** The lines `relay me` and `/me` print. `command` is how the person runs it here: `relay me` or `/me`. */
export function meLines(
	model: ClientModel,
	options: { agentDir: string; project?: ClientProjectRef; all?: boolean; command: string },
): string[] {
	const listed = listClientFacts(model, options);
	const { command } = options;
	const lines = [
		"What Relay knows about you",
		`${CLIENT_PRIVACY_WORDS} ${tildePath(clientModelPath(options.agentDir))}`,
	];
	const others = Object.keys(model.projects).filter(
		(key) => key !== options.project?.key && (model.projects[key]?.facts.length ?? 0) > 0,
	);
	const alsoKnows = `Relay also knows about ${others.length === 1 ? "1 other project" : `${others.length} other projects`}: ${command} --all.`;
	if (listed.length === 0) {
		lines.push(
			"",
			'Nothing yet. Relay learns from what you tell it in chat ("I prefer small PRs", "use pnpm", "never touch vendor/"), your About you answers, and what happens to its pull requests.',
		);
		if (!options.all && others.length > 0) lines.push(alsoKnows);
		return lines;
	}
	const groups: Array<{ group: ListedFact["group"]; heading: string }> = [
		{ group: "held", heading: "Waiting for you" },
		{ group: "person", heading: "About you" },
		{
			group: "project",
			heading: options.all
				? "About your projects"
				: `About this project${options.project ? ` (${options.project.name})` : ""}`,
		},
	];
	for (const { group, heading } of groups) {
		const facts = listed.filter((each) => each.group === group);
		if (facts.length === 0) continue;
		lines.push("", heading);
		for (const { n, fact, project } of facts) {
			const where = options.all && project ? `, ${model.projects[project]?.name ?? project}` : "";
			lines.push(`  ${n}. ${fact.text}  ·  ${KIND_WORDS[fact.kind]}, ${sureWords(fact.confidence)}${where}`);
			lines.push(`     ${sourceSentence(fact)}${fact.held ? ` Not used until you keep it: ${fact.held}.` : ""}`);
			lines.push(
				fact.held
					? `     Keep: ${command} keep ${n}  ·  Forget: ${command} forget ${n}`
					: `     Forget: ${command} forget ${n}`,
			);
		}
	}
	const replaced = model.history.length;
	if (options.all && replaced > 0) {
		lines.push("", "Replaced by something newer");
		for (const entry of model.history.slice(0, 20)) {
			lines.push(`  - ${entry.fact.text} (until ${dayWords(entry.replacedAt)})`);
		}
	} else if (replaced > 0) {
		lines.push(
			"",
			`${replaced === 1 ? "1 older fact was" : `${replaced} older facts were`} replaced by something newer: ${command} --all shows them.`,
		);
	}
	if (!options.all && others.length > 0) lines.push(alsoKnows);
	lines.push("", `Forget everything: ${command} forget --all`);
	return lines;
}

/** The self record's `client` part (D-77, D-96): counts, and the facts Relay is surest of, with their sources. */
export function selfClientPart(agentDir: string, projectKey: string | undefined, now: number): SelfClient {
	const model = readClientModel(agentDir, now);
	const project =
		projectKey && model.projects[projectKey] ? { key: projectKey, ...model.projects[projectKey] } : undefined;
	const { person, project: projectFacts } = clientFactsFor(
		model,
		readAboutYouQuietly(agentDir),
		project ? { key: project.key, name: project.name, path: project.path } : undefined,
	);
	const all = [...person, ...projectFacts];
	return {
		counts: {
			person: person.filter((fact) => !fact.held).length,
			project: projectFacts.filter((fact) => !fact.held).length,
			held: all.filter((fact) => fact.held).length,
			replaced: model.history.length,
		},
		top: blockFacts(person, projectFacts)
			.slice(0, 5)
			.map((fact) => ({
				id: fact.id,
				text: fact.text,
				kind: fact.kind,
				scope: fact.scope,
				confidence: fact.confidence,
				confirmedAt: fact.confirmedAt,
				source: sourceSentence(fact),
				at: fact.at,
			})),
		source: tildePath(clientModelPath(agentDir)),
		at: now,
	};
}

/** The panel's "What Relay knows about you": every fact, every project's included, those waiting first. */
export function panelClientView(agentDir: string, now: number): PanelClient {
	const model = readClientModel(agentDir, now);
	const listed = listClientFacts(model, { agentDir, all: true });
	return {
		path: tildePath(clientModelPath(agentDir)),
		words: CLIENT_PRIVACY_WORDS,
		facts: listed.map(
			({ fact, project }): PanelClientFact => ({
				id: fact.id,
				text: fact.text,
				kind: KIND_WORDS[fact.kind],
				scope: fact.scope,
				...(project ? { project: model.projects[project]?.name ?? project } : {}),
				confidence: fact.confidence,
				sure: sureWords(fact.confidence),
				source: sourceSentence(fact),
				at: fact.at,
				confirmedAt: fact.confirmedAt,
				...(fact.held ? { held: fact.held } : {}),
			}),
		),
		replaced: model.history.length,
	};
}

/** The facts in use for a session or a plan at `cwd`, strongest first. Never throws: Relay knowing nothing is fine. */
export function factsInUse(agentDir: string, project: ClientProjectRef | undefined): ClientFact[] {
	try {
		const model = readClientModel(agentDir);
		const { person, project: projectFacts } = clientFactsFor(model, readAboutYouQuietly(agentDir), project);
		return blockFacts(person, projectFacts);
	} catch {
		return [];
	}
}

/** The "About the person" block for a session or a plan, and the facts it holds; empty when Relay knows nothing. */
export function aboutThePerson(
	agentDir: string,
	project: ClientProjectRef | undefined,
	audience: AboutThePersonAudience,
): { text: string; facts: ClientFact[] } {
	const facts = factsInUse(agentDir, project);
	const block = aboutThePersonBlock(facts, { audience });
	return { text: block.text, facts: facts.slice(0, block.used) };
}

/** The block for a session working in `cwd`. */
export function sessionAboutThePerson(agentDir: string, cwd: string): string {
	return aboutThePerson(agentDir, clientProjectOf(cwd), "session").text;
}

/** The facts a queue run's sessions are given, in the run report's words: "keep pull requests small, as you prefer". */
export function runClientWords(agentDir: string, project: ClientProjectRef | undefined): string[] {
	return aboutThePerson(agentDir, project, "session").facts.map(usedWords);
}

/** The most a task should cost, when the person said so (a budget habit), for the adapter to read (D-92, D-96). */
export function budgetHabitUsd(agentDir: string, project: ClientProjectRef | undefined): number | undefined {
	const habit = factsInUse(agentDir, project).find((fact) => fact.topic === "budget-task");
	const usd = habit ? Number(habit.value) : Number.NaN;
	return Number.isFinite(usd) && usd > 0 ? usd : undefined;
}

const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });

function dayWords(at: number): string {
	return DAY.format(new Date(at));
}
