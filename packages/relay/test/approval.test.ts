import { describe, expect, it } from "vitest";
import { assessCommand, assessToolCall } from "../src/approval/policy.js";

const needsApproval = (command: string): string => {
	const rule = assessCommand(command);
	if (rule === null) throw new Error(`expected approval for: ${command}`);
	return rule.id;
};

const runsFreely = (command: string): void => {
	expect(assessCommand(command), `expected no approval for: ${command}`).toBeNull();
};

describe("actions that leave this machine", () => {
	it("stops a push", () => {
		expect(needsApproval("git push")).toBe("git.push");
		expect(needsApproval("git push origin sync-offline-queue")).toBe("git.push");
		expect(needsApproval("git -C /some/repo push")).toBe("git.push");
	});

	it("frames a force-push as the more serious thing it is", () => {
		expect(needsApproval("git push --force origin main")).toBe("git.push.force");
		expect(needsApproval("git push -f")).toBe("git.push.force");
	});

	it("treats --force-with-lease as an ordinary push, not a force-push", () => {
		// It refuses to overwrite work it has not seen, which is the whole
		// difference. Still a push, so still gated -- just not framed as history
		// destruction.
		expect(needsApproval("git push --force-with-lease origin main")).toBe("git.push");
	});

	it("stops a publish and a GitHub write", () => {
		expect(needsApproval("npm publish --access public")).toBe("npm.publish");
		expect(needsApproval("gh pr create --fill")).toBe("gh.write");
		expect(needsApproval("gh release create v1.0.0")).toBe("gh.write");
	});
});

describe("the operations AGENTS.md forbids", () => {
	it("stops each one", () => {
		expect(needsApproval("git reset --hard origin/main")).toBe("git.reset.hard");
		expect(needsApproval("git clean -fd")).toBe("git.clean");
		expect(needsApproval("git checkout .")).toBe("git.checkout.dot");
		expect(needsApproval("git stash")).toBe("git.stash");
		expect(needsApproval("git commit -m 'x' --no-verify")).toBe("git.no-verify");
	});

	it("cites the rule, so the answer is decidable without going to look it up", () => {
		expect(assessCommand("git clean -fd")?.detail).toContain("AGENTS.md");
		expect(assessCommand("git stash")?.detail).toContain("AGENTS.md");
	});

	it("stops a recursive force delete written either way round", () => {
		expect(needsApproval("rm -rf build")).toBe("rm.rf");
		expect(needsApproval("rm -fr build")).toBe("rm.rf");
		expect(needsApproval("rm -r -f build")).toBe("rm.rf");
	});
});

describe("everything else runs", () => {
	it("does not ask about ordinary work", () => {
		// A gate that asks about `ls` trains people to say yes without reading,
		// which is worse than no gate at all.
		for (const command of [
			"ls -la",
			"git status",
			"git diff --cached",
			"git log --oneline",
			"git add packages/relay/src/index.ts",
			"git commit -m 'feat: thing'",
			"npm run check",
			"npm ci",
			"rm build/stale.js",
			"rm -r build",
			"cat README.md",
			"gh pr view 42",
			"gh repo list",
		]) {
			runsFreely(command);
		}
	});

	it("does not fire on a word that merely contains a rule name", () => {
		runsFreely("echo pushing to staging");
		runsFreely("./scripts/publish-preview.sh --dry-run");
	});

	it("errs toward asking when a real command appears inside quotes", () => {
		// Deciding this properly means parsing shell quoting, and the same quoted
		// form is a genuine invocation in a kernel cell: bash('git push'). So it
		// asks. A needless question costs a keystroke; a missed push cannot be
		// taken back.
		expect(assessCommand("grep -rn 'git push' docs/")?.id).toBe("git.push");
	});

	it("ignores a rule that appears only in a comment", () => {
		runsFreely("ls  # remember not to git push here");
		expect(assessCommand("git status\n# git reset --hard is forbidden")).toBeNull();
	});

	it("still catches a real command on a later line", () => {
		expect(needsApproval("npm run check\ngit push origin main")).toBe("git.push");
	});
});

describe("which tools are inspected", () => {
	it("reads the bash tool's command", () => {
		expect(assessToolCall("bash", { command: "git push" })?.id).toBe("git.push");
		expect(assessToolCall("bash", { command: "ls" })).toBeNull();
	});

	it("reads ipython code, because the kernel can shell out too", () => {
		// Gating bash and not the kernel would be a gate with a door beside it.
		expect(assessToolCall("ipython", { code: "bash('git push origin main')" })?.id).toBe("git.push");
		expect(assessToolCall("ipython", { code: "print(1 + 1)" })).toBeNull();
	});

	it("does not invent a command out of a tool that has none", () => {
		expect(assessToolCall("edit", { path: "a.ts", edits: [] })).toBeNull();
		expect(assessToolCall("bash", {})).toBeNull();
		expect(assessToolCall("bash", { command: 42 })).toBeNull();
		expect(assessToolCall("mystery", { anything: "git push" })).toBeNull();
	});

	it("reads a custom tool's command field when it has one", () => {
		expect(assessToolCall("custom-runner", { command: "npm publish" })?.id).toBe("npm.publish");
	});
});

describe("every rule is usable as a question", () => {
	it("has a title and a reason", () => {
		for (const command of ["git push", "npm publish", "git stash", "rm -rf x", "git commit --no-verify"]) {
			const rule = assessCommand(command);
			expect(rule).not.toBeNull();
			expect(rule?.title.length).toBeGreaterThan(0);
			expect(rule?.detail.length).toBeGreaterThan(0);
			// The title is what the person is agreeing to; it should not be the
			// raw command echoed back at them.
			expect(rule?.title).not.toContain("git ");
		}
	});
});
