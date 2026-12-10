import { resolve } from "node:path";

const MUTATING_TOOLS = new Set(["edit", "write"]);

export function extractMutationPath(toolName: string, args: Record<string, unknown>, cwd: string): string | undefined {
	if (!MUTATING_TOOLS.has(toolName)) return undefined;
	const raw = typeof args.path === "string" ? args.path.trim() : "";
	if (!raw) return undefined;
	const normalized = resolve(cwd, raw.replace(/^@/, ""));
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Prevents parallel Executor subagents from modifying the same file simultaneously.
 */
export class FileLocks {
	private readonly owners = new Map<string, string>();

	claim(ownerId: string, filePath: string): string | undefined {
		const existing = this.owners.get(filePath);
		if (existing && existing !== ownerId) {
			return `File lock conflict: "${filePath}" is currently being modified by another executor (${existing}). Wait or coordinate through the Planner.`;
		}
		this.owners.set(filePath, ownerId);
		return undefined;
	}

	releaseOwner(ownerId: string): void {
		for (const [filePath, owner] of this.owners.entries()) {
			if (owner === ownerId) this.owners.delete(filePath);
		}
	}

	clear(): void {
		this.owners.clear();
	}
}
