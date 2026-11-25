// Checks the inline installer's parts one at a time (O01, O02, O10; decision 6), by running install.sh's own functions
// in a harness: the script up to its last line, then one case. Nothing is downloaded and nothing leaves the machine:
// curl, uname and sw_vers are stand-in shell functions where a case needs them.
//   - the OS gate: macOS 12 and older, a 32-bit Linux and Windows outside WSL each stop at the first step, saying what
//     is supported and what to do next; macOS 13+ and 64-bit Linux pass;
//   - the network steps try 3 times, then say whose it is (a timeout names "3 tries, 10s each"); a file that is not
//     there is not tried again;
//   - the download's bar: %, MB/s and the seconds left, from the bytes on disk and the server's length;
//   - the capsule: arrows that move with the frame, and a still ● under reduced motion (the spinner too);
//   - the block: 11 rows in a wide terminal, 6 in a narrow one, each inside the terminal's width;
//   - no "Set up now?" (23 Nov 2026): in a terminal relay starts right away, whatever keys are waiting, and says so;
//   - the last screen (spec §3.1, §5.4): "installed and signed." only when the signature was verified, the checksum and
//     the signature said once, what is and is not sent said once and truly, "exec $SHELL" only when the installer does
//     not start relay and this terminal would not find it, no uninstall line, at most 12 rows;
//   - the count left for Relay: one line per install, the last 20 kept, Ctrl+C as INSTALL_CANCELLED, nothing at all
//     under DO_NOT_TRACK=1 or with telemetry off in Relay's settings.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.platform === "win32") {
	console.log("Installer inline check skipped on Windows.");
	process.exit(0);
}

const source = readFileSync("install.sh", "utf-8");
const mainCall = '\nmain "$@"';
const cut = source.lastIndexOf(mainCall);
if (cut === -1) {
	console.error('Installer inline check failed: could not find the final main "$@" call.');
	process.exit(1);
}
const prelude = source.slice(0, cut);
const root = mkdtempSync(join(tmpdir(), "relay-installer-inline-"));
const failures = [];
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]/gu;

function check(condition, message) {
	if (!condition) failures.push(message);
}

let cases = 0;
/** Runs `body` after install.sh's functions, with no terminal; returns what it printed and its exit status. */
function run(body, env = {}) {
	cases += 1;
	const dir = join(root, `case-${cases}`);
	mkdirSync(join(dir, "home"), { recursive: true });
	const file = join(dir, "harness.sh");
	writeFileSync(file, `${prelude}\n${body}\n`);
	const result = spawnSync("sh", [file], {
		env: {
			PATH: process.env.PATH,
			HOME: join(dir, "home"),
			SHELL: "/bin/zsh",
			LANG: "en_US.UTF-8",
			RELAY_DOWNLOAD_BASE_URL: "file:///nowhere",
			RELAY_INSTALL_RETRY_DELAY: "0",
			TMPDIR: dir,
			...env,
		},
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
		timeout: 30_000,
	});
	return { status: result.status, out: `${result.stdout}${result.stderr}`.replace(ansi, ""), dir };
}

try {
	// ── the OS gate (O10 3) ──
	const gate = (os, arch, mac = "15.1") => `
relay_os_name() { printf '%s' '${os}'; }
relay_os_arch() { printf '%s' '${arch}'; }
relay_macos_version() { printf '%s' '${mac}'; }
relay_ui_init
relay_check_machine
printf 'PASSED %s\\n' "$relay_os_line"`;
	{
		const old = run(gate("Darwin", "x86_64", "12.7"));
		check(old.status === 1, `macOS 12.7: expected exit 1, got ${old.status}\n${old.out}`);
		for (const line of [
			"relay-install: ✗ macOS 12.7 · Intel · zsh stopped",
			"relay-install: ✗ stopped · relay needs macOS 13 or later · this Mac has 12.7",
			"relay-install:   nothing was downloaded or installed · ~/.zshrc untouched",
			"relay-install:   supported  macOS 13+ (Apple silicon or Intel)",
			"relay-install:   next: update macOS · System Settings → General → Software Update",
		]) {
			check(old.out.includes(line), `macOS 12.7: expected "${line}"\n${old.out}`);
		}
		const ok = run(gate("Darwin", "arm64", "15.1"));
		check(ok.out.includes("PASSED macOS 15 · Apple silicon · zsh"), `macOS 15: expected it to pass\n${ok.out}`);
		const thirteen = run(gate("Darwin", "x86_64", "13.0"));
		check(thirteen.out.includes("PASSED macOS 13 · Intel · zsh"), `macOS 13: expected it to pass\n${thirteen.out}`);
		const linux = run(gate("Linux", "aarch64"));
		check(linux.out.includes("PASSED Linux aarch64 · zsh"), `Linux arm64: expected it to pass\n${linux.out}`);
		const i686 = run(gate("Linux", "i686"));
		check(
			i686.status === 1 && i686.out.includes("relay needs Linux on x86_64 or arm64 · this machine is i686"),
			`32-bit Linux: expected a stop\n${i686.out}`,
		);
		const windows = run(gate("MINGW64_NT-10.0", "x86_64"));
		check(
			windows.status === 1 &&
				windows.out.includes("relay runs on Windows only through WSL 2") &&
				windows.out.includes("next: install WSL 2 (wsl --install)"),
			`Windows: expected a stop that names WSL 2\n${windows.out}`,
		);
	}

	// ── 3 tries for the network (O10 2) ──
	const fakeCurl = (codes) => `
relay_curl_calls=0
relay_curl_codes='${codes.join(" ")}'
# Runs in the background (a subshell), so the tries are counted in a file.
curl() {
	relay_curl_calls=$(($(cat "$TMPDIR/calls" 2>/dev/null | wc -l) + 1))
	set -- $relay_curl_codes
	shift $((relay_curl_calls - 1))
	relay_code=\${1:-0}
	printf '%s\\n' "$relay_curl_calls" >>"$TMPDIR/calls"
	if [ "$relay_code" = 0 ]; then printf 'hello' >"$relay_fetch_out"; printf '200'; return 0; fi
	case "$relay_code" in 22) printf '404' ;; 23) printf '503'; return 22 ;; *) printf '000' ;; esac
	return "$relay_code"
}
relay_ui_init
relay_count_version=9.9.9
`;
	{
		const flaky = run(`${fakeCurl([28, 7, 0])}
relay_fetch http://example.invalid/x "$TMPDIR/out" && printf 'GOT %s\\n' "$(cat "$TMPDIR/out")"`);
		check(flaky.out.includes("GOT hello"), `two failures then success: expected the file\n${flaky.out}`);
		check(readFileSync(join(flaky.dir, "calls"), "utf-8").trim().split("\n").length === 3, "two failures then success: expected 3 tries");

		const down = run(`${fakeCurl([28, 28, 28, 0])}
relay_sl_2="Download relay 9.9.9"
relay_fetch https://relayevals.com/stable "$TMPDIR/out" || relay_fail_fetch 2 "the stable release" https://relayevals.com/stable`);
		check(down.status === 1, `three timeouts: expected exit 1\n${down.out}`);
		check(readFileSync(join(down.dir, "calls"), "utf-8").trim().split("\n").length === 3, "three timeouts: expected exactly 3 tries");
		for (const line of [
			"relay-install: ✗ Download relay 9.9.9 stopped · 3 tries, 10s each",
			"relay-install: ✗ couldn't reach relayevals.com · connection timed out",
			"relay-install:   This looks like a network or proxy problem.",
			"relay-install:   nothing was installed · nothing was downloaded · ~/.zshrc untouched",
			"relay-install:     export HTTPS_PROXY=http://proxy.yourcompany.com:8080",
			"relay-install:   no proxy? check your connection · service status: status.relayevals.com",
			"relay-install:   next: run the same command again once you're online",
		]) {
			check(down.out.includes(line), `three timeouts: expected "${line}"\n${down.out}`);
		}

		const missing = run(`${fakeCurl([22, 0])}
relay_sl_2="Download relay 9.9.9"
relay_fetch https://relayevals.com/releases/v9.9.9/x.tgz "$TMPDIR/out" || relay_fail_fetch 2 "relay 9.9.9" https://relayevals.com/releases/v9.9.9/x.tgz`);
		check(readFileSync(join(missing.dir, "calls"), "utf-8").trim() === "1", "a 404: expected one try only");
		check(
			missing.out.includes("relay-install: ✗ stopped · relay 9.9.9 isn't at https://relayevals.com/releases/v9.9.9/x.tgz · HTTP 404") &&
				missing.out.includes("This looks like a problem on Relay's release server."),
			`a 404: expected the missing-release copy\n${missing.out}`,
		);

		const server = run(`${fakeCurl([23, 23, 23])}
relay_sl_2="Download relay 9.9.9"
relay_fetch https://relayevals.com/stable "$TMPDIR/out" || relay_fail_fetch 2 "the stable release" https://relayevals.com/stable`);
		check(
			server.out.includes("✗ Download relay 9.9.9 stopped · 3 tries") &&
				!server.out.includes("10s each") &&
				server.out.includes("answered with an error · HTTP 503"),
			`three 503s: expected 3 tries and the server's error\n${server.out}`,
		);
	}

	// ── the download's bar (O01) ──
	{
		const bar = run(`
relay_fetch_out="$TMPDIR/pkg"
head -c 9200000 /dev/zero >"$relay_fetch_out"
printf 'HTTP/1.1 200 OK\\r\\nContent-Length: 18400000\\r\\n\\r\\n' >"$relay_fetch_out.headers"
relay_now_ds() { printf '30'; }
relay_download_meta 0
printf 'META[%s]\\n' "$relay_sm_2"
rm -f "$relay_fetch_out.headers"
relay_download_meta 0
printf 'WAIT[%s]\\n' "$relay_sm_2"`);
		check(
			bar.out.includes("META[ · 18.4 MB  ▓▓▓▓▓▓░░░░░░  50% ·  9.2 MB ·  3.1 MB/s · ~3s]"),
			`the bar: expected half a bar, 9.2 MB in, 3.1 MB/s and ~3s left\n${bar.out}`,
		);
		check(bar.out.includes("WAIT[ · connecting…]"), `the bar: expected "connecting…" before the length is known\n${bar.out}`);
	}

	// ── the capsule and the spinner (O01, the master logo K23; reduced motion) ──
	{
		const frames = run(`
relay_screen_cols=139
for f in 0 1 2 3 4; do relay_live_frame=$f; relay_capsule_row 3; printf 'M[%s] S[%s]\\n' "$relay_cr_out" "$(relay_spinner)"; done
for r in 1 2 4 5; do relay_capsule_row $r; printf 'L[%s]\\n' "$relay_cr_out"; done
relay_live_frame=9; relay_capsule_row 3; relay_live_done_line=1; relay_live_frame=30; relay_capsule_row 3; printf 'D[%s]\\n' "$relay_cr_out"
relay_live_done_line=
relay_motion=reduced
for f in 0 1; do relay_live_frame=$f; relay_capsule_row 3; printf 'R[%s] S[%s]\\n' "$relay_cr_out" "$(relay_spinner)"; done`);
		const middles = [...frames.out.matchAll(/M\[(.*?)\]/gu)].map((match) => match[1]);
		check(middles.length === 5, `capsule: expected 5 frames\n${frames.out}`);
		check(middles.every((middle) => [...middle].length === 53), `capsule: every row is the grid's 53 cells\n${frames.out}`);
		check(new Set(middles).size === 5, `capsule: the arrow moves a dot each frame\n${frames.out}`);
		check(middles.every((middle) => middle.includes("→")), `capsule: an arrow while work runs\n${frames.out}`);
		check(middles[0].indexOf("→") === 4 && middles[1].indexOf("→") === 6, `capsule: the arrow starts where O01 draws it\n${frames.out}`);
		const logo = [...frames.out.matchAll(/L\[(.*?)\]/gu)].map((match) => match[1]);
		const art = [
			[17, "▄▄▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▄▄"],
			[15, "▄▀                   ▀▄"],
			[15, "▀▄        ▄▄▄        ▄▀"],
			[17, "▀▀▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▀▀"],
		];
		check(
			logo.length === 4 && art.every(([at, text], index) => logo[index].indexOf(text) === at),
			`capsule: O01's capsule at column 14 of its grid\n${frames.out}`,
		);
		const stopped = frames.out.match(/D\[(.*?)\]/u)?.[1] ?? "";
		check(stopped.indexOf("→") === 22, `capsule: the arrow stops where it was when the work is done\n${frames.out}`);
		const reduced = [...frames.out.matchAll(/R\[(.*?)\] S\[(.*?)\]/gu)];
		check(
			reduced.length === 2 && reduced[0][1] === reduced[1][1] && reduced[0][1].indexOf("→") === 32 && reduced.every((match) => match[2] === "●"),
			`reduced motion: the arrow drawn once at frame 14, and a still ● as the spinner\n${frames.out}`,
		);
		const spinners = [...frames.out.matchAll(/M\[.*?\] S\[(.*?)\]/gu)].map((match) => match[1]);
		check(new Set(spinners).size === 5, `spinner: a new frame each tick\n${frames.out}`);
	}

	// ── the block's shape (≤ 12 rows, inside the width) ──
	for (const [cols, rows] of [
		[137, 11],
		[80, 11],
		[50, 6],
	]) {
		const block = run(`
relay_live=1
relay_screen_cols=${cols}
[ ${cols} -lt 64 ] && relay_live_wide=0
relay_count_version=0.6.122
relay_live_phase="step 2 of 5 · downloading"
relay_st_1=done relay_sl_1="macOS 15 · Apple silicon · zsh"
relay_st_2=running relay_sl_2="Downloading relay 0.6.122" relay_sm_2=" · 18.4 MB ▓▓▓▓▓▓▓░░░░░ 62% · 6.1 MB/s · ~1s"
[ "\$relay_live_wide" = 0 ] && relay_sm_2=" · 62% · ~1s"
relay_sl_3="Verify checksum" relay_sl_4="Install relay" relay_sl_5="Add relay to PATH in ~/.zshrc"
relay_compose_frame
printf '%s' "$relay_frame_text"`);
		const lines = block.out.replace(/\n$/u, "").split("\n");
		check(lines.length === rows, `${cols} columns: expected ${rows} rows, got ${lines.length}\n${block.out}`);
		check(lines.length <= 12, `${cols} columns: more than 12 rows`);
		for (const line of lines) {
			check([...line].length <= cols - 1, `${cols} columns: "${line}" is ${[...line].length} wide`);
		}
		check(block.out.includes(cols < 64 ? "Relay 0.6.122 · step 2 of 5" : "Relay  0.6.122 · installer"), `${cols} columns: expected the header\n${block.out}`);
		check(block.out.includes("○ Verify checksum"), `${cols} columns: expected a pending step\n${block.out}`);
		check(block.out.includes("✓ macOS 15"), `${cols} columns: expected a done step\n${block.out}`);
	}

	// ── no "Set up now?" (23 Nov 2026): in a terminal relay starts right away, and no key is read ──
	for (const [label, bytes] of [
		["nothing typed", Buffer.from("")],
		["2", Buffer.from("2")],
		["Esc", Buffer.from([0x1b])],
	]) {
		const device = join(root, `keys-${label.replace(/\s+/gu, "-")}`);
		writeFileSync(device, bytes);
		const answer = run(
			`
relay_live=1
version=0.6.122 relay_done_elapsed=4.2s relay_digest=9f2c0000e1a0 relay_installed_bin="$HOME/.relay/bin/relay"
relay_path_head="PATH added to ~/.zshrc" relay_path_paren="(1 line)"
relay_ask_setup
printf 'ANSWER %s\\n' "$relay_setup_answer"`,
			{ RELAY_INSTALLER_TTY: device, RELAY_INSTALL_HOLD: "0" },
		);
		check(answer.out.includes("ANSWER now"), `no question, with ${label} typed: expected relay to start\n${answer.out}`);
		check(
			answer.out.includes("→ Starting it now. Next time, type relay in a new terminal.") &&
				!answer.out.includes("Set up now?"),
			`no question: expected the one line that says relay is starting\n${answer.out}`,
		);
	}
	{
		const later = run(`relay_live=1 version=0.6.122; relay_ask_setup; printf 'ANSWER %s\\n' "$relay_setup_answer"`, {
			RELAY_INSTALL_SETUP: "later",
			RELAY_INSTALL_HOLD: "0",
		});
		check(later.out.trim().endsWith("ANSWER later"), `RELAY_INSTALL_SETUP=later: expected later without asking\n${later.out}`);
	}

	// ── the last screen (spec §3.1, §5.4): one fact once, every promise literally true ──
	{
		const finished = (then, env = {}) =>
			run(
				`
relay_live=1
version=0.6.122 relay_done_elapsed=4.2s relay_digest=9f2c0000e1a0 relay_installed_bin="$HOME/.relay/bin/relay"
relay_path_head="PATH added to ~/.zshrc" relay_path_paren="(1 line)"
${then}`,
				{ RELAY_INSTALL_HOLD: "0", ...env },
			);
		const lines = (out) => out.replace(/\r/gu, "").split("\n").filter((line) => line.trim() !== "");
		const sent =
			"nothing was sent during install · Relay counts installs anonymously, and tells you before sending any · DO_NOT_TRACK=1 turns that off";

		const signedNow = finished("relay_signature_ok=1\nrelay_block_draw now");
		for (const line of [
			"✓ Relay 0.6.122 is installed and signed.",
			"  ~/.relay/bin/relay · sha256 9f2c…e1a0 · 4.2s",
			"  PATH added to ~/.zshrc (1 line)",
			`  ${sent}`,
			"→ Starting it now. Next time, type relay in a new terminal.",
		]) {
			check(lines(signedNow.out).includes(line), `starting relay, signed: expected "${line}"\n${signedNow.out}`);
		}
		for (const [label, out] of [["signed, starting", signedNow.out]]) {
			check((out.match(/sign/gu) ?? []).length === 1, `${label}: the signature said more than once\n${out}`);
			check((out.match(/sha256/gu) ?? []).length === 1, `${label}: the checksum said more than once\n${out}`);
			for (const gone of ["uninstall", "exec $SHELL", "not Relay", "nothing is sent", "Found "]) {
				check(!out.includes(gone), `${label}: still says "${gone}"\n${out}`);
			}
		}

		const unsignedNow = finished("relay_on_current_path() { return 0; }\nrelay_block_draw now");
		check(
			lines(unsignedNow.out)[0] === "✓ Relay 0.6.122 is installed." && !unsignedNow.out.includes("signed"),
			`not signed: expected no word about a signature\n${unsignedNow.out}`,
		);
		check(
			unsignedNow.out.includes("→ Starting it now. Next time, type relay in any terminal."),
			`starting relay, this terminal finds it: expected "any terminal"\n${unsignedNow.out}`,
		);

		const laterNew = finished("relay_block_draw later");
		check(
			laterNew.out.includes("→ In this terminal, run exec $SHELL first, or open a new one. Then type relay.") &&
				!laterNew.out.includes("Starting"),
			`not starting relay, this terminal does not find it: expected exec $SHELL\n${laterNew.out}`,
		);
		const laterHere = finished("relay_on_current_path() { return 0; }\nrelay_block_draw later");
		check(
			laterHere.out.includes("→ Type relay to start.") && !laterHere.out.includes("exec $SHELL"),
			`not starting relay, this terminal finds it: expected no exec $SHELL\n${laterHere.out}`,
		);
		const shadowed = finished("relay_count_outcome=INSTALL_NOT_ON_PATH\nrelay_block_draw later\nrelay_block_draw now");
		check(
			shadowed.out.includes("→ Run ~/.relay/bin/relay to start.") && shadowed.out.includes("→ Starting it now.\n"),
			`another relay first on PATH: expected the full path, and no promise about next time\n${shadowed.out}`,
		);
		const notCounted = finished("relay_block_draw later", { DO_NOT_TRACK: "1" });
		check(
			notCounted.out.includes("  nothing was sent during install, and nothing was counted") && !notCounted.out.includes("DO_NOT_TRACK"),
			`DO_NOT_TRACK=1: expected "nothing was counted"\n${notCounted.out}`,
		);
		for (const [label, out] of [
			["starting relay", signedNow.out],
			["not starting relay", laterNew.out],
		]) {
			check(lines(out).length <= 12, `${label}: more than 12 rows\n${out}`);
		}

		const plain = run(`
version=0.6.122 relay_install_started_ds=0 relay_digest=9f2c0000e1a0 relay_installed_bin="$HOME/.relay/bin/relay"
relay_summary`);
		check(
			plain.out.includes(`relay-install: ${sent}`) &&
				plain.out.includes("relay-install: next: relay --version\n") &&
				!plain.out.includes("ci --help") &&
				!plain.out.includes("telemetry off"),
			`plain lines: expected what is sent, and relay --version as the next step\n${plain.out}`,
		);
	}
	// ── what relay's first run reads its keys from: never the /dev/tty alias when the terminal can be named ──
	{
		const given = run(`printf 'INPUT %s\\n' "$(relay_setup_input)"`, { RELAY_INSTALLER_TTY: "/dev/null" });
		check(given.out.trim() === "INPUT /dev/null", `RELAY_INSTALLER_TTY: expected it as relay's input\n${given.out}`);
		const none = run(`printf 'INPUT %s\\n' "$(relay_setup_input </dev/null 2>/dev/null)"`);
		/* With no terminal on stdout or stderr, ps may still name this shell's controlling terminal (a developer's run);
		   under CI there is none, and the fallback is /dev/tty. Either way, a terminal device. */
		check(/^INPUT \/dev\/(tty|ttys\d+|pts\/\d+)$/u.test(none.out.trim()), `no terminal on stdout or stderr: expected a terminal device\n${none.out}`);
		check(
			!source.includes('exec "$relay_installed_bin" <"${RELAY_INSTALLER_TTY:-/dev/tty}"'),
			"install.sh still starts relay's first run on the /dev/tty alias, where the native build reads no keys on macOS",
		);
		check(source.includes('exec "$relay_installed_bin" <"$relay_ss_input"'), "install.sh: expected relay's first run on relay_setup_input");
	}
	{
		const env = run(`relay_live=1 version=0.6.122; relay_ask_setup; printf 'ANSWER %s\\n' "$relay_setup_answer"`, {
			RELAY_INSTALL_SETUP: "now",
			RELAY_INSTALL_HOLD: "0",
		});
		check(env.out.trim().endsWith("ANSWER now"), `RELAY_INSTALL_SETUP=now: expected now without asking\n${env.out}`);
		const plain = run(`relay_ask_setup; printf 'ANSWER %s\\n' "$relay_setup_answer"`);
		check(plain.out.trim() === "ANSWER later", `no terminal: expected later without asking\n${plain.out}`);
	}

	// ── the count left for Relay (decision 6) ──
	{
		const counts = run(`
relay_count_version=9.9.9
relay_count_finished=1
i=0
while [ $i -lt 22 ]; do relay_send_count 0; i=$((i + 1)); done
relay_count_finished=0
relay_count_step=INSTALL_DOWNLOAD
relay_send_count 1
relay_count_signalled=130
relay_send_count 130
relay_count_signalled=143
relay_send_count 143
cat "$HOME/.relay/agent/install-counts.jsonl"
ls -l "$HOME/.relay/agent/install-counts.jsonl" | cut -c1-10`);
		const lines = counts.out
			.split("\n")
			.filter((line) => line.startsWith("{"))
			.map((line) => JSON.parse(line));
		check(lines.length === 20, `count file: expected the last 20 lines, got ${lines.length}`);
		check(lines.at(-2)?.code === "INSTALL_DOWNLOAD" && lines.at(-2)?.name === "relay.blocked", "count file: a failed step is relay.blocked");
		check(lines.at(-1)?.code === "INSTALL_CANCELLED", "count file: Ctrl+C is INSTALL_CANCELLED, and a TERM writes nothing");
		check(lines[0]?.name === "relay.installed" && lines[0]?.code === "NEW", "count file: an install is relay.installed NEW");
		check(counts.out.includes("-rw-------"), `count file: expected 0600\n${counts.out}`);

		const off = run(`relay_count_finished=1; relay_send_count 0; ls "$HOME/.relay/agent" 2>/dev/null || :; printf 'END\\n'`, {
			DO_NOT_TRACK: "1",
		});
		check(off.out.trim() === "END", `DO_NOT_TRACK=1: expected nothing written\n${off.out}`);
		const settingsOff = run(`
mkdir -p "$HOME/.relay/agent"
printf '{ "telemetry": { "enabled": false } }' >"$HOME/.relay/agent/settings.json"
relay_count_finished=1; relay_send_count 0; ls "$HOME/.relay/agent"`);
		check(settingsOff.out.trim() === "settings.json", `telemetry off in settings: expected nothing written\n${settingsOff.out}`);
		const emptyUrl = run(`relay_count_finished=1; relay_send_count 0; ls "$HOME/.relay/agent" 2>/dev/null || :; printf 'END\\n'`, {
			RELAY_COUNTS_URL: "",
		});
		check(emptyUrl.out.trim() === "END", `RELAY_COUNTS_URL empty: expected nothing written\n${emptyUrl.out}`);
		check(!source.includes("curl -fs -m 3"), "install.sh still has the curl that sent the count");
	}
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failures.length > 0) {
	console.error(["Installer inline check failed:", ...failures.map((failure) => `- ${failure}`)].join("\n"));
	process.exit(1);
}
console.log(`Installer inline check passed (${cases} cases).`);
