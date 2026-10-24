/**
 * CLONE BY URL (LOGIN_BUILD §4.2, D-64): a public GitHub repository, cloned into the agent directory's
 * `repos/<owner>/<name>`, shallow first so work can start at once, then its whole history fetched in the background.
 *
 * WHAT IS ACCEPTED. `owner/name`, `https://github.com/owner/name` (with `.git` or a trailing slash, or without the
 * scheme) and `git@github.com:owner/name.git`. Every one of them is read down to an owner and a name that hold only the
 * characters GitHub allows, and the clone is always of `https://github.com/<owner>/<name>.git`, built from those two.
 * So nothing a person typed reaches git as it was typed: no other host, no `file://` or local path, no user name or
 * token, no port or query, and nothing that starts with `-`, which git would read as an option. The URL is passed
 * after `--` all the same, and git is never run through a shell.
 *
 * PUBLIC ONLY, UNLESS A TOKEN IS GIVEN. A clone a person asks for asks for no credentials at all: no credential
 * helper, no askpass program, no terminal prompt, so a private repository fails at once with a sentence saying so,
 * rather than opening a sign-in window. A clone for a GitHub task (D-102) is given the GitHub App's installation token
 * for that one repository, from relayevals.com, and only then is a credential offered: the one helper that reads the
 * token from the environment of that one git (`ENV_CREDENTIAL_HELPER`, as pushes use it). The token is never in the
 * address, an argument, the clone's config or a log, so nothing left on disk holds it.
 *
 * WHERE IT GOES. `<repos>/<owner>/<name>`, in lower case, since GitHub's names are not case-sensitive. The clone is made
 * in `<repos>/.partial/` and renamed into place only once it is complete, so the path never holds half a clone: a clone
 * that fails or is stopped is removed, and one killed outright is swept the next time. A folder already at the path is
 * reused when it is a finished clone of the same repository, and refused otherwise; it is never overwritten. A symbolic
 * link at the path, or at its owner's folder, is refused, so a clone cannot be steered elsewhere on the disk.
 */

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, openSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { ENV_CREDENTIAL_HELPER } from "./github.js";
import { parseGitHubRemote } from "./identity.js";

const execFileAsync = promisify(execFile);

/** A repository read from what a person typed: its owner and name, and the only address it is cloned from. */
export interface CloneSource {
	owner: string;
	name: string;
	/** `owner/name`, as typed apart from `.git`. */
	fullName: string;
	/** `https://github.com/<owner>/<name>.git`. */
	url: string;
}

/** A clone refused before git ran, or a folder in the way. The message is the sentence to show. */
export class CloneRefused extends Error {}

/** The forms accepted, for the end of every refusal. */
export const CLONE_FORMS = "owner/name, https://github.com/owner/name or git@github.com:owner/name.git";

const OTHER_HOST =
	"Only repositories on github.com can be cloned for now. Clone one from another host yourself, then use it from inside its folder.";

/** Where clones are made before they are complete. An owner on GitHub cannot start with a dot, so none is named this. */
export const PARTIAL_CLONES_DIR = ".partial";
/** The background fetch's log, in the clone's own `.git`, so it moves and goes with the clone and never collides. */
export const HISTORY_FETCH_LOG = "relay-history-fetch.log";

/**
 * GitHub's rule for an account or organization: letters, digits and hyphens, not starting with a hyphen, 39 at most.
 * An underscore is allowed too, for the `name_shortcode` accounts of Enterprise Managed Users.
 */
const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/u;
/** GitHub's rule for a repository name: letters, digits, `.`, `-` and `_`, 100 at most. */
const NAME = /^[A-Za-z0-9._-]{1,100}$/u;
/** A clone left in `.partial` this long ago belongs to a process that did not live to remove it. */
const STALE_PARTIAL_MS = 24 * 60 * 60 * 1000;
/** A clone still going after this is stopped, so a hung connection cannot hold a terminal or a panel job forever. */
const CLONE_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_BUFFER = 16 * 1024 * 1024;
/** Settings for every git this module runs: no credentials asked for or offered (public only, above). */
const NO_CREDENTIALS = ["-c", "credential.helper=", "-c", "core.askPass="];

/**
 * A clone given a token (D-102): every other helper cleared, then the one that reads `RELAY_GITHUB_TOKEN` from this
 * git's own environment; still no askpass program and no prompt.
 */
function credentials(token: string | undefined): { args: string[]; env: Record<string, string> } {
	if (token === undefined || token.length === 0) return { args: NO_CREDENTIALS, env: {} };
	return {
		args: ["-c", "credential.helper=", "-c", `credential.helper=${ENV_CREDENTIAL_HELPER}`, "-c", "core.askPass="],
		env: { RELAY_GITHUB_TOKEN: token },
	};
}
/**
 * What in the environment would point git at another repository than the folder it runs in, or ask for a password.
 * A relay started from a git hook has GIT_DIR set, and a terminal inside an editor often has an askpass program.
 */
const DROPPED_ENV = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_NAMESPACE",
	"GIT_ASKPASS",
	"SSH_ASKPASS",
];

/**
 * Reads a repository to clone from what a person typed. Throws CloneRefused, with a sentence to show, for anything but
 * a public GitHub repository's address. The sentence never repeats the input, which may hold a token.
 */
export function readCloneSource(input: string): CloneSource {
	const text = input.trim();
	if (!text) {
		throw new CloneRefused(`Give the GitHub repository to clone: ${CLONE_FORMS}.`);
	}
	if (text.startsWith("-")) {
		throw new CloneRefused(
			`A repository cannot start with "-": git would read it as an option. Give ${CLONE_FORMS}.`,
		);
	}
	if (hasSpaceOrControl(text)) {
		throw new CloneRefused(`A repository is one word, with no spaces or control characters. Give ${CLONE_FORMS}.`);
	}
	const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//u.exec(text)?.[1]?.toLowerCase();
	if (scheme !== undefined) {
		return fromUrl(text, scheme);
	}
	if (/^[^/@:]+@[^/:]+:/u.test(text)) {
		return fromScpForm(text);
	}
	if (isLocalPath(text)) {
		throw new CloneRefused(
			`That is a folder on this machine, not a GitHub repository. Use a repository already on this machine from inside its folder, or give ${CLONE_FORMS}.`,
		);
	}
	if (/^github\.com\//iu.test(text)) {
		return fromUrl(`https://${text}`, "https");
	}
	const parts = text.replace(/\/$/u, "").split("/");
	if (parts.length !== 2) {
		throw new CloneRefused(`Give the repository as owner/name, with one "/" between them, or as ${CLONE_FORMS}.`);
	}
	return source(parts[0] ?? "", stripGit(parts[1] ?? ""));
}

function fromUrl(text: string, scheme: string): CloneSource {
	if (scheme === "file") {
		throw new CloneRefused(
			`A file:// address is a folder on this machine, not a GitHub repository. Use it from inside that folder, or give ${CLONE_FORMS}.`,
		);
	}
	if (scheme !== "https" && scheme !== "ssh") {
		throw new CloneRefused(`Only https:// addresses on github.com are cloned. Give ${CLONE_FORMS}.`);
	}
	const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/u.exec(text)?.[1] ?? "";
	const at = authority.lastIndexOf("@");
	const userInfo = at < 0 ? undefined : authority.slice(0, at);
	const hostPort = at < 0 ? authority : authority.slice(at + 1);
	// ssh://git@github.com/owner/name is the one address where a user name belongs, and it is not a credential.
	if (userInfo !== undefined && !(scheme === "ssh" && userInfo === "git")) {
		throw new CloneRefused(
			"That address has a user name or a token in it. Relay never puts credentials in a clone address: give it without them.",
		);
	}
	const host = hostPort.replace(/:\d*$/u, "").toLowerCase();
	if (host !== "github.com") {
		throw new CloneRefused(OTHER_HOST);
	}
	if (hostPort.includes(":") && scheme === "https") {
		throw new CloneRefused(`Give the address without a port: ${CLONE_FORMS}.`);
	}
	if (/[?#%]/u.test(text)) {
		throw new CloneRefused(
			`Give the repository's own address, with no query, fragment or escaped characters: ${CLONE_FORMS}.`,
		);
	}
	// Read in the one spelling the remote parser knows, whatever case the scheme and host were typed in.
	return fromRemote(`https://github.com${text.slice(text.indexOf("://") + 3 + authority.length)}`);
}

/** `git@github.com:owner/name.git`, the address GitHub's SSH tab shows. */
function fromScpForm(text: string): CloneSource {
	const at = text.indexOf("@");
	const user = text.slice(0, at);
	const host = text.slice(at + 1, text.indexOf(":", at)).toLowerCase();
	if (host !== "github.com") {
		throw new CloneRefused(OTHER_HOST);
	}
	if (user !== "git") {
		throw new CloneRefused(
			"That address has a user name or a token in it. Relay never puts credentials in a clone address: give it without them.",
		);
	}
	return fromRemote(`git@github.com:${text.slice(text.indexOf(":", at) + 1)}`);
}

/** The owner and name, read as the rest of Relay reads a GitHub remote (D-05), then held to GitHub's own rules. */
function fromRemote(text: string): CloneSource {
	const remote = parseGitHubRemote(text);
	if (!remote) {
		throw new CloneRefused(`That is not a repository's address: give ${CLONE_FORMS}.`);
	}
	return source(remote.owner, remote.name);
}

/** The two parts, held to GitHub's rules. Neither is repeated in a refusal: a pasted token can look like either. */
function source(owner: string, name: string): CloneSource {
	if (!OWNER.test(owner)) {
		throw new CloneRefused(
			`The owner is not a GitHub account name: letters, digits and hyphens, starting with a letter or digit, 39 at most. Give ${CLONE_FORMS}.`,
		);
	}
	// Dots alone would climb out of the folder, or on Windows name the folder itself; a leading "-" reads as an option.
	if (!NAME.test(name) || /^\.+$/u.test(name) || name.startsWith("-")) {
		throw new CloneRefused(
			`The name is not a GitHub repository name: letters, digits, ".", "-" and "_", 100 at most, not dots alone and not starting with "-". Give ${CLONE_FORMS}.`,
		);
	}
	return { owner, name, fullName: `${owner}/${name}`, url: `https://github.com/${owner}/${name}.git` };
}

function hasSpaceOrControl(text: string): boolean {
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f || /\s/u.test(char)) return true;
	}
	return false;
}

function stripGit(name: string): string {
	return name.toLowerCase().endsWith(".git") ? name.slice(0, -4) : name;
}

function isLocalPath(text: string): boolean {
	return (
		text.startsWith("/") ||
		text.startsWith("./") ||
		text.startsWith("../") ||
		text === "." ||
		text === ".." ||
		text.startsWith("~") ||
		text.includes("\\") ||
		/^[A-Za-z]:/u.test(text)
	);
}

/** `<repos>/<owner>/<name>`, in lower case: where a repository is cloned, and where a clone of it is looked for. */
export function clonePathFor(reposDir: string, source: Pick<CloneSource, "owner" | "name">): string {
	return join(reposDir, source.owner.toLowerCase(), source.name.toLowerCase());
}

/** The background fetch of a shallow clone's history: its process, its log, and when it ends. */
export interface HistoryFetch {
	pid?: number;
	logFile: string;
	/** Resolves with git's exit code once it ends, while this process is alive to see it; undefined if it never ran. */
	done: Promise<number | undefined>;
}

export interface ClonedRepository {
	source: CloneSource;
	/** The clone's folder. */
	path: string;
	/** It was there already, a finished clone of the same repository, and nothing was cloned. */
	reused: boolean;
	/** The history being fetched in the background, when the clone is shallow. */
	history?: HistoryFetch;
}

/**
 * Clones `source` into `<reposDir>/<owner>/<name>`, or reuses the clone already there. Resolves once the latest commit
 * is checked out; the rest of the history is fetched in the background and never waited for. Throws CloneRefused for
 * a folder in the way and an Error with a sentence to show when git cannot clone.
 */
export async function cloneRepository(input: {
	source: CloneSource;
	/** The agent directory's `repos` folder. */
	reposDir: string;
	log?: (line: string) => void;
	signal?: AbortSignal;
	/** D-102: the GitHub App's installation token for this repository, which lets a private one be cloned. */
	token?: string;
}): Promise<ClonedRepository> {
	const { source, reposDir } = input;
	const log = input.log ?? (() => undefined);
	const auth = credentials(input.token);
	const path = clonePathFor(reposDir, source);
	const ownerDir = dirname(path);
	await refuseLink(ownerDir, "the folder for");
	await refuseLink(path, "the clone of");
	if ((await folderState(path)) === "taken") {
		return reuse(path, source, log, input.token);
	}
	const partials = join(reposDir, PARTIAL_CLONES_DIR);
	await refuseLink(partials, "the folder for unfinished clones");
	await mkdir(partials, { recursive: true });
	await sweepStalePartials(partials);
	const partial = join(
		partials,
		`${source.owner.toLowerCase()}-${source.name.toLowerCase()}-${randomBytes(6).toString("hex")}`,
	);
	log(`cloning ${source.fullName} from ${source.url}: the latest commit first, the rest of its history after`);
	try {
		await runGit(reposDir, [...auth.args, "clone", "--depth", "1", "--quiet", "--", source.url, partial], {
			signal: input.signal,
			timeoutMs: CLONE_TIMEOUT_MS,
			env: auth.env,
		});
		// A shallow clone fetches only the default branch. Once its history is in, it should be a clone like any other.
		await runGit(partial, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
	} catch (error) {
		await discard(partial);
		throw cloneFailure(source, error, input.signal, input.token !== undefined);
	}
	let placed: boolean;
	try {
		await mkdir(ownerDir, { recursive: true });
		// Checked again now the folder is there: nothing may have put a link in its place while git was cloning.
		await refuseLink(ownerDir, "the folder for");
		placed = await moveIntoPlace(partial, path);
	} catch (error) {
		await discard(partial);
		throw error;
	}
	if (!placed) {
		// Somebody cloned it meanwhile, or put something at the path: what is there now is reused or refused.
		await discard(partial);
		return reuse(path, source, log, input.token);
	}
	log(`cloned ${source.fullName} into ${path}`);
	return { source, path, reused: false, ...(await historyInBackground(path, log, input.token)) };
}

async function reuse(
	path: string,
	source: CloneSource,
	log: (line: string) => void,
	token: string | undefined,
): Promise<ClonedRepository> {
	await checkExistingClone(path, source);
	log(`${source.fullName} is already cloned in ${path}: using it as it is`);
	return { source, path, reused: true, ...(await historyInBackground(path, log, token)) };
}

/** Starts the background fetch when the clone is still shallow, and says so; a complete clone needs none. */
async function historyInBackground(
	path: string,
	log: (line: string) => void,
	token: string | undefined,
): Promise<{ history?: HistoryFetch }> {
	const shallow = await runGit(path, ["rev-parse", "--is-shallow-repository"]).catch(() => "false");
	if (shallow !== "true") {
		return {};
	}
	const history = fetchHistoryInBackground(path, token === undefined ? {} : { token });
	log(
		`fetching the rest of its history in the background${history.pid === undefined ? "" : ` (pid ${history.pid})`}; nothing waits for it. Its log: ${history.logFile}`,
	);
	return { history };
}

/**
 * Starts `git fetch --unshallow` in `repo`, detached, so it goes on after this process exits and nothing waits for it.
 * Its output goes to `.git/relay-history-fetch.log`, with a line when it starts and, while this process is alive to
 * see it, one when it ends.
 */
export function fetchHistoryInBackground(repo: string, options: { token?: string } = {}): HistoryFetch {
	const auth = credentials(options.token);
	const logFile = join(repo, ".git", HISTORY_FETCH_LOG);
	const note = (text: string) => {
		try {
			appendFileSync(logFile, `${new Date().toISOString()} ${text}\n`);
		} catch {
			// The log is a courtesy: a clone whose .git cannot be written to has bigger problems, said elsewhere.
		}
	};
	let output: number;
	try {
		output = openSync(logFile, "a");
	} catch {
		return { logFile, done: Promise.resolve(undefined) };
	}
	try {
		const child = spawn("git", [...auth.args, "fetch", "--unshallow", "--verbose", "origin"], {
			cwd: repo,
			detached: true,
			stdio: ["ignore", output, output],
			// A token, when there is one, is in this one git's environment only (D-102), never in its arguments or log.
			env: gitEnv(auth.env),
			windowsHide: true,
		});
		note(`git fetch --unshallow origin: started${child.pid === undefined ? "" : ` (pid ${child.pid})`}`);
		const done = new Promise<number | undefined>((resolve) => {
			child.once("error", (error) => {
				note(`git fetch --unshallow origin: could not start: ${error.message}`);
				resolve(undefined);
			});
			child.once("exit", (code, signal) => {
				note(
					code === 0
						? "git fetch --unshallow origin: finished, the whole history is here"
						: `git fetch --unshallow origin: stopped (${code === null ? `signal ${signal}` : `exit ${code}`}); the clone keeps its latest commit, and the next clone of it tries again`,
				);
				resolve(code ?? undefined);
			});
		});
		child.unref();
		return { ...(child.pid === undefined ? {} : { pid: child.pid }), logFile, done };
	} finally {
		closeSync(output);
	}
}

/**
 * Whether the folder at `path` is free for a clone: missing, or an empty folder. A file, or a folder with anything in
 * it, is taken, and is then reused only if it is a finished clone of the same repository.
 */
async function folderState(path: string): Promise<"free" | "taken"> {
	try {
		const stats = await lstat(path);
		if (!stats.isDirectory()) return "taken";
		return (await readdir(path)).length === 0 ? "free" : "taken";
	} catch (error) {
		if (isCode(error, "ENOENT")) return "free";
		throw error;
	}
}

/** Refuses a symbolic link where a clone's folders go, so a clone is never written elsewhere through one. */
async function refuseLink(path: string, what: string): Promise<void> {
	try {
		if ((await lstat(path)).isSymbolicLink()) {
			throw new CloneRefused(
				`${path} is a symbolic link, and Relay clones only into a real folder there. Remove the link, then clone again.`,
			);
		}
	} catch (error) {
		if (error instanceof CloneRefused || !isCode(error, "ENOENT")) {
			throw error instanceof CloneRefused
				? error
				: new CloneRefused(`Cannot read ${what} ${path}: ${message(error)}`);
		}
	}
}

/**
 * A folder already at the clone's path is reused only when it is a finished clone of the same repository: a git
 * repository of its own (not a folder inside another), whose origin is that repository on GitHub, with a commit
 * checked out. Anything else is refused and left as it is.
 */
async function checkExistingClone(path: string, source: CloneSource): Promise<void> {
	const stats = await lstat(path);
	if (!stats.isDirectory()) {
		throw new CloneRefused(
			`${path} is already there and is not a folder, so ${source.fullName} cannot be cloned there. Move it away, then clone again.`,
		);
	}
	const foreign = `${path} is already there and is not a clone of ${source.fullName}, so it is left as it is. Move it away, then clone again.`;
	// Git is kept from looking above the folder: a folder inside another repository is not a clone of its own.
	const ceiling = { GIT_CEILING_DIRECTORIES: dirname(path) };
	const top = await runGit(path, ["rev-parse", "--show-toplevel"], { env: ceiling }).catch(() => undefined);
	if (top === undefined || (await realpath(top).catch(() => top)) !== (await realpath(path))) {
		throw new CloneRefused(foreign);
	}
	// As written in its config: `remote get-url` would give the address after any `insteadOf` rewriting instead.
	const origin = await runGit(path, ["config", "--get", "remote.origin.url"], { env: ceiling }).catch(() => "");
	const remote = parseGitHubRemote(origin);
	if (
		!remote ||
		remote.owner.toLowerCase() !== source.owner.toLowerCase() ||
		remote.name.toLowerCase() !== source.name.toLowerCase()
	) {
		// The origin is named by its owner and name only: the address itself may hold a token.
		throw new CloneRefused(
			remote
				? `${path} is already there and is a clone of ${remote.owner}/${remote.name}, not ${source.fullName}, so it is left as it is. Move it away, then clone again.`
				: foreign,
		);
	}
	const head = await runGit(path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { env: ceiling }).catch(
		() => "",
	);
	if (!head) {
		throw new CloneRefused(
			`${path} is a clone of ${source.fullName} with no commit checked out, so it did not finish. Delete that folder, then clone again.`,
		);
	}
}

/** Renames the finished clone into place. False when something is at the path now that is not an empty folder. */
async function moveIntoPlace(partial: string, path: string): Promise<boolean> {
	try {
		await rename(partial, path);
		return true;
	} catch (error) {
		if (!isCode(error, "EEXIST") && !isCode(error, "ENOTEMPTY") && !isCode(error, "EPERM")) throw error;
	}
	if ((await folderState(path)) === "taken") return false;
	// An empty folder a rename cannot replace on this system: it is removed, and only if it is still empty.
	await rmdir(path).catch(() => undefined);
	try {
		await rename(partial, path);
		return true;
	} catch {
		return false;
	}
}

/** Removes an unfinished clone; git may still be closing files in it for a moment after it was stopped. */
async function discard(partial: string): Promise<void> {
	await rm(partial, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
}

/** Removes what a clone killed outright left in `.partial`: nothing there that old is still being written. */
async function sweepStalePartials(partials: string): Promise<void> {
	const now = Date.now();
	for (const entry of await readdir(partials).catch(() => [])) {
		const path = join(partials, entry);
		const stats = await lstat(path).catch(() => undefined);
		if (stats && now - stats.mtimeMs > STALE_PARTIAL_MS) {
			await rm(path, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}

/** What went wrong, as a sentence: a repository GitHub would not give, or git's own last line. */
export function cloneFailure(
	source: CloneSource,
	error: unknown,
	signal: AbortSignal | undefined,
	withToken = false,
): Error {
	if (signal?.aborted) {
		return new Error(`Stopped cloning ${source.fullName}; nothing was left behind.`);
	}
	const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr) : "";
	if (
		/could not read Username|Repository not found|Authentication failed|terminal prompts disabled|\b403\b/iu.test(
			stderr,
		)
	) {
		return new Error(
			withToken
				? `GitHub did not give ${source.fullName} with the Relay app's token: the app may no longer be installed on it, or may not see it.`
				: `GitHub did not give ${source.fullName}: it does not exist, or it is private. Only public repositories can be cloned for now; clone a private one yourself, then use it from inside its folder.`,
		);
	}
	const last = stderr
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.at(-1);
	return new Error(`Could not clone ${source.fullName}: ${last ?? message(error)}`);
}

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const name of DROPPED_ENV) delete env[name];
	return { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", ...extra };
}

async function runGit(
	cwd: string,
	args: string[],
	options: { signal?: AbortSignal; timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		maxBuffer: MAX_BUFFER,
		timeout: options.timeoutMs ?? 60_000,
		env: gitEnv(options.env),
		windowsHide: true,
		...(options.signal ? { signal: options.signal } : {}),
	});
	return stdout.trim();
}

function isCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
