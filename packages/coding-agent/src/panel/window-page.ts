/**
 * The Relay window's page and stylesheet (D-82): relayevals.com's home page, in the local panel. The tokens are the
 * landing page's (`.lf` in apps/web/app/globals.css): the ground, the surface, the hairlines and outlines, three greys
 * of text and Relay blue, square corners, a white primary button and an outlined one. Its faces are the site's: Geist for
 * reading (headings 600 with tight tracking, text 400), Geist Mono for the small uppercase labels, Geist Pixel for
 * Relay's own big words. The fonts are the @fontsource files the site serves, served by the panel itself: nothing
 * loads from another host.
 *
 * Dark is the site's default; a browser that prefers light gets the site's light tokens, as the site does.
 */

import { APP_NAME } from "../config.js";

/** The fonts the window uses, by the file name the stylesheet asks for. */
export const WINDOW_FONT_FACES: ReadonlyArray<{ family: string; weight: number; file: string }> = [
	{ family: "Geist Sans", weight: 400, file: "geist-sans-latin-400-normal.woff2" },
	{ family: "Geist Sans", weight: 500, file: "geist-sans-latin-500-normal.woff2" },
	{ family: "Geist Sans", weight: 600, file: "geist-sans-latin-600-normal.woff2" },
	{ family: "Geist Mono", weight: 400, file: "geist-mono-latin-400-normal.woff2" },
	{ family: "Geist Mono", weight: 500, file: "geist-mono-latin-500-normal.woff2" },
	{ family: "Geist Pixel", weight: 400, file: "geist-pixel-latin-400-normal.woff2" },
];

/** The site's logo: a carabiner, one stroked path in the text colour, and the gate as a short stroke of its own. */
export const RELAY_MARK_SVG =
	'<svg class="rw-mark" viewBox="0 0 46 20" aria-hidden="true" focusable="false"><path d="M20 17.5 H10 A7.5 7.5 0 0 1 10 2.5 H36 A7.5 7.5 0 0 1 36 17.5 H26"></path><path class="rw-mark-gate" d="M22.4 17.5 H23.6"></path></svg>';

export function windowPage(version: string): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>Relay</title>
<link rel="preload" href="/assets/fonts/geist-sans-latin-400-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/window.css">
<script type="module" src="/assets/window.js"></script>
</head>
<body>
<div id="window" data-version="${escapeAttribute(version)}">${brandHeader("")}<main class="rw-main" id="main"><p class="rw-lead">Opening Relay…</p></main></div>
</body>
</html>
`;
}

/** The window opened in a browser this panel never signed in, or after the `relay` that served it stopped. */
export function windowSignedOutPage(): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>Relay</title>
<link rel="stylesheet" href="/assets/window.css">
</head>
<body>
<div id="window">${brandHeader("")}<main class="rw-main" id="main"><div class="rw-col">
<p class="rw-eyebrow">Relay</p>
<h1 class="rw-h1">Open Relay from your terminal.</h1>
<p class="rw-lead">This window opens from the terminal, and only in the browser it opened in. Type <code>${APP_NAME}</code> there and it opens again.</p>
</div></main></div>
</body>
</html>
`;
}

function brandHeader(right: string): string {
	return `<header class="rw-top"><span class="rw-brand">${RELAY_MARK_SVG}<span class="rw-word">RELAY</span></span><span class="rw-top-right">${right}</span></header>`;
}

function escapeAttribute(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

const FONT_FACES = WINDOW_FONT_FACES.map(
	(face) =>
		`@font-face { font-family: "${face.family}"; font-style: normal; font-display: swap; font-weight: ${face.weight}; src: url("/assets/fonts/${face.file}") format("woff2"); }`,
).join("\n");

export const WINDOW_CSS = `${FONT_FACES}

:root {
	--rw-bg: #08080a;
	--rw-surface: #0f1012;
	--rw-raised: #16171a;
	--rw-border: #212227;
	--rw-border-strong: #383a42;
	--rw-text: #f2f3f7;
	--rw-text-2: #acafb9;
	--rw-text-3: #878a97;
	--rw-lead: #a7a9b4;
	--rw-accent: #6ea9ed;
	--rw-accent-hover: #a6c8f3;
	--rw-primary-hover: #d1d3db;
	--rw-scrim: rgb(8 8 10 / 0.72);
	--rw-sans: "Geist Sans", -apple-system, "Helvetica Neue", sans-serif;
	--rw-mono: "Geist Mono", ui-monospace, "SF Mono", Menlo, monospace;
	--rw-pixel: "Geist Pixel", "Geist Mono", ui-monospace, monospace;
	--rw-ease: ease;
	color-scheme: dark;
}
@media (prefers-color-scheme: light) {
	:root {
		--rw-bg: hsl(228 20% 98%);
		--rw-surface: hsl(228 18% 95.5%);
		--rw-raised: hsl(228 16% 92.5%);
		--rw-border: hsl(228 12% 86%);
		--rw-border-strong: hsl(228 10% 70%);
		--rw-text: hsl(228 20% 8%);
		--rw-text-2: hsl(228 8% 32%);
		--rw-text-3: hsl(228 7% 40%);
		--rw-lead: hsl(228 8% 34%);
		--rw-accent: hsl(214 78% 42%);
		--rw-accent-hover: hsl(214 78% 32%);
		--rw-primary-hover: hsl(228 16% 22%);
		--rw-scrim: rgb(20 22 30 / 0.36);
		color-scheme: light;
	}
}

*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; background: var(--rw-bg); color: var(--rw-text); }
body { font-family: var(--rw-sans); font-size: 17px; line-height: 1.6; -webkit-font-smoothing: antialiased; overflow-x: clip; }
p, h1, h2, h3 { margin: 0; }
a { color: inherit; text-decoration: none; transition: color 150ms var(--rw-ease); }
a:hover { color: var(--rw-accent); }
code, .rw-code { font-family: var(--rw-mono); font-size: 0.92em; }
:focus-visible { outline: 2px solid var(--rw-accent); outline-offset: 2px; }
.rw-sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

#window, .rw-frame { min-height: 100dvh; display: flex; flex-direction: column; }
.rw-main:focus { outline: none; }
.rw-top { height: 64px; flex: none; border-bottom: 1px solid var(--rw-border); display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 0 32px; }
.rw-brand { display: inline-flex; align-items: center; gap: 12px; color: var(--rw-text); }
.rw-mark { width: 43px; height: 18px; fill: none; stroke: currentColor; stroke-width: 3.4; stroke-linejoin: round; }
.rw-mark-gate { stroke-width: 1.6; stroke-linecap: round; }
.rw-word { font-size: 14px; font-weight: 500; letter-spacing: 0.09em; }
.rw-top-right { min-width: 0; font-size: 14px; color: var(--rw-text-2); text-align: right; }
.rw-top-right .rw-eyebrow { white-space: nowrap; }
.rw-main { flex-grow: 1; width: 100%; max-width: 1200px; margin: 0 auto; padding: 96px 32px 48px; display: flex; flex-direction: column; }
.rw-main.rw-tight { padding-top: 64px; }
.rw-col { max-width: 760px; display: flex; flex-direction: column; gap: 16px; }
.rw-col.rw-wide { max-width: 900px; }
.rw-grow { flex-grow: 1; min-height: 32px; }

.rw-eyebrow { font-family: var(--rw-mono); font-size: 13px; line-height: 1.4; letter-spacing: 0.08em; text-transform: uppercase; color: var(--rw-text-3); }
.rw-h1 { font-size: 56px; line-height: 1; letter-spacing: -0.04em; font-weight: 600; color: var(--rw-text); text-wrap: balance; }
.rw-h1-xl { font-size: 80px; line-height: 0.98; letter-spacing: -0.045em; }
.rw-h1-md { font-size: 45px; line-height: 1.02; max-width: 20ch; }
.rw-h1 .rw-line { display: block; }
.rw-pixel { font-family: var(--rw-pixel); font-weight: 400; letter-spacing: 0; }
.rw-h1 .rw-pixel { margin-bottom: 0.06em; }
.rw-lead { font-size: 20px; line-height: 1.5; color: var(--rw-lead); max-width: 44ch; text-wrap: pretty; }
.rw-body { font-size: 17px; line-height: 1.6; color: var(--rw-text-2); max-width: 60ch; text-wrap: pretty; }
.rw-caption { font-size: 15px; line-height: 1.5; color: var(--rw-text-3); }
.rw-mono-caption { font-family: var(--rw-mono); font-size: 13px; line-height: 1.5; color: var(--rw-text-3); }
.rw-done-line { font-size: 16px; color: var(--rw-text-2); }
.rw-tick { color: var(--rw-accent); }
.rw-open { color: var(--rw-text-3); }
.rw-strong { color: var(--rw-text); }
.rw-error { color: var(--rw-text); border-left: 2px solid var(--rw-accent); padding-left: 12px; }

.rw-btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; height: 44px; padding: 0 20px; font-family: var(--rw-sans); font-size: 15px; font-weight: 500; line-height: 1; border-radius: 0; border: 1px solid transparent; cursor: pointer; white-space: nowrap; transition: background-color 150ms var(--rw-ease), border-color 150ms var(--rw-ease), color 150ms var(--rw-ease); }
.rw-btn:active { transform: translateY(1px); }
.rw-btn:disabled { cursor: default; opacity: 0.55; transform: none; }
.rw-btn-primary { background: var(--rw-text); color: var(--rw-bg); }
.rw-btn-primary:hover:not(:disabled) { background: var(--rw-primary-hover); color: var(--rw-bg); }
.rw-btn-ghost { background: transparent; color: var(--rw-text); border-color: var(--rw-border-strong); }
.rw-btn-ghost:hover:not(:disabled) { color: var(--rw-text); border-color: var(--rw-text-3); }
.rw-btn-small { height: 32px; padding: 0 12px; font-size: 14px; }
.rw-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 16px; }
.rw-link { background: none; border: 0; padding: 0; font: inherit; font-size: 15px; font-weight: 500; color: var(--rw-accent); cursor: pointer; }
.rw-link:hover { color: var(--rw-accent-hover); }

.rw-list { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; border-bottom: 1px solid var(--rw-border); }
.rw-row { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 24px; row-gap: 4px; width: 100%; margin: 0; padding: 22px 0; border: 0; border-top: 1px solid var(--rw-border); background: transparent; color: var(--rw-text); font: inherit; text-align: left; cursor: pointer; transition: color 150ms var(--rw-ease); }
.rw-row:hover .rw-row-name, .rw-row:focus-visible .rw-row-name { color: var(--rw-accent); }
.rw-row-compact { padding: 18px 0; }
.rw-row-name { flex: 0 0 240px; min-width: 0; font-size: 22px; font-weight: 500; }
.rw-row-detail { flex: 1 1 260px; min-width: 0; font-size: 16px; color: var(--rw-text-3); }
.rw-row-go { margin-left: auto; font-size: 15px; font-weight: 500; color: var(--rw-accent); }

.rw-gap { margin-top: 16px; }
.rw-start { margin-top: 12px; }
.rw-question { margin-top: 16px; font-size: 18px; font-weight: 500; }
.rw-heard { gap: 6px; margin-top: 8px; }
.rw-heard-line { font-size: 17px; }
.rw-row-static { cursor: default; }
.rw-row-static:hover .rw-row-name { color: inherit; }
.rw-row-wide .rw-row-name { flex-basis: 300px; }
.rw-row-static a { color: var(--rw-accent); }
.rw-answers { display: flex; flex-direction: column; border-bottom: 1px solid var(--rw-border); }
.rw-answer { display: flex; flex-direction: column; gap: 8px; padding: 18px 0; border-top: 1px solid var(--rw-border); }
.rw-answer-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.rw-answer-value { font-size: 19px; line-height: 1.5; color: var(--rw-text); overflow-wrap: anywhere; }
.rw-setup { font-size: 16px; line-height: 1.5; }
.rw-setup-line { display: flex; flex-wrap: wrap; column-gap: 24px; row-gap: 2px; padding: 12px 0; border-top: 1px solid var(--rw-border); }
.rw-setup-title { flex: 0 0 260px; font-weight: 500; white-space: pre; }
.rw-setup-detail { flex: 1 1 300px; min-width: 0; color: var(--rw-text-3); overflow-wrap: anywhere; }
.rw-details { display: grid; grid-template-columns: max-content 1fr; gap: 8px 24px; margin: 8px 0 0; padding: 16px 18px; background: var(--rw-surface); border: 1px solid var(--rw-border); font-size: 15px; }
.rw-details[hidden] { display: none; }
.rw-details dt { font-weight: 500; }
.rw-details dd { margin: 0; color: var(--rw-text-2); }
.rw-plan { display: flex; flex-direction: column; margin-top: 12px; border-bottom: 1px solid var(--rw-border); }
.rw-plan-row { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 24px; row-gap: 4px; width: 100%; margin: 0; padding: 16px 0; border: 0; border-top: 1px solid var(--rw-border); background: transparent; color: var(--rw-text); font: inherit; text-align: left; }
.rw-plan-pick { cursor: pointer; }
.rw-plan-pick:hover .rw-plan-title, .rw-plan-pick:focus-visible .rw-plan-title { color: var(--rw-accent); }
.rw-plan-number { flex: 0 0 40px; font-family: var(--rw-pixel); font-size: 26px; line-height: 1; color: var(--rw-accent); }
.rw-plan-title { flex: 1 1 320px; min-width: 0; font-size: 19px; }
.rw-plan-time { font-family: var(--rw-mono); font-size: 13px; color: var(--rw-text-3); }
.rw-home { gap: 24px; }
.rw-home-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 12px 24px; }
.rw-home-seen { margin-top: -12px; }
.rw-home-learned { margin-top: -12px; }
.rw-group { display: flex; flex-direction: column; }
.rw-group-title { margin: 0; padding-bottom: 8px; font-weight: 400; }
.rw-home-empty { padding: 12px 0; border-top: 1px solid var(--rw-border); border-bottom: 1px solid var(--rw-border); font-size: 16px; color: var(--rw-text-3); }
.rw-checklist { list-style: none; margin: 0; padding: 0; border-bottom: 1px solid var(--rw-border); }
.rw-check { border-top: 1px solid var(--rw-border); }
.rw-check-row { display: flex; align-items: center; gap: 16px; }
.rw-check-line { flex: 1 1 auto; min-width: 0; display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 16px; row-gap: 2px; margin: 0; padding: 14px 0; border: 0; background: transparent; color: var(--rw-text); font: inherit; font-size: 17px; text-align: left; cursor: pointer; }
.rw-check-line:hover .rw-check-text, .rw-check-line:focus-visible .rw-check-text { color: var(--rw-accent); }
.rw-check-text { flex: 1 1 320px; min-width: 0; overflow-wrap: anywhere; }
.rw-check-time { margin-left: auto; font-family: var(--rw-mono); font-size: 13px; color: var(--rw-text-3); white-space: nowrap; }
.rw-quiet { color: var(--rw-text-3); }
.rw-source { display: grid; grid-template-columns: max-content 1fr; gap: 4px 20px; margin: 0 0 14px; padding: 12px 16px; background: var(--rw-surface); border: 1px solid var(--rw-border); font-size: 14px; }
.rw-source dt { font-family: var(--rw-mono); font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--rw-text-3); }
.rw-source dd { margin: 0; color: var(--rw-text-2); overflow-wrap: anywhere; }
.rw-unread { font-size: 15px; color: var(--rw-text-2); }
.rw-unread summary { cursor: pointer; color: var(--rw-text-3); }
.rw-unread ul { margin: 8px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; }
.rw-field { width: 100%; padding: 16px 18px; background: var(--rw-surface); border: 1px solid var(--rw-border-strong); border-radius: 0; color: var(--rw-text); font-family: inherit; font-size: 19px; line-height: 1.5; resize: none; }
.rw-field::placeholder { color: var(--rw-text-3); }
.rw-field-line { height: 52px; padding: 0 18px; font-size: 17px; }
.rw-label { font-family: var(--rw-mono); font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--rw-text-3); }
.rw-card { display: flex; flex-direction: column; gap: 8px; padding: 16px 18px; background: var(--rw-surface); border: 1px solid var(--rw-border); font-size: 15px; line-height: 1.5; }
.rw-card-row { display: flex; justify-content: space-between; gap: 16px; }
.rw-card-row > :first-child { color: var(--rw-text-3); }
.rw-code-big { font-family: var(--rw-mono); font-size: 28px; font-weight: 500; letter-spacing: 0.06em; color: var(--rw-text); }

.rw-hint { font-family: var(--rw-mono); font-size: 13px; color: var(--rw-text-3); margin-top: 24px; }
.rw-help { position: fixed; inset: 0; z-index: 30; display: grid; place-items: center; padding: 16px; background: var(--rw-scrim); }
.rw-help-box { width: min(100%, 520px); display: flex; flex-direction: column; gap: 16px; padding: 28px; background: var(--rw-surface); border: 1px solid var(--rw-border-strong); }
.rw-help-keys { display: grid; grid-template-columns: max-content 1fr; gap: 8px 20px; margin: 0; font-size: 15px; }
.rw-help-keys dt { font-family: var(--rw-mono); color: var(--rw-text); }
.rw-help-keys dd { margin: 0; color: var(--rw-text-2); }

@media (max-width: 767px) {
	body { font-size: 16px; }
	.rw-top { padding: 0 16px; }
	.rw-main, .rw-main.rw-tight { padding: 48px 16px 32px; }
	.rw-h1 { font-size: 40px; }
	.rw-h1-xl { font-size: 52px; }
	.rw-h1-md { font-size: 34px; }
	.rw-lead { font-size: 18px; }
	.rw-row-name { flex-basis: 100%; font-size: 20px; }
	.rw-row-detail { flex-basis: auto; }
	.rw-setup-title { flex-basis: 100%; }
	.rw-plan-title { flex-basis: calc(100% - 64px); }
	.rw-check-row { flex-wrap: wrap; gap: 0 12px; }
	.rw-check-row .rw-btn-small { margin-bottom: 12px; }
	.rw-top-right { font-size: 13px; }
}
@media (prefers-reduced-motion: reduce) {
	*, *::before, *::after { transition: none !important; }
}
`;
