import {
	type Component,
	Container,
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	Spacer,
	TruncatedText,
	wrapTextWithAnsi,
} from "@relay/tui";
import type { AuthStatus, AuthStorage } from "../../../core/auth-storage.js";
import { theme } from "../theme/theme.js";
import {
	getMenuListLayout,
	getMenuPanelInnerWidth,
	MenuList,
	MenuPanel,
	MenuRow,
	MenuSearchInput,
	type MenuViewportProvider,
} from "./menu-panel.js";

export type AuthSelectorCategory = "provider" | "service";

export type AuthSelectorProvider = {
	id: string;
	name: string;
	/** A shorter name for a list too narrow for `name`, shown instead of cutting it off. */
	shortName?: string;
	/** "external": a sign-in another program owns, such as the Claude plan's Claude Code login. */
	authType: "oauth" | "api_key" | "external";
	/** Which tab the entry belongs to. Defaults to "provider" when omitted. */
	category?: AuthSelectorCategory;
	/**
	 * How a subscription signs in: a code entered on any device, or a page opened in a browser here. Set for sign-ins
	 * only; read only when the list prefers device codes.
	 */
	signIn?: "device-code" | "browser";
	/** Listed right after this entry whenever both are in the list, whatever else sorts them. */
	listedAfter?: { id: string; authType: AuthSelectorProvider["authType"] };
	/**
	 * What the row says beside the name, in place of "subscription" or "api key" (first run's picker: "ChatGPT   your
	 * Plus or Pro plan"). With no browser here, how it signs in is still added.
	 */
	detail?: string;
};

/** Moves each entry that names a `listedAfter` to just after that entry, when it is in the list. */
export function placeListedAfter(providers: AuthSelectorProvider[]): AuthSelectorProvider[] {
	const placed = [...providers];
	for (const entry of providers) {
		const anchor = entry.listedAfter;
		if (!anchor) continue;
		const from = placed.indexOf(entry);
		placed.splice(from, 1);
		const at = placed.findIndex((other) => other.id === anchor.id && other.authType === anchor.authType);
		placed.splice(at < 0 ? from : at + 1, 0, entry);
	}
	return placed;
}

/**
 * A row that is not a provider: a way on (first run's API-key row) or a way out (its Skip row). Actions keep the order
 * given and follow every provider, whatever the providers' sign-in state sorts them to; one marked `first` leads the
 * list instead (first run's Claude Pro/Max row).
 */
export interface AuthSelectorAction {
	id: string;
	label: string;
	detail: string;
	/** Never the row selected when the list opens or its search is cleared (D-64: the API-key row). */
	neverPreselected?: boolean;
	/** Listed before every provider rather than after them. */
	first?: boolean;
}

export interface OAuthSelectorOptions extends MenuViewportProvider {
	initialCategory?: AuthSelectorCategory;
	header?: Component;
	getHeaderRows?: () => number;
	title?: string;
	subtitle?: string;
	searchPlaceholder?: string;
	/**
	 * One row per provider id instead of one per (provider, auth-type); a
	 * provider offering both subscription and API key asks which on selection.
	 * Off by default: onboarding's RECOMMENDED_CONNECT_PROVIDERS identifies
	 * entries by id AND authType, so its lists keep the per-auth-type rows.
	 */
	groupByProvider?: boolean;
	/** Rows after the providers, on the providers tab, in this order. Selecting one calls onSelectAction. */
	actions?: ReadonlyArray<AuthSelectorAction>;
	onSelectAction?: (action: AuthSelectorAction) => void;
	/**
	 * No browser here (SSH, CI, no display, or `/login --device`): device-code sign-ins first, then API keys, then the
	 * sign-ins that need a browser, each row saying which it is (PROV-06). Every row stays in the list.
	 */
	preferDeviceCode?: boolean;
}

/** Where an entry sorts when the list prefers device codes: a code first, a key next, a browser last. */
function deviceCodeRank(provider: AuthSelectorProvider): number {
	if (provider.authType === "api_key") return 1;
	return provider.signIn === "device-code" ? 0 : 2;
}

/** One rendered list row: a provider, with every auth-type entry it groups, or an action with none. */
interface ProviderDisplayRow {
	name: string;
	shortName?: string;
	subLabel: string;
	entries: AuthSelectorProvider[];
	action?: AuthSelectorAction;
}

/** Subscriptions first, then sign-ins another program owns, then API keys. */
const AUTH_TYPE_ORDER: Record<AuthSelectorProvider["authType"], number> = { oauth: 0, external: 1, api_key: 2 };

export function compareAuthSelectorProviders(a: AuthSelectorProvider, b: AuthSelectorProvider): number {
	if (a.authType !== b.authType) {
		return AUTH_TYPE_ORDER[a.authType] - AUTH_TYPE_ORDER[b.authType];
	}
	return a.name.localeCompare(b.name);
}

const PREFERRED_VISIBLE_PROVIDERS = 8;
const PROVIDER_LIST_RESERVED_ROWS = 7;
/** Extra fixed rows the Providers/MCP Connections tab bar (text + spacer) consumes. */
const TAB_BAR_RESERVED_ROWS = 2;
const PROVIDER_SCROLL_INDICATOR_ROWS = 1;

export class OAuthSelectorComponent extends Container implements Focusable {
	private searchInput: MenuSearchInput;

	// Delegate focus to the search input so its IME cursor remains positioned correctly.
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	private listContainer: Container;
	private tabBar?: TruncatedText;
	private allProviders: AuthSelectorProvider[];
	private filteredProviders: AuthSelectorProvider[];
	private displayRows: ProviderDisplayRow[] = [];
	/** Set while a both-auth-types row waits for the user to say which. */
	private pendingChoice: ProviderDisplayRow | undefined;
	private choiceIndex = 0;
	private readonly groupByProvider: boolean;
	private readonly preferDeviceCode: boolean;
	private actions: ReadonlyArray<AuthSelectorAction>;
	private readonly onSelectAction: ((action: AuthSelectorAction) => void) | undefined;
	private selectedIndex: number = 0;
	private searchQuery = "";
	private mode: "login" | "logout";
	/** Tabs present in the data, in display order. Empty/single → no tab bar. */
	private categories: AuthSelectorCategory[] = [];
	private activeCategory: AuthSelectorCategory = "provider";
	private authStorage: AuthStorage;
	private getAuthStatus: (providerId: string) => AuthStatus;
	private onSelectCallback: (provider: AuthSelectorProvider) => void;
	private onCancelCallback: () => void;
	private listLayout = getMenuListLayout({
		preferredVisibleItems: PREFERRED_VISIBLE_PROVIDERS,
		reservedRows: PROVIDER_LIST_RESERVED_ROWS,
		comfortableItemRows: 3,
		compactItemRows: 2,
	});
	private readonly viewport: MenuViewportProvider;
	private readonly getHeaderRows: () => number;
	private readonly subtitle: string;
	private renderWidth = 78;

	constructor(
		mode: "login" | "logout",
		authStorage: AuthStorage,
		providers: AuthSelectorProvider[],
		onSelect: (provider: AuthSelectorProvider) => void,
		onCancel: () => void,
		getAuthStatus?: (providerId: string) => AuthStatus,
		options: OAuthSelectorOptions = {},
	) {
		super();

		this.mode = mode;
		this.authStorage = authStorage;
		this.getAuthStatus = getAuthStatus ?? ((providerId) => this.authStorage.getAuthStatus(providerId));
		this.viewport = options;
		this.groupByProvider = options.groupByProvider ?? false;
		this.preferDeviceCode = options.preferDeviceCode ?? false;
		this.actions = options.actions ?? [];
		this.onSelectAction = options.onSelectAction;
		this.getHeaderRows = options.header ? (options.getHeaderRows ?? (() => TAB_BAR_RESERVED_ROWS)) : () => 0;
		this.allProviders = this.sortProviders(providers);
		this.filteredProviders = this.allProviders;
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;

		const present = new Set(providers.map((p) => p.category ?? "provider"));
		this.categories = (["provider", "service"] as const).filter((c) => present.has(c));
		this.activeCategory =
			options.initialCategory && this.categories.includes(options.initialCategory)
				? options.initialCategory
				: (this.categories[0] ?? "provider");

		this.subtitle =
			options.subtitle ??
			(mode === "login" ? "Sign in with a subscription, or use an API key." : "Choose a credential to remove.");
		const panel = new MenuPanel({
			title: options.title ?? (mode === "login" ? "Providers" : "Saved Credentials"),
			subtitle: this.subtitle,
		});
		this.addChild(panel);
		if (options.header) {
			panel.addChild(options.header);
			panel.addChild(new Spacer(1));
		}

		if (this.categories.length > 1) {
			this.tabBar = new TruncatedText("");
			panel.addChild(this.tabBar);
			panel.addChild(new Spacer(1));
		}

		this.searchInput = new MenuSearchInput(options.searchPlaceholder ?? "Search providers");
		this.searchInput.onSubmit = () => {
			this.confirmSelection();
		};
		panel.addChild(this.searchInput);
		panel.addChild(new Spacer(1));

		this.listContainer = new MenuList({ compact: () => this.listLayout.compact });
		panel.addChild(this.listContainer);

		this.filterProviders("");
		this.selectedIndex = this.defaultIndex();
		this.updateList();
	}

	/** The row selected when nothing has been chosen yet: the first that may be pre-selected. */
	private defaultIndex(): number {
		const index = this.displayRows.findIndex((row) => !row.action?.neverPreselected);
		return index >= 0 ? index : 0;
	}

	private inActiveCategory(provider: AuthSelectorProvider): boolean {
		return (provider.category ?? "provider") === this.activeCategory;
	}

	private switchCategory(direction: 1 | -1): void {
		if (this.categories.length < 2) return;
		const current = this.categories.indexOf(this.activeCategory);
		const next = (current + direction + this.categories.length) % this.categories.length;
		this.activeCategory = this.categories[next];
		this.selectedIndex = 0;
		this.pendingChoice = undefined;
		this.searchInput.setValue("");
		this.filterProviders("");
		this.selectedIndex = this.defaultIndex();
		this.updateList();
	}

	private updateTabBar(): void {
		if (!this.tabBar) return;
		const labels: Record<AuthSelectorCategory, string> = {
			provider: "Providers",
			service: "MCP Connections",
		};
		const rendered = this.categories
			.map((category) =>
				category === this.activeCategory
					? theme.bold(theme.fg("accent", labels[category]))
					: theme.fg("muted", labels[category]),
			)
			.join(theme.fg("muted", "  ·  "));
		this.tabBar.setText(`${rendered}   ${theme.fg("muted", "←/→ switch")}`);
	}

	private filterProviders(query: string): void {
		const queryChanged = query !== this.searchQuery;
		this.searchQuery = query;
		const inCategory = this.allProviders.filter((p) => this.inActiveCategory(p));
		this.filteredProviders = query
			? fuzzyFilter(inCategory, query, (provider) => `${provider.name} ${provider.id} ${provider.authType}`)
			: inCategory;
		const actions = this.actionRows(query);
		this.displayRows = [
			...actions.filter((row) => row.action?.first),
			...this.buildDisplayRows(this.filteredProviders),
			...actions.filter((row) => !row.action?.first),
		];
		this.pendingChoice = undefined;
		this.selectedIndex = queryChanged
			? query === ""
				? this.defaultIndex()
				: 0
			: Math.max(0, Math.min(this.selectedIndex, Math.max(0, this.displayRows.length - 1)));
		this.updateTabBar();
		this.updateList();
	}

	/** The actions, never sorted among the providers; a search keeps only those it matches. */
	private actionRows(query: string): ProviderDisplayRow[] {
		if (this.activeCategory !== "provider") return [];
		const actions = query
			? fuzzyFilter([...this.actions], query, (action) => `${action.label} ${action.detail}`)
			: this.actions;
		return actions.map((action) => ({ name: action.label, subLabel: action.detail, entries: [], action }));
	}

	private buildDisplayRows(providers: AuthSelectorProvider[]): ProviderDisplayRow[] {
		if (!this.groupByProvider) {
			return providers.map((provider) => ({
				name: provider.name,
				...(provider.shortName ? { shortName: provider.shortName } : {}),
				subLabel: this.entryLabel(provider),
				entries: [provider],
			}));
		}
		const byId = new Map<string, AuthSelectorProvider[]>();
		for (const provider of providers) {
			const existing = byId.get(provider.id);
			if (existing) {
				existing.push(provider);
			} else {
				byId.set(provider.id, [provider]);
			}
		}
		return [...byId.values()].map((entries) => {
			// The shortest variant is the provider's plain name; longer ones carry an
			// auth-type qualifier (e.g. "… (API key)").
			const named = entries.reduce((best, entry) => (entry.name.length < best.name.length ? entry : best));
			return {
				name: named.name,
				...(named.shortName ? { shortName: named.shortName } : {}),
				subLabel:
					entries.length > 1 ? this.groupLabel(entries) : entries[0] ? this.entryLabel(entries[0]) : "api key",
				entries,
			};
		});
	}

	/** A provider offering both: with no browser here, which of its two ways works without one. */
	private groupLabel(entries: AuthSelectorProvider[]): string {
		if (!this.preferDeviceCode) return "subscription or api key";
		return entries.some((entry) => entry.authType === "oauth" && entry.signIn === "device-code")
			? "subscription by device code, or api key"
			: "api key; its subscription needs a browser";
	}

	/** "subscription" or "api key"; with no browser here, a subscription also says how it signs in. */
	private entryLabel(provider: AuthSelectorProvider): string {
		if (provider.authType === "api_key") return provider.detail ?? "api key";
		const what = provider.detail ?? "subscription";
		if (!this.preferDeviceCode) return what;
		return provider.signIn === "device-code" ? `${what}, device code` : `${what}, needs a browser`;
	}

	/**
	 * The rows that are not providers, changed in place: first run's picker adds Relay's models at the top once it knows
	 * they are on for the account. The selection goes back to the first row that may be pre-selected.
	 */
	setActions(actions: ReadonlyArray<AuthSelectorAction>): void {
		this.actions = actions;
		this.filterProviders(this.searchInput.getValue());
		this.selectedIndex = this.defaultIndex();
		this.updateList();
	}

	private sortProviders(providers: AuthSelectorProvider[]): AuthSelectorProvider[] {
		return placeListedAfter(this.sortedByRank(providers));
	}

	private sortedByRank(providers: AuthSelectorProvider[]): AuthSelectorProvider[] {
		return [...providers].sort((a, b) => {
			const rankDelta = this.getProviderSortRank(a) - this.getProviderSortRank(b);
			if (rankDelta !== 0) {
				return rankDelta;
			}
			if (this.preferDeviceCode) {
				const deviceDelta = deviceCodeRank(a) - deviceCodeRank(b);
				if (deviceDelta !== 0) return deviceDelta;
			}
			return compareAuthSelectorProviders(a, b);
		});
	}

	refresh(): void {
		const selected = this.displayRows[this.selectedIndex];
		const selectedKey = selected ? this.rowKey(selected) : undefined;
		this.allProviders = this.sortProviders(this.allProviders);
		this.filterProviders(this.searchInput.getValue());
		if (selectedKey !== undefined) {
			const selectedIndex = this.displayRows.findIndex((row) => this.rowKey(row) === selectedKey);
			if (selectedIndex >= 0) {
				this.selectedIndex = selectedIndex;
				this.updateList();
			}
		}
	}

	private rowKey(row: ProviderDisplayRow): string {
		if (row.action) return `action:${row.action.id}`;
		return row.entries.map((entry) => `${entry.id}:${entry.authType}`).join("|");
	}

	getSearchInput(): MenuSearchInput {
		return this.searchInput;
	}

	private getProviderSortRank(provider: AuthSelectorProvider): number {
		if (this.isProviderConfigured(provider)) {
			return 0;
		}
		if (this.isProviderStale(provider)) {
			return 1;
		}
		return 2;
	}

	private isProviderStale(provider: AuthSelectorProvider): boolean {
		const status = this.getAuthStatus(provider.id);
		const credential = this.authStorage.get(provider.id);
		const storageStatus = this.authStorage.getAuthStatus(provider.id);
		return status.source === "stale" || (storageStatus.source === "stale" && credential?.type === provider.authType);
	}

	private isProviderConfigured(provider: AuthSelectorProvider): boolean {
		const status = this.getAuthStatus(provider.id);
		const credential = this.authStorage.get(provider.id);
		if (this.isProviderStale(provider)) {
			return false;
		}

		if (status.source && status.source !== "stored") {
			return provider.authType === "api_key";
		}

		if (credential) {
			return true;
		}
		if (provider.authType !== "api_key") {
			return false;
		}
		return status.source !== undefined;
	}

	override render(width: number): string[] {
		this.renderWidth = width;
		const previousLayout = this.listLayout;
		this.updateLayout();
		if (
			this.listLayout.compact !== previousLayout.compact ||
			this.listLayout.visibleItems !== previousLayout.visibleItems
		) {
			this.updateList();
		}
		return super.render(width);
	}

	private updateList(): void {
		this.updateLayout();
		this.listContainer.clear();

		if (this.pendingChoice) {
			for (let i = 0; i < this.pendingChoice.entries.length; i++) {
				const entry = this.pendingChoice.entries[i];
				if (!entry) continue;
				this.listContainer.addChild(
					new MenuRow({
						primary: entry.authType === "oauth" ? "Subscription" : "API key",
						secondary: entry.name,
						meta: this.formatChoiceStatusIndicator(entry),
						selected: i === this.choiceIndex,
					}),
				);
			}
			return;
		}

		const rows = this.displayRows;
		const maxVisible = this.listLayout.visibleItems;
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(maxVisible / 2), rows.length - maxVisible),
		);
		const endIndex = Math.min(startIndex + maxVisible, rows.length);

		for (let i = startIndex; i < endIndex; i++) {
			const row = rows[i];
			if (!row) continue;

			this.listContainer.addChild(
				new MenuRow({
					primary: row.name,
					...(row.shortName ? { primaryShort: row.shortName } : {}),
					secondary: row.subLabel,
					meta: this.formatRowStatusIndicator(row),
					selected: i === this.selectedIndex,
				}),
			);
		}

		if (startIndex > 0 || endIndex < rows.length) {
			const scrollInfo = theme.fg("muted", `  (${this.selectedIndex + 1}/${rows.length})`);
			this.listContainer.addChild(new TruncatedText(scrollInfo, 1, 0));
		}

		if (rows.length === 0) {
			const message =
				this.allProviders.length === 0
					? this.mode === "login"
						? "No providers available"
						: "No providers logged in. Use /login first."
					: "No matching providers";
			this.listContainer.addChild(new TruncatedText(theme.fg("muted", message), 1, 0));
		}
	}

	/** Confirm the current selection: a single-auth row selects, a dual-auth row asks which. */
	private confirmSelection(): void {
		if (this.pendingChoice) {
			const entry = this.pendingChoice.entries[this.choiceIndex];
			if (entry) {
				this.onSelectCallback(entry);
			}
			return;
		}
		const row = this.displayRows[this.selectedIndex];
		if (!row) return;
		if (row.action) {
			this.onSelectAction?.(row.action);
			return;
		}
		if (row.entries.length === 1) {
			const entry = row.entries[0];
			if (entry) {
				this.onSelectCallback(entry);
			}
			return;
		}
		this.pendingChoice = row;
		this.choiceIndex = 0;
		this.updateList();
	}

	/**
	 * A grouped row reports one state for the whole provider: expired, the
	 * configured credential's own label ("configured" in the success role, or the
	 * env/models.json source), or nothing — never the warning-colored
	 * "subscription configured" that a per-auth-type row shows when the stored
	 * credential belongs to the other row.
	 */
	private formatRowStatusIndicator(row: ProviderDisplayRow): string {
		if (row.action) return "";
		const single = row.entries.length === 1 ? row.entries[0] : undefined;
		if (single) {
			return this.formatStatusIndicator(single);
		}
		const stale = row.entries.find((entry) => this.isProviderStale(entry));
		if (stale) {
			return theme.fg("warning", this.getAuthStatus(stale.id).label ?? "expired");
		}
		const configured = row.entries.filter((entry) => this.isProviderConfigured(entry));
		// Nothing set up says nothing (the TUI craft spec §2.3: "unconfigured" never reaches the screen).
		if (configured.length === 0) return "";
		const credential = this.authStorage.get(row.entries[0]?.id ?? "");
		const match = configured.find((entry) => credential?.type === entry.authType) ?? configured[0];
		return match ? this.formatStatusIndicator(match) : "";
	}

	/** In the auth-type chooser, an entry the credential does not belong to stays quiet. */
	private formatChoiceStatusIndicator(entry: AuthSelectorProvider): string {
		if (this.isProviderStale(entry)) {
			return theme.fg("warning", this.getAuthStatus(entry.id).label ?? "expired");
		}
		const credential = this.authStorage.get(entry.id);
		if (credential && credential.type !== entry.authType) {
			return "";
		}
		return this.isProviderConfigured(entry) ? this.formatStatusIndicator(entry) : "";
	}

	private formatStatusIndicator(provider: AuthSelectorProvider): string {
		const status = this.getAuthStatus(provider.id);
		const credential = this.authStorage.get(provider.id);
		if (this.isProviderStale(provider)) {
			return theme.fg("warning", status.label ?? "expired");
		}

		if (status.source && status.source !== "stored") {
			return provider.authType === "api_key" ? this.formatApiKeyStatusIndicator(status) : "";
		}

		if (credential?.type === provider.authType) return theme.fg("success", "configured");
		if (credential) {
			const label = credential.type === "oauth" ? "subscription configured" : "API key configured";
			return theme.fg("warning", label);
		}
		if (provider.authType !== "api_key") return "";

		return this.formatApiKeyStatusIndicator(status);
	}

	private formatApiKeyStatusIndicator(status: AuthStatus): string {
		switch (status.source) {
			case "environment":
				return theme.fg("success", `env: ${status.label ?? "API key"}`);
			case "runtime":
				return theme.fg("success", "runtime API key");
			case "fallback":
				return theme.fg("success", "custom API key");
			case "models_json_key":
				return theme.fg("success", "key in models.json");
			case "models_json_command":
				return theme.fg("success", "command in models.json");
			default:
				return "";
		}
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (this.pendingChoice) {
			if (kb.matches(keyData, "tui.select.up")) {
				this.choiceIndex = Math.max(0, this.choiceIndex - 1);
				this.updateList();
			} else if (kb.matches(keyData, "tui.select.down")) {
				this.choiceIndex = Math.min(this.pendingChoice.entries.length - 1, this.choiceIndex + 1);
				this.updateList();
			} else if (kb.matches(keyData, "tui.select.confirm")) {
				this.confirmSelection();
			} else if (kb.matches(keyData, "tui.select.cancel")) {
				// Escape steps back to the provider list, not out of the selector.
				this.pendingChoice = undefined;
				this.updateList();
			}
			return;
		}
		if (kb.matches(keyData, "tui.select.up")) {
			if (this.displayRows.length === 0) return;
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.updateList();
		} else if (kb.matches(keyData, "tui.select.down")) {
			if (this.displayRows.length === 0) return;
			this.selectedIndex = Math.min(this.displayRows.length - 1, this.selectedIndex + 1);
			this.updateList();
		}
		// Only steal left/right for tabs when the search field is empty, so cursor
		// editing still works while filtering.
		else if (
			this.categories.length > 1 &&
			this.searchInput.getValue() === "" &&
			kb.matches(keyData, "tui.editor.cursorLeft")
		) {
			this.switchCategory(-1);
		} else if (
			this.categories.length > 1 &&
			this.searchInput.getValue() === "" &&
			kb.matches(keyData, "tui.editor.cursorRight")
		) {
			this.switchCategory(1);
		} else if (kb.matches(keyData, "tui.select.confirm")) {
			this.confirmSelection();
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
		} else {
			this.searchInput.handleInput(keyData);
			this.filterProviders(this.searchInput.getValue());
		}
	}

	private get reservedRows(): number {
		return (
			PROVIDER_LIST_RESERVED_ROWS +
			this.subtitleExtraRows() +
			this.getHeaderRows() +
			(this.tabBar ? TAB_BAR_RESERVED_ROWS : 0)
		);
	}

	/** The reserved rows count a one-line subtitle; a longer one (first run's welcome) wraps onto more. */
	private subtitleExtraRows(): number {
		const lines = wrapTextWithAnsi(this.subtitle, getMenuPanelInnerWidth(this.renderWidth)).length;
		return Math.max(0, lines - 1);
	}

	private updateLayout(): void {
		this.listLayout = getMenuListLayout({
			getRows: this.viewport.getRows,
			preferredVisibleItems: PREFERRED_VISIBLE_PROVIDERS,
			totalItems: this.pendingChoice ? this.pendingChoice.entries.length : this.displayRows.length,
			reservedRows: this.reservedRows,
			comfortableItemRows: 3,
			compactItemRows: 2,
			scrollIndicatorRows: PROVIDER_SCROLL_INDICATOR_ROWS,
		});
	}
}
