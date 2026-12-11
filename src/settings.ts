import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Effort } from "./state.ts";

export interface OrchestratorConfig {
	/**
	 * When true, Orchestrator mode is active even if a non-orchestrator physical model is selected.
	 * When false (default), Orchestrator mode activates automatically whenever an `orchestrator/*`
	 * virtual model is selected in `/model`, or when manually enabled via `/orchestrator on`.
	 */
	alwaysActive: boolean;
	/** Optional pinned Main/Planner physical model spec ("provider/id", exact id, or alias). */
	plannerModel?: string;
	/** Optional default thinking effort for Main/Planner. */
	plannerEffort?: Effort;
	/** Optional list of Main/Planner physical model specs to expose as separate `Orchestrator(...)` entries in `/model`. */
	plannerModels: string[];
	executorModel?: string;
	executorEffort?: Effort;
	reviewerModel?: string;
	reviewerEffort?: Effort;
	requirePlanReview: boolean;
	requireArtifactReview: boolean;
	autoFixRetries: number;
	maxParallelExecutors: number;
	maxTurnsPerExecutor: number;
	maxTurnsPerReviewer: number;
	maxToolCallsPerTask: number;
	allowSubagentDelegation: boolean;
	blockMainWrites: boolean;
	blockDestructiveExecutorCommands: boolean;
	extraBlockedCommandPatterns: string[];
}

export const DEFAULT_CONFIG: OrchestratorConfig = {
	alwaysActive: false,
	plannerModel: undefined,
	plannerEffort: undefined,
	plannerModels: [],
	executorModel: undefined,
	executorEffort: "medium",
	reviewerModel: undefined,
	reviewerEffort: "high",
	requirePlanReview: true,
	requireArtifactReview: true,
	autoFixRetries: 1,
	maxParallelExecutors: 4,
	maxTurnsPerExecutor: 40,
	maxTurnsPerReviewer: 20,
	maxToolCallsPerTask: 100,
	allowSubagentDelegation: true,
	blockMainWrites: true,
	blockDestructiveExecutorCommands: true,
	extraBlockedCommandPatterns: [],
};

export const VALID_EFFORTS: readonly Effort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const VALID_EFFORT_SET = new Set<Effort>(VALID_EFFORTS);

export function isValidEffort(value: string): value is Effort {
	return VALID_EFFORT_SET.has(value.toLowerCase() as Effort);
}

export function defaultConfigPath(): string {
	return process.env.PI_ORCHESTRATOR_CONFIG_PATH || join(homedir(), ".pi", "agent", "pi-orchestrator.json");
}

function asBool(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function asInt(value: unknown, fallback: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
	return Math.max(min, Math.min(max, value));
}

function asOptionalString(value: unknown, fallback: string | undefined): string | undefined {
	if (value === null || value === "") return undefined;
	return typeof value === "string" ? value.trim() || undefined : fallback;
}

function asEffort(value: unknown, fallback: Effort | undefined): Effort | undefined {
	if (value === null || value === "") return undefined;
	if (typeof value === "string") {
		const lower = value.trim().toLowerCase();
		if (lower === "inherit" || lower === "auto") return undefined;
		if (VALID_EFFORT_SET.has(lower as Effort)) return lower as Effort;
	}
	return fallback;
}

function asStringArray(value: unknown, fallback: string[]): string[] {
	if (!Array.isArray(value)) return fallback;
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function normalizeConfig(
	raw: Record<string, unknown> | undefined,
	base: OrchestratorConfig = DEFAULT_CONFIG,
): OrchestratorConfig {
	if (!raw || typeof raw !== "object") return { ...base };
	// Support legacy `enabled: true` key as `alwaysActive` if explicitly provided.
	const alwaysActiveRaw = raw.alwaysActive !== undefined ? raw.alwaysActive : raw.enabled;
	return {
		alwaysActive: asBool(alwaysActiveRaw, base.alwaysActive),
		plannerModel: asOptionalString(raw.plannerModel, base.plannerModel),
		plannerEffort: asEffort(raw.plannerEffort, base.plannerEffort),
		plannerModels: asStringArray(raw.plannerModels, base.plannerModels),
		executorModel: asOptionalString(raw.executorModel, base.executorModel),
		executorEffort: asEffort(raw.executorEffort, base.executorEffort),
		reviewerModel: asOptionalString(raw.reviewerModel, base.reviewerModel),
		reviewerEffort: asEffort(raw.reviewerEffort, base.reviewerEffort),
		requirePlanReview: asBool(raw.requirePlanReview, base.requirePlanReview),
		requireArtifactReview: asBool(raw.requireArtifactReview, base.requireArtifactReview),
		autoFixRetries: asInt(raw.autoFixRetries, base.autoFixRetries, 0, 5),
		maxParallelExecutors: asInt(raw.maxParallelExecutors, base.maxParallelExecutors, 1, 16),
		maxTurnsPerExecutor: asInt(raw.maxTurnsPerExecutor, base.maxTurnsPerExecutor, 1, 200),
		maxTurnsPerReviewer: asInt(raw.maxTurnsPerReviewer, base.maxTurnsPerReviewer, 1, 100),
		maxToolCallsPerTask: asInt(raw.maxToolCallsPerTask, base.maxToolCallsPerTask, 1, 500),
		allowSubagentDelegation: asBool(raw.allowSubagentDelegation, base.allowSubagentDelegation),
		blockMainWrites: asBool(raw.blockMainWrites, base.blockMainWrites),
		blockDestructiveExecutorCommands: asBool(
			raw.blockDestructiveExecutorCommands,
			base.blockDestructiveExecutorCommands,
		),
		extraBlockedCommandPatterns: asStringArray(raw.extraBlockedCommandPatterns, base.extraBlockedCommandPatterns),
	};
}

export function loadConfigFile(filePath = defaultConfigPath()): Record<string, unknown> {
	try {
		if (!existsSync(filePath)) return {};
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as Record<string, unknown>;
	} catch {
		return {};
	}
}

export function saveConfigFile(patch: Record<string, unknown>, filePath = defaultConfigPath()): void {
	const dir = dirname(filePath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const current = loadConfigFile(filePath);
	const merged: Record<string, unknown> = { ...current };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) {
			merged[key] = null;
		} else {
			merged[key] = value;
		}
	}
	writeFileSync(filePath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
}

export function loadEffectiveConfig(
	pi: ExtensionAPI,
	runtimeOverride?: Record<string, unknown>,
	configPath = defaultConfigPath(),
): OrchestratorConfig {
	let settingsObj: Record<string, unknown> | undefined;
	try {
		settingsObj = pi.getSettings?.() as Record<string, unknown> | undefined;
	} catch {
		// getSettings() may throw before runner binds during initial extension load.
		settingsObj = undefined;
	}
	const fromPiSettings =
		settingsObj && typeof settingsObj.orchestrator === "object" && settingsObj.orchestrator !== null
			? (settingsObj.orchestrator as Record<string, unknown>)
			: undefined;
	const fromFile = loadConfigFile(configPath);
	const step1 = normalizeConfig(fromPiSettings, DEFAULT_CONFIG);
	const step2 = normalizeConfig(fromFile, step1);
	return normalizeConfig(runtimeOverride, step2);
}

/**
 * Filter out Pi virtual models (`api === "pi-virtual"`) so subagents and routes always get real physical models.
 */
export function physicalModelsOnly(models: readonly Model<Api>[]): Model<Api>[] {
	return models.filter((m) => (m.api as string) !== "pi-virtual" && m.provider !== "orchestrator");
}

/**
 * Resolve a model spec against available physical models.
 * Supports:
 * - undefined / "inherit" / "auto" -> fallbackPhysicalModel
 * - "provider/model-id" -> exact provider + id match
 * - exact model id match (prefers fallback provider on tie)
 * - case-insensitive substring alias match (prefers fallback provider, then natural-descending id)
 */
export function resolveTargetModel(
	spec: string | undefined,
	fallbackPhysicalModel: Model<Api>,
	available: readonly Model<Api>[],
): Model<Api> {
	const physical = physicalModelsOnly(available);
	const trimmed = spec?.trim();
	if (!trimmed || trimmed.toLowerCase() === "inherit" || trimmed.toLowerCase() === "auto") {
		return fallbackPhysicalModel;
	}

	const slash = trimmed.indexOf("/");
	if (slash > 0) {
		const provider = trimmed.slice(0, slash);
		const id = trimmed.slice(slash + 1);
		const exact = physical.find((m) => m.provider === provider && m.id === id);
		if (exact) return exact;
		throw new Error(`Model "${trimmed}" not found in available physical models.`);
	}

	const exactById = physical.filter((m) => m.id === trimmed);
	if (exactById.length === 1) return exactById[0];
	if (exactById.length > 1) {
		const sameProvider = exactById.find((m) => m.provider === fallbackPhysicalModel.provider);
		if (sameProvider) return sameProvider;
		throw new Error(
			`Model ID "${trimmed}" is ambiguous across providers (${exactById.map((m) => `${m.provider}/${m.id}`).join(", ")}). Use "provider/id".`,
		);
	}

	const needle = trimmed.toLowerCase();
	const partial = physical.filter(
		(m) => m.id.toLowerCase().includes(needle) || m.name.toLowerCase().includes(needle),
	);
	if (partial.length === 0) {
		throw new Error(`Model "${trimmed}" not found in available physical models.`);
	}
	const sorted = [...partial].sort((a, b) => {
		const aSame = a.provider === fallbackPhysicalModel.provider ? 0 : 1;
		const bSame = b.provider === fallbackPhysicalModel.provider ? 0 : 1;
		if (aSame !== bSame) return aSame - bSame;
		return b.id.localeCompare(a.id, undefined, { numeric: true });
	});
	return sorted[0];
}

export function resolveEffort(requested: Effort | undefined, model: Model<Api>, fallback: Effort): Effort {
	const chosen = requested ?? fallback;
	if (!model.reasoning) return "off";
	return chosen;
}
