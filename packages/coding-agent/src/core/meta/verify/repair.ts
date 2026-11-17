/**
 * What the one repair try tells an arm (D-99): the checks its attempt failed on a clean copy, each with what it saw, in
 * the words the request check (D-75) sends a task back with. The arm runner (D-98) gives it to the arm's session.
 */

import type { VerifierCheck } from "../types.js";
import { checkPhrase } from "./words.js";

/** The send-back for a repair try: what failed, and what to do about it. */
export function repairSendBackText(failures: readonly VerifierCheck[]): string {
	return [
		"Your change was checked on a clean copy of the repository, and these checks failed:",
		failures
			.map((check) => {
				const what =
					check.kind === "requirement"
						? `The requirement ${checkPhrase(check)} is not met`
						: check.kind === "request"
							? "A check of your change against the request found details it does not meet. For each, read that part of the request again and match it exactly"
							: check.kind === "review"
								? "A reviewer would not merge it as it is"
								: check.kind === "integrity"
									? "You changed, skipped or deleted existing tests. Put them back as they were and make the code pass them"
									: `${checkPhrase(check)} failed`;
				return `- ${what}: ${check.detail.replace(/\n/gu, "\n  ")}`;
			})
			.join("\n"),
		"For each one, find why and change your work so it passes, keeping everything that passes now passing. A test written from the request is not yours to change: make the code pass it. Then run the checks again, and stop when they pass.",
	].join("\n\n");
}
