/**
 * The Relay window's page (D-82), run in Node over the panel's stand-in for a document (`panel-headless.ts`), against a
 * real panel server: the committed bundle the panel serves at /assets/window.js, every request real, every element
 * built by the page's own code. What it adds to the panel's harness is what the window's script uses and the panel's
 * does not: SVG elements, `querySelector` for the window's own few selectors, the hash router, `window.open`.
 *
 * As for the panel, the browser's own style, layout and paint are not run here; the screenshots in the pull request
 * are where the look was checked.
 */

import { request as httpRequest } from "node:http";
import { createContext, Script } from "node:vm";
import { PANEL_WINDOW_JS } from "../src/panel/client-bundle.generated.js";
import { dispatch, StubDocument, StubElement, StubInput, StubNode, StubSelect } from "./panel-headless.js";

export { dispatch, press, StubElement, StubInput, typeInto } from "./panel-headless.js";

/** `#id`, `.class`, `[attribute]`, `[attribute="value"]` or a tag name: the selectors the window's script asks for. */
function matches(element: StubElement, selector: string): boolean {
	const attribute = /^\[([a-z-]+)(?:="([^"]*)")?\]$/u.exec(selector);
	if (attribute) {
		const value = element.getAttribute(attribute[1] ?? "");
		return value !== null && (attribute[2] === undefined || value === attribute[2]);
	}
	if (selector.startsWith("#")) return element.id === selector.slice(1);
	if (selector.startsWith(".")) return element.className.split(/\s+/u).includes(selector.slice(1));
	return element.tagName === selector.toUpperCase();
}

function selectAll(root: StubElement, selector: string): StubElement[] {
	const alternatives = selector.split(",").map((part) => part.trim());
	return root.findAll((element) => alternatives.some((each) => matches(element, each)));
}

class WindowDocument extends StubDocument {
	override createElement(tag: string): StubElement {
		const element = super.createElement(tag);
		Object.assign(element, {
			querySelector: (selector: string) => selectAll(element, selector)[0] ?? null,
			querySelectorAll: (selector: string) => selectAll(element, selector),
			remove: () => {
				const parent = element.parentNode;
				if (!parent) return;
				const at = parent.childNodes.indexOf(element);
				if (at >= 0) parent.childNodes.splice(at, 1);
				element.parentNode = null;
			},
		});
		return element;
	}

	createElementNS(_namespace: string, tag: string): StubElement {
		return this.createElement(tag);
	}
}

export interface OpenWindow {
	document: StubDocument;
	/** The window's root, `#window`. */
	root: StubElement;
	/** Every request the page made: method and path under `/api/`, and the body it sent. */
	requests: Array<{ method: string; path: string; body?: unknown }>;
	/** The pages it opened in a new tab, in order. */
	opened: string[];
	/** The route after `#/`. */
	route(): string;
	/** Goes to a route as a link or the address bar would. */
	go(route: string): Promise<void>;
	/** Resolves once the page has no request on its way and its work since has run. */
	idle(): Promise<void>;
	/** Waits until `ready` holds for the page's text, or fails with what it shows. */
	until(ready: (text: string) => boolean, timeoutMs?: number): Promise<void>;
	/** The page's text, as a reader would get it. */
	text(): string;
	/** The buttons the page shows, by their text. */
	button(label: string | RegExp): StubElement;
	/** Presses a key with nothing in particular focused: the screen's own keys and the window's. */
	key(key: string): void;
	close(): void;
}

/** Opens the window at `#/<route>` against the panel on `port`, signed in with `cookie`. The test must `close` it. */
export async function openWindow(options: { port: number; cookie: string; route?: string }): Promise<OpenWindow> {
	const document = new WindowDocument();
	const root = document.createElement("div");
	root.setAttribute("id", "window");
	root.dataset.version = "0.0.0-test";
	document.body.appendChild(root);
	const timers = new Set<NodeJS.Timeout>();
	const requests: OpenWindow["requests"] = [];
	const opened: string[] = [];
	const hashListeners: Array<() => void> = [];
	let hash = `#/${options.route ?? ""}`;
	let pending = 0;
	let closed = false;
	const location = {
		get hash() {
			return hash;
		},
		set hash(value: string) {
			const next = value.startsWith("#") ? value : `#${value}`;
			if (next === hash) return;
			hash = next;
			for (const listener of hashListeners) listener();
		},
		reload() {},
	};
	const window = {
		location,
		addEventListener(type: string, listener: () => void) {
			if (type === "hashchange") hashListeners.push(listener);
		},
		dispatchEvent(event: { type: string }) {
			if (event.type === "hashchange") for (const listener of hashListeners) listener();
			return true;
		},
		open(url?: string) {
			const tab = {
				opener: {} as unknown,
				closed: false,
				location: {
					set href(next: string) {
						opened.push(next);
					},
				},
				close() {
					tab.closed = true;
				},
			};
			if (url && url !== "about:blank") opened.push(url);
			return tab;
		},
		setTimeout(run: () => void, ms?: number) {
			if (closed) return undefined;
			const timer = setTimeout(() => {
				timers.delete(timer);
				run();
			}, ms);
			timers.add(timer);
			return timer;
		},
		clearTimeout(timer: NodeJS.Timeout | undefined) {
			if (timer) timers.delete(timer);
			clearTimeout(timer);
		},
		setInterval(run: () => void, ms?: number) {
			if (closed) return undefined;
			const timer = setInterval(run, ms);
			timers.add(timer);
			return timer;
		},
		clearInterval(timer: NodeJS.Timeout | undefined) {
			if (timer) timers.delete(timer);
			clearInterval(timer);
		},
		scrollTo() {},
	};
	class HashChangeEvent {
		readonly type: string;
		constructor(type: string) {
			this.type = type;
		}
	}
	const fetch = async (path: string, init: { method?: string; body?: string } = {}) => {
		const method = init.method ?? "GET";
		requests.push({
			method,
			path: path.replace(/^\/api\//u, ""),
			...(init.body === undefined ? {} : { body: JSON.parse(init.body) }),
		});
		pending++;
		try {
			const reply = await send(options.port, options.cookie, method, path, init.body);
			return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, text: async () => reply.text };
		} finally {
			pending--;
		}
	};
	const context = createContext({
		window,
		document,
		fetch,
		HashChangeEvent,
		Node: StubNode,
		HTMLElement: StubElement,
		HTMLInputElement: StubInput,
		HTMLSelectElement: StubSelect,
		URLSearchParams,
		URL,
		console,
		navigator: { clipboard: { writeText: async () => {} } },
	});
	new Script(PANEL_WINDOW_JS, { filename: "window.js" }).runInContext(context);
	const idle = async () => {
		for (let quiet = 0; quiet < 3; ) {
			await new Promise((resolve) => setTimeout(resolve, 5));
			quiet = pending === 0 ? quiet + 1 : 0;
		}
	};
	const text = () => document.body.textContent;
	const page: OpenWindow = {
		document,
		root,
		requests,
		opened,
		route: () => hash.replace(/^#\/?/u, ""),
		async go(route) {
			location.hash = `#/${route}`;
			await idle();
		},
		idle,
		async until(ready, timeoutMs = 5000) {
			const started = Date.now();
			while (!ready(text())) {
				if (Date.now() - started > timeoutMs) {
					throw new Error(`The window did not get there in ${timeoutMs} ms. It shows: ${text().slice(0, 600)}`);
				}
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			await idle();
		},
		text,
		button(label) {
			const found = document.body.findAll(
				(element) =>
					element.tagName === "BUTTON" &&
					(typeof label === "string" ? element.textContent.includes(label) : label.test(element.textContent)),
			)[0];
			if (!found) throw new Error(`No button ${String(label)}. The window shows: ${text().slice(0, 600)}`);
			return found;
		},
		key(key) {
			const target = document.activeElement ?? root;
			dispatch(target, "keydown", { key });
		},
		close() {
			closed = true;
			for (const timer of timers) {
				clearTimeout(timer);
				clearInterval(timer);
			}
			timers.clear();
		},
	};
	await idle();
	return page;
}

function send(
	port: number,
	cookie: string,
	method: string,
	path: string,
	body: string | undefined,
): Promise<{ status: number; text: string }> {
	return new Promise((resolve, reject) => {
		const request = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method,
				path,
				headers: {
					host: `127.0.0.1:${port}`,
					cookie,
					origin: `http://127.0.0.1:${port}`,
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
			},
			(response) => {
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("end", () =>
					resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
				);
			},
		);
		request.on("error", reject);
		if (body !== undefined) request.write(body);
		request.end();
	});
}
