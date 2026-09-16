import { describe, expect, it } from "vitest";
import { parseBlueprint, renderBlueprint } from "../src/blueprint.js";

describe("the blueprint's junit field (D-45)", () => {
	it("maps a gate command to the JUnit file it writes, and renders it back", () => {
		const blueprint = parseBlueprint(
			["test: npm run test", "junit:", "  npm run test: .relay/junit/test.xml"].join("\n"),
		);

		expect(blueprint.junit).toEqual({ "npm run test": ".relay/junit/test.xml" });
		expect(parseBlueprint(renderBlueprint(blueprint)).junit).toEqual(blueprint.junit);
	});

	it("is empty when absent, and left out of the file relay writes", () => {
		const blueprint = parseBlueprint("test: npm test\n");

		expect(blueprint.junit).toEqual({});
		expect(renderBlueprint(blueprint)).not.toContain("junit");
	});

	it("refuses a command that is not a gate, and a path outside the repository", () => {
		expect(() => parseBlueprint(["test: npm test", "junit:", "  npm run e2e: out.xml"].join("\n"))).toThrow(
			'"junit" names `npm run e2e`, which is not a test, lint or build command',
		);
		expect(() => parseBlueprint(["test: npm test", "junit:", "  npm test: ../out.xml"].join("\n"))).toThrow(
			'"junit" paths must be inside the repository',
		);
	});
});
