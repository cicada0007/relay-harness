import { describe, expect, it } from "vitest";
import { bedrockNeedsHttp1 } from "../src/providers/amazon-bedrock.js";

describe("bedrockNeedsHttp1", () => {
	it("uses HTTP/1.1 in the native build, where Bun's http2 crashes the worker", () => {
		expect(bedrockNeedsHttp1({}, { node: "22.23.1", bun: "1.3.4" })).toBe(true);
	});
	it("uses HTTP/1.1 when asked", () => {
		expect(bedrockNeedsHttp1({ AWS_BEDROCK_FORCE_HTTP1: "1" }, { node: "22.23.1" })).toBe(true);
	});
	it("keeps the SDK's HTTP/2 under Node otherwise", () => {
		expect(bedrockNeedsHttp1({}, { node: "22.23.1" })).toBe(false);
		expect(bedrockNeedsHttp1({ AWS_BEDROCK_FORCE_HTTP1: "0" }, { node: "22.23.1" })).toBe(false);
	});
});
