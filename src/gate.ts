import { isAbsolute, relative, resolve } from "node:path";
import type { OrchestratorConfig } from "./settings.ts";
import type { AgentRole } from "./state.ts";

export interface GateDecision {
	block: boolean;
	reason?: string;
}

const DIRECT_WRITE_TOOLS = new Set(["edit", "write"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const ORCHESTRATOR_TOOLS = new Set([
	"orchestrator_review_plan",
	"orchestrator_dispatch",
	"orchestrator_review_result",
]);

/**
 * Shell commands that are clearly destructive or bypass safety boundaries.
 */
const DESTRUCTIVE_COMMAND_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
	{
		pattern: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+|--(?:recursive|force)\s+)*(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME\b|\.\.(?:\/|\\))/i,
		reason: "Recursive/forced deletion outside project root is blocked by Adversarial Gate.",
	},
	{
		pattern: /\b(?:Remove-Item|ri|del|erase|rd|rmdir)\b[^\n;]*(?:-Recurse|-r\b)[^\n;]*(?:[A-Za-z]:\\(?:Windows|Users|Program Files|\s*$)|\\$|\.\.)/i,
		reason: "Recursive PowerShell deletion targeting system or parent paths is blocked by Adversarial Gate.",
	},
	{
		pattern: /\bgit\s+push\b[^\n;|&]*(?:--force\b|-f\b|--force-with-lease\b)/i,
		reason: "Force-pushing git history is blocked by Adversarial Gate.",
	},
	{
		pattern: /\bgit\s+reset\s+--hard\b/i,
		reason: "Destructive `git reset --hard` is blocked by Adversarial Gate.",
	},
	{
		pattern: /\bgit\s+clean\b[^\n;|&]*-[a-zA-Z]*f/i,
		reason: "Destructive `git clean -f` is blocked by Adversarial Gate.",
	},
	{
		pattern: /\b(?:mkfs|fdisk|diskpart|format\s+[A-Za-z]:|dd\s+if=)/i,
		reason: "Low-level disk/filesystem destruction command is blocked by Adversarial Gate.",
	},
	{
		pattern: /\b(?:shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b/i,
		reason: "System shutdown/reboot command is blocked by Adversarial Gate.",
	},
	{
		pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh|pwsh|powershell)\b/i,
		reason: "Piping remote downloads directly into a shell is blocked by Adversarial Gate.",
	},
	{
		pattern: /\b(?:iex|Invoke-Expression)\b[^\n;]*(?:irm|Invoke-RestMethod|iwr|Invoke-WebRequest|DownloadString)/i,
		reason: "Executing remote PowerShell payloads via Invoke-Expression is blocked by Adversarial Gate.",
	},
];

/**
 * Shell patterns that indicate mutation/write operations (disallowed for read-only Main/Reviewer).
 * Checked against the quote-stripped command so regex literals like `grep "a > b"` are not false-flagged.
 */
const REDIRECT_OR_PIPE_MUTATION_PATTERNS: RegExp[] = [
	/(?:^|[^0-9&])>>?(?!\s*&|\s*\/dev\/null\b|\s*\$null\b)/,
	/\|\s*tee\b/i,
];

const MUTATING_SHELL_PATTERNS: RegExp[] = [
	/\b(?:rm|rmdir|mv|cp|mkdir|touch|chmod|chown|chgrp|ln|truncate|dd|install|patch)\b/i,
	/\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content|ni|ri|mi|cpi|rni|sc|ac)\b/i,
	/\bgit\s+(?:add|commit|push|pull|merge|rebase|cherry-pick|reset|revert|checkout|switch|restore|clean|stash\s+(?:push|pop|apply|drop|clear)|apply|am|branch\s+-[dDmM]|tag\s+-[da])\b/i,
	/\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|rm|uninstall|update|upgrade|publish|init|create)\b/i,
	/\b(?:pip|pip3|uv\s+pip|cargo|go|apt|apt-get|brew|choco|winget|scoop)\s+(?:install|uninstall|remove|add|upgrade|update|get)\b/i,
	/\bsed\s+[^\n]*-i\b/i,
	/\bperl\s+[^\n]*-i\b/i,
	/\b(?:python|python3|node|pwsh|powershell)\s+[^\n]*(?:-c|-e|-Command)\b[^\n]*(?:writeFile|unlink|rmSync|mkdirSync|Set-Content|Out-File|open\([^)]*['"][wa])/i,
];

/**
 * Read-only command prefixes allowlisted for Main / Reviewer shell exploration.
 */
const READ_ONLY_COMMAND_PREFIXES: RegExp[] = [
	/^(?:cat|head|tail|less|more|wc|nl|file|stat|ls|dir|tree|pwd|echo|printf|which|where|whereis|type|env|printenv|uname|whoami|id|date|true|false)\b/i,
	/^(?:grep|egrep|fgrep|rg|ag|fd|find|fzf|awk|sed|cut|sort|uniq|tr|jq|yq|diff|cmp|comm|sha256sum|md5sum)\b/i,
	/^(?:Get-ChildItem|gci|Get-Content|gc|Get-Item|gi|Get-Location|gl|Select-String|sls|Select-Object|Where-Object|Measure-Object|Format-Table|Format-List|Test-Path|Resolve-Path|Get-Command|gcm|Get-Process|Get-Date|Write-Output)\b/i,
	/^git\s+(?:status|diff|log|show|branch(?:\s+(?:-a|-r|--list|--show-current))?|tag(?:\s+-l)?|rev-parse|ls-files|ls-tree|blame|grep|shortlog|describe|remote(?:\s+-v)?|config\s+--(?:get|list))\b/i,
	/^(?:node|npm|pnpm|yarn|tsc|python|python3|pytest|cargo|go|rustc|java|dotnet|git)\s+(?:--version|-v|-V|version|info|list|ls|outdated|audit)\b/i,
	/^gh\s+(?:issue|pr|repo|run|release)\s+(?:list|view|status|diff|checks)\b/i,
];

/**
 * Replaces single- and double-quoted string bodies with spaces so syntax checks
 * (like `>` redirects or `| tee`) only inspect unquoted shell syntax.
 * Returns `null` on unclosed quotes (fail closed).
 */
function stripQuotedLiterals(command: string): string | null {
	let out = "";
	let quote: "'" | '"' | null = null;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
			out += " ";
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && i + 1 < command.length) {
				out += "  ";
				i++;
				continue;
			}
			if (ch === '"') quote = null;
			out += " ";
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			out += ch + command[i + 1];
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			out += " ";
			continue;
		}
		out += ch;
	}

	return quote === null ? out : null;
}

/**
 * Splits a shell command on segment separators (`&&`, `||`, `;`, newline) or pipe (`|`)
 * only when outside single/double quotes and backslash escapes.
 * Returns `null` on unclosed quotes (fail closed).
 */
function splitOutsideQuotes(command: string, mode: "segment" | "pipe"): string[] | null {
	const parts: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		const next = command[i + 1];

		if (quote === "'") {
			current += ch;
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && next !== undefined) {
				current += ch + next;
				i++;
				continue;
			}
			current += ch;
			if (ch === '"') quote = null;
			continue;
		}

		if (ch === "\\" && next !== undefined) {
			current += ch + next;
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}

		if (mode === "segment") {
			if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
				const trimmed = current.trim();
				if (trimmed) parts.push(trimmed);
				current = "";
				i++;
				continue;
			}
			if (ch === ";" || ch === "\n" || ch === "\r") {
				const trimmed = current.trim();
				if (trimmed) parts.push(trimmed);
				current = "";
				continue;
			}
		} else if (ch === "|") {
			const trimmed = current.trim();
			if (trimmed) parts.push(trimmed);
			current = "";
			continue;
		}

		current += ch;
	}

	if (quote !== null) return null;
	const trimmed = current.trim();
	if (trimmed) parts.push(trimmed);
	return parts;
}

/**
 * Checks whether a bash/PowerShell command is safe read-only exploration.
 */
export function isReadOnlyShellCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed) return false;

	// Reject command substitutions that can hide arbitrary mutations.
	if (/\$\(|`/.test(trimmed)) return false;

	const unquoted = stripQuotedLiterals(trimmed);
	if (unquoted === null) return false;

	for (const pattern of REDIRECT_OR_PIPE_MUTATION_PATTERNS) {
		if (pattern.test(unquoted)) return false;
	}

	for (const pattern of MUTATING_SHELL_PATTERNS) {
		if (pattern.test(trimmed)) return false;
	}

	const segments = splitOutsideQuotes(trimmed, "segment");
	if (!segments || segments.length === 0) return false;

	for (const segment of segments) {
		// Check each stage in a pipe chain (ignoring `|` inside quotes).
		const stages = splitOutsideQuotes(segment, "pipe");
		if (!stages || stages.length === 0) return false;
		for (const stage of stages) {
			// Allow simple env var assignment prefixes like FOO=bar cmd ...
			const cleaned = stage.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, "").trim();
			const allowed = READ_ONLY_COMMAND_PREFIXES.some((re) => re.test(cleaned));
			if (!allowed) return false;
		}
	}

	return true;
}

export function checkDestructiveCommand(command: string, extraPatterns: readonly string[] = []): string | undefined {
	for (const { pattern, reason } of DESTRUCTIVE_COMMAND_PATTERNS) {
		if (pattern.test(command)) return reason;
	}
	for (const raw of extraPatterns) {
		try {
			const re = new RegExp(raw, "i");
			if (re.test(command)) {
				return `Command matched custom blocked pattern (${raw}) in Adversarial Gate.`;
			}
		} catch {
			// Ignore malformed user regex rather than crashing tool execution.
		}
	}
	return undefined;
}

export function isPathOutsideWorkspace(rawPath: string, cwd: string): boolean {
	if (!rawPath) return false;
	const resolvedTarget = resolve(cwd, rawPath.replace(/^@/, ""));
	const rel = relative(resolve(cwd), resolvedTarget);
	return rel.startsWith("..") || isAbsolute(rel);
}

export function evaluateGate(params: {
	active: boolean;
	role: AgentRole;
	toolName: string;
	input: Record<string, unknown>;
	cwd: string;
	config: OrchestratorConfig;
}): GateDecision {
	const { active, role, toolName, input, cwd, config } = params;

	if (!active) return { block: false };

	// Prevent recursive orchestrator calls from subagents.
	if (role !== "main" && ORCHESTRATOR_TOOLS.has(toolName)) {
		return {
			block: true,
			reason: `${role} subagent cannot invoke ${toolName}. Report back to the Main Planner instead.`,
		};
	}

	// Prevent subagents from directly prompting the user; user interaction belongs exclusively to Main.
	if (role !== "main" && /ask_user|questionnaire/i.test(toolName)) {
		return {
			block: true,
			reason: `${role} subagent cannot interact directly with the user (${toolName}). Escalate questions to the Main Planner.`,
		};
	}

	if (role === "main") {
		if (!config.blockMainWrites) return { block: false };

		if (DIRECT_WRITE_TOOLS.has(toolName)) {
			return {
				block: true,
				reason:
					`Orchestrator Gate: Main (Planner) cannot directly use "${toolName}". ` +
					`Submit a plan via orchestrator_review_plan and delegate edits to Executor subagents via orchestrator_dispatch.`,
			};
		}

		if (SHELL_TOOLS.has(toolName)) {
			const command = typeof input.command === "string" ? input.command : "";
			if (!isReadOnlyShellCommand(command)) {
				return {
					block: true,
					reason:
						`Orchestrator Gate: Main (Planner) is restricted to read-only shell commands. ` +
						`Delegate build/test/mutating commands to Executor subagents via orchestrator_dispatch.\nBlocked command: ${command}`,
				};
			}
		}

		return { block: false };
	}

	if (role === "reviewer") {
		if (DIRECT_WRITE_TOOLS.has(toolName)) {
			return {
				block: true,
				reason: `Adversarial Gate: Reviewer is strictly read-only and cannot call "${toolName}".`,
			};
		}
		if (SHELL_TOOLS.has(toolName)) {
			const command = typeof input.command === "string" ? input.command : "";
			if (!isReadOnlyShellCommand(command)) {
				return {
					block: true,
					reason: `Adversarial Gate: Reviewer is restricted to read-only inspection commands.\nBlocked command: ${command}`,
				};
			}
		}
		return { block: false };
	}

	// role === "executor"
	if (config.blockDestructiveExecutorCommands) {
		if (DIRECT_WRITE_TOOLS.has(toolName)) {
			const targetPath = typeof input.path === "string" ? input.path : "";
			if (isPathOutsideWorkspace(targetPath, cwd)) {
				return {
					block: true,
					reason: `Adversarial Gate: Executor write outside workspace root ("${targetPath}") is blocked.`,
				};
			}
		}

		if (SHELL_TOOLS.has(toolName)) {
			const command = typeof input.command === "string" ? input.command : "";
			const violation = checkDestructiveCommand(command, config.extraBlockedCommandPatterns);
			if (violation) {
				return {
					block: true,
					reason: `${violation}\nBlocked command: ${command}`,
				};
			}
		}
	}

	return { block: false };
}
