/**
 * D-119: whether first run's welcome may say Relay works on its own models with nothing to set up. Only when they are
 * known to be on (`relayModelsKnownOn`): first run sets it once, before its first screen. Off, the welcome is as before.
 */

let relayWelcome = false;

export function setRelayWelcome(on: boolean): void {
	relayWelcome = on;
}

export function relayWelcomeOn(): boolean {
	return relayWelcome;
}
