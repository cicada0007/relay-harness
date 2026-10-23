/**
 * The HTML `relay panel` serves, and its stylesheet, in Relay's own tokens (D-54): paper and ink, one monospace voice,
 * verdict colours only inside terminal blocks, light and dark from the same tokens. Nothing loads from another host.
 */

import { APP_NAME } from "../config.js";

export const PANEL_CSP = [
	"default-src 'none'",
	"script-src 'self'",
	"style-src 'self'",
	"img-src 'self' data:",
	// The Relay window's fonts (D-82), served by the panel itself.
	"font-src 'self'",
	"connect-src 'self'",
	"base-uri 'none'",
	"form-action 'self'",
	"frame-ancestors 'none'",
].join("; ");

export function panelPage(version: string): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Relay panel</title>
<link rel="stylesheet" href="/assets/panel.css">
<script type="module" src="/assets/panel.js"></script>
</head>
<body>
<div id="app" data-version="${escapeAttribute(version)}"><p class="boot">Loading the panel…</p></div>
</body>
</html>
`;
}

/** Shown to a browser that has no session: the link `relay panel` printed is the way in. */
export function signedOutPage(): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Relay panel</title>
<link rel="stylesheet" href="/assets/panel.css">
</head>
<body>
<main class="gate">
<p class="wordmark">relay</p>
<h1>Open the panel from its link</h1>
<p>This panel runs on your machine and only opens from the link <code>${APP_NAME} panel</code> printed. That link signs this browser in; nothing else can.</p>
<div class="term"><span class="dim">$</span> ${APP_NAME} panel</div>
<p class="muted">Lost the link, or used it already? Run it again in another terminal: it opens this panel with a new link, good once.</p>
</main>
</body>
</html>
`;
}

/**
 * The first answer to a chat's link without the panel's cookie (`/sessions/<id>`). A browser holds that cookie back on a
 * link followed from another site (it is `SameSite=Strict`), so this page opens the link again from here, where the
 * browser sends it if it has it. `id` is a chat's id, already checked against `CHAT_LINK`.
 */
export function chatOpeningPage(id: string): string {
	const again = `/sessions/${id}?checked=1`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="refresh" content="0;url=${again}">
<title>Relay panel</title>
<link rel="stylesheet" href="/assets/panel.css">
</head>
<body>
<main class="gate">
<p class="wordmark">relay</p>
<h1>Opening the chat…</h1>
<p><a href="${again}">Open it</a> if nothing happens.</p>
</main>
</body>
</html>
`;
}

/** A chat's link in a browser the panel never signed in: what to run, and that the chat opens once it is. */
export function chatLockedPage(platform: NodeJS.Platform = process.platform): string {
	const machine = platform === "darwin" ? "this Mac" : "this computer";
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Relay panel</title>
<link rel="stylesheet" href="/assets/panel.css">
</head>
<body>
<main class="gate">
<p class="wordmark">relay</p>
<h1>Open Relay's panel first</h1>
<p>Relay's panel is locked to the browser you opened it from. Run <code>${APP_NAME} panel</code> on ${machine}, then click the link again.</p>
<div class="term"><span class="dim">$</span> ${APP_NAME} panel</div>
<p class="muted">When the panel opens in this browser, it goes straight to this chat. The chat stays on ${machine}: relayevals.com only lists its title.</p>
</main>
</body>
</html>
`;
}

function escapeAttribute(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

export const PANEL_CSS = `
:root {
	--paper: #fbfbfa;
	--paper-raised: #ffffff;
	--paper-sunk: #f3f3f1;
	--ink: #141412;
	--ink-soft: #4a4a45;
	--ink-faint: #6b6b65;
	--rule: #e4e4e0;
	--rule-strong: #cfcfca;
	--focus: #141412;
	--term-bg: #141412;
	--term-ink: #e8e8e3;
	--term-dim: #8f8f88;
	--term-border: #2a2a27;
	--pass: #5fbf7a;
	--block: #e5645d;
	--unresolved: #d9a441;
	--mono: "Berkeley Mono", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
	--sans: "Switzer", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
	--radius: 6px;
	color-scheme: light;
}
@media (prefers-color-scheme: dark) {
	:root:not([data-theme="light"]) {
		--paper: #11110f;
		--paper-raised: #181816;
		--paper-sunk: #0b0b0a;
		--ink: #ededea;
		--ink-soft: #b4b4ae;
		--ink-faint: #8a8a84;
		--rule: #2a2a27;
		--rule-strong: #3a3a36;
		--focus: #ededea;
		--term-bg: #0b0b0a;
		--term-border: #2a2a27;
		color-scheme: dark;
	}
}
:root[data-theme="dark"] {
	--paper: #11110f;
	--paper-raised: #181816;
	--paper-sunk: #0b0b0a;
	--ink: #ededea;
	--ink-soft: #b4b4ae;
	--ink-faint: #8a8a84;
	--rule: #2a2a27;
	--rule-strong: #3a3a36;
	--focus: #ededea;
	--term-bg: #0b0b0a;
	--term-border: #2a2a27;
	color-scheme: dark;
}

* { box-sizing: border-box; }
html, body { margin: 0; background: var(--paper); color: var(--ink); }
body { font: 15px/1.55 var(--sans); -webkit-font-smoothing: antialiased; }
a { color: inherit; text-underline-offset: 3px; text-decoration-color: var(--rule-strong); }
a:hover { text-decoration-color: var(--ink); }
code, pre, .mono { font-family: var(--mono); font-size: 13px; }
h1, h2, h3 { font-weight: 500; letter-spacing: -0.01em; margin: 0; text-wrap: balance; }
h1 { font-size: 26px; line-height: 1.15; }
h2 { font-size: 18px; line-height: 1.3; }
h3 { font-size: 15px; }
p { margin: 0; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; border-radius: 4px; }
/* Author styles set display on buttons and rows, which would beat the browser's own rule for hidden. */
[hidden] { display: none !important; }
.boot { padding: 48px; font-family: var(--mono); color: var(--ink-faint); }
.muted { color: var(--ink-soft); }
.faint { color: var(--ink-faint); }
.num { font-variant-numeric: tabular-nums; }
.eyebrow { font: 500 11px/1 var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--ink-faint); }
.wordmark { font: 500 18px/1 var(--mono); letter-spacing: -0.01em; }

/* Shell */
.shell { display: grid; grid-template-columns: 232px minmax(0, 1fr); min-height: 100vh; }
.side { border-right: 1px solid var(--rule); padding: 20px 16px; display: flex; flex-direction: column; gap: 24px; position: sticky; top: 0; height: 100vh; }
.side nav { display: flex; flex-direction: column; gap: 2px; }
.side .group { margin-top: 14px; padding: 0 10px 6px; }
.nav { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 10px; border-radius: var(--radius); font: 14px/1.2 var(--mono); color: var(--ink-soft); text-decoration: none; transition: background-color 150ms ease, color 150ms ease; }
.nav:hover { color: var(--ink); background: var(--paper-sunk); }
.nav[aria-current="page"] { color: var(--ink); background: var(--paper-sunk); box-shadow: inset 2px 0 0 var(--ink); }
.nav > span:first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nav .count { font-size: 12px; color: var(--ink-faint); flex: none; }
.nowrap { white-space: nowrap; }
.side .foot { margin-top: auto; display: flex; flex-direction: column; gap: 8px; font: 12px/1.4 var(--mono); color: var(--ink-faint); }
.main { min-width: 0; }
.top { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 32px; border-bottom: 1px solid var(--rule); position: sticky; top: 0; background: var(--paper); z-index: 5; }
.top .where { display: flex; align-items: center; gap: 10px; min-width: 0; }
.top .where .crumb { font: 13px/1 var(--mono); color: var(--ink-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.brakes { display: flex; gap: 8px; flex-wrap: wrap; }
.content { padding: 32px; max-width: 1160px; display: flex; flex-direction: column; gap: 28px; }
.page-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.page-head .lede { margin-top: 8px; max-width: 64ch; color: var(--ink-soft); }

/* Controls */
button, .button { font: 500 13px/1 var(--mono); padding: 9px 14px; border-radius: var(--radius); border: 1px solid var(--rule-strong); background: var(--paper-raised); color: var(--ink); cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; gap: 8px; min-height: 36px; transition: border-color 150ms ease, background-color 150ms ease; white-space: nowrap; }
button:hover, .button:hover { border-color: var(--ink-faint); }
button:active { background: var(--paper-sunk); }
button.primary, .button.primary { background: var(--ink); color: var(--paper); border-color: var(--ink); }
button.primary:hover { opacity: 0.92; }
button.quiet { border-color: transparent; background: transparent; color: var(--ink-soft); }
button.quiet:hover { color: var(--ink); border-color: var(--rule); }
button.danger { border-color: var(--rule-strong); }
button.danger[data-armed="true"] { background: var(--ink); color: var(--paper); border-color: var(--ink); }
button:disabled { opacity: 0.45; cursor: not-allowed; }
input[type="text"], input[type="search"], input[type="password"], input[type="number"], input[type="date"], textarea, select { font: 14px/1.4 var(--sans); color: var(--ink); background: var(--paper-raised); border: 1px solid var(--rule-strong); border-radius: var(--radius); padding: 9px 11px; width: 100%; min-height: 38px; }
textarea { min-height: 120px; resize: vertical; font-family: var(--sans); }
input.mono-input { font-family: var(--mono); font-size: 13px; }
input::placeholder, textarea::placeholder { color: var(--ink-faint); }
label.field, div.field { display: flex; flex-direction: column; gap: 6px; font: 12px/1.3 var(--mono); color: var(--ink-soft); }
.row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.row.end { justify-content: flex-end; }
.stack { display: flex; flex-direction: column; gap: 12px; }
.split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 20px; }

/* Surfaces */
.card { border: 1px solid var(--rule); border-radius: var(--radius); background: var(--paper-raised); padding: 20px; }
.card.flush { padding: 0; }
.card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }
.tile { border: 1px solid var(--rule); border-radius: var(--radius); padding: 16px; background: var(--paper-raised); display: flex; flex-direction: column; gap: 6px; min-height: 104px; }
.tile .value { font: 500 26px/1.1 var(--mono); letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.tile .note { font-size: 12px; color: var(--ink-faint); }
a.tile { color: inherit; text-decoration: none; transition: border-color 150ms ease; }
a.tile:hover { border-color: var(--ink-faint); }
.tile .more { font: 12px/1 var(--mono); color: var(--ink-faint); }
a.tile:hover .more { color: var(--ink); }
.needs .item a { text-decoration-color: var(--rule-strong); }
.needs .item code { font-size: 12px; }
/* "Needs you" as a checklist (DASH-08): a done item stays, struck through and dimmed. */
.checklist .check { display: flex; gap: 10px; align-items: flex-start; min-width: 0; cursor: pointer; }
.checklist .check input { margin: 4px 0 0; flex: none; accent-color: var(--ink); cursor: pointer; }
.checklist .check input:disabled { cursor: not-allowed; }
.checklist li.done .item { text-decoration: line-through; text-decoration-color: var(--ink-faint); color: var(--ink-faint); }
.checklist .done-note { grid-column: 1 / -1; margin: 0; font: 12px/1.5 var(--mono); color: var(--ink-faint); overflow-wrap: anywhere; }
.report .checklist { max-width: none; margin: 8px 0 16px; }
.needs-count { font-weight: 500; color: var(--ink); }
.hint { font: 11px/1.4 var(--mono); color: var(--ink-faint); }
.spark { display: flex; align-items: flex-end; gap: 2px; height: 28px; margin-top: auto; }
.spark span { flex: 1; background: var(--ink-faint); border-radius: 1px; min-height: 1px; }
.spark span.today { background: var(--ink); }
.empty { border: 1px dashed var(--rule-strong); border-radius: var(--radius); padding: 28px; text-align: center; color: var(--ink-soft); display: flex; flex-direction: column; gap: 12px; align-items: center; }

/* Tables and lists */
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th { text-align: left; font: 500 11px/1 var(--mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--ink-faint); padding: 12px 16px; border-bottom: 1px solid var(--rule); white-space: nowrap; }
td { padding: 12px 16px; border-bottom: 1px solid var(--rule); vertical-align: top; }
tr:last-child td { border-bottom: 0; }
tr.clickable { cursor: pointer; }
tr.clickable:hover td, tr.selected td { background: var(--paper-sunk); }
td .title { font-weight: 500; }
td .sub { font: 12px/1.4 var(--mono); color: var(--ink-faint); margin-top: 3px; }

/* Status: glyph and weight carry it, not colour. */
.status { display: inline-flex; align-items: center; gap: 6px; font: 12px/1 var(--mono); padding: 4px 8px; border-radius: 999px; border: 1px solid var(--rule-strong); color: var(--ink-soft); white-space: nowrap; }
.status::before { font-size: 11px; }
.status.queued::before { content: "○"; }
.status.running { color: var(--ink); border-color: var(--ink); }
.status.running::before { content: "▸"; }
.status.verified { color: var(--ink); }
.status.verified::before { content: "✓"; }
.status.parked { color: var(--ink); background: var(--paper-sunk); border-style: dashed; }
.status.parked::before { content: "‖"; }
.status.removed { color: var(--ink-faint); text-decoration: line-through; }
.status.removed::before { content: "–"; }
.status.paused { color: var(--ink); border-style: dashed; }
.status.paused::before { content: "‖"; }
.pill { font: 11px/1 var(--mono); padding: 3px 7px; border-radius: 4px; background: var(--paper-sunk); color: var(--ink-soft); white-space: nowrap; }

/* Onboarding */
.steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.step { display: grid; grid-template-columns: 36px minmax(0, 1fr); gap: 16px; padding: 20px 0; border-top: 1px solid var(--rule); }
.step:first-child { border-top: 0; }
.step .mark { width: 28px; height: 28px; border-radius: 50%; border: 1px solid var(--rule-strong); display: grid; place-items: center; font: 12px/1 var(--mono); color: var(--ink-faint); }
.step.done .mark { background: var(--ink); border-color: var(--ink); color: var(--paper); }
.step.current .mark { border-color: var(--ink); color: var(--ink); }
.step .body { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.step .body > p { color: var(--ink-soft); max-width: 66ch; }
.step.done .body > h3 { color: var(--ink-soft); }
.progress { height: 4px; background: var(--rule); border-radius: 2px; overflow: hidden; }
.progress span { display: block; height: 100%; background: var(--ink); transition: width 300ms ease; }
.choices { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
.choice { text-align: left; display: flex; flex-direction: column; align-items: flex-start; gap: 6px; padding: 14px; min-height: 0; white-space: normal; font-family: var(--sans); }
.choice .name { font: 500 14px/1.2 var(--mono); }
.choice .meta { font-size: 12px; color: var(--ink-faint); font-family: var(--mono); }
.choice[aria-pressed="true"] { border-color: var(--ink); box-shadow: inset 0 0 0 1px var(--ink); }
.notice { border-left: 2px solid var(--ink); padding: 8px 12px; font-size: 13px; color: var(--ink-soft); background: var(--paper-sunk); border-radius: 0 var(--radius) var(--radius) 0; max-width: 72ch; }
.code-box { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
.user-code { font: 500 24px/1 var(--mono); letter-spacing: 0.08em; padding: 12px 16px; border: 1px dashed var(--ink-faint); border-radius: var(--radius); user-select: all; }

/* Terminal surfaces: the only place verdict colours appear. */
.term { background: var(--term-bg); color: var(--term-ink); border: 1px solid var(--term-border); border-radius: var(--radius); padding: 16px 18px; font: 13px/1.6 var(--mono); overflow-x: auto; white-space: pre-wrap; word-break: break-word; }
.term .dim { color: var(--term-dim); }
.term .pass { color: var(--pass); }
.term .block { color: var(--block); }
.term .unresolved { color: var(--unresolved); }
.term.log { max-height: 280px; overflow-y: auto; }
/* The page's focus ring is ink, which a terminal block's own ink background would hide. */
.term :focus-visible { outline-color: var(--term-ink); }

/* Timeline */
.timeline { list-style: none; margin: 0; padding: 0; position: relative; }
.timeline::before { content: ""; position: absolute; left: 79px; top: 0; bottom: 0; width: 1px; background: var(--rule); }
.event { display: grid; grid-template-columns: 64px 32px minmax(0, 1fr); gap: 0; align-items: start; padding: 6px 0; }
.event time { font: 12px/20px var(--mono); color: var(--ink-faint); font-variant-numeric: tabular-nums; }
.event .dot { width: 9px; height: 9px; border-radius: 50%; border: 1px solid var(--ink-faint); background: var(--paper); margin: 6px 0 0 11px; position: relative; z-index: 1; }
.event.major .dot { background: var(--ink); border-color: var(--ink); }
.event .what { font-size: 14px; line-height: 20px; min-width: 0; }
.event .what .task { font: 12px/1 var(--mono); color: var(--ink-faint); margin-right: 6px; }
.event details { margin-top: 4px; }
.event summary { font: 12px/1.4 var(--mono); color: var(--ink-faint); cursor: pointer; }
.event .detail { margin-top: 6px; }
.event .line-link { font: 12px/20px var(--mono); margin-left: 6px; white-space: nowrap; }
/* DASH-12: a check's line opens the file it kept under it; a session's subagents are a tree above its timeline. */
.event .line-button { margin-left: 6px; }
.event .artifact-box { margin-top: 6px; }
.artifact { border: 1px solid var(--rule); border-radius: var(--radius); background: var(--paper); padding: 12px; }
.artifact .meta, .subagent-tree .meta { font: 12px/1.5 var(--mono); color: var(--ink-faint); overflow-wrap: anywhere; }
.artifact table.tests { font-size: 13px; }
.artifact table.tests td { vertical-align: top; overflow-wrap: anywhere; }
.subagent-tree { list-style: none; margin: 0; padding: 0 0 0 18px; border-left: 1px solid var(--rule); }
.subagents > .subagent-tree { padding-left: 0; border-left: 0; }
.subagent-tree .node { padding: 4px 0; font-size: 14px; }
/* The run timeline scrolls in its own pane, newest last, and draws only the lines in view (DASH-05). */
.timeline-card { padding: 12px 20px; }
.timeline-pane { max-height: max(360px, calc(100vh - 320px)); overflow-y: auto; overscroll-behavior: contain; }
.timeline-pane:focus-visible, .event:focus-visible { outline-offset: -2px; }
.timeline .spacer { padding: 0; margin: 0; }
.timeline-head { display: flex; align-items: center; gap: 8px; min-height: 44px; padding: 0 0 8px 96px; font: 12px/1.4 var(--mono); }
.event.target { background: var(--paper-sunk); box-shadow: inset 2px 0 0 var(--ink); }
input.turn-input { width: 96px; }
.auto-width { width: auto; }
.small-button { min-height: 28px; padding: 5px 9px; font-size: 12px; }

/* Report */
.report { font-size: 14px; line-height: 1.6; overflow-wrap: anywhere; }
.report h1 { font-size: 20px; margin: 0 0 8px; }
.report h2 { font-size: 16px; margin: 24px 0 8px; padding-top: 16px; border-top: 1px solid var(--rule); }
.report h3 { font-size: 14px; margin: 16px 0 6px; }
.report p, .report ul, .report ol { margin: 8px 0; max-width: 78ch; }
.report table { font-size: 13px; margin: 8px 0; display: block; overflow-x: auto; }
.report th, .report td { padding: 6px 10px; border: 1px solid var(--rule); text-transform: none; letter-spacing: 0; font-family: var(--sans); font-size: 13px; color: var(--ink); }
.report code { background: var(--paper-sunk); padding: 1px 4px; border-radius: 3px; }

/* Row lists: one card per task, readable at any width. */
.rows { list-style: none; margin: 0; padding: 0; border: 1px solid var(--rule); border-radius: var(--radius); background: var(--paper-raised); }
.rows > li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 16px; padding: 14px 16px; border-top: 1px solid var(--rule); align-items: start; }
.rows > li:first-child { border-top: 0; }
.rows .line { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-width: 0; }
.rows .line a.title { font-weight: 500; text-decoration: none; }
.rows .line a.title:hover { text-decoration: underline; }
.rows .meta { font: 12px/1.5 var(--mono); color: var(--ink-faint); }
.rows .why { grid-column: 1 / -1; font-size: 13px; color: var(--ink-soft); overflow-wrap: anywhere; }
.rows .side-actions { display: flex; gap: 8px; align-items: center; }
.loading { padding: 32px; font: 13px/1 var(--mono); color: var(--ink-faint); }

/* Drawer */
.backdrop { position: fixed; inset: 0; background: rgba(20, 20, 18, 0.18); z-index: 19; }
.drawer { position: fixed; inset: 0 0 0 auto; width: min(560px, 100vw); background: var(--paper); border-left: 1px solid var(--rule); box-shadow: -12px 0 40px rgba(20, 20, 18, 0.08); z-index: 20; display: flex; flex-direction: column; }
.drawer header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; padding: 20px 24px; border-bottom: 1px solid var(--rule); }
.drawer .body { padding: 20px 24px; overflow-y: auto; display: flex; flex-direction: column; gap: 18px; }
.kv { display: grid; grid-template-columns: 120px minmax(0, 1fr); gap: 8px 16px; font-size: 13px; }
.kv dt { font: 12px/1.5 var(--mono); color: var(--ink-faint); }
.kv dd { margin: 0; overflow-wrap: anywhere; }
.toast { position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%); background: var(--ink); color: var(--paper); padding: 10px 16px; border-radius: var(--radius); font: 13px/1.3 var(--mono); z-index: 30; max-width: min(640px, calc(100vw - 32px)); }
.toast.error { background: var(--paper-raised); color: var(--ink); border: 1px solid var(--ink); }
.live { display: inline-flex; align-items: center; gap: 6px; font: 12px/1 var(--mono); color: var(--ink-faint); }
.live::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--ink-faint); }
.live.on::before { background: var(--ink); }
.kbd { font: 11px/1 var(--mono); border: 1px solid var(--rule-strong); border-bottom-width: 2px; border-radius: 4px; padding: 2px 5px; color: var(--ink-soft); }

/* Signed-out gate */
.gate { max-width: 560px; margin: 12vh auto; padding: 0 24px; display: flex; flex-direction: column; gap: 16px; }

/* Shared helpers for the control room pages */
.content.wide { max-width: 1440px; }
.small { font-size: 12px; }
.note { font-size: 12px; color: var(--ink-faint); }
.meta { font: 12px/1.5 var(--mono); color: var(--ink-faint); }
.why { font-size: 13px; color: var(--ink-soft); overflow-wrap: anywhere; }
.pre { white-space: pre-wrap; }
.stack.tight { gap: 4px; min-width: 0; }
.row.between { justify-content: space-between; }
.row.baseline { align-items: baseline; }
.row.grow > input, .row.grow > textarea { flex: 1 1 240px; width: auto; }
.lede.small, .lede .small { font-size: 13px; }
.plain { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.quiet-details summary { font: 12px/1.4 var(--mono); color: var(--ink-faint); cursor: pointer; }
.divider { width: 1px; align-self: stretch; background: var(--rule); margin: 0 4px; }
tr.cursor td { background: var(--paper-sunk); box-shadow: inset 0 1px 0 var(--rule-strong), inset 0 -1px 0 var(--rule-strong); }
tr.cursor td:first-child { box-shadow: inset 2px 0 0 var(--ink), inset 0 1px 0 var(--rule-strong), inset 0 -1px 0 var(--rule-strong); }

/* Flags: a state that is not a task status. Border and glyph carry it. */
.flag { display: inline-flex; align-items: center; gap: 6px; font: 12px/1 var(--mono); padding: 4px 8px; border-radius: 999px; border: 1px solid var(--rule-strong); color: var(--ink-soft); white-space: nowrap; }
.flag.on { color: var(--ink); border-color: var(--ink); }
.flag.on::before { content: "●"; font-size: 8px; }
.flag.off::before { content: "○"; font-size: 9px; }
.flag.warn { color: var(--ink); border-style: dashed; border-color: var(--ink); }
.flag.warn::before { content: "!"; font-weight: 600; }
.flag.none { color: var(--ink-faint); border-style: dotted; }

/* Chips and toolbars */
.toolbar { display: flex; gap: 12px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
.toolbar input[type="search"] { max-width: 320px; }
.chips { display: flex; gap: 6px; flex-wrap: wrap; }
.chip { min-height: 30px; padding: 6px 12px; border-radius: 999px; font-size: 12px; color: var(--ink-soft); }
.chip.active { background: var(--ink); color: var(--paper); border-color: var(--ink); }
.filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
.grid-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px; }
.tabs { display: flex; gap: 4px; padding: 0 24px; border-bottom: 1px solid var(--rule); }
.tab { border: 0; border-radius: 0; background: transparent; color: var(--ink-faint); min-height: 40px; padding: 10px 12px; box-shadow: inset 0 -2px 0 transparent; }
.tab:hover { color: var(--ink); border: 0; }
.tab.active { color: var(--ink); box-shadow: inset 0 -2px 0 var(--ink); }

/* Indicators */
.indicators { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 12px; }
.indicator { border: 1px solid var(--rule); border-radius: var(--radius); background: var(--paper-raised); padding: 16px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.indicator .value { font: 500 30px/1 var(--mono); letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.indicator .change { font: 12px/1 var(--mono); color: var(--ink-soft); }
.indicator .more { font: 12px/1 var(--mono); color: var(--ink-faint); text-decoration: none; }
.indicator .more:hover { color: var(--ink); }
.indicator .improving { font-size: 12px; color: var(--ink-soft); }
.indicator .band { font: 12px/1.4 var(--mono); color: var(--ink-soft); }
.indicator.not_measurable, .indicator.unavailable { background: var(--paper); border-style: dashed; }
.unmeasured { font: 500 15px/1.3 var(--mono); color: var(--ink-soft); }
.counter { margin-top: auto; padding-top: 10px; border-top: 1px solid var(--rule); display: flex; flex-direction: column; gap: 4px; }
.counter-value { font: 500 15px/1 var(--mono); }
.breakdown { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
.breakdown li { display: flex; justify-content: space-between; gap: 12px; }
.spark span.gap { background: transparent; }
.small-value { font-size: 18px !important; }

/* Live cards */
.live-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
.live-card { border: 1px solid var(--ink); border-radius: var(--radius); background: var(--paper-raised); padding: 16px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.live-card .title { font-weight: 500; text-decoration: none; }
.live-card .title:hover { text-decoration: underline; }
.facts { display: grid; grid-template-columns: 56px minmax(0, 1fr); gap: 2px 10px; margin: 0; font-size: 13px; }
.facts dt { font: 12px/1.6 var(--mono); color: var(--ink-faint); }
.facts dd { margin: 0; line-height: 1.6; overflow-wrap: anywhere; }

/* Board */
.bulk { display: flex; flex-direction: column; gap: 10px; }
.bulk .row input { width: auto; flex: 0 1 180px; }
.bulk .row.grow input { flex: 1 1 240px; }
.bulk input[type="number"] { flex: 0 0 90px; width: 90px; }
.board { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; align-items: start; }
.column { border: 1px solid var(--rule); border-radius: var(--radius); background: var(--paper-sunk); padding: 12px; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.column.focus { border-color: var(--ink); }
.column header { display: flex; justify-content: space-between; align-items: baseline; }
.column header h2 { font-size: 14px; font-family: var(--mono); }
.column .count { font: 12px/1 var(--mono); color: var(--ink-faint); }
.cards { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.task-card { border: 1px solid var(--rule); border-radius: var(--radius); background: var(--paper-raised); padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.task-card[draggable="true"] { cursor: grab; }
.task-card.high { box-shadow: inset 2px 0 0 var(--ink); }
.task-card.low { opacity: 0.85; }
.task-card.dragging { opacity: 0.5; }
.task-card.drop { border-color: var(--ink); border-style: dashed; }
.task-card .title { font-weight: 500; text-decoration: none; overflow-wrap: anywhere; }
.task-card .title:hover { text-decoration: underline; }
.card-actions { gap: 4px; }
.card-actions button, .card-actions .button { min-height: 28px; padding: 5px 9px; font-size: 12px; }

/* Budgets */
.meter { height: 6px; background: var(--rule); border-radius: 3px; overflow: hidden; min-width: 80px; }
.meter span { display: block; height: 100%; background: var(--ink-soft); }
.meter span.full { background: var(--ink); }
.meter-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(80px, 160px); gap: 10px; align-items: center; }
.meter-cell { display: flex; flex-direction: column; gap: 4px; min-width: 120px; }
.layers { display: flex; flex-direction: column; gap: 2px; }

/* Tokens by bucket (DASH-07). Cache writes sit below a dashed rule and are hatched: the one bucket billed apart. */
.bars { display: flex; flex-direction: column; gap: 6px; }
.bar-row { display: grid; grid-template-columns: minmax(0, 14ch) minmax(48px, 1fr) 6ch; gap: 10px; align-items: center; font: 12px/1.3 var(--mono); }
.bar-row .name { color: var(--ink-soft); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bar-row .bar { height: 8px; background: var(--rule); border-radius: 2px; overflow: hidden; }
.bar-row .bar span { display: block; height: 100%; background: var(--ink-soft); }
.bar-row .num { text-align: right; font-variant-numeric: tabular-nums; }
.bar-row.apart { border-top: 1px dashed var(--rule-strong); padding-top: 8px; margin-top: 2px; }
.bar-row.apart .bar span, .bucket-chart.apart .bar span, .bucket-chart.apart .spark span { background: repeating-linear-gradient(135deg, var(--ink-soft) 0 3px, transparent 3px 5px); }
.bucket-chart.apart .spark span.today { background: repeating-linear-gradient(135deg, var(--ink) 0 3px, transparent 3px 5px); }
.bucket-charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
.bucket-chart.apart { border-style: dashed; }
.bucket-chart .spark { height: 40px; }
.switch { display: inline-flex; align-items: center; gap: 8px; font: 12px/1 var(--mono); color: var(--ink-faint); }

/* Brakes */
.brake-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
.brake { border-color: var(--rule-strong); }
.brake h2 { font-size: 16px; }

/* Experiments */
.interval { position: relative; height: 20px; min-width: 160px; background: linear-gradient(var(--rule), var(--rule)) center / 100% 1px no-repeat; }
.interval .range { position: absolute; top: 6px; height: 8px; background: var(--ink-faint); border-radius: 2px; }
.interval .point { position: absolute; top: 3px; width: 2px; height: 14px; background: var(--ink); }
.interval .label { position: absolute; right: 0; top: -12px; font-size: 11px; color: var(--ink-faint); }

/* Terminal extras */
.term.cmd { position: relative; padding-right: 72px; }
.term .copy { position: absolute; right: 8px; top: 8px; min-height: 26px; padding: 4px 8px; font-size: 11px; background: transparent; color: var(--term-ink); border-color: var(--term-border); }
.term.diff { max-height: 420px; overflow: auto; white-space: pre; word-break: normal; }
/* A diff (DASH-09): each file's header set apart, added and removed lines in the pass and block colours. */
.term.diff .file { color: var(--term-ink); font-weight: 600; }
.term.diff .meta, .term.diff .hunk { color: var(--term-dim); }
.term.diff .add { color: var(--pass); }
.term.diff .del { color: var(--block); }
.commits details.commit > summary { cursor: pointer; padding: 6px 0; }
.commits details.commit > summary .pill { margin-left: 8px; }
.commits details.commit[open] > .detail { margin: 6px 0 14px; }
/* The task sessions table: a row heads each run's attempts. */
table.sessions tr.group td { background: var(--paper-sunk); padding-top: 10px; padding-bottom: 10px; }
/* A saved interactive session, read-only (DASH-09). */
.session-log { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 14px; }
.session-log .item { display: grid; grid-template-columns: 150px minmax(0, 1fr); gap: 16px; }
.session-log .who { font: 12px/20px var(--mono); color: var(--ink-faint); display: flex; flex-direction: column; }
.session-log .said { min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.session-log .text { white-space: pre-wrap; word-break: break-word; }
.session-log .user .text { border-left: 2px solid var(--ink); padding-left: 12px; }
.session-log .error .who { color: var(--ink); }
.session-log details > summary { cursor: pointer; color: var(--ink-soft); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session-log details .term { margin-top: 6px; max-height: 360px; overflow: auto; }
/* The setup screen: a command that did not pass is edited and tried again on its own line (REPO-03). */
.term .setup-actions { margin: 4px 0 8px; gap: 6px; white-space: normal; }
.term .setup-actions button { min-height: 26px; padding: 4px 8px; font-size: 11px; background: transparent; color: var(--term-ink); border-color: var(--term-border); }
.term .setup-actions input { flex: 1 1 320px; width: auto; background: transparent; color: var(--term-ink); border-color: var(--term-border); }
.term details summary { cursor: pointer; }
textarea.code-editor { font: 13px/1.5 var(--mono); min-height: 320px; tab-size: 2; }

@media (max-width: 1100px) {
	.board { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 860px) {
	.shell { grid-template-columns: minmax(0, 1fr); }
	.side { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--rule); padding: 14px 16px; gap: 12px; }
	.side nav { flex-direction: row; flex-wrap: wrap; }
	.side .group { display: none; }
	.side .foot { display: none; }
	.top { padding: 12px 16px; position: static; }
	.content { padding: 20px 16px; }
	.split { grid-template-columns: minmax(0, 1fr); }
	.board { grid-template-columns: minmax(0, 1fr); }
	.tabs { padding: 0 16px; overflow-x: auto; }
	.top { flex-wrap: wrap; }
	.meter-row { grid-template-columns: minmax(0, 1fr); }
	.timeline::before { left: 63px; }
	.event { grid-template-columns: 48px 32px minmax(0, 1fr); }
	.timeline-head { padding-left: 80px; }
	.session-log .item { grid-template-columns: minmax(0, 1fr); gap: 4px; }
}
@media (prefers-reduced-motion: reduce) {
	* { transition: none !important; }
}
`;
