/**
 * WHAT A PROOF LISTS AS NOT VERIFIED, WITHOUT WHAT RELAY ITSELF RAN (20 Nov 2026).
 *
 * A reviewer model reads the change, not Relay's runs, so it can say "python3 -m unittest actually runs and passes" is
 * not verified on the very card whose How line says Relay ran `python3 -m unittest` on the commit, exit 0. An item that
 * names a project check Relay ran and saw pass, or restates a requirement Relay checked and saw met, is not something
 * left unverified: it is dropped. Anything else stays.
 */

/** A check as both the verifier's records and the task view keep it. */
interface RanCheck {
	readonly name: string;
	readonly kind: string;
	readonly passed: boolean | null;
}

const plain = (text: string): string =>
	text
		.toLowerCase()
		.replace(/[`'"“”]/gu, "")
		.replace(/\s+/gu, " ")
		.trim();

/** Whether `item` only restates a check Relay ran and saw pass: a project check's command, or a met requirement. */
export function restatesPassedCheck(item: string, checks: readonly RanCheck[]): boolean {
	const said = plain(item);
	return checks.some((check) => {
		if (check.passed !== true) return false;
		const name = plain(check.name);
		if (!name) return false;
		if (check.kind === "project") return said.includes(name);
		if (check.kind === "requirement") return said === name;
		return false;
	});
}

/** `items` without the ones that restate a check Relay ran and saw pass. */
export function withoutPassedChecks(items: readonly string[], checks: readonly RanCheck[]): string[] {
	return items.filter((item) => !restatesPassedCheck(item, checks));
}
