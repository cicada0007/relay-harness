/**
 * What `/account` says, and what it admits to sending.
 *
 * The status block is built from the account file and nothing else, so these
 * tests write an account to a scratch directory and read the words back.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRelayAccountStatus } from "../src/core/relay-account/status.js";
import { type RelayAccount, saveRelayAccount } from "../src/core/relay-account/store.js";
import { describeRelayAccount, type RelayAccountStatus, shortProducerId } from "../src/core/relay-account/summary.js";

const dirs: string[] = [];

function scratchAccountPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-account-status-"));
	dirs.push(dir);
	return join(dir, "relay-account", "account.json");
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const DANA: RelayAccount = {
	server: "https://relayevals.com",
	producerId: `producer:${"a".repeat(64)}`,
	token: "tok_live_abc",
	githubLogin: "dana",
	linkedAt: "2026-09-01T00:00:00.000Z",
};

function allText(status: RelayAccountStatus): string {
	return [...status.rows.map((row) => `${row.label} ${row.value}`), ...status.notes].join("\n");
}

describe("a machine with no account", () => {
	it("is complete as it is, and says where to sign in", () => {
		const status = describeRelayAccount(undefined);

		expect(status.rows).toEqual([{ label: "Account", value: "not signed in" }]);
		expect(status.notes[0]).toBe("Relay runs the same whether or not this machine is signed in.");
		expect(status.notes.at(-1)).toBe("Sign in with /account login.");
	});

	it("says what signing in sends before anyone signs in", () => {
		const text = allText(describeRelayAccount(undefined));

		expect(text).toContain("Signing in reports what each session costs");
		expect(text).toContain("counts and money only, never your code, file names or prompts");
		expect(text).toContain("/account reporting off");
	});
});

describe("a signed-in machine", () => {
	it("names the account, the machine and the server", () => {
		expect(describeRelayAccount(DANA).rows).toEqual([
			{ label: "Signed in as", value: "dana" },
			{ label: "Machine", value: shortProducerId(DANA.producerId) },
			{ label: "Server", value: "https://relayevals.com" },
		]);
	});

	it("falls back to the machine when GitHub gave no login", () => {
		expect(describeRelayAccount({ ...DANA, githubLogin: null }).rows[0]).toEqual({
			label: "Signed in as",
			value: shortProducerId(DANA.producerId),
		});
	});

	it("says it reports session costs by default, and how to stop it", () => {
		const text = allText(describeRelayAccount(DANA));

		expect(text).toContain("This machine reports what each session costs");
		expect(text).toContain("/account reporting off stops it");
	});

	it("says the opposite when somebody opted out", () => {
		const text = allText(describeRelayAccount(DANA, { usageReporting: false }));

		expect(text).toContain("does not report what its sessions cost");
		expect(text).not.toContain("This machine reports what each session costs");
	});

	it("mentions no team, plan or pricing page: the account only meters usage", () => {
		for (const status of [describeRelayAccount(undefined), describeRelayAccount(DANA)]) {
			expect(allText(status)).not.toMatch(/\b(team|teams|plan|plans|pricing)\b/iu);
		}
	});
});

describe("which server", () => {
	it("names both when the environment disagrees with the account", () => {
		const text = allText(describeRelayAccount(DANA, { ambientServer: "https://staging.test" }));

		expect(text).toContain("signed in to https://relayevals.com; RELAY_SERVER points at https://staging.test");
		expect(text).toContain("Session reports go to https://relayevals.com");
	});

	it("says nothing about a second server when they agree, or when there is nothing to compare", () => {
		expect(allText(describeRelayAccount(DANA, { ambientServer: "https://relayevals.com" }))).not.toContain(
			"RELAY_SERVER",
		);
		expect(
			allText(describeRelayAccount({ ...DANA, server: "" }, { ambientServer: "https://staging.test" })),
		).not.toContain("RELAY_SERVER");
	});
});

describe("what /account status does", () => {
	it("reads the account from disk and hands the environment's server in", () => {
		const accountPath = scratchAccountPath();
		saveRelayAccount(DANA, accountPath);

		const status = resolveRelayAccountStatus({
			accountPath,
			env: { RELAY_SERVER: "https://staging.test/" },
			usageReporting: true,
		});

		expect(status.rows[0]).toEqual({ label: "Signed in as", value: "dana" });
		expect(allText(status)).toContain("RELAY_SERVER points at https://staging.test.");
	});

	it("passes the reporting switch through", () => {
		const accountPath = scratchAccountPath();
		saveRelayAccount(DANA, accountPath);

		const status = resolveRelayAccountStatus({ accountPath, env: {}, usageReporting: false });

		expect(allText(status)).toContain("does not report what its sessions cost");
	});

	it("describes a machine with no account when there is no account file", () => {
		expect(resolveRelayAccountStatus({ accountPath: scratchAccountPath(), env: {} }).rows).toEqual([
			{ label: "Account", value: "not signed in" },
		]);
	});
});
