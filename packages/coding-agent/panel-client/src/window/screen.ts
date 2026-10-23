/** What every screen of the Relay window is (D-82), and the keyboard they share. */

export interface Screen {
	/** The browser tab's title. */
	title: string;
	/** Draws the screen; the shell puts it in place once this resolves. */
	render(): Promise<HTMLElement> | HTMLElement;
	/** Where Esc goes, as a route; absent where there is nowhere to go back to. */
	back?: string;
	/** The keys this screen answers to, for the ? help, besides the ones every screen has. */
	keys?: ReadonlyArray<readonly [string, string]>;
	/** A key this screen handles itself; true when it did. */
	onKey?(event: KeyboardEvent): boolean;
	dispose?(): void;
}

/** Goes to a route of the window: `go("sign-in")`. */
export function go(route: string): void {
	const hash = `#/${route}`;
	if (window.location.hash === hash) {
		window.dispatchEvent(new HashChangeEvent("hashchange"));
	} else {
		window.location.hash = hash;
	}
}

/**
 * Up and down move between the choices of a list, as in the terminal, and wrap at its ends. Tab and the mouse work as
 * they always do; Enter and Space press the choice that has focus, since every choice is a button.
 */
export function moveInList(event: KeyboardEvent, root: ParentNode): boolean {
	if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return false;
	const rows = [...root.querySelectorAll<HTMLElement>("[data-choice]")].filter(
		(row) => !(row as HTMLButtonElement).disabled,
	);
	if (rows.length === 0) return false;
	const at = rows.indexOf(document.activeElement as HTMLElement);
	const next =
		at === -1
			? event.key === "ArrowDown"
				? 0
				: rows.length - 1
			: (at + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
	rows[next]?.focus();
	event.preventDefault();
	return true;
}
