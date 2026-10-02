import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code?: unknown }).code)
		: undefined;
}

/**
 * Replaces `path` with `content` so a reader sees the old file or the new one, never a torn write: a 0600 temp file
 * beside it, flushed to disk, then renamed over it. A symlinked path keeps its link and replaces the target.
 */
export function writeFileAtomicSync(path: string, content: string, mode = 0o600): void {
	let target = path;
	try {
		target = realpathSync(path);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
	const dir = dirname(target);
	const temp = join(dir, `.${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	let fd: number | undefined;
	try {
		fd = openSync(temp, "wx", mode);
		writeFileSync(fd, content, "utf-8");
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		chmodSync(temp, mode);
		try {
			renameSync(temp, target);
		} catch (error) {
			// Windows refuses to rename over a file another process has open; write in place there.
			if (process.platform !== "win32") throw error;
			writeFileSync(target, content, { encoding: "utf-8", mode });
			rmSync(temp, { force: true });
		}
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// The write already failed; report that error.
			}
		}
		rmSync(temp, { force: true });
		throw error;
	}
	if (process.platform !== "win32") {
		try {
			const dirFd = openSync(dir, "r");
			try {
				fsyncSync(dirFd);
			} finally {
				closeSync(dirFd);
			}
		} catch {
			// The rename is done; a directory that cannot be flushed only weakens durability across a power loss.
		}
	}
}
