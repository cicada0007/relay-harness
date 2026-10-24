/**
 * THE PERSON'S ENVIRONMENT FOR CHECKS, IN THE META-HARNESS (D-103): the values `relay env` keeps for a repository,
 * given to every check the meta-harness runs there, as the supervisor gives them to the queue's own checks.
 *
 * The verifier's check machine (D-99) and Understand's checks on this machine (D-100) both go through here, so a test
 * that needs one of those values passes in either where it passes in the queue. The values reach only checks on this
 * machine: a sandbox check runner given them runs the check here instead (D-50), and nothing here writes them down.
 */

import type { CheckRunner } from "@relay/supervisor";

/** `machine`, with `env` under each check's own environment; `machine` itself when there is nothing to add. */
export function withCommandEnv(machine: CheckRunner, env: Record<string, string> | undefined): CheckRunner {
	if (!hasEntries(env)) return machine;
	return { check: (request) => machine.check({ ...request, env: { ...env, ...request.env } }) };
}

export function hasEntries(env: Record<string, string> | undefined): env is Record<string, string> {
	return env !== undefined && Object.keys(env).length > 0;
}
