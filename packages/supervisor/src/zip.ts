/**
 * Unpacks a ZIP archive, as GitHub hands back an Actions artifact (D-70), with nothing but `node:zlib`. Only what an
 * artifact uses: stored and deflated entries, no ZIP64, no encryption. An entry that would land outside the folder, or
 * is larger than `maxEntryBytes`, is left out; so is everything once `maxTotalBytes` have been written.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";
import { inflateRawSync } from "node:zlib";

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;

export interface UnzipLimits {
	maxEntryBytes: number;
	maxTotalBytes: number;
}

/** Writes the archive's files under `dir`, and returns their paths relative to it. Throws on an archive it cannot read. */
export async function unzipTo(archive: Uint8Array, dir: string, limits: UnzipLimits): Promise<string[]> {
	const data = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
	const end = findEndOfCentralDirectory(data);
	const entries = data.readUInt16LE(end + 10);
	let offset = data.readUInt32LE(end + 16);
	const written: string[] = [];
	let total = 0;
	for (let index = 0; index < entries; index++) {
		if (offset + 46 > data.length || data.readUInt32LE(offset) !== CENTRAL_DIRECTORY_ENTRY) {
			throw new Error("the archive's central directory is damaged");
		}
		const flags = data.readUInt16LE(offset + 8);
		const method = data.readUInt16LE(offset + 10);
		const compressedSize = data.readUInt32LE(offset + 20);
		const size = data.readUInt32LE(offset + 24);
		const nameLength = data.readUInt16LE(offset + 28);
		const extraLength = data.readUInt16LE(offset + 30);
		const commentLength = data.readUInt16LE(offset + 32);
		const localOffset = data.readUInt32LE(offset + 42);
		const name = data.toString("utf8", offset + 46, offset + 46 + nameLength);
		offset += 46 + nameLength + extraLength + commentLength;
		if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
			throw new Error("ZIP64 archives are not read");
		}
		const path = safePath(name);
		if (path === undefined || name.endsWith("/") || (flags & 1) !== 0 || size > limits.maxEntryBytes) {
			continue;
		}
		if (total + size > limits.maxTotalBytes) {
			break;
		}
		if (data.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER) {
			throw new Error(`the archive's entry ${name} is damaged`);
		}
		const start = localOffset + 30 + data.readUInt16LE(localOffset + 26) + data.readUInt16LE(localOffset + 28);
		const stored = data.subarray(start, start + compressedSize);
		let content: Buffer;
		if (method === 0) {
			content = stored;
		} else if (method === 8) {
			content = inflateRawSync(stored, { maxOutputLength: Math.max(1, limits.maxEntryBytes) });
		} else {
			continue;
		}
		const target = join(dir, path);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, content);
		total += content.byteLength;
		written.push(path);
	}
	return written;
}

function findEndOfCentralDirectory(data: Buffer): number {
	const earliest = Math.max(0, data.length - 22 - 0xffff);
	for (let offset = data.length - 22; offset >= earliest; offset--) {
		if (data.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) {
			return offset;
		}
	}
	throw new Error("not a ZIP archive");
}

/** The entry's path inside the folder, or undefined for one that is absolute or climbs out of it. */
function safePath(name: string): string | undefined {
	if (!name || name.includes("\0") || name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/u.test(name)) {
		return undefined;
	}
	const path = normalize(name);
	return path === ".." || path.startsWith(`..${sep}`) || path.split(sep).includes("..") ? undefined : path;
}
