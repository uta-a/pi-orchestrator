import { randomBytes } from "node:crypto";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, type AutocompleteProvider, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { AgentRegistry } from "./agents.ts";
import { evaluateGate } from "./gate.ts";
import { FileLocks } from "./locks.ts";
import {
	buildExecutorSystemPrompt,
	buildExecutorUserPrompt,
	buildMainPlannerSection,
	wrapUntrustedExecutorReport,
} from "./prompts.ts";
import {
	renderArtifactReviewResult,
	renderDispatchResult,
	renderPlanReviewResult,
} from "./render.ts";
import {
	formatReviewForModel,
	runArtifactAdversarialReview,
	runPlanAdversarialReview,
} from "./reviewer.ts";
import { buildRoutingSnapshot, getModelRoleBadges, RoutingSelectorComponent, type RoutingRole } from "./routing-ui.ts";
import { runSubagent } from "./runner.ts";
import {
	isValidEffort,
	loadEffectiveConfig,
	physicalModelsOnly,
	resolveEffort,
	resolveTargetModel,
	saveConfigFile,
	VALID_EFFORTS,
	type OrchestratorConfig,
} from "./settings.ts";
import type {
	ArtifactReviewDetails,
	DispatchAttempt,
	DispatchDetails,
	Effort,
	ExecutorRunResult,
	ExecutorTaskSpec,
	PlanRecord,
	PlanReviewDetails,
	ReviewResult,
} from "./state.ts";
import {
	isOrchestratorVirtualModel,
	ORCHESTRATOR_PROVIDER,
	OrchestratorVirtualModelManager,
} from "./virtual-model.ts";

const PLAN_ENTRY_TYPE = "pi-orchestrator-plan";
const STATE_ENTRY_TYPE = "pi-orchestrator-state";

type ModeOverride = "on" | "off" | undefined;

interface PersistedSessionState {
	modeOverride?: ModeOverride;
	override?: Record<string, unknown>;
}

const reviewPlanSchema = Type.Object(
	{
		goal: Type.String({ description: "Concise objective of the planned work." }),
		plan: Type.String({ description: "Step-by-step implementation plan, design decisions, and APIs." }),
		target_files: Type.Optional(
			Type.Array(Type.String(), { description: "Files expected to be created or modified." }),
		),
		verification: Type.Optional(
			Type.String({ description: "Concrete verification steps/commands (tests, typecheck, build) to prove success." }),
		),
		replan_if: Type.Optional(
			Type.String({ description: "Conditions under which Executor must stop and trigger a re-plan." }),
		),
		risks: Type.Optional(
			Type.String({ description: "Known risks, edge cases, or security considerations." }),
		),
		reviewer: Type.Optional(
			Type.String({ description: "Optional reviewer agent definition name (defaults to 'reviewer', e.g., 'security-auditor')." }),
		),
	},
	{ additionalProperties: false },
);

const executorTaskSchema = Type.Object(
	{
		name: Type.String({ description: "Short unique task name (e.g., 'backend-api', 'unit-tests')." }),
		instruction: Type.String({ description: "Self-contained implementation and verification instructions." }),
		specialist: Type.Optional(
			Type.String({ description: "Optional specialist role label (e.g., 'security', 'frontend', 'tests')." }),
		),
		target_files: Type.Optional(Type.Array(Type.String(), { description: "Files this task is expected to modify." })),
		model: Type.Optional(Type.String({ description: "Optional model override ('provider/id', exact id, or alias)." })),
		effort: Type.Optional(
			Type.Union(
				VALID_EFFORTS.map((v) => Type.Literal(v)),
				{ description: "Optional thinking effort override for this task." },
			),
		),
		max_turns: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Optional turn cap override." })),
	},
	{ additionalProperties: false },
);

const dispatchSchema = Type.Object(
	{
		plan_id: Type.Optional(
			Type.String({
				description: "Approved plan ID returned by orchestrator_review_plan (required when requirePlanReview is true).",
			}),
		),
		tasks: Type.Array(executorTaskSchema, {
			minItems: 1,
			description:
				"One or more tasks to execute via Executor subagents (multiple tasks run in parallel with file-lock protection).",
		}),
		skip_review: Type.Optional(
			Type.Boolean({
				description: "Skip post-execution Adversarial Review (only allowed when requireArtifactReview is false).",
			}),
		),
		reviewer: Type.Optional(
			Type.String({ description: "Optional reviewer agent definition name (defaults to 'reviewer', e.g., 'security-auditor')." }),
		),
	},
	{ additionalProperties: false },
);

const reviewResultSchema = Type.Object(
	{
		plan_id: Type.Optional(Type.String({ description: "Optional plan ID to audit against." })),
		focus: Type.Optional(Type.String({ description: "Specific security, correctness, or edge-case focus for the audit." })),
		reviewer: Type.Optional(
			Type.String({ description: "Optional reviewer agent definition name (defaults to 'reviewer', e.g., 'security-auditor')." }),
		),
	},
	{ additionalProperties: false },
);

function generatePlanId(): string {
	return `plan_${randomBytes(4).toString("hex")}`;
}

async function runWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;

	async function consume(): Promise<void> {
		while (true) {
			const idx = nextIndex++;
			if (idx >= items.length) return;
			results[idx] = await worker(items[idx], idx);
		}
	}

	const count = Math.max(1, Math.min(limit, items.length));
	await Promise.all(Array.from({ length: count }, () => consume()));
	return results;
}

export default function piOrchestratorExtension(pi: ExtensionAPI): void {
	const plans = new Map<string, PlanRecord>();
	let latestPlanId: string | undefined;
	let lastExecutors: ExecutorRunResult[] = [];
	const locks = new FileLocks();
	const activeSubagentPhaseByCallId = new Map<string, "executor" | "reviewer">();
	const virtualModels = new OrchestratorVirtualModelManager();
	const agentRegistry = new AgentRegistry();

	const loadAgents = (ctx: ExtensionContext, force = false) =>
		agentRegistry.load(ctx.cwd, (msg) => ctx.ui.notify(msg, "warning"), force);

	let runtimeOverride: Record<string, unknown> = {};
	let modeOverride: ModeOverride = undefined;
	let lastAvailablePhysicalIds: string[] = [];
	let autocompleteAttached = false;

	const getConfig = (): OrchestratorConfig => loadEffectiveConfig(pi, runtimeOverride);

	const isActive = (ctx: ExtensionContext, cfg = getConfig()): boolean => {
		if (modeOverride === "on") return true;
		if (modeOverride === "off") return false;
		return cfg.alwaysActive || isOrchestratorVirtualModel(ctx.model);
	};

	const refreshAvailableCache = (ctx: ExtensionContext): void => {
		const phys = physicalModelsOnly(ctx.modelRegistry.getAvailable?.() ?? []);
		lastAvailablePhysicalIds = phys.map((m) => `${m.provider}/${m.id}`);
	};

	const persistSessionState = (): void => {
		pi.appendEntry?.(STATE_ENTRY_TYPE, {
			modeOverride,
			override: runtimeOverride,
		} satisfies PersistedSessionState);
	};

	const clearStatusBar = (ctx: ExtensionContext): void => {
		ctx.ui.setStatus("pi-orchestrator", undefined);
	};

	const recordUsage = (kind: string, modelStr: string, usage: ReviewResult["usage"], note: string): void => {
		if (!pi.appendUsage) return;
		const slash = modelStr.indexOf("/");
		const provider = slash > 0 ? modelStr.slice(0, slash) : "unknown";
		const model = slash > 0 ? modelStr.slice(slash + 1) : modelStr;
		pi.appendUsage({ kind, provider, model, usage, note });
	};

	const restoreFromSession = (ctx: ExtensionContext): void => {
		plans.clear();
		latestPlanId = undefined;
		modeOverride = undefined;
		const entries = ctx.sessionManager?.getBranch?.() ?? [];
		for (const entry of entries) {
			if (entry.type !== "custom") continue;
			if (entry.customType === PLAN_ENTRY_TYPE && entry.data && typeof entry.data === "object") {
				const record = entry.data as PlanRecord;
				if (typeof record.id === "string") {
					plans.set(record.id, record);
					latestPlanId = record.id;
				}
			} else if (entry.customType === STATE_ENTRY_TYPE && entry.data && typeof entry.data === "object") {
				const saved = entry.data as PersistedSessionState & Record<string, unknown>;
				if (saved.modeOverride === "on" || saved.modeOverride === "off") {
					modeOverride = saved.modeOverride;
				}
				if (saved.override && typeof saved.override === "object") {
					runtimeOverride = { ...runtimeOverride, ...saved.override };
				}
			}
		}

		virtualModels.rememberPhysicalModel(ctx.model);
		refreshAvailableCache(ctx);
		virtualModels.syncRegistrations(pi, getConfig(), ctx);
		clearStatusBar(ctx);
	};

	const resolveParentRole = (
		parentToolCallId: string | undefined,
	): "main" | "executor" | "reviewer" | "external-child" => {
		if (!parentToolCallId) return "main";
		for (const [rootId, phase] of activeSubagentPhaseByCallId.entries()) {
			if (parentToolCallId === rootId || parentToolCallId.startsWith(`${rootId}/`)) {
				return phase;
			}
		}
		return "external-child";
	};

	const getOrchestratorArgCompletions = (prefix: string): AutocompleteItem[] | null => {
		const hasTrailingSpace = /\s$/.test(prefix);
		const parts = prefix.trim().split(/\s+/).filter(Boolean);
		const subcommands = [
			{ value: "routing", label: "routing", description: "Open interactive /routing model & effort TUI" },
			{ value: "agents", label: "agents", description: "List loaded bundled/user/project agent definitions" },
			{ value: "executor", label: "executor <model|inherit> [effort]", description: "Configure Executor subagent model & effort" },
			{ value: "subagent", label: "subagent <model|inherit> [effort]", description: "Alias for executor" },
			{ value: "reviewer", label: "reviewer <model|inherit> [effort]", description: "Configure Adversarial Reviewer model & effort" },
			{ value: "planner", label: "planner <model|auto>", description: "Pin Main model shown in /model Orchestrator(...)" },
			{ value: "status", label: "status", description: "Show current Orchestrator status & models" },
			{ value: "config", label: "config", description: "Open interactive configuration menu" },
			{ value: "on", label: "on", description: "Force Orchestrator mode ON" },
			{ value: "off", label: "off", description: "Force Orchestrator mode OFF" },
			{ value: "auto", label: "auto", description: "Activate automatically when /model is Orchestrator(...)" },
		];

		if (parts.length === 0 || (parts.length === 1 && !hasTrailingSpace)) {
			const q = (parts[0] ?? "").toLowerCase();
			return subcommands.filter((c) => c.value.startsWith(q));
		}

		const sub = parts[0].toLowerCase();
		if (sub === "executor" || sub === "subagent" || sub === "exec" || sub === "reviewer" || sub === "review") {
			const argIndex = hasTrailingSpace ? parts.length : parts.length - 1;
			const current = hasTrailingSpace ? "" : (parts[parts.length - 1] ?? "").toLowerCase();
			if (argIndex === 1) {
				const items: AutocompleteItem[] = [
					{ value: `${sub} inherit`, label: "inherit", description: "Follow Main physical model" },
					{ value: `${sub} effort`, label: "effort <level>", description: "Change only thinking effort" },
					...VALID_EFFORTS.map((e) => ({ value: `${sub} ${e}`, label: e, description: "Set effort directly" })),
					...lastAvailablePhysicalIds.map((id) => ({ value: `${sub} ${id}`, label: id })),
				];
				return items.filter((item) => item.label.toLowerCase().includes(current));
			}
			if (argIndex === 2) {
				const first = parts[1];
				const items: AutocompleteItem[] = [
					{ value: `${sub} ${first} inherit`, label: "inherit", description: "Follow Main thinking level" },
					...VALID_EFFORTS.map((e) => ({ value: `${sub} ${first} ${e}`, label: e, description: `Set effort to ${e}` })),
				];
				return items.filter((item) => item.label.toLowerCase().startsWith(current));
			}
		}

		if (sub === "planner" || sub === "main") {
			const current = hasTrailingSpace ? "" : (parts[parts.length - 1] ?? "").toLowerCase();
			const items: AutocompleteItem[] = [
				{ value: `${sub} auto`, label: "auto", description: "Follow currently selected physical model" },
				...lastAvailablePhysicalIds.map((id) => ({ value: `${sub} ${id}`, label: id })),
			];
			return items.filter((item) => item.label.toLowerCase().includes(current));
		}

		return null;
	};

	const attachAutocompleteGuard = (ctx: ExtensionContext): void => {
		if (autocompleteAttached || typeof ctx.ui.addAutocompleteProvider !== "function") return;
		autocompleteAttached = true;
		ctx.ui.addAutocompleteProvider((base: AutocompleteProvider): AutocompleteProvider => ({
			...base,
			triggerCharacters: base.triggerCharacters,
			async getSuggestions(lines, cursorLine, cursorCol, options) {
				const line = lines[cursorLine] ?? "";
				const beforeCursor = line.slice(0, cursorCol).trimStart();
				if (beforeCursor.startsWith("/orchestrator ")) {
					const argText = beforeCursor.slice("/orchestrator ".length);
					const items = getOrchestratorArgCompletions(argText);
					if (!items || items.length === 0) return null;
					return { items, prefix: argText };
				}
				if (beforeCursor.startsWith("/routing ")) {
					return null;
				}
				return base.getSuggestions(lines, cursorLine, cursorCol, options);
			},
			applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
				return base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			},
			shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
				const line = lines[cursorLine] ?? "";
				const beforeCursor = line.slice(0, cursorCol).trimStart();
				// Returning true allows Tab to invoke our getSuggestions above (which handles /orchestrator without falling through to file paths).
				if (beforeCursor.startsWith("/orchestrator ")) return true;
				if (beforeCursor.startsWith("/routing ")) return false;
				return base.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
			},
		}));
	};

	// Register initial Orchestrator(<defaultModel>) virtual model immediately on load so `/model` and `--model` see it at startup.
	virtualModels.syncRegistrations(pi, getConfig());

	pi.on("session_start", (_event, ctx) => {
		restoreFromSession(ctx);
		loadAgents(ctx, true);
		attachAutocompleteGuard(ctx);
	});

	pi.on("model_select", (event, ctx) => {
		virtualModels.rememberPhysicalModel(event.model);
		refreshAvailableCache(ctx);
		const cfg = getConfig();
		if (isOrchestratorVirtualModel(event.model)) {
			if (cfg.plannerEffort && (event.source === "set" || event.source === "cycle")) {
				pi.setThinkingLevel?.(cfg.plannerEffort);
			}
		} else {
			// If user switched to a physical model and plannerModel is not pinned, update Orchestrator(<id>) in /model.
			virtualModels.syncRegistrations(pi, cfg, ctx);
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		activeSubagentPhaseByCallId.clear();
		locks.clear();
		ctx.ui.setStatus("pi-orchestrator", undefined);
	});

	pi.on("before_agent_start", (event, ctx) => {
		const cfg = getConfig();
		virtualModels.rememberPhysicalModel(ctx.model);
		refreshAvailableCache(ctx);
		if (!isActive(ctx, cfg)) return;

		const latestPlan = latestPlanId ? plans.get(latestPlanId) : undefined;
		const loadedAgents = loadAgents(ctx);
		const sectionText = buildMainPlannerSection(cfg, latestPlan, loadedAgents);
		const sections = event.systemPromptOptions?.sections;
		if (sections) {
			sections["pi-orchestrator"] = sectionText;
		} else {
			return {
				systemPrompt: `${event.systemPrompt}\n\n<pi-orchestrator>\n${sectionText}\n</pi-orchestrator>`,
			};
		}
	});

	// Defense-in-depth physical Gate on all tool calls
	pi.on("tool_call", (event, ctx) => {
		const cfg = getConfig();
		const role = resolveParentRole(event.parentToolCallId);
		if (role === "external-child") return;

		const active = role === "main" ? isActive(ctx, cfg) : true;
		if (!active) return;

		const decision = evaluateGate({
			active,
			role,
			toolName: event.toolName,
			input: event.input as Record<string, unknown>,
			cwd: ctx.cwd,
			config: cfg,
		});

		if (decision.block) {
			return { block: true, reason: decision.reason ?? "Blocked by pi-orchestrator Gate." };
		}
	});

	// 1. Plan Pre-Review Tool (Main Planner -> Adversarial Reviewer)
	pi.registerTool({
		name: "orchestrator_review_plan",
		label: "Orchestrator Plan Review",
		description:
			"Submit a concrete implementation plan to the Adversarial Reviewer before dispatching Executor subagents. " +
			"Returns APPROVED (with a plan_id required by orchestrator_dispatch) or REJECTED (with security/correctness findings requiring a re-plan).",
		promptSnippet: "Submit a plan for adversarial pre-review before execution",
		exposure: "model-only",
		executionMode: "sequential",
		parameters: reviewPlanSchema,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const cfg = getConfig();
			loadAgents(ctx);
			const reviewerDef = agentRegistry.find(params.reviewer ?? "reviewer", "reviewer") ?? agentRegistry.find("reviewer", "reviewer");
			const physicalMain = virtualModels.resolvePhysicalMainModel(ctx, cfg);
			const available = physicalModelsOnly(ctx.modelRegistry.getAvailable?.() ?? [physicalMain]);
			const reviewerModel = resolveTargetModel(reviewerDef?.model ?? cfg.reviewerModel, physicalMain, available);
			const reviewerEffort = resolveEffort(
				reviewerDef?.effort ?? cfg.reviewerEffort,
				reviewerModel,
				pi.getThinkingLevel?.() ?? "high",
			);
			const planId = generatePlanId();

			const submission = {
				goal: params.goal,
				plan: params.plan,
				targetFiles: params.target_files ?? [],
				verification: params.verification,
				replanIf: params.replan_if,
				risks: params.risks,
			};

			onUpdate?.({
				content: [{ type: "text", text: `Adversarial Reviewer inspecting plan ${planId} (${reviewerModel.id})...` }],
				details: undefined,
			});

			activeSubagentPhaseByCallId.set(toolCallId, "reviewer");
			try {
				const review = await runPlanAdversarialReview({
					ctx,
					runId: `plan-review-${planId}`,
					submission,
					model: reviewerModel,
					effort: reviewerEffort,
					config: cfg,
					agentDefinition: reviewerDef,
					signal,
					onProgress: (text) =>
						onUpdate?.({
							content: [{ type: "text", text }],
							details: undefined,
						}),
				});

				recordUsage("orchestrator:plan-review", review.model, review.usage, planId);

				const record: PlanRecord = {
					id: planId,
					createdAt: Date.now(),
					submission,
					status: review.verdict === "APPROVED" ? "approved" : "rejected",
					review,
				};
				plans.set(planId, record);
				latestPlanId = planId;
				pi.appendEntry?.(PLAN_ENTRY_TYPE, record);

				const details: PlanReviewDetails = {
					kind: "plan_review",
					planId,
					goal: submission.goal,
					review,
				};

				const nextStep =
					record.status === "approved"
						? `\nNext: Call orchestrator_dispatch with plan_id="${planId}" to spawn Executor subagent(s).`
						: "\nNext: Address the findings above and re-submit a revised plan via orchestrator_review_plan.";

				return {
					content: [
						{
							type: "text",
							text: `${formatReviewForModel("Adversarial Plan Pre-Review", review, planId)}${nextStep}`,
						},
					],
					details,
				};
			} finally {
				activeSubagentPhaseByCallId.delete(toolCallId);
			}
		},
		renderCall(args, theme) {
			const goal = typeof args.goal === "string" ? args.goal : "";
			return new Text(`${theme.fg("accent", "Plan Review")} ${goal}`, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const fallback = result.content.filter((p) => p.type === "text").map((p) => p.text).join("\n");
			return renderPlanReviewResult(result.details as PlanReviewDetails | undefined, fallback, expanded, theme);
		},
	});

	// 2. Dispatch Executor Subagents + Automatic Adversarial Audit (& optional fix retry)
	pi.registerTool({
		name: "orchestrator_dispatch",
		label: "Orchestrator Dispatch",
		description:
			"Spawn one or more Executor / Specialist subagents to carry out an approved plan (parallel execution with file-lock protection), " +
			"then run Adversarial Review on the actual modified files and execution audit trail. " +
			"Automatically retries fixes up to autoFixRetries on REJECT before returning to the Main Planner.",
		promptSnippet: "Spawn Executor subagent(s) and run adversarial post-review",
		exposure: "model-only",
		executionMode: "sequential",
		parameters: dispatchSchema,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const startedAt = Date.now();
			const cfg = getConfig();
			loadAgents(ctx);
			const reviewerDef = agentRegistry.find(params.reviewer ?? "reviewer", "reviewer") ?? agentRegistry.find("reviewer", "reviewer");
			const physicalMain = virtualModels.resolvePhysicalMainModel(ctx, cfg);

			// Enforce pre-plan approval gate
			let planRecord: PlanRecord | undefined;
			if (params.plan_id) {
				planRecord = plans.get(params.plan_id);
				if (!planRecord) {
					return {
						content: [
							{
								type: "text",
								text: `Gate Rejected: Unknown plan_id "${params.plan_id}". Submit a plan via orchestrator_review_plan first.`,
							},
						],
						isError: true,
						details: undefined,
					};
				}
				if (cfg.requirePlanReview && planRecord.status !== "approved") {
					return {
						content: [
							{
								type: "text",
								text:
									`Gate Rejected: Plan "${params.plan_id}" has status "${planRecord.status}" (not approved). ` +
									`Revise the plan and obtain APPROVED from orchestrator_review_plan before dispatching Executors.`,
							},
						],
						isError: true,
						details: undefined,
					};
				}
			} else if (cfg.requirePlanReview) {
				return {
					content: [
						{
							type: "text",
							text:
								"Gate Rejected: plan_id is required while requirePlanReview=true. " +
								"Submit your plan to orchestrator_review_plan first and pass the returned approved plan_id.",
						},
					],
					isError: true,
					details: undefined,
				};
			}

			const available = physicalModelsOnly(ctx.modelRegistry.getAvailable?.() ?? [physicalMain]);
			const defaultParentEffort = pi.getThinkingLevel?.() ?? "high";
			const reviewerModel = resolveTargetModel(reviewerDef?.model ?? cfg.reviewerModel, physicalMain, available);
			const reviewerEffort = resolveEffort(reviewerDef?.effort ?? cfg.reviewerEffort, reviewerModel, defaultParentEffort);

			const taskSpecs: ExecutorTaskSpec[] = params.tasks.map((t) => ({
				name: t.name,
				instruction: t.instruction,
				specialist: t.specialist,
				targetFiles: t.target_files,
				model: t.model,
				effort: t.effort,
				maxTurns: t.max_turns,
			}));

			const shouldReview = cfg.requireArtifactReview || !params.skip_review;
			const maxAttempts = shouldReview ? 1 + cfg.autoFixRetries : 1;
			const attempts: DispatchAttempt[] = [];
			let previousFeedback: ReviewResult | undefined;
			let finalStatus: DispatchDetails["finalStatus"] = "completed_no_review";

			const emitProgress = (message: string) => {
				onUpdate?.({
					content: [{ type: "text", text: message }],
					details: {
						kind: "dispatch",
						planId: planRecord?.id,
						finalStatus,
						attempts,
						totalDurationMs: Date.now() - startedAt,
					} satisfies DispatchDetails,
				});
			};

			try {
				for (let attempt = 1; attempt <= maxAttempts; attempt++) {
					signal?.throwIfAborted();
					emitProgress(`[Attempt ${attempt}/${maxAttempts}] Spawning ${taskSpecs.length} Executor subagent(s)...`);

					activeSubagentPhaseByCallId.set(toolCallId, "executor");
					const executorRuns = await runWithConcurrency(
						taskSpecs,
						cfg.maxParallelExecutors,
						async (task, idx): Promise<ExecutorRunResult> => {
							const execDef =
								agentRegistry.find(task.specialist ?? "executor", "executor") ??
								agentRegistry.find("executor", "executor");
							const execModel = resolveTargetModel(
								task.model ?? execDef?.model ?? cfg.executorModel,
								physicalMain,
								available,
							);
							const execEffort = resolveEffort(
								task.effort ?? execDef?.effort ?? cfg.executorEffort,
								execModel,
								defaultParentEffort,
							);
							const runId = `exec-${attempt}-${idx}-${task.name}`;
							const res = await runSubagent(ctx, {
								role: "executor",
								runId,
								label: `Executor[${task.name}]`,
								model: execModel,
								effort: execEffort,
								systemPrompt: buildExecutorSystemPrompt({
									task,
									plan: planRecord?.submission,
									cwd: ctx.cwd,
									platform: process.platform,
									reviewFeedback: previousFeedback,
									agentDefinition: execDef,
								}),
								userPrompt: buildExecutorUserPrompt(task, planRecord?.submission),
								maxTurns: task.maxTurns ?? execDef?.maxTurns ?? cfg.maxTurnsPerExecutor,
								maxToolCalls: cfg.maxToolCallsPerTask,
								config: cfg,
								agentDefinition: execDef,
								locks,
								signal,
								onProgress: (status) => emitProgress(`[Attempt ${attempt}/${maxAttempts}] ${status}`),
							});

							const modelLabel = `${execModel.provider}/${execModel.id}`;
							recordUsage("orchestrator:executor", modelLabel, res.usage, `${task.name}#${attempt}`);

							return {
								taskName: task.name,
								specialist: task.specialist,
								status: res.status,
								output: res.output,
								error: res.error,
								escalationReason: res.escalationReason,
								model: modelLabel,
								effort: execEffort,
								turns: res.turns,
								toolCalls: res.toolCalls,
								durationMs: res.durationMs,
								usage: res.usage,
								mutatedFiles: res.mutatedFiles,
								auditTrail: res.auditTrail,
							};
						},
					);

					lastExecutors = executorRuns;

					if (executorRuns.some((r) => r.status === "aborted")) {
						attempts.push({ attempt, executors: executorRuns });
						finalStatus = "aborted";
						break;
					}

					if (!shouldReview) {
						attempts.push({ attempt, executors: executorRuns });
						finalStatus = executorRuns.every((r) => r.status === "completed") ? "completed_no_review" : "failed";
						break;
					}

					emitProgress(`[Attempt ${attempt}/${maxAttempts}] Running Adversarial Audit (${reviewerModel.id})...`);
					activeSubagentPhaseByCallId.set(toolCallId, "reviewer");

					const review = await runArtifactAdversarialReview({
						ctx,
						runId: `audit-${attempt}-${toolCallId}`,
						plan: planRecord?.submission,
						executors: executorRuns,
						attempt,
						model: reviewerModel,
						effort: reviewerEffort,
						config: cfg,
						agentDefinition: reviewerDef,
						signal,
						onProgress: (status) => emitProgress(`[Attempt ${attempt}/${maxAttempts}] ${status}`),
					});

					recordUsage("orchestrator:artifact-review", review.model, review.usage, `attempt#${attempt}`);
					attempts.push({ attempt, executors: executorRuns, review });

					if (review.verdict === "PASS") {
						finalStatus = "passed";
						break;
					}

					previousFeedback = review;
					finalStatus = "rejected";

					if (executorRuns.some((r) => r.status === "escalated" || r.status === "failed")) {
						break;
					}
				}
			} finally {
				activeSubagentPhaseByCallId.delete(toolCallId);
			}

			const details: DispatchDetails = {
				kind: "dispatch",
				planId: planRecord?.id,
				finalStatus,
				attempts,
				totalDurationMs: Date.now() - startedAt,
			};

			const latestAttempt = attempts[attempts.length - 1];
			const sections: string[] = [
				`=== Orchestrator Dispatch Result ===`,
				planRecord ? `Plan ID: ${planRecord.id}` : "",
				`Final Status: ${finalStatus.toUpperCase()} (${attempts.length} attempt(s), ${details.totalDurationMs}ms)`,
			];

			if (latestAttempt) {
				for (const exec of latestAttempt.executors) {
					sections.push("", wrapUntrustedExecutorReport(exec));
					if (exec.mutatedFiles.length > 0) {
						sections.push(`Verified Mutated Files: ${exec.mutatedFiles.join(", ")}`);
					}
					if (exec.escalationReason) {
						sections.push(`Escalation Trigger: ${exec.escalationReason}`);
					}
				}
				if (latestAttempt.review) {
					sections.push("", formatReviewForModel("Adversarial Artifact Audit", latestAttempt.review, planRecord?.id));
				}
			}

			if (finalStatus === "rejected" || finalStatus === "failed") {
				sections.push(
					"",
					"Action Required (Main Planner): Inspect the Adversarial Review findings / escalations above, revise the plan if needed, and re-submit via orchestrator_review_plan or report blockers to the user.",
				);
			}

			return {
				content: [{ type: "text", text: sections.filter(Boolean).join("\n") }],
				details,
			};
		},
		renderCall(args, theme) {
			const tasks = Array.isArray(args.tasks) ? args.tasks : [];
			const names = tasks
				.map((t) =>
					t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string"
						? (t as { name: string }).name
						: "task",
				)
				.join(", ");
			const planTag = typeof args.plan_id === "string" ? ` (${args.plan_id})` : "";
			return new Text(`${theme.fg("accent", "Dispatch")} [${names}]${planTag}`, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const fallback = result.content.filter((p) => p.type === "text").map((p) => p.text).join("\n");
			return renderDispatchResult(result.details as DispatchDetails | undefined, fallback, expanded, theme);
		},
	});

	// 3. Standalone Artifact Review Tool (manual re-audit by Main Planner)
	pi.registerTool({
		name: "orchestrator_review_result",
		label: "Orchestrator Artifact Review",
		description:
			"Invoke the Adversarial Reviewer on demand to audit the latest Executor results and workspace files against a plan or custom focus.",
		promptSnippet: "Run on-demand adversarial audit on current artifacts",
		exposure: "model-only",
		executionMode: "sequential",
		parameters: reviewResultSchema,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const cfg = getConfig();
			loadAgents(ctx);
			const reviewerDef = agentRegistry.find(params.reviewer ?? "reviewer", "reviewer") ?? agentRegistry.find("reviewer", "reviewer");
			const physicalMain = virtualModels.resolvePhysicalMainModel(ctx, cfg);
			const available = physicalModelsOnly(ctx.modelRegistry.getAvailable?.() ?? [physicalMain]);
			const reviewerModel = resolveTargetModel(reviewerDef?.model ?? cfg.reviewerModel, physicalMain, available);
			const reviewerEffort = resolveEffort(reviewerDef?.effort ?? cfg.reviewerEffort, reviewerModel, pi.getThinkingLevel?.() ?? "high");
			const planRecord = params.plan_id ? plans.get(params.plan_id) : latestPlanId ? plans.get(latestPlanId) : undefined;

			onUpdate?.({
				content: [{ type: "text", text: `Running on-demand Adversarial Audit (${reviewerModel.id})...` }],
				details: undefined,
			});

			activeSubagentPhaseByCallId.set(toolCallId, "reviewer");
			try {
				const review = await runArtifactAdversarialReview({
					ctx,
					runId: `manual-audit-${toolCallId}`,
					plan: planRecord?.submission,
					executors: lastExecutors,
					attempt: 1,
					extraNotes: params.focus,
					model: reviewerModel,
					effort: reviewerEffort,
					config: cfg,
					agentDefinition: reviewerDef,
					signal,
					onProgress: (text) => onUpdate?.({ content: [{ type: "text", text }], details: undefined }),
				});

				recordUsage("orchestrator:artifact-review", review.model, review.usage, "manual");

				const details: ArtifactReviewDetails = {
					kind: "artifact_review",
					planId: planRecord?.id,
					review,
				};

				return {
					content: [{ type: "text", text: formatReviewForModel("On-Demand Adversarial Audit", review, planRecord?.id) }],
					details,
				};
			} finally {
				activeSubagentPhaseByCallId.delete(toolCallId);
			}
		},
		renderCall(args, theme) {
			const focus = typeof args.focus === "string" && args.focus ? `: ${args.focus}` : "";
			return new Text(`${theme.fg("accent", "Adversarial Audit")}${focus}`, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const fallback = result.content.filter((p) => p.type === "text").map((p) => p.text).join("\n");
			return renderArtifactReviewResult(result.details as ArtifactReviewDetails | undefined, fallback, expanded, theme);
		},
	});

	// Helper to apply and persist config patches
	const applyConfigPatch = (
		ctx: ExtensionCommandContext,
		patch: Record<string, unknown>,
		notifyText: string,
		resyncVirtualModels = false,
	): void => {
		runtimeOverride = { ...runtimeOverride, ...patch };
		saveConfigFile(patch);
		persistSessionState();
		if (resyncVirtualModels) {
			virtualModels.syncRegistrations(pi, getConfig(), ctx);
		}
		ctx.ui.notify(notifyText, "info");
	};

	// Configure Executor or Reviewer (model + effort) via args or interactive 2-step selector
	async function handleRoleConfigCommand(
		role: "executor" | "reviewer",
		rest: string[],
		ctx: ExtensionCommandContext,
	): Promise<void> {
		const cfg = getConfig();
		const label = role === "executor" ? "Executor (Subagent)" : "Adversarial Reviewer";
		const modelKey = role === "executor" ? "executorModel" : "reviewerModel";
		const effortKey = role === "executor" ? "executorEffort" : "reviewerEffort";
		const available = physicalModelsOnly(ctx.modelRegistry.getAvailable?.() ?? []);
		const fallbackPhysical = virtualModels.resolvePhysicalMainModel(ctx, cfg);

		const pickEffortInteractive = async (current: Effort | undefined): Promise<Effort | undefined | "__cancel__"> => {
			const picked = await ctx.ui.select(
				`${label} effort (current: ${current ?? "inherit"})`,
				["inherit (follow Main)", ...VALID_EFFORTS],
			);
			if (!picked) return "__cancel__";
			return picked.startsWith("inherit") ? undefined : (picked as Effort);
		};

		// No args -> interactive 2-step (Model -> Effort)
		if (rest.length === 0) {
			if (!ctx.hasUI) {
				ctx.ui.notify(
					`${label}: model=${cfg[modelKey] ?? "inherit"}, effort=${cfg[effortKey] ?? "inherit"}\n` +
						`Usage: /orchestrator ${role} <model|inherit> [effort|inherit]  OR  /orchestrator ${role} <effort>`,
					"info",
				);
				return;
			}
			const modelOptions = ["inherit (follow Main)", ...available.map((m) => `${m.provider}/${m.id}`)];
			const pickedModel = await ctx.ui.select(
				`${label} model (current: ${cfg[modelKey] ?? "inherit"})`,
				modelOptions,
			);
			if (!pickedModel) return;
			const nextModel = pickedModel.startsWith("inherit") ? undefined : pickedModel;

			const nextEffort = await pickEffortInteractive(cfg[effortKey]);
			if (nextEffort === "__cancel__") return;

			applyConfigPatch(
				ctx,
				{ [modelKey]: nextModel, [effortKey]: nextEffort },
				`${label} updated: model=${nextModel ?? "inherit"}, effort=${nextEffort ?? "inherit"}`,
			);
			return;
		}

		// `/orchestrator executor effort <level>`
		if (rest[0].toLowerCase() === "effort") {
			if (rest.length < 2) {
				if (!ctx.hasUI) {
					ctx.ui.notify(`Usage: /orchestrator ${role} effort <${VALID_EFFORTS.join("|")}|inherit>`, "info");
					return;
				}
				const nextEffort = await pickEffortInteractive(cfg[effortKey]);
				if (nextEffort === "__cancel__") return;
				applyConfigPatch(ctx, { [effortKey]: nextEffort }, `${label} effort = ${nextEffort ?? "inherit"}`);
				return;
			}
			const rawEffort = rest[1].toLowerCase();
			if (rawEffort === "inherit" || rawEffort === "auto") {
				applyConfigPatch(ctx, { [effortKey]: undefined }, `${label} effort = inherit`);
				return;
			}
			if (!isValidEffort(rawEffort)) {
				ctx.ui.notify(
					`Invalid effort "${rest[1]}". Valid values: ${VALID_EFFORTS.join(", ")}, inherit`,
					"error",
				);
				return;
			}
			applyConfigPatch(ctx, { [effortKey]: rawEffort }, `${label} effort = ${rawEffort}`);
			return;
		}

		// Single arg that is a valid effort -> update effort directly
		if (rest.length === 1 && isValidEffort(rest[0])) {
			const nextEffort = rest[0].toLowerCase() as Effort;
			applyConfigPatch(ctx, { [effortKey]: nextEffort }, `${label} effort = ${nextEffort}`);
			return;
		}

		// Model (+ optional effort)
		const rawModel = rest[0];
		let nextModel: string | undefined;
		if (rawModel.toLowerCase() === "inherit" || rawModel.toLowerCase() === "auto") {
			nextModel = undefined;
		} else {
			try {
				const resolved = resolveTargetModel(rawModel, fallbackPhysical, available);
				nextModel = `${resolved.provider}/${resolved.id}`;
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
				return;
			}
		}

		let nextEffort: Effort | undefined = cfg[effortKey];
		if (rest.length >= 2) {
			const rawEffort = rest[1].toLowerCase();
			if (rawEffort === "inherit" || rawEffort === "auto") {
				nextEffort = undefined;
			} else if (isValidEffort(rawEffort)) {
				nextEffort = rawEffort;
			} else {
				ctx.ui.notify(
					`Invalid effort "${rest[1]}". Valid values: ${VALID_EFFORTS.join(", ")}, inherit`,
					"error",
				);
				return;
			}
		} else if (ctx.hasUI) {
			const picked = await pickEffortInteractive(cfg[effortKey]);
			if (picked !== "__cancel__") nextEffort = picked;
		}

		applyConfigPatch(
			ctx,
			{ [modelKey]: nextModel, [effortKey]: nextEffort },
			`${label} updated: model=${nextModel ?? "inherit"}, effort=${nextEffort ?? "inherit"}`,
		);
	}

	async function handlePlannerCommand(rest: string[], ctx: ExtensionCommandContext): Promise<void> {
		const cfg = getConfig();
		const available = physicalModelsOnly(ctx.modelRegistry.getAvailable?.() ?? []);
		const fallbackPhysical = virtualModels.resolvePhysicalMainModel(ctx, cfg);

		let nextPlanner: string | undefined;
		if (rest.length === 0) {
			if (!ctx.hasUI) {
				ctx.ui.notify(
					`Planner virtual model target: ${cfg.plannerModel ?? "auto (follows selected physical model)"}\n` +
						`Registered in /model: ${virtualModels.getRegisteredVirtualIds().join(", ") || "(none)"}`,
					"info",
				);
				return;
			}
			const picked = await ctx.ui.select(
				`Planner model for /model Orchestrator(...) (current: ${cfg.plannerModel ?? "auto"})`,
				["auto (follow current physical model)", ...available.map((m) => `${m.provider}/${m.id}`)],
			);
			if (!picked) return;
			nextPlanner = picked.startsWith("auto") ? undefined : picked;
		} else if (rest[0].toLowerCase() === "auto" || rest[0].toLowerCase() === "inherit") {
			nextPlanner = undefined;
		} else {
			try {
				const resolved = resolveTargetModel(rest[0], fallbackPhysical, available);
				nextPlanner = `${resolved.provider}/${resolved.id}`;
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
				return;
			}
		}

		const wasOnVirtual = isOrchestratorVirtualModel(ctx.model);
		applyConfigPatch(
			ctx,
			{ plannerModel: nextPlanner },
			`Planner model = ${nextPlanner ?? "auto"} (updated /model entry)`,
			true,
		);

		// If the user is currently using an orchestrator virtual model, switch to the newly registered one seamlessly.
		if (wasOnVirtual) {
			const nextIds = virtualModels.getRegisteredVirtualIds();
			const nextVirtual = nextIds[0] ? ctx.modelRegistry.find(ORCHESTRATOR_PROVIDER, nextIds[0]) : undefined;
			if (nextVirtual) {
				await pi.setModel?.(nextVirtual);
			}
		}
	}

	async function showAgents(ctx: ExtensionCommandContext): Promise<void> {
		const loaded = loadAgents(ctx, true);
		if (loaded.length === 0) {
			ctx.ui.notify("No agent definitions loaded.", "info");
			return;
		}
		const lines = loaded.map((def) => {
			const extras: string[] = [def.source];
			if (def.model) extras.push(`model=${def.model}`);
			if (def.effort) extras.push(`effort=${def.effort}`);
			if (def.tools?.length) extras.push(`tools=${def.tools.join(",")}`);
			if (def.disallowedTools?.length) extras.push(`no=${def.disallowedTools.join(",")}`);
			return `  - [${def.role}] ${def.name} (${extras.join(", ")}) — ${def.description}\n    ${def.filePath}`;
		});
		ctx.ui.notify(`Loaded agents (${loaded.length}):\n${lines.join("\n")}`, "info");
	}

	async function showStatus(ctx: ExtensionCommandContext): Promise<void> {
		const cfg = getConfig();
		const active = isActive(ctx, cfg);
		const planList = [...plans.values()]
			.slice(-5)
			.map((p) => `  - ${p.id} [${p.status.toUpperCase()}] ${p.submission.goal}`)
			.join("\n");
		const vModels = virtualModels.getRegisteredVirtualIds().map((id) => `${ORCHESTRATOR_PROVIDER}/${id}`);
		const summary = [
			`pi-orchestrator: ${active ? "ACTIVE" : "INACTIVE"} (mode=${modeOverride ?? (cfg.alwaysActive ? "always" : "auto-by-/model")})`,
			`/model entries: ${vModels.join(", ") || "(none)"}`,
			`Planner target: ${cfg.plannerModel ?? "auto (current physical model)"}`,
			`Executor (subagent): model=${cfg.executorModel ?? "inherit"}, effort=${cfg.executorEffort ?? "inherit"}`,
			`Reviewer (adversarial): model=${cfg.reviewerModel ?? "inherit"}, effort=${cfg.reviewerEffort ?? "inherit"}`,
			`Gates: mainWrites=${cfg.blockMainWrites ? "blocked" : "allowed"}, destructiveExec=${cfg.blockDestructiveExecutorCommands ? "blocked" : "allowed"}`,
			`Reviews: prePlan=${cfg.requirePlanReview ? "required" : "optional"}, postArtifact=${cfg.requireArtifactReview ? "required" : "optional"}, autoFixRetries=${cfg.autoFixRetries}`,
			`Concurrency: maxParallelExecutors=${cfg.maxParallelExecutors}`,
			planList ? `Recent plans:\n${planList}` : "Recent plans: (none)",
		].join("\n");
		ctx.ui.notify(summary, "info");
	}

	async function openRoutingTui(ctx: ExtensionCommandContext): Promise<void> {
		refreshAvailableCache(ctx);
		const available = physicalModelsOnly(ctx.modelRegistry.getAvailable?.() ?? []);
		if (available.length === 0) {
			ctx.ui.notify("No physical models available. Use /login to configure a provider first.", "warning");
			return;
		}

		const buildSnapshot = () => {
			const cfg = getConfig();
			const physicalMain = virtualModels.resolvePhysicalMainModel(ctx, cfg);
			const currentThinking = (pi.getThinkingLevel?.() ?? ctx.thinkingLevel ?? "high") as Effort;
			return buildRoutingSnapshot({
				config: cfg,
				physicalMain,
				currentThinkingLevel: currentThinking,
				availablePhysical: available,
			});
		};

		if (!ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
			const snap = buildSnapshot();
			const lines = available.map((m) => {
				const badges = getModelRoleBadges(m, snap)
					.map((b) => `[${b.label}:${b.effortLabel}${b.inherited ? "~" : ""}]`)
					.join(" ");
				return `  ${m.id} [${m.provider}]${badges ? `  ${badges}` : ""}`;
			});
			ctx.ui.notify(`Model Routing:\n${lines.join("\n")}`, "info");
			return;
		}

		const assignRole = async (role: RoutingRole, model: (typeof available)[number], effort: Effort | undefined) => {
			const spec = `${model.provider}/${model.id}`;
			if (role === "main") {
				const wasOnVirtual = isOrchestratorVirtualModel(ctx.model);
				const nextEffort = model.reasoning ? effort : "off";
				const patch: Record<string, unknown> = { plannerModel: spec, plannerEffort: nextEffort };
				runtimeOverride = { ...runtimeOverride, ...patch };
				saveConfigFile(patch);
				persistSessionState();
				virtualModels.syncRegistrations(pi, getConfig(), ctx);
				if (wasOnVirtual) {
					const nextIds = virtualModels.getRegisteredVirtualIds();
					const nextVirtual = nextIds[0] ? ctx.modelRegistry.find(ORCHESTRATOR_PROVIDER, nextIds[0]) : undefined;
					if (nextVirtual) await pi.setModel?.(nextVirtual);
				}
				if (nextEffort && (wasOnVirtual || isActive(ctx))) {
					pi.setThinkingLevel?.(nextEffort);
				}
				return;
			}
			if (role === "executor") {
				const patch = { executorModel: spec, executorEffort: model.reasoning ? effort : "off" };
				runtimeOverride = { ...runtimeOverride, ...patch };
				saveConfigFile(patch);
				persistSessionState();
				return;
			}
			const patch = { reviewerModel: spec, reviewerEffort: model.reasoning ? effort : "off" };
			runtimeOverride = { ...runtimeOverride, ...patch };
			saveConfigFile(patch);
			persistSessionState();
		};

		await ctx.ui.custom<void>((tui, theme, keybindings, done) =>
			new RoutingSelectorComponent({
				tui,
				theme,
				keybindings,
				models: available,
				getSnapshot: buildSnapshot,
				onAssign: assignRole,
				onClose: () => done(undefined),
			}),
		);
	}

	async function configureInteractive(ctx: ExtensionCommandContext): Promise<void> {
		const cfg = getConfig();
		const choice = await ctx.ui.select("pi-orchestrator settings", [
			"Open Model Routing TUI (/routing)",
			`Executor (Subagent) model & effort (current: ${cfg.executorModel ?? "inherit"} / ${cfg.executorEffort ?? "inherit"})`,
			`Reviewer (Adversarial) model & effort (current: ${cfg.reviewerModel ?? "inherit"} / ${cfg.reviewerEffort ?? "inherit"})`,
			`Planner /model Orchestrator(...) target (current: ${cfg.plannerModel ?? "auto"})`,
			`Toggle Require Plan Review (current: ${cfg.requirePlanReview ? "ON" : "OFF"})`,
			`Toggle Require Artifact Review (current: ${cfg.requireArtifactReview ? "ON" : "OFF"})`,
			`Toggle Block Main Writes (current: ${cfg.blockMainWrites ? "ON" : "OFF"})`,
			`Set Auto-Fix Retries (current: ${cfg.autoFixRetries})`,
			`Mode override (current: ${modeOverride ?? "auto-by-/model"})`,
		]);
		if (!choice) return;

		if (choice.startsWith("Open Model Routing")) {
			await openRoutingTui(ctx);
			return;
		}

		if (choice.startsWith("Executor")) {
			await handleRoleConfigCommand("executor", [], ctx);
			return;
		}
		if (choice.startsWith("Reviewer")) {
			await handleRoleConfigCommand("reviewer", [], ctx);
			return;
		}
		if (choice.startsWith("Planner")) {
			await handlePlannerCommand([], ctx);
			return;
		}
		if (choice.startsWith("Toggle Require Plan Review")) {
			applyConfigPatch(ctx, { requirePlanReview: !cfg.requirePlanReview }, `requirePlanReview = ${!cfg.requirePlanReview}`);
			return;
		}
		if (choice.startsWith("Toggle Require Artifact Review")) {
			applyConfigPatch(
				ctx,
				{ requireArtifactReview: !cfg.requireArtifactReview },
				`requireArtifactReview = ${!cfg.requireArtifactReview}`,
			);
			return;
		}
		if (choice.startsWith("Toggle Block Main Writes")) {
			applyConfigPatch(ctx, { blockMainWrites: !cfg.blockMainWrites }, `blockMainWrites = ${!cfg.blockMainWrites}`);
			return;
		}
		if (choice.startsWith("Set Auto-Fix Retries")) {
			const picked = await ctx.ui.select("Auto-fix retries on REJECT", ["0", "1", "2", "3"]);
			if (!picked) return;
			const num = Number.parseInt(picked, 10);
			applyConfigPatch(ctx, { autoFixRetries: num }, `autoFixRetries = ${num}`);
			return;
		}
		if (choice.startsWith("Mode override")) {
			const picked = await ctx.ui.select("Orchestrator activation mode", [
				"auto (active when Orchestrator(...) model is selected)",
				"on (force active on any model)",
				"off (force inactive)",
			]);
			if (!picked) return;
			modeOverride = picked.startsWith("on") ? "on" : picked.startsWith("off") ? "off" : undefined;
			persistSessionState();
			ctx.ui.notify(`Orchestrator mode = ${modeOverride ?? "auto"}`, "info");
		}
	}

	pi.registerCommand("routing", {
		description: "Open interactive model routing TUI (assign Main / Subagent / Reviewer & effort)",
		handler: async (_args, ctx) => {
			await openRoutingTui(ctx);
		},
	});

	pi.registerCommand("orchestrator", {
		description:
			"Configure pi-orchestrator: /orchestrator [routing|executor|reviewer|planner|status|config|on|off|auto]",
		getArgumentCompletions(prefix): AutocompleteItem[] | null {
			return getOrchestratorArgCompletions(prefix);
		},
		handler: async (args, ctx) => {
			refreshAvailableCache(ctx);
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const sub = (tokens[0] ?? "").toLowerCase();
			const rest = tokens.slice(1);

			if (sub === "routing" || sub === "route") {
				await openRoutingTui(ctx);
				return;
			}
			if (sub === "agents" || sub === "agent") {
				await showAgents(ctx);
				return;
			}

			if (sub === "executor" || sub === "subagent" || sub === "exec") {
				await handleRoleConfigCommand("executor", rest, ctx);
				return;
			}
			if (sub === "reviewer" || sub === "review") {
				await handleRoleConfigCommand("reviewer", rest, ctx);
				return;
			}
			if (sub === "planner" || sub === "main") {
				await handlePlannerCommand(rest, ctx);
				return;
			}
			if (sub === "on" || sub === "enable") {
				modeOverride = "on";
				persistSessionState();
				ctx.ui.notify("pi-orchestrator forced ON (Main Planner Gate active).", "info");
				return;
			}
			if (sub === "off" || sub === "disable") {
				modeOverride = "off";
				persistSessionState();
				ctx.ui.notify("pi-orchestrator forced OFF (direct editing unlocked).", "info");
				return;
			}
			if (sub === "auto") {
				modeOverride = undefined;
				persistSessionState();
				ctx.ui.notify("pi-orchestrator set to AUTO (active when Orchestrator(...) is selected in /model).", "info");
				return;
			}
			if (sub === "status") {
				await showStatus(ctx);
				return;
			}
			if (sub === "config" || (sub === "" && ctx.hasUI)) {
				await configureInteractive(ctx);
				return;
			}
			await showStatus(ctx);
		},
	});
}
