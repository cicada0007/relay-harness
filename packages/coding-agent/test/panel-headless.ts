/**
 * DASH-04: the panel's page, run in Node over a small stand-in for a document, to time its first paint (DASHBOARD §11:
 * a run page of 15,000 events under 1 s). DASH-05 drives the same page by keyboard (DASHBOARD §14 Accessibility).
 *
 * WHY NOT A BROWSER. The repository has no headless browser to drive: no Playwright or Puppeteer, and the browser-smoke
 * check (scripts/check-browser-smoke.mjs) only bundles. So this runs the page's own script, the committed bundle
 * `relay panel` serves, in a fresh V8 context:
 * - every request it makes goes to a real panel server over loopback, with the session cookie, and every answer is
 *   parsed by the page as it would be in a browser;
 * - every element the page builds is built, by the page's own code, on the objects below;
 * - the clock stops when the view is put into the page, which is when a browser would lay it out and paint it.
 * What it leaves out is the browser's own style, layout and paint of what was built. For a run page that is the lines
 * in view and a margin (DASH-05's window), however long the run, so it does not grow with the log.
 *
 * KEYBOARD. `press` does what a browser does with a key: the key goes to the element and up through its ancestors to
 * the document, and then, unless a listener prevented it, Enter on a button, a link or a summary, and Space on a
 * button or a summary, click it. That is the browser's own behaviour for those elements, which is why a control the
 * panel makes as one of them is operable by keyboard; `focusable` says which elements take focus.
 */

import { request as httpRequest } from "node:http";
import { performance } from "node:perf_hooks";
import { createContext, Script } from "node:vm";
import { PANEL_CLIENT_JS } from "../src/panel/client-bundle.generated.js";
import { cpuSpan, threadCpuMs } from "./thread-cpu.js";

/** What a listener gets: enough of a DOM event for the page's own handlers. */
export interface StubEvent {
	type: string;
	target: StubNode;
	currentTarget: StubNode | StubDocument;
	key?: string;
	data?: string;
	metaKey: boolean;
	ctrlKey: boolean;
	altKey: boolean;
	isComposing: boolean;
	defaultPrevented: boolean;
	preventDefault(): void;
	stopPropagation(): void;
}

type Listener = (event: StubEvent) => void;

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

	get nextSibling(): StubNode | null {
		const siblings = this.parentNode?.childNodes;
		return siblings?.[siblings.indexOf(this) + 1] ?? null;
	}

	appendChild<T extends StubNode>(child: T): T {
		return this.insertBefore(child, null);
	}

	insertBefore<T extends StubNode>(child: T, before: StubNode | null): T {
		child.remove();
		child.parentNode = this;
		const at = before ? this.childNodes.indexOf(before) : -1;
		if (at < 0) this.childNodes.push(child);
		else this.childNodes.splice(at, 0, child);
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
	readonly style: { cssText: string; [property: string]: string } = { cssText: "" };
	readonly dataset: Record<string, string> = {};
	readonly attributes = new Map<string, string>();
	private readonly listeners = new Map<string, Listener[]>();
	className = "";
	id = "";
	/** Set by the page as properties, as a browser's elements have them. */
	disabled?: boolean;
	hidden?: boolean;
	tabIndex?: number;
	title = "";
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
		const set = (name: string, on: boolean) => {
			const others = names().filter((each) => each !== name);
			this.className = (on ? [...others, name] : others).join(" ");
		};
		return {
			add: (name: string) => set(name, true),
			remove: (name: string) => set(name, false),
			toggle: (name: string, force?: boolean) => {
				const on = force ?? !names().includes(name);
				set(name, on);
				return on;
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

	hasAttribute(name: string): boolean {
		return this.attributes.has(name);
	}

	/** Capture and bubble are one here: nothing the page does depends on their order. */
	addEventListener(type: string, listener: Listener): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}

	removeEventListener(): void {}

	/** Calls this element's own listeners for an event on its way through; whether any stopped it. */
	handle(event: StubEvent): boolean {
		let stopped = false;
		for (const listener of this.listeners.get(event.type) ?? []) {
			listener({
				...event,
				currentTarget: this,
				preventDefault: event.preventDefault,
				stopPropagation: () => {
					stopped = true;
				},
			});
		}
		return stopped;
	}

	listensTo(type: string): boolean {
		return (this.listeners.get(type) ?? []).length > 0;
	}

	click(): void {
		// A browser sends no click to a disabled control.
		if (this.disabled) return;
		dispatch(this, "click");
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

export class StubInput extends StubElement {
	value = "";
}

class StubTextArea extends StubElement {
	value = "";
}

export class StubSelect extends StubElement {
	value = "";
}

export class StubDocument {
	readonly body: StubElement;
	title = "";
	activeElement: StubElement | null = null;
	private readonly watchers: Array<(parent: StubNode, child: StubNode) => void> = [];
	private readonly listeners = new Map<string, Listener[]>();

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

	/** The page's own keyboard shortcuts listen here (main.ts). */
	addEventListener(type: string, listener: Listener): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}

	handle(event: StubEvent): void {
		for (const listener of this.listeners.get(event.type) ?? []) listener({ ...event, currentTarget: this });
	}

	appended(parent: StubNode, child: StubNode): void {
		for (const watch of this.watchers) watch(parent, child);
	}

	watch(watcher: (parent: StubNode, child: StubNode) => void): void {
		this.watchers.push(watcher);
	}
}

/** Sends an event to an element and up through its ancestors to the document, as a browser bubbles it. */
export function dispatch(target: StubElement, type: string, init: { key?: string } = {}): StubEvent {
	const state = { prevented: false };
	const event: StubEvent = {
		type,
		target,
		currentTarget: target,
		...(init.key === undefined ? {} : { key: init.key }),
		metaKey: false,
		ctrlKey: false,
		altKey: false,
		isComposing: false,
		get defaultPrevented() {
			return state.prevented;
		},
		preventDefault() {
			state.prevented = true;
		},
		stopPropagation() {},
	};
	let node: StubNode | null = target;
	while (node) {
		if (node instanceof StubElement && node.handle(event)) return event;
		node = node.parentNode;
	}
	target.ownerDocument.handle(event);
	return event;
}

/** Whether a browser would give an element focus: a control, a link, a summary, or anything with a tab index. */
export function focusable(element: StubElement): boolean {
	if (element.disabled || element.hidden) return false;
	const index = element.tabIndex ?? Number(element.getAttribute("tabindex") ?? Number.NaN);
	if (Number.isInteger(index)) return true;
	switch (element.tagName) {
		case "BUTTON":
		case "SELECT":
		case "TEXTAREA":
		case "SUMMARY":
			return true;
		case "INPUT":
			return element.getAttribute("type") !== "hidden";
		case "A":
			return element.hasAttribute("href");
		default:
			return false;
	}
}

/** Whether Tab reaches an element: focusable, and not taken out of the order with a negative tab index. */
export function tabbable(element: StubElement): boolean {
	if (!focusable(element)) return false;
	const index = element.tabIndex ?? Number(element.getAttribute("tabindex") ?? "0");
	return !(index < 0);
}

/**
 * A key pressed on the focused element, as a browser handles it: the key event bubbles, then Enter clicks a button, a
 * link or a summary, and Space a button or a summary, unless a listener prevented it.
 */
export function press(element: StubElement, key: "Enter" | " " | "ArrowLeft" | "ArrowRight" | "Escape"): StubEvent {
	element.focus();
	const event = dispatch(element, "keydown", { key });
	if (event.defaultPrevented || element.disabled) return event;
	const activates =
		(key === "Enter" && ["BUTTON", "A", "SUMMARY"].includes(element.tagName)) ||
		(key === " " && ["BUTTON", "SUMMARY"].includes(element.tagName));
	if (activates) element.click();
	return event;
}

/** Types into a field as a person does: its value, then the input event. */
export function typeInto(field: StubInput, text: string): void {
	field.focus();
	field.value = text;
	dispatch(field, "input");
}

/** A server-sent event stream the page opened, which a test can push messages down. */
export interface StubStream {
	path: string;
	send(event: string, data: string): void;
}

export interface PanelPaint {
	/** From running the page's script to its view being put into the page, in milliseconds. */
	ms: number;
	/**
	 * This thread's CPU time over that same span: the page's script and the panel answering it, both in this process,
	 * without time spent waiting for a core. The wall time on a Node too old to tell them apart.
	 */
	cpuMs: number;
	/** The view that was put into the page. */
	view: StubElement;
	/** The live streams the page opened, by path under `/api/`. */
	streams: string[];
}

/** A page kept open after its first paint, to be driven: by keyboard, by its streams, and waited on. */
export interface OpenPanel extends PanelPaint {
	document: StubDocument;
	/** What the page copied. */
	clipboard: string[];
	/** The streams it holds open, newest last. */
	sources: StubStream[];
	/** Every request the page made, by path under `/api/`. */
	requests: string[];
	/** Resolves once the page has no request on its way and its work since has run. */
	idle(): Promise<void>;
	close(): void;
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
	const page = await openPanel(options);
	page.close();
	return { ms: page.ms, cpuMs: page.cpuMs, view: page.view, streams: page.streams };
}

/** As `paintPanel`, and keeps the page running for the test to drive. The test must `close` it. */
export async function openPanel(options: {
	port: number;
	cookie: string;
	hash: string;
	ready: (view: StubElement) => boolean;
	timeoutMs?: number;
}): Promise<OpenPanel> {
	const document = new StubDocument();
	const app = document.createElement("div");
	app.setAttribute("id", "app");
	app.dataset.version = "0.0.0-test";
	document.body.appendChild(app);
	const timers = new Set<NodeJS.Timeout>();
	const streams: string[] = [];
	const sources: StubStream[] = [];
	const clipboard: string[] = [];
	const requests: string[] = [];
	let pending = 0;
	/** A closed page's late work (an answer that arrives after) schedules nothing. */
	let closed = false;
	const window = {
		location: { hash: options.hash, reload() {} },
		history: { replaceState() {} },
		addEventListener() {},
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
	class StubEventSource {
		static readonly CLOSED = 2;
		readyState = 0;
		private readonly listeners = new Map<string, Array<(message: { data: string }) => void>>();
		constructor(url: string) {
			const path = url.replace(/^\/api\//u, "");
			streams.push(path);
			sources.push({
				path,
				send: (event, data) => {
					for (const listener of this.listeners.get(event) ?? []) listener({ data });
				},
			});
		}
		addEventListener(event: string, listener: (message: { data: string }) => void): void {
			this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
		}
		close(): void {
			this.readyState = StubEventSource.CLOSED;
		}
	}
	const fetch = async (path: string, init: { method?: string; body?: string } = {}) => {
		requests.push(path.replace(/^\/api\//u, ""));
		pending++;
		try {
			const reply = await send(options.port, options.cookie, init.method ?? "GET", path, init.body);
			return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, text: async () => reply.text };
		} finally {
			pending--;
		}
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
		navigator: {
			clipboard: {
				writeText: async (text: string) => {
					clipboard.push(text);
				},
			},
		},
	});
	const close = () => {
		closed = true;
		for (const timer of timers) {
			clearTimeout(timer);
			clearInterval(timer);
		}
		timers.clear();
	};

	let paint: PanelPaint;
	try {
		paint = await new Promise<PanelPaint>((resolve, reject) => {
			let start = 0;
			let cpuStart: number | undefined;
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
				const cpuMs = cpuSpan(cpuStart, threadCpuMs(), ms);
				clearTimeout(timeout);
				if (options.ready(child)) resolve({ ms, cpuMs, view: child, streams });
				else reject(new Error(`The page showed something else: ${child.textContent.slice(0, 300)}`));
			});
			start = performance.now();
			cpuStart = threadCpuMs();
			new Script(PANEL_CLIENT_JS, { filename: "panel.js" }).runInContext(context);
		});
	} catch (error) {
		close();
		throw error;
	}
	return {
		...paint,
		document,
		clipboard,
		sources,
		requests,
		async idle() {
			// Requests the page's work since makes are waited on too, until a pass finds none.
			for (let quiet = 0; quiet < 3; ) {
				await new Promise((resolve) => setTimeout(resolve, 5));
				quiet = pending === 0 ? quiet + 1 : 0;
			}
		},
		close,
	};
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
