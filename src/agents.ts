import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { isValidEffort } from "./settings.ts";
import type { Effort } from "./state.ts";

export type AgentDefinitionRole = "executor" | "reviewer";
export type AgentSource = "bundled" | "user" | "project";

export interface AgentDefinition {
	name: string;
	role: AgentDefinitionRole;
	description: string;
	prompt: string;
	tools?: string[];
	disallowedTools?: string[];
	model?: string;
	effort?: Effort;
	maxTurns?: number;
	source: AgentSource;
	filePath: string;
}

const CORE_TOOL_ALIASES: Record<string, string[]> = {
	read: ["read"],
	grep: ["grep"],
	glob: ["find"],
	find: ["find"],
	ls: ["ls"],
	bash: ["bash", "powershell"],
	powershell: ["powershell"],
	edit: ["edit"],
	multiedit: ["edit"],
	write: ["write"],
};

export function bundledAgentsDir(): string {
	return fileURLToPath(new URL("../agents", import.meta.url));
}

function expandToolNames(names: readonly string[]): Set<string> {
	const out = new Set<string>();
	for (const raw of names) {
		const lower = raw.trim().toLowerCase();
		if (!lower || lower === "notebookedit") continue;
		const mapped = CORE_TOOL_ALIASES[lower];
		if (mapped) {
			for (const name of mapped) out.add(name);
		} else {
			out.add(lower);
		}
	}
	return out;
}

export function filterToolsForDefinition(
	baseTools: readonly AgentTool[],
	definition: AgentDefinition | undefined,
): AgentTool[] {
	if (!definition) return [...baseTools];

	const allowRaw = definition.tools?.map((t) => t.trim()).filter(Boolean);
	const hasAllowlist = Boolean(allowRaw && allowRaw.length > 0 && !allowRaw.includes("*"));
	const allowSet = hasAllowlist && allowRaw ? expandToolNames(allowRaw) : undefined;

	const denyRaw = definition.disallowedTools?.map((t) => t.trim()).filter(Boolean) ?? [];
	const denyAll = denyRaw.includes("*");
	const denySet = expandToolNames(denyRaw);

	return baseTools.filter((tool) => {
		if (denyAll) return false;
		const lower = tool.name.toLowerCase();
		if (denySet.has(lower)) return false;
		if (allowSet && !allowSet.has(lower)) return false;
		return true;
	});
}

function parseScalar(raw: string): unknown {
	const text = raw.trim();
	if (text.startsWith('"')) {
		return JSON.parse(text);
	}
	if (text.startsWith("'")) {
		if (!text.endsWith("'")) throw new Error("Unclosed single-quoted string");
		return text.slice(1, -1).replace(/''/g, "'");
	}
	const unquoted = text.replace(/\s+#.*$/, "").trim();
	if (unquoted === "true" || unquoted === "false") return unquoted === "true";
	if (/^-?\d+$/.test(unquoted)) return Number(unquoted);
	if (unquoted.startsWith("[")) {
		if (!unquoted.endsWith("]")) throw new Error("Unclosed inline array");
		const inner = unquoted.slice(1, -1).trim();
		if (!inner) return [];
		return inner
			.split(/,(?=(?:[^'"]|'[^']*'|"[^"]*")*$)/)
			.map((part) => parseScalar(part));
	}
	return unquoted;
}

function parseStringList(value: unknown, fieldName: string): string[] | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") {
		return value
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
	}
	if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
		return value.map((s) => s.trim()).filter(Boolean);
	}
	throw new Error(`Invalid "${fieldName}" list`);
}

export function parseAgentMarkdown(
	text: string,
	meta: { source: AgentSource; filePath: string },
): AgentDefinition {
	const cleaned = text.replace(/^\uFEFF/, "");
	const match = cleaned.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
	if (!match) {
		throw new Error("Missing YAML frontmatter");
	}

	const fields: Record<string, unknown> = {};
	let activeListKey: string | undefined;

	for (const line of match[1].split(/\r?\n/)) {
		if (!line.trim() || line.trim().startsWith("#")) continue;
		const listItem = line.match(/^\s+-\s+(.*)$/);
		if (listItem && activeListKey) {
			(fields[activeListKey] as unknown[]).push(parseScalar(listItem[1]));
			continue;
		}
		const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
		if (!kv) {
			throw new Error(`Unsupported frontmatter line: "${line}"`);
		}
		const [, key, rawVal] = kv;
		if (!rawVal.trim()) {
			activeListKey = key;
			fields[key] = [];
		} else {
			activeListKey = undefined;
			fields[key] = parseScalar(rawVal);
		}
	}

	const name = typeof fields.name === "string" ? fields.name.trim() : "";
	if (!name || /^-|:|\s/.test(name)) {
		throw new Error(`Invalid or missing "name"`);
	}

	const description = typeof fields.description === "string" ? fields.description.replace(/\\n/g, "\n").trim() : "";
	if (!description) {
		throw new Error(`Missing required "description"`);
	}

	let role: AgentDefinitionRole = "executor";
	if (fields.role !== undefined) {
		const rawRole = typeof fields.role === "string" ? fields.role.trim().toLowerCase() : "";
		if (rawRole === "executor" || rawRole === "reviewer") {
			role = rawRole;
		} else {
			throw new Error(`Invalid "role": expected "executor" or "reviewer"`);
		}
	} else if (name.toLowerCase().includes("review") || name.toLowerCase().includes("audit")) {
		// Helpful heuristic for user-supplied .claude/agents/reviewer.md files without an explicit role field.
		role = "reviewer";
	}

	const tools = parseStringList(fields.tools, "tools");
	const disallowedTools = parseStringList(fields.disallowedTools, "disallowedTools");

	let model: string | undefined;
	if (fields.model !== undefined) {
		if (typeof fields.model !== "string") throw new Error(`Invalid "model"`);
		const m = fields.model.trim();
		if (m && m.toLowerCase() !== "inherit" && m.toLowerCase() !== "auto") {
			model = m;
		}
	}

	let effort: Effort | undefined;
	if (fields.effort !== undefined) {
		if (typeof fields.effort === "string") {
			const e = fields.effort.trim().toLowerCase();
			if (e && e !== "inherit" && e !== "auto") {
				if (!isValidEffort(e)) throw new Error(`Invalid "effort": "${fields.effort}"`);
				effort = e;
			}
		} else if (typeof fields.effort !== "number") {
			throw new Error(`Invalid "effort"`);
		}
	}

	let maxTurns: number | undefined;
	if (fields.maxTurns !== undefined) {
		if (typeof fields.maxTurns !== "number" || !Number.isInteger(fields.maxTurns) || fields.maxTurns <= 0) {
			throw new Error(`Invalid "maxTurns": must be a positive integer`);
		}
		maxTurns = fields.maxTurns;
	}

	return {
		name,
		role,
		description,
		prompt: match[2].trim(),
		tools,
		disallowedTools,
		model,
		effort,
		maxTurns,
		source: meta.source,
		filePath: meta.filePath,
	};
}

export interface AgentDirectoryLayer {
	dir: string;
	source: AgentSource;
}

export class AgentRegistry {
	private signature?: string;
	private definitions: AgentDefinition[] = [];
	private readonly bundledDir: string;
	private readonly homeDir: string;

	constructor(options?: { bundledDir?: string; homeDir?: string }) {
		this.bundledDir = options?.bundledDir ?? bundledAgentsDir();
		this.homeDir = options?.homeDir ?? homedir();
	}

	getLayers(cwd: string): AgentDirectoryLayer[] {
		return [
			{ dir: this.bundledDir, source: "bundled" },
			{ dir: join(this.homeDir, ".claude", "agents"), source: "user" },
			{ dir: join(this.homeDir, ".pi", "agent", "agents"), source: "user" },
			{ dir: join(cwd, ".claude", "agents"), source: "project" },
			{ dir: join(cwd, ".pi", "agents"), source: "project" },
		];
	}

	load(cwd: string, warn?: (message: string) => void, force = false): AgentDefinition[] {
		const entries: Array<{ filePath: string; source: AgentSource; statKey: string }> = [];
		const readErrors: string[] = [];

		for (const layer of this.getLayers(cwd)) {
			let names: string[];
			try {
				names = readdirSync(layer.dir)
					.filter((name) => name.toLowerCase().endsWith(".md"))
					.sort();
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code !== "ENOENT" && code !== "ENOTDIR") {
					readErrors.push(`${layer.dir}: ${String(err)}`);
				}
				continue;
			}

			for (const name of names) {
				const filePath = join(layer.dir, name);
				let statKey = "missing";
				try {
					const st = statSync(filePath);
					if (!st.isFile()) continue;
					statKey = `${st.mtimeMs}:${st.size}`;
				} catch {
					continue;
				}
				entries.push({ filePath, source: layer.source, statKey });
			}
		}

		const nextSignature = `${cwd}|${entries.map((e) => `${e.source}:${e.filePath}:${e.statKey}`).join(";")}`;
		if (!force && this.signature === nextSignature) {
			return this.definitions;
		}

		const byKey = new Map<string, AgentDefinition>();
		const parseErrors: string[] = [...readErrors];

		for (const entry of entries) {
			try {
				const content = readFileSync(entry.filePath, "utf8");
				const def = parseAgentMarkdown(content, {
					source: entry.source,
					filePath: entry.filePath,
				});
				byKey.set(def.name.toLowerCase(), def);
			} catch (err) {
				parseErrors.push(`${entry.filePath}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		this.signature = nextSignature;
		this.definitions = [...byKey.values()];

		if (parseErrors.length > 0 && warn) {
			warn(`pi-orchestrator skipped invalid agent file(s):\n${parseErrors.map((e) => `  - ${e}`).join("\n")}`);
		}

		return this.definitions;
	}

	find(name: string | undefined, role?: AgentDefinitionRole): AgentDefinition | undefined {
		if (!name) return undefined;
		const key = name.trim().toLowerCase();
		if (!key) return undefined;
		const match = this.definitions.find((d) => d.name.toLowerCase() === key);
		if (!match) return undefined;
		if (role && match.role !== role) return undefined;
		return match;
	}

	list(role?: AgentDefinitionRole): AgentDefinition[] {
		if (!role) return [...this.definitions];
		return this.definitions.filter((d) => d.role === role);
	}
}

export function formatAgentsForPlannerPrompt(definitions: readonly AgentDefinition[]): string {
	const executors = definitions.filter((d) => d.role === "executor");
	const reviewers = definitions.filter((d) => d.role === "reviewer");
	const lines: string[] = [];

	if (executors.length > 0) {
		lines.push("Available Executor / Specialist agents (pass name in `tasks[].specialist`):");
		for (const def of executors) {
			const meta: string[] = [def.source];
			if (def.model) meta.push(`model:${def.model}`);
			if (def.effort) meta.push(`effort:${def.effort}`);
			if (def.disallowedTools?.length) meta.push(`no:${def.disallowedTools.join(",")}`);
			lines.push(`- ${def.name}: ${def.description} (${meta.join(", ")})`);
		}
	}

	if (reviewers.length > 0) {
		lines.push("Available Adversarial Reviewer agents (optional `reviewer` param):");
		for (const def of reviewers) {
			const meta: string[] = [def.source];
			if (def.model) meta.push(`model:${def.model}`);
			if (def.effort) meta.push(`effort:${def.effort}`);
			lines.push(`- ${def.name}: ${def.description} (${meta.join(", ")})`);
		}
	}

	return lines.join("\n");
}
