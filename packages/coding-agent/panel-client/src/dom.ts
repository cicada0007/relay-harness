/** A small element builder. Text is always text: nothing here parses HTML. */

export type Child = Node | string | number | false | null | undefined | Child[];

type Attributes = Record<string, string | number | boolean | undefined | null | EventListener>;

export function h<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	attributes: Attributes = {},
	...children: Child[]
): HTMLElementTagNameMap[K] {
	const element = document.createElement(tag);
	for (const [name, value] of Object.entries(attributes)) {
		if (value === undefined || value === null || value === false) continue;
		if (name.startsWith("on") && typeof value === "function") {
			element.addEventListener(name.slice(2).toLowerCase(), value);
		} else if (name === "class") {
			element.className = String(value);
		} else if (name === "style") {
			// Through the style object: the page's policy refuses style attributes, not this.
			element.style.cssText = String(value);
		} else if (value === true) {
			element.setAttribute(name, "");
		} else {
			element.setAttribute(name, String(value));
		}
	}
	append(element, children);
	return element;
}

export function append(parent: Node, children: Child[]): void {
	for (const child of children) {
		if (child === undefined || child === null || child === false) continue;
		if (Array.isArray(child)) {
			append(parent, child);
		} else if (child instanceof Node) {
			parent.appendChild(child);
		} else {
			parent.appendChild(document.createTextNode(String(child)));
		}
	}
}

export function replace(parent: Element, ...children: Child[]): void {
	parent.replaceChildren();
	append(parent, children);
}

/** A button that needs a second click within a few seconds, for anything that stops or removes. */
export function confirmButton(
	label: string,
	armedLabel: string,
	onConfirm: () => void,
	className = "danger",
): HTMLButtonElement {
	let timer: number | undefined;
	const button = h("button", { class: className, type: "button" }, label);
	button.addEventListener("click", () => {
		if (button.dataset.armed === "true") {
			window.clearTimeout(timer);
			button.dataset.armed = "false";
			button.textContent = label;
			onConfirm();
			return;
		}
		button.dataset.armed = "true";
		button.textContent = armedLabel;
		timer = window.setTimeout(() => {
			button.dataset.armed = "false";
			button.textContent = label;
		}, 4000);
	});
	return button;
}

const enterActions = new WeakMap<HTMLInputElement, () => void>();

/**
 * Enter in a one-line field sends its form's action, whatever the browser does about implicit submission. A field kept
 * across redraws is given one listener, which runs the action of the latest redraw.
 */
export function onEnter(input: HTMLInputElement, action: () => void): HTMLInputElement {
	if (!enterActions.has(input)) {
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && !event.isComposing) {
				event.preventDefault();
				enterActions.get(input)?.();
			}
		});
	}
	enterActions.set(input, action);
	return input;
}

let toastTimer: number | undefined;

export function toast(message: string, kind: "info" | "error" = "info"): void {
	document.querySelector(".toast")?.remove();
	const element = h("div", { class: `toast ${kind === "error" ? "error" : ""}`, role: "status" }, message);
	document.body.appendChild(element);
	window.clearTimeout(toastTimer);
	toastTimer = window.setTimeout(() => element.remove(), kind === "error" ? 7000 : 3500);
}

export function statusChip(status: string, label = status): HTMLSpanElement {
	return h("span", { class: `status ${status}` }, label);
}
