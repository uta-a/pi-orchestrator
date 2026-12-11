import { randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Message, Model, SimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { filterToolsForDefinition, type AgentDefinition } from "./agents.ts";
import { evaluateGate } from "./gate.ts";
import { extractMutationPath, type FileLocks } from "./locks.ts";
import type { OrchestratorConfig } from "./settings.ts";
import { addUsage, emptyUsage, toolSummary, type AgentRole, type Effort, type ToolAuditEntry } from "./state.ts";

const ORCHESTRATOR_TOOL_NAMES = new Set([
	"orchestrator_review_plan",
	"orchestrator_dispatch",
	"orchestrator_review_result",
]);

const SUBAGENT_DELEGATION_TOOLS = new Set(["Agent", "SendMessage", "TaskStop"]);

const REVIEWER_BASE_TOOLS = new Set(["read", "grep", "find", "ls", "bash", "powershell"]);

export interface SubagentRunOptions {
	role: Exclude<AgentRole, "main">;
	runId: string;
	label: string;
	model: Model<Api>;
	effort: Effort;
	systemPrompt: string;
	userPrompt: string;
	maxTurns: number;
	maxToolCalls: number;
	config: OrchestratorConfig;
	agentDefinition?: AgentDefinition;
	locks?: FileLocks;
	signal?: AbortSignal;
	onProgress?: (statusText: string) => void;
}

export interface SubagentRunOutput {
	status: "completed" | "failed" | "aborted" | "escalated";
	output: string;
	error?: string;
	escalationReason?: string;
	turns: number;
	toolCalls: number;
	durationMs: number;
	usage: Usage;
	mutatedFiles: string[];
	auditTrail: ToolAuditEntry[];
}

function capText(text: string, maxBytes = 64 * 1024): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let sliced = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
	if (sliced.endsWith("\uFFFD")) sliced = sliced.slice(0, -1);
	return `${sliced}\n[Output truncated]`;
}

function stableArgsKey(name: string, args: Record<string, unknown>): string {
	const entries = Object.keys(args)
		.sort()
		.map((key) => [key, args[key]]);
	return `${name}:${JSON.stringify(entries)}`;
}

export function selectRoleTools(
	allTools: readonly AgentTool[],
	role: Exclude<AgentRole, "main">,
	config: OrchestratorConfig,
	agentDefinition?: AgentDefinition,
): AgentTool[] {
	const base = allTools.filter((tool) => {
		if (ORCHESTRATOR_TOOL_NAMES.has(tool.name)) return false;
		if (/ask_user|questionnaire/i.test(tool.name)) return false;

		if (role === "reviewer") {
			if (tool.name === "edit" || tool.name === "write") return false;
			if (SUBAGENT_DELEGATION_TOOLS.has(tool.name)) return false;
			if (REVIEWER_BASE_TOOLS.has(tool.name)) return true;
			// Allow explicitly read-only extension/MCP tools if annotated.
			const annotations = (tool as AgentTool & { annotations?: { readOnlyHint?: boolean } }).annotations;
			return annotations?.readOnlyHint === true;
		}

		// role === "executor"
		if (!config.allowSubagentDelegation && SUBAGENT_DELEGATION_TOOLS.has(tool.name)) {
			return false;
		}
		return true;
	});
	return filterToolsForDefinition(base, agentDefinition);
}

export async function runSubagent(ctx: ExtensionToolContext, options: SubagentRunOptions): Promise<SubagentRunOutput> {
	const startedAt = Date.now();
	const usage = emptyUsage();
	const auditTrail: ToolAuditEntry[] = [];
	const mutatedSet = new Set<string>();
	const sessionId = `pi-orchestrator-${options.role}-${randomUUID()}`;

	const tools = selectRoleTools(ctx.tools, options.role, options.config, options.agentDefinition);
	const allowedToolNames = new Set(tools.map((t) => t.name));

	const messages: Message[] = [
		{
			role: "system",
			content: options.systemPrompt,
			toolsAdded: tools,
			timestamp: Date.now(),
		} as Message,
		{
			role: "user",
			content: [{ type: "text", text: options.userPrompt }],
			timestamp: Date.now(),
		},
	];

	let turns = 0;
	let toolCalls = 0;
	let output = "";
	let retriedWithParentPrompt = false;
	let lastErrorKey: string | undefined;
	let consecutiveSameError = 0;
	let escalationReason: string | undefined;

	const requestFinalSummary = async (reason: string): Promise<string> => {
		if (options.signal?.aborted) return output;
		messages.push({
			role: "user",
			content: [{ type: "text", text: `${reason} No more tool calls are allowed. Provide a concise status report now.` }],
			timestamp: Date.now(),
		});
		const stream = ctx.modelRegistry.streamSimple(
			options.model,
			{ messages },
			{
				signal: options.signal,
				sessionId,
				toolChoice: "none",
				maxTokens: Math.min(2048, options.model.maxTokens || 2048),
			},
		);
		for await (const _event of stream) {
			options.signal?.throwIfAborted();
		}
		const finalMsg = await stream.result();
		addUsage(usage, finalMsg.usage);
		if (finalMsg.stopReason !== "error" && finalMsg.stopReason !== "aborted") {
			const text = finalMsg.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n")
				.trim();
			if (text) return text;
		}
		return output;
	};

	try {
		for (let turn = 0; turn < options.maxTurns; turn++) {
			options.signal?.throwIfAborted();
			turns = turn + 1;
			options.onProgress?.(`${options.label}: turn ${turns} (${options.model.id})...`);

			const streamOptions: SimpleStreamOptions = {
				signal: options.signal,
				sessionId,
				reasoning: options.effort === "off" ? undefined : options.effort,
			};

			const stream = ctx.modelRegistry.streamSimple(options.model, { messages }, streamOptions);
			for await (const _event of stream) {
				options.signal?.throwIfAborted();
			}

			const assistantMsg = await stream.result();
			addUsage(usage, assistantMsg.usage);
			options.signal?.throwIfAborted();

			const text = assistantMsg.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			const calls = assistantMsg.content.filter((part) => part.type === "toolCall");

			if (assistantMsg.stopReason === "error") {
				// Compatibility shim for providers/bridges rejecting minimal child system prompts on turn 0.
				if (
					turn === 0 &&
					!retriedWithParentPrompt &&
					assistantMsg.usage.output === 0 &&
					!text &&
					calls.length === 0
				) {
					retriedWithParentPrompt = true;
					const head = messages[0];
					if (head.role === "system") {
						head.content = `${ctx.getSystemPrompt()}\n\n${options.systemPrompt}`;
					}
					turn--;
					continue;
				}
				if (text) output = text;
				return {
					status: "failed",
					output: capText(output),
					error: assistantMsg.errorMessage || "Model request failed",
					turns,
					toolCalls,
					durationMs: Date.now() - startedAt,
					usage,
					mutatedFiles: [...mutatedSet],
					auditTrail,
				};
			}

			if (assistantMsg.stopReason === "aborted") {
				return {
					status: "aborted",
					output: capText(output),
					error: "Aborted",
					turns,
					toolCalls,
					durationMs: Date.now() - startedAt,
					usage,
					mutatedFiles: [...mutatedSet],
					auditTrail,
				};
			}

			messages.push(assistantMsg);
			if (text.trim()) output = text;

			if (calls.length === 0) {
				return {
					status: "completed",
					output: capText(output),
					turns,
					toolCalls,
					durationMs: Date.now() - startedAt,
					usage,
					mutatedFiles: [...mutatedSet],
					auditTrail,
				};
			}

			for (const call of calls) {
				options.signal?.throwIfAborted();
				const args = (call.arguments ?? {}) as Record<string, unknown>;
				const summary = toolSummary(call.name, args);

				if (toolCalls >= options.maxToolCalls) {
					escalationReason = `Tool call limit (${options.maxToolCalls}) reached; escalating to Planner for review.`;
					messages.push({
						role: "toolResult",
						toolCallId: call.id,
						toolName: call.name,
						content: [{ type: "text", text: escalationReason }],
						isError: true,
						timestamp: Date.now(),
					});
					continue;
				}

				toolCalls++;
				options.onProgress?.(`${options.label}: ${summary}`);

				const mutatedPath = extractMutationPath(call.name, args, ctx.cwd);

				// 1. Check role allowlist
				if (!allowedToolNames.has(call.name)) {
					const reason = `Tool "${call.name}" is not available to ${options.role} subagent.`;
					auditTrail.push({
						timestamp: Date.now(),
						toolName: call.name,
						summary,
						isError: true,
						blockedByGate: true,
						gateReason: reason,
					});
					messages.push({
						role: "toolResult",
						toolCallId: call.id,
						toolName: call.name,
						content: [{ type: "text", text: reason }],
						isError: true,
						timestamp: Date.now(),
					});
					continue;
				}

				// 2. Check Adversarial Gate
				const gate = evaluateGate({
					active: true,
					role: options.role,
					toolName: call.name,
					input: args,
					cwd: ctx.cwd,
					config: options.config,
				});
				if (gate.block) {
					const reason = gate.reason ?? "Blocked by Adversarial Gate.";
					auditTrail.push({
						timestamp: Date.now(),
						toolName: call.name,
						summary,
						isError: true,
						blockedByGate: true,
						gateReason: reason,
					});
					messages.push({
						role: "toolResult",
						toolCallId: call.id,
						toolName: call.name,
						content: [{ type: "text", text: reason }],
						isError: true,
						timestamp: Date.now(),
					});
					continue;
				}

				// 3. Check parallel file locks for mutating executor calls
				if (options.role === "executor" && mutatedPath && options.locks) {
					const conflict = options.locks.claim(options.runId, mutatedPath);
					if (conflict) {
						auditTrail.push({
							timestamp: Date.now(),
							toolName: call.name,
							summary,
							isError: true,
							blockedByGate: true,
							gateReason: conflict,
							mutatedPath,
						});
						messages.push({
							role: "toolResult",
							toolCallId: call.id,
							toolName: call.name,
							content: [{ type: "text", text: conflict }],
							isError: true,
							timestamp: Date.now(),
						});
						continue;
					}
				}

				// 4. Execute through Pi's native tool runner (preserves validation, hooks, nested call IDs)
				const outcome = await ctx.executeTool(call.name, args, { signal: options.signal });
				const resultContent = outcome.result.content.map((part) =>
					part.type === "text" ? { ...part, text: capText(part.text, 32 * 1024) } : part,
				);

				if (!outcome.isError && mutatedPath) {
					mutatedSet.add(mutatedPath);
				}

				auditTrail.push({
					timestamp: Date.now(),
					toolName: call.name,
					summary,
					isError: outcome.isError,
					mutatedPath: !outcome.isError ? mutatedPath : undefined,
				});

				messages.push({
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: resultContent,
					isError: outcome.isError,
					timestamp: Date.now(),
				});

				// 5. Track consecutive identical failures (2nd identical failure -> escalate for Executor)
				if (options.role === "executor") {
					if (outcome.isError) {
						const errKey = stableArgsKey(call.name, args);
						if (errKey === lastErrorKey) {
							consecutiveSameError++;
						} else {
							lastErrorKey = errKey;
							consecutiveSameError = 1;
						}
						if (consecutiveSameError >= 2) {
							escalationReason = `Repeated failure (2x) on ${summary}; escalating to Planner for re-plan.`;
						}
					} else {
						lastErrorKey = undefined;
						consecutiveSameError = 0;
					}
				}
			}

			if (escalationReason) {
				output = await requestFinalSummary(escalationReason);
				return {
					status: "escalated",
					output: capText(output),
					escalationReason,
					turns,
					toolCalls,
					durationMs: Date.now() - startedAt,
					usage,
					mutatedFiles: [...mutatedSet],
					auditTrail,
				};
			}
		}

		// Reached maxTurns
		escalationReason = `Reached turn limit (${options.maxTurns}); returning partial progress for Planner review.`;
		output = await requestFinalSummary(escalationReason);
		return {
			status: options.role === "executor" ? "escalated" : "completed",
			output: capText(output),
			escalationReason: options.role === "executor" ? escalationReason : undefined,
			turns,
			toolCalls,
			durationMs: Date.now() - startedAt,
			usage,
			mutatedFiles: [...mutatedSet],
			auditTrail,
		};
	} catch (err) {
		const aborted = options.signal?.aborted || (err instanceof Error && err.name === "AbortError");
		return {
			status: aborted ? "aborted" : "failed",
			output: capText(output),
			error: aborted ? "Aborted" : err instanceof Error ? err.message : String(err),
			turns,
			toolCalls,
			durationMs: Date.now() - startedAt,
			usage,
			mutatedFiles: [...mutatedSet],
			auditTrail,
		};
	} finally {
		if (options.role === "executor" && options.locks) {
			options.locks.releaseOwner(options.runId);
		}
	}
}
