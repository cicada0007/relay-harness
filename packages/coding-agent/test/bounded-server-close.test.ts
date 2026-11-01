import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeServerWithin } from "../src/modes/daemon/bounded-server-close.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("closeServerWithin", () => {
	it("returns at once when the server closes on its own", async () => {
		const server = { close: (callback?: () => void) => callback?.() };
		expect(await closeServerWithin(server, () => [], 50, 50)).toBe("closed");
	});

	it("destroys the connections a stop left open, so the stop finishes (the 0.6.125 hang)", async () => {
		// A server whose close only calls back once its open connections are gone: what Bun did with a half-closed chat.
		const dir = mkdtempSync(join(tmpdir(), "rbc-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, "s.sock");
		const accepted: Socket[] = [];
		const server = createServer({ allowHalfOpen: true }, (socket) => {
			accepted.push(socket);
		});
		await new Promise<void>((resolve) => server.listen(path, resolve));
		const client = createConnection({ path, allowHalfOpen: true });
		cleanups.push(() => client.destroy());
		await new Promise<void>((resolve) => client.once("connect", () => resolve()));
		await new Promise((resolve) => setTimeout(resolve, 20));
		// The stop's own end(): half-closed, never fully closed by the other side.
		for (const socket of accepted) socket.end();
		const started = Date.now();
		const outcome = await closeServerWithin(server, () => accepted, 100, 1000);
		expect(outcome).toBe("forced");
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("gives up waiting when the callback never comes", async () => {
		const server = { close: () => undefined };
		let destroyed = 0;
		const outcome = await closeServerWithin(server, () => [{ destroy: () => destroyed++ }], 20, 20);
		expect(outcome).toBe("abandoned");
		expect(destroyed).toBe(1);
	});

	it("treats no server as closed", async () => {
		expect(await closeServerWithin(undefined, () => [])).toBe("closed");
	});
});
