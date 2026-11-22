/**
 * THE CREDITS AS THE SITE WRITES THEM (pricing v5, D-118): the types and the defensive reader, with no imports, so the
 * plan (plan.ts) and the credits cache (credits.ts) both read the same shape without importing each other.
 */

/** The welcome bonus: $10, for 30 days (v5 §2). The site decides who gets it; this only says what it said. */
export interface WelcomeBonus {
	/** Dollars. */
	readonly amount: number;
	/** When it was given, when the site says. */
	readonly at: string | null;
	/** When what is left of it ends. */
	readonly expiresAt: string | null;
}

export interface RelayCredits {
	/** Everything spendable now, in dollars. */
	readonly balance: number;
	readonly byKind: { readonly monthly: number; readonly gift: number; readonly topup: number };
	/** The month's credits this period included (Free $1 when earned, Pro $12, Team $15 a seat). */
	readonly includedThisMonth: number;
	/** When the month's credits refill, when the site says. */
	readonly refillsOn: string | null;
	/** The next credits to end, and how much ends then. Often the month's credits: never the bonus's end. */
	readonly soonestExpiry: { readonly at: string; readonly amount: number } | null;
	/**
	 * Added 20 Nov 2026: when the bonus ends, the soonest-ending gift with credit left (the site's `gift_expires_at`).
	 * Null when the site did not say (an older site) or no gift is left: then no date is shown for the bonus.
	 */
	readonly giftExpiresAt: string | null;
	/** The welcome bonus, when the site says this account got it. */
	readonly welcome: WelcomeBonus | null;
	/** Top-ups the site listed among the recent changes, newest first, in dollars. */
	readonly topups: readonly { readonly amount: number; readonly at: string | null }[];
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/** Dollars from `key` (dollars) or `key_cents` (whole cents), whichever the answer has. */
function dollars(body: Record<string, unknown>, key: string): number | undefined {
	const cents = num(body[`${key}_cents`]) ?? num(body[`${camel(key)}Cents`]);
	if (cents !== undefined) return cents / 100;
	return num(body[key]) ?? num(body[camel(key)]);
}

function camel(key: string): string {
	return key.replace(/_([a-z])/gu, (_whole, letter: string) => letter.toUpperCase());
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * The credits in an answer: GET /api/credits, or the `credits` block of GET /api/plan. Undefined when there is no
 * balance in it, which is how a site with credits switched off answers (no block, or a 404).
 */
export function parseCredits(value: unknown): RelayCredits | undefined {
	const body = record(value);
	if (!body) return undefined;
	const balance = dollars(body, "balance");
	if (balance === undefined) return undefined;
	const kinds = record(body.by_kind) ?? record(body.byKind) ?? {};
	const expiry = record(body.soonest_expiry) ?? record(body.soonestExpiry);
	const entries = Array.isArray(body.entries) ? body.entries.map(record).filter((each) => each !== undefined) : [];
	const welcomeEntry = entries.find((entry) => entry.what === "welcome" && (dollars(entry, "cents") ?? 0) >= 0);
	const welcomeBlock = record(body.welcome);
	const welcome: WelcomeBonus | null = welcomeBlock
		? {
				amount: dollars(welcomeBlock, "amount") ?? 0,
				at: text(welcomeBlock.at),
				expiresAt: text(welcomeBlock.expires_at ?? welcomeBlock.expiresAt),
			}
		: welcomeEntry
			? {
					amount: centsOf(welcomeEntry),
					at: text(welcomeEntry.at),
					expiresAt: text(welcomeEntry.expires_at ?? welcomeEntry.expiresAt),
				}
			: null;
	const topups = entries
		.filter((entry) => entry.kind === "topup" && centsOf(entry) > 0)
		.map((entry) => ({ amount: centsOf(entry), at: text(entry.at) }));
	return {
		balance: Math.max(0, balance),
		byKind: {
			monthly: Math.max(0, dollars(kinds, "monthly") ?? 0),
			gift: Math.max(0, dollars(kinds, "gift") ?? 0),
			topup: Math.max(0, dollars(kinds, "topup") ?? 0),
		},
		includedThisMonth: Math.max(0, dollars(body, "included_this_month") ?? 0),
		refillsOn: text(body.refills_on ?? body.refillsOn ?? body.next_refill_at),
		soonestExpiry:
			expiry && text(expiry.at)
				? { at: text(expiry.at) as string, amount: Math.max(0, dollars(expiry, "amount") ?? centsOf(expiry)) }
				: null,
		giftExpiresAt: text(body.gift_expires_at ?? body.giftExpiresAt),
		welcome: welcome && welcome.amount > 0 ? welcome : null,
		topups,
	};
}

/**
 * When the bonus ends, to say beside it (20 Nov 2026): the site's own word for the gifts (`gift_expires_at`), else the
 * welcome grant's end when the site listed it; else undefined, and no date is shown. Never `soonestExpiry`: that is
 * whatever credits end first, often the month's, and was once shown as the bonus's end ("ends Nov 20" for Dec 19).
 */
export function bonusEndsAt(credits: RelayCredits): string | undefined {
	return credits.giftExpiresAt ?? credits.welcome?.expiresAt ?? undefined;
}

/** A ledger entry's amount: `cents` is whole cents. */
function centsOf(entry: Record<string, unknown>): number {
	const cents = num(entry.cents);
	return cents === undefined ? 0 : cents / 100;
}

/** The credits as the site writes them, so a cached copy reads back through `parseCredits` like any answer. */
export function creditsToWire(credits: RelayCredits): Record<string, unknown> {
	const cents = (amount: number) => Math.round(amount * 100);
	return {
		balance_cents: cents(credits.balance),
		by_kind: {
			monthly_cents: cents(credits.byKind.monthly),
			gift_cents: cents(credits.byKind.gift),
			topup_cents: cents(credits.byKind.topup),
		},
		included_this_month_cents: cents(credits.includedThisMonth),
		refills_on: credits.refillsOn,
		soonest_expiry:
			credits.soonestExpiry === null
				? null
				: { at: credits.soonestExpiry.at, cents: cents(credits.soonestExpiry.amount) },
		gift_expires_at: credits.giftExpiresAt,
		welcome:
			credits.welcome === null
				? null
				: {
						amount_cents: cents(credits.welcome.amount),
						at: credits.welcome.at,
						expires_at: credits.welcome.expiresAt,
					},
		entries: credits.topups.map((each) => ({ kind: "topup", what: "topup", cents: cents(each.amount), at: each.at })),
	};
}
