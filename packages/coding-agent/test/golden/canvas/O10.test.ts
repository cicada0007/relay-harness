/**
 * O10 · When install goes wrong: the four windows of the design, each with its sample data. A checksum that doesn't
 * match (77×20), no network after 3 tries, a Mac too old for relay, and CI (not a terminal: plain "relay-install:"
 * lines, no colour, exit 0). The first three run install.sh's own steps with the stopping one stood in; the fourth is a
 * whole install from a release on disk (file://) as a Linux CI job would see it.
 *
 * Known exception, decision 11 (bell only, until phone exists): the unsupported-system window's last two rows ("or run
 * relay on a supported machine; its notifications / still reach this Mac and your phone · relayevals.com/docs/systems")
 * are one row without the notifications promise: nothing sends Relay's notifications from another machine to this
 * Mac or a phone yet.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { block, type CanvasRow, designRows, goldenBlock, roleMismatches } from "./canvas-golden.js";
import { installerScreen, runInstaller, shellRows } from "./installer.js";
import { ansiBlock } from "./terminal.js";

const PROMPT = "relayevals@Sathwiks-MacBook-Air ~ % ";

/** One of the board's other windows as rows: its drawn rows, with the blank ones between them put back. */
function snippetRows(index: number): { rows: string[]; design: CanvasRow[] } {
	const design = designRows("O10", index);
	const rows: string[] = Array(design.length === 0 ? 0 : design[design.length - 1].row + 1).fill("");
	for (const row of design) rows[row.row] = row.text.replace(/\s+$/u, "");
	return { rows, design };
}

const terminal = (lines: string) => `
relay_ui_init
relay_live=1
relay_ui_colours
relay_screen_cols=77
relay_method=binary
relay_signature_required() { return 0; }
${lines}`;

describe("O10 · when install goes wrong", () => {
	it("1 · checksum mismatch: stopped before installing", () => {
		const run = runInstaller(
			terminal(`
version=0.6.122 relay_count_version=0.6.122
relay_live_start
relay_step_set 1 done "Found macOS 15 · Apple silicon · zsh"
relay_pl_2="Download relay 0.6.122"
relay_step_set 2 done "Downloaded relay 0.6.122" " · 18.4 MB in 2.9s"
relay_pl_3="Verify checksum and signature"
relay_step_set 3 running "Verifying checksum and signature"
relay_fail_checksum 9f2c7a0000000000000000000000000000000000000000000000000000ffe1a0 41b75500000000000000000000000000000000000000000000000000001107dc`),
		);
		expect(run.status).toBe(1);
		const screen = installerScreen(shellRows("Last login: Tue Oct 27 09:14:02 on ttys002"), run.out, 77, PROMPT);
		expect(block(screen)).toEqual(goldenBlock("O10"));
		expect(roleMismatches(designRows("O10"), ansiBlock(screen), { skipRows: [0, 1, 2, 16] })).toEqual([]);
	});

	it("2 · no network or proxy: stopped before downloading, after 3 tries", () => {
		const run = runInstaller(
			terminal(`
version=0.6.122 relay_count_version=0.6.122
relay_live_start
relay_step_set 1 done "Found macOS 15 · Apple silicon · zsh"
relay_pl_2="Download relay 0.6.122"
relay_step_set 2 running "Downloading relay 0.6.122"
relay_fetch_kind=network relay_fetch_detail="connection timed out" relay_try_note="3 tries, 10s each"
relay_fail_fetch 2 "relay 0.6.122" https://relayevals.com/releases/v0.6.122/relay-0.6.122-darwin-arm64.tar.gz`),
		);
		expect(run.status).toBe(1);
		const { rows, design } = snippetRows(0);
		const screen = installerScreen(shellRows("Last login: Tue Oct 27 09:20:47 on ttys003"), run.out, 77, PROMPT);
		// Decision 28 (tui-craft-spec §2.2, no blame): the design's row 7 "cause: your network or a proxy, not Relay".
		const expected = [...rows.slice(0, 7), "  This looks like a network or proxy problem.", ...rows.slice(8)];
		expect(block(screen)).toEqual(expected);
		expect(roleMismatches(design, ansiBlock(screen), { skipRows: [0, 1, 2, 7, 15] })).toEqual([]);
	});

	it("3 · unsupported system: stopped at the first check (decision 11: no promise of notifications elsewhere)", () => {
		const run = runInstaller(
			terminal(`
relay_os_name() { printf 'Darwin'; }
relay_os_arch() { printf 'x86_64'; }
relay_macos_version() { printf '12.7'; }
relay_sl_1="Check this Mac"
relay_check_machine`),
		);
		expect(run.status).toBe(1);
		const { rows, design } = snippetRows(1);
		const screen = installerScreen(shellRows("Last login: Tue Oct 27 10:02:11 on ttys000"), run.out, 77, PROMPT);
		// Decision 11: the design's rows 13–14 are one row here; the prompt moves up one.
		// Decision 28 (tui-craft-spec §2, "✓ Found macOS …" → plain): row 3 names the machine without "Found".
		const expected = [
			...rows.slice(0, 3),
			"  ✗ macOS 12.7 · Intel · zsh stopped",
			...rows.slice(4, 13),
			"        or run relay on a supported machine · relayevals.com/docs/systems",
			...rows.slice(15),
		];
		expect(block(screen)).toEqual(expected);
		expect(roleMismatches(design, ansiBlock(screen), { skipRows: [0, 1, 2, 3, 13, 14, 15, 16] })).toEqual([]);
	});

	it("4 · CI, not a terminal: plain lines, no colour, exit 0", () => {
		const dir = mkdtempSync(join(tmpdir(), "rgr-"));
		try {
			// A release on disk: the stable channel, SHA256SUMS and a native build for linux-x64 that answers --version.
			const release = join(dir, "releases", "v0.6.122");
			mkdirSync(join(dir, "stage", "relay"), { recursive: true });
			mkdirSync(release, { recursive: true });
			writeFileSync(join(dir, "stable"), "0.6.122\n");
			const binary = join(dir, "stage", "relay", "relay");
			writeFileSync(binary, "#!/bin/sh\necho 0.6.122\n");
			chmodSync(binary, 0o755);
			const archive = join(release, "relay-0.6.122-linux-x64.tar.gz");
			spawnSync("tar", ["-czf", archive, "-C", join(dir, "stage"), "relay"]);
			const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
			writeFileSync(join(release, "SHA256SUMS"), `${digest}  relay-0.6.122-linux-x64.tar.gz\n`);
			const run = runInstaller(
				`
relay_os_name() { printf 'Linux'; }
relay_os_arch() { printf 'x86_64'; }
relay_is_musl() { return 1; }
relay_signature_required() { return 0; }
verify_relay_release_signature() { relay_signature_ok=1; }
relay_main_inline`,
				{
					RELAY_DOWNLOAD_BASE_URL: `file://${dir}`,
					// The system's own PATH, as a CI job's: no other relay on it.
					PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
					SHELL: "/bin/bash",
					CI: "true",
					GITHUB_PATH: join(dir, "github-path"),
				},
			);
			expect(run.status).toBe(0);
			expect(run.out).not.toContain("\x1b");
			// This run's own data (its HOME, the stand-in's size, sha and times) in place of the design's sample data.
			const lines = run.out
				.replaceAll(run.home, "/home/runner")
				.replace(/\(\d+\.\d MB\)/u, "(18.9 MB)")
				.replace(/downloaded in \d+\.\ds/u, "downloaded in 1.8s")
				.replace(/sha256 \w{4}…\w{4}/u, "sha256 c03a…7b19")
				.replace(/done in \d+\.\ds/u, "done in 2.6s")
				.replace(/\n$/u, "")
				.split("\n");
			const { rows } = snippetRows(2);
			// Decision 28 (tui-craft-spec §2, §5.4): the machine without "found"; what is sent said truly (DO_NOT_TRACK=1
			// here, so nothing is counted either), where the design said "telemetry off"; no "relay ci --help", which
			// is not a command.
			const expected = rows.slice(0, 13);
			expected[3] = "relay-install: Linux x86_64 · bash";
			expected[10] = "relay-install: nothing was sent during install, and nothing was counted";
			expected[12] = "relay-install: next: relay --version";
			expect(["$ curl -fsSL https://relayevals.com/install.sh | bash", ...lines]).toEqual(expected);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
