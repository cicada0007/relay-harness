/**
 * DASH-04: the panel's page, run in Node over a small stand-in for a document, to time its first paint (DASHBOARD §11:
 * a run page of 15,000 events under 1 s).
 *
 * WHY NOT A BROWSER. The repository has no headless browser to drive: no Playwright or Puppeteer, and the browser-smoke
 * check (scripts/check-browser-smoke.mjs) only bundles. So this runs the page's own script, the committed bundle
 * `relay panel` serves, in a fresh V8 context:
 * - every request it makes goes to a real panel server over loopback, with the session cookie, and every answer is
 *   parsed by the page as it would be in a browser;
 * - every element the page builds is built, by the page's own code, on the objects below;
 * - the clock stops when the view is put into the page, which is when a browser would lay it out and paint it.
 * What it leaves out is the browser's own style, layout and paint of what was built. For a run page that is its
 * latest 200 lines (TIMELINE_PAGE), however long the run, so it does not grow with the log.
 */

import { request as httpRequest } from "node:http";
import { performance } from "node:perf_hooks";
import { createContext, Script } from "node:vm";
import { PANEL_CLIENT_JS } from "../src/panel/client-bundle.generated.js";

type Listener = (event: { type: string; target: StubNode; preventDefault(): void }) => void;

export class StubNode {
	parentNode: StubNode | null = null;
	readonly childNodes: StubNode[] = [];

	constructor(readonly ownerDocument: StubDocument) {}

	get textContent(): string {
		return this.childNodes.map((child) => child.textContent).join("");
	}

	set textContent(value: string) {
		this.replaceChildren();
		if (value) this.appendChild(this.ownerDocument.createTextNode(value));
	}

	appendChild<T extends StubNode>(child: T): T {
		child.remove();
		child.parentNode = this;
		this.childNodes.push(child);
		this.ownerDocument.appended(this, child);
		return child;
	}

	replaceChildren(...children: StubNode[]): void {
		for (const child of this.childNodes) child.parentNode = null;
		this.childNodes.length = 0;
		for (const child of children) this.appendChild(child);
	}

	remove(): void {
		const parent = this.parentNode;
		if (!parent) return;
		parent.childNodes.splice(parent.childNodes.indexOf(this), 1);
		this.parentNode = null;
	}
}

class StubText extends StubNode {
	constructor(
		ownerDocument: StubDocument,
		private data: string,
	) {
		super(ownerDocument);
	}

	override get textContent(): string {
		return this.data;
	}

	override set textContent(value: string) {
		this.data = value;
	}
}

export class StubElement extends StubNode {
	readonly tagName: string;
	readonly style = { cssText: "" };
	readonly dataset: Record<string, string> = {};
	readonly attributes = new Map<string, string>();
	private readonly listeners = new Map<string, Listener[]>();
	className = "";
	id = "";
	/** What the page set as HTML (a rendered report); nothing parses it. */
	html = "";

	constructor(ownerDocument: StubDocument, tag: string) {
		super(ownerDocument);
		this.tagName = tag.toUpperCase();
	}

	set innerHTML(html: string) {
		this.replaceChildren();
		this.html = html;
	}

	get classList() {
		const names = () => this.className.split(/\s+/u).filter(Boolean);
		return {
			add: (name: string) => {
				if (!names().includes(name)) this.className = [...names(), name].join(" ");
			},
			remove: (name: string) => {
				this.className = names()
					.filter((each) => each !== name)
					.join(" ");
			},
			contains: (name: string) => names().includes(name),
		};
	}

	setAttribute(name: string, value: string): void {
		this.attributes.set(name, value);
		if (name === "id") this.id = value;
	}

	getAttribute(name: string): string | null {
		return this.attributes.get(name) ?? null;
	}

	addEventListener(type: string, listener: Listener): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}

	removeEventListener(): void {}

	click(): void {
		for (const listener of this.listeners.get("click") ?? []) {
			listener({ type: "click", target: this, preventDefault() {} });
		}
	}

	focus(): void {
		this.ownerDocument.activeElement = this;
	}

	blur(): void {
		if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
	}

	closest(): null {
		return null;
	}

	querySelector(): null {
		return null;
	}

	querySelectorAll(): StubElement[] {
		return [];
	}

	scrollIntoView(): void {}

	/** Every element under this one, in document order, that `match` accepts: for the test to look at what was built. */
	findAll(match: (element: StubElement) => boolean): StubElement[] {
		const found: StubElement[] = [];
		for (const child of this.childNodes) {
			if (!(child instanceof StubElement)) continue;
			if (match(child)) found.push(child);
			found.push(...child.findAll(match));
		}
		return found;
	}
}

class StubInput extends StubElement {
	value = "";
}

class StubTextArea extends StubElement {
	value = "";
}

class StubSelect extends StubElement {
	value = "";
}

export class StubDocument {
	readonly body: StubElement;
	title = "";
	activeElement: StubElement | null = null;
	private readonly watchers: Array<(parent: StubNode, child: StubNode) => void> = [];

	constructor() {
		this.body = new StubElement(this, "body");
	}

	createElement(tag: string): StubElement {
		switch (tag) {
			case "input":
				return new StubInput(this, tag);
			case "textarea":
				return new StubTextArea(this, tag);
			case "select":
				return new StubSelect(this, tag);
			default:
				return new StubElement(this, tag);
		}
	}

	createTextNode(text: string): StubNode {
		return new StubText(this, String(text));
	}

	getElementById(id: string): StubElement | null {
		return this.body.findAll((element) => element.id === id)[0] ?? null;
	}

	querySelector(): null {
		return null;
	}

	addEventListener(): void {}

	appended(parent: StubNode, child: StubNode): void {
		for (const watch of this.watchers) watch(parent, child);
	}

	watch(watcher: (parent: StubNode, child: StubNode) => void): void {
		this.watchers.push(watcher);
	}
}

export interface PanelPaint {
	/** From running the page's script to its view being put into the page, in milliseconds. */
	ms: number;
	/** The view that was put into the page. */
	view: StubElement;
	/** The live streams the page opened, by path under `/api/`. */
	streams: string[];
}

/**
 * Opens the panel page at `hash` against the server on `port`, and resolves once the page puts that view's content in
 * place. `ready` says whether what was put there is the view asked for, rather than an error; a page that shows
 * anything else fails with what it showed.
 */
export async function paintPanel(options: {
	port: number;
	cookie: string;
	hash: string;
	ready: (view: StubElement) => boolean;
	timeoutMs?: number;
}): Promise<PanelPaint> {
	const document = new StubDocument();
	const app = document.createElement("div");
	app.setAttribute("id", "app");
	app.dataset.version = "0.0.0-test";
	document.body.appendChild(app);
	const timers = new Set<NodeJS.Timeout>();
	const streams: string[] = [];
	const window = {
		location: { hash: options.hash, reload() {} },
		history: { replaceState() {} },
		addEventListener() {},
		setTimeout(run: () => void, ms?: number) {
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
	class StubEventSource {
		static readonly CLOSED = 2;
		readyState = 0;
		constructor(url: string) {
			streams.push(url.replace(/^\/api\//u, ""));
		}
		addEventListener(): void {}
		close(): void {
			this.readyState = StubEventSource.CLOSED;
		}
	}
	const fetch = async (path: string, init: { method?: string; body?: string } = {}) => {
		const reply = await send(options.port, options.cookie, init.method ?? "GET", path, init.body);
		return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, text: async () => reply.text };
	};
	const context = createContext({
		window,
		document,
		fetch,
		EventSource: StubEventSource,
		Node: StubNode,
		HTMLElement: StubElement,
		HTMLInputElement: StubInput,
		HTMLTextAreaElement: StubTextArea,
		HTMLSelectElement: StubSelect,
		URLSearchParams,
		URL,
		console,
		navigator: { clipboard: { writeText: async () => {} } },
	});

	try {
		return await new Promise<PanelPaint>((resolve, reject) => {
			let start = 0;
			// A page whose script failed says so in a toast on the body, so the error carries what the page showed.
			const timeout = setTimeout(
				() =>
					reject(
						new Error(
							`The page did not show ${options.hash} within ${options.timeoutMs ?? 10_000} ms. It showed: ${document.body.textContent.slice(-300)}`,
						),
					),
				options.timeoutMs ?? 10_000,
			);
			document.watch((parent, child) => {
				// The shell's outlet is `main#main`; a view's root is its `.content`.
				if (!(parent instanceof StubElement) || parent.id !== "main") return;
				if (!(child instanceof StubElement) || child.className !== "content") return;
				const ms = performance.now() - start;
				clearTimeout(timeout);
				if (options.ready(child)) resolve({ ms, view: child, streams });
				else reject(new Error(`The page showed something else: ${child.textContent.slice(0, 300)}`));
			});
			start = performance.now();
			new Script(PANEL_CLIENT_JS, { filename: "panel.js" }).runInContext(context);
		});
	} finally {
		for (const timer of timers) {
			clearTimeout(timer);
			clearInterval(timer);
		}
	}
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
