/** Request helpers the panel's routes share: errors with a status, and checked reads of a JSON body. */

import type { TaskPriority } from "@relay/supervisor";

const PRIORITIES = new Set<TaskPriority>(["high", "normal", "low"]);

export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** What the engine refuses (a task in the wrong state, a folder that is not a repository) is the caller's to fix: 400. */
export function refused<T>(action: () => T): T {
	try {
		return action();
	} catch (error) {
		if (error instanceof HttpError) throw error;
		throw new HttpError(400, error instanceof Error ? error.message : String(error));
	}
}

export async function refusedAsync<T>(action: () => Promise<T>): Promise<T> {
	try {
		return await action();
	} catch (error) {
		if (error instanceof HttpError) throw error;
		throw new HttpError(400, error instanceof Error ? error.message : String(error));
	}
}

export function notFound(what: string): never {
	throw new HttpError(404, `No such ${what}.`);
}

export function text(value: unknown, field: string, options: { allowEmpty?: boolean } = {}): string {
	if (typeof value !== "string" || (!options.allowEmpty && !value.trim())) {
		throw new HttpError(400, `${field} is required.`);
	}
	return value;
}

export function optionalText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function optionalInteger(value: unknown, field: string): number | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	const number = typeof value === "number" ? value : Number(value);
	if (!Number.isInteger(number) || number < 1) throw new HttpError(400, `${field} must be a positive whole number.`);
	return number;
}

export function optionalNumber(value: unknown, field: string): number | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	const number = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(number) || number <= 0) throw new HttpError(400, `${field} must be a positive number.`);
	return number;
}

export function stringList(value: unknown, field: string): string[] {
	if (!Array.isArray(value)) throw new HttpError(400, `${field} must be a list.`);
	return value.map((item) => {
		if (typeof item !== "string") throw new HttpError(400, `${field} must be a list of text.`);
		return item;
	});
}

export function priorityOf(value: unknown): TaskPriority | undefined {
	return typeof value === "string" && PRIORITIES.has(value as TaskPriority) ? (value as TaskPriority) : undefined;
}
