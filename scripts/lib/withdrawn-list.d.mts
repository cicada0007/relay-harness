export interface WithdrawnEntry {
	version: string;
	reason: string;
	updateTo?: string;
}
export interface WithdrawnList {
	version: 1;
	issuedAt: string;
	withdrawn: WithdrawnEntry[];
}
export const WITHDRAWN_FILE: string;
export function emptyWithdrawnList(): WithdrawnList;
export function validateWithdrawnList(list: unknown): WithdrawnList;
export function applyWithdrawal(
	list: WithdrawnList,
	change: { withdraw?: string; reason?: string; updateTo?: string; restore?: string; now: number },
): WithdrawnList;
export function renderWithdrawnList(list: WithdrawnList): string;
