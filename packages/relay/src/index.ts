import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createRelayFooter } from "./ui/footer.js";

/**
 * Relay harness entry point.
 *
 * Milestone 1 registers the footer and nothing else. The theme is not
 * registered here: `ctx.ui.theme` is a readonly property and there is no
 * registration call on the extension API. Themes are contributed by the `pi`
 * manifest in package.json, which the loader reads (core/extensions/loader.ts),
 * so `src/ui/theme/relay.json` is picked up without code and is selectable as
 * `relay` — by `/theme relay`, or programmatically via `ctx.ui.setTheme`.
 */
export default function relay(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		// Extensions also run in print and RPC mode, where ctx.ui is not available.
		if (!ctx.hasUI) return;
		ctx.ui.setFooter(createRelayFooter(ctx));
	});
}
