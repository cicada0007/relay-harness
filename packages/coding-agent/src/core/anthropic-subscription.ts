/**
 * What signing in to Anthropic with a Claude subscription means for a harness like this one. Shown wherever that
 * sign-in is offered or active: in the terminal and in `relay panel`.
 */
export const ANTHROPIC_SUBSCRIPTION_AUTH_WARNING =
	"Anthropic subscription auth is active. Third-party harness usage draws from extra usage and is billed per token, not your Claude plan limits. Manage extra usage at https://claude.ai/settings/usage.";

/**
 * The same fact, said BEFORE a Claude subscription sign-in (D-54). One sentence for both surfaces: the panel shows it
 * beside the Anthropic sign-in, and the terminal shows it on the sign-in dialog before the browser opens.
 */
export const ANTHROPIC_SUBSCRIPTION_SIGN_IN_NOTICE =
	"With a Claude subscription, use by a third-party harness such as Relay draws from extra usage and is billed per token, not from your plan's limits. Manage extra usage at https://claude.ai/settings/usage.";
