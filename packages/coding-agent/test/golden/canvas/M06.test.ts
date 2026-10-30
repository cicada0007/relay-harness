/**
 * M06 · Hosting claude and codex: the child's own screen in a real PTY sized rows − 1, Relay's one chrome row at the
 * bottom, every key the child's except the ctrl+] leader. A fake PTY stands in for Bun's; the board snippet's rows are
 * the child's own screen (drawn by claude, never by Relay), so the test checks the hosting rules, not those pixels.
 */

import { describe, expect, test } from "vitest";
import {
	type AttachTerminal,
	attachRefusal,
	attachToAgent,
	chromeRow,
	type PtyChild,
} from "../../../src/cli/attach-agent.js";
import { leaderAction } from "../../../src/modes/interactive/components/full-view.js";

function fakes(columns = 92, rows = 30) {
	const written: string[] = [];
	const toChild: string[] = [];
	const sizes: Array<[number, number]> = [];
	let input: (data: string) => void = () => {};
	let exit: (code: number) => void = () => {};
	let now = 0;
	let killed = 0;
	const terminal: AttachTerminal = {
		columns: () => columns,
		rows: () => rows,
		write: (data) => written.push(typeof data === "string" ? data : Buffer.from(data).toString()),
		onInput: (listener) => {
			input = listener;
			return () => {};
		},
		onResize: () => () => {},
		now: () => now,
	};
	const child: PtyChild = {
		write: (data) => toChild.push(typeof data === "string" ? data : Buffer.from(data).toString()),
		resize: (c, r) => sizes.push([c, r]),
		kill: () => {
			killed += 1;
		},
		exited: new Promise((resolve) => {
			exit = resolve;
		}),
	};
	return {
		terminal,
		child,
		written,
		toChild,
		sizes,
		type: (data: string) => input(data),
		advance: (ms: number) => (now += ms),
		exit: (code: number) => exit(code),
		killed: () => killed,
	};
}

describe("M06 · hosting an agent's own screen", () => {
	test("the child gets rows − 1, its bytes go out untouched, and the chrome row is drawn below its scroll region", async () => {
		const f = fakes();
		let spawned: { command: string[]; rows: number; columns: number; cwd: string } | undefined;
		const done = attachToAgent({
			task: "upload-limits",
			agent: "claude",
			cwd: "/copy",
			command: ["claude", "--continue"],
			spawn: (command, options) => {
				spawned = { command, rows: options.rows, columns: options.columns, cwd: options.cwd };
				options.onData(new TextEncoder().encode("\x1b[1m● Read(tests/api/upload.test.ts)\x1b[0m"));
				return f.child;
			},
			terminal: f.terminal,
		});
		expect(spawned).toEqual({ command: ["claude", "--continue"], rows: 29, columns: 92, cwd: "/copy" });
		expect(f.written.join("")).toContain("\x1b[1;29r");
		expect(f.written.join("")).toContain(
			"attached · claude · upload-limits · keys go to claude · ctrl+] d detach · ctrl+] b board",
		);
		expect(f.written).toContain("\x1b[1m● Read(tests/api/upload.test.ts)\x1b[0m");
		// Every key is the child's: ctrl+c, esc, ctrl+o, shift+tab, enter.
		for (const key of ["\x03", "\x1b", "\x0f", "\x1b[Z", "\r"]) f.type(key);
		expect(f.toChild).toEqual(["\x03", "\x1b", "\x0f", "\x1b[Z", "\r"]);
		// ctrl+] ctrl+] sends one ctrl+]; ctrl+] then d detaches and sends nothing.
		f.type("\x1d");
		f.type("\x1d");
		expect(f.toChild.at(-1)).toBe("\x1d");
		f.type("\x1d");
		f.type("d");
		expect(await done).toBe("detach");
		expect(f.toChild.filter((key) => key === "d")).toEqual([]);
	});

	test("the leader waits one second, then the key is the child's again; b, n, s, l are Relay's", async () => {
		const f = fakes();
		const actions: string[] = [];
		const done = attachToAgent({
			task: "upload-limits",
			agent: "codex",
			cwd: "/copy",
			command: ["codex", "resume", "--last"],
			spawn: () => f.child,
			terminal: f.terminal,
			onLeader: (action) => actions.push(action),
		});
		f.type("\x1d");
		f.advance(1500);
		f.type("b");
		expect(f.toChild).toEqual(["b"]);
		for (const key of ["b", "n", "s", "l"]) {
			f.type("\x1d");
			f.type(key);
		}
		expect(actions).toEqual(["board", "next", "stop", "log"]);
		f.exit(0);
		expect(await done).toBe("exited");
	});

	test("the leader's table and the chrome row", () => {
		expect(["d", "b", "n", "s", "l", "\x1d", "x"].map(leaderAction)).toEqual([
			"detach",
			"board",
			"next",
			"stop",
			"log",
			"literal",
			undefined,
		]);
		expect(chromeRow("upload-limits", "claude", 40)).toContain("attached · claude · upload-limits");
	});

	test("an agent still working headless is not attached to: a second session would race it", () => {
		expect(attachRefusal({ task: "upload-limits", agent: "claude", running: true, copy: "/c", pty: true })).toMatch(
			/a second session on the same copy would race it/u,
		);
		expect(
			attachRefusal({ task: "upload-limits", agent: "claude", running: false, copy: "/c", pty: true }),
		).toBeUndefined();
	});
});
