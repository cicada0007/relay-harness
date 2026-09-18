import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareBlueprint } from "../src/core/queue/control.js";

describe("prepareBlueprint with a blueprint a newer relay wrote (D-64)", () => {
	let repo: string;

	beforeEach(() => {
		repo = mkdtempSync(join(tmpdir(), "queue-prepare-blueprint-"));
	});

	afterEach(() => {
		rmSync(repo, { recursive: true, force: true });
	});

	it("loads it, hands back the warning for the queue log, and leaves the file as it was", async () => {
		const text = "version: 2\ntest: npm test\nbrowser_tests:\n  command: npm run test:browser\n";
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(join(repo, ".relay", "blueprint.yaml"), text);
		const lines: string[] = [];

		const prepared = await prepareBlueprint({
			identity: { owner: "local", name: "newer", path: repo },
			queueDir: join(repo, "queue"),
			baseBranch: "main",
			log: (line) => lines.push(line),
		});

		expect(prepared.blueprint.test).toEqual(["npm test"]);
		expect(prepared.written).toBeUndefined();
		expect(prepared.warnings).toEqual([
			'.relay/blueprint.yaml: ignored the unknown fields "version", "browser_tests". A newer relay may have written them; if not, check their spelling.',
		]);
		expect(lines).toEqual([]);
		expect(readFileSync(join(repo, ".relay", "blueprint.yaml"), "utf8")).toBe(text);
	});
});
