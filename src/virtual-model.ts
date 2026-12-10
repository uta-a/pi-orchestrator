import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import {
	physicalModelsOnly,
	resolveTargetModel,
	VALID_EFFORTS,
	type OrchestratorConfig,
} from "./settings.ts";

export const ORCHESTRATOR_PROVIDER = "orchestrator";

export interface OrchestratorRouteState {
	physicalProvider: string;
	physicalModelId: string;
}

export interface RegisteredVirtualTarget {
	virtualId: string;
	targetSpec: string;
	displayLabel: string;
}

export function isOrchestratorVirtualModel(model: { provider?: string; api?: string } | undefined): boolean {
	if (!model) return false;
	return model.provider === ORCHESTRATOR_PROVIDER && model.api === "pi-virtual";
}

export function formatOrchestratorModelId(modelIdOrSpec: string): string {
	const trimmed = modelIdOrSpec.trim();
	const slash = trimmed.indexOf("/");
	const idOnly = slash > 0 ? trimmed.slice(slash + 1) : trimmed;
	return `Orchestrator(${idOnly})`;
}

/**
 * Reads defaultProvider/defaultModel from Pi's global settings.json for initial boot registration
 * (before `session_start` has a bound `ctx`).
 */
export function readPiDefaultModelSpec(): string | undefined {
	try {
		const settingsPath = join(homedir(), ".pi", "agent", "settings.json");
		if (!existsSync(settingsPath)) return undefined;
		const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
		const provider = typeof parsed.defaultProvider === "string" ? parsed.defaultProvider.trim() : "";
		const model = typeof parsed.defaultModel === "string" ? parsed.defaultModel.trim() : "";
		if (provider && model) return `${provider}/${model}`;
		if (model) return model;
		return undefined;
	} catch {
		return undefined;
	}
}

export class OrchestratorVirtualModelManager {
	private readonly registeredIds = new Set<string>();
	private readonly targetByVirtualId = new Map<string, string>();
	private lastPhysicalModel: Model<Api> | undefined;

	rememberPhysicalModel(model: Model<Api> | undefined): void {
		if (!model) return;
		if ((model.api as string) === "pi-virtual" || model.provider === ORCHESTRATOR_PROVIDER) return;
		this.lastPhysicalModel = model;
	}

	getLastPhysicalModel(): Model<Api> | undefined {
		return this.lastPhysicalModel;
	}

	getRegisteredVirtualIds(): string[] {
		return [...this.registeredIds];
	}

	getTargetSpecForVirtualId(virtualId: string): string | undefined {
		return this.targetByVirtualId.get(virtualId);
	}

	/**
	 * Resolves the physical Main (Planner) model for the current context.
	 * Never returns a virtual model.
	 */
	resolvePhysicalMainModel(ctx: ExtensionContext, config: OrchestratorConfig): Model<Api> {
		const available = physicalModelsOnly(ctx.modelRegistry.getAvailable?.() ?? []);

		// 1. If currently on a physical model, use it directly (unless overridden).
		if (ctx.model && !isOrchestratorVirtualModel(ctx.model) && (ctx.model.api as string) !== "pi-virtual") {
			return ctx.model;
		}

		// 2. If currently on one of our virtual models, resolve its mapped physical target.
		if (ctx.model && isOrchestratorVirtualModel(ctx.model)) {
			const mappedSpec = this.targetByVirtualId.get(ctx.model.id) ?? config.plannerModel;
			const fallback = this.lastPhysicalModel ?? available[0];
			if (mappedSpec && fallback) {
				try {
					return resolveTargetModel(mappedSpec, fallback, available);
				} catch {
					// Fall through to fallback
				}
			}
		}

		// 3. Fallback to pinned plannerModel, last physical model, or first available physical model.
		const fallback = this.lastPhysicalModel ?? available[0];
		if (!fallback) {
			throw new Error("No physical model with credentials is available for pi-orchestrator.");
		}
		if (config.plannerModel) {
			try {
				return resolveTargetModel(config.plannerModel, fallback, available);
			} catch {
				return fallback;
			}
		}
		return fallback;
	}

	/**
	 * Registers `Orchestrator(<model>)` virtual model(s) under provider `"orchestrator"`
	 * so they appear in Pi's `/model` list.
	 */
	syncRegistrations(pi: ExtensionAPI, config: OrchestratorConfig, ctx?: ExtensionContext): RegisteredVirtualTarget[] {
		if (typeof pi.registerVirtualModel !== "function") return [];

		const available = ctx ? physicalModelsOnly(ctx.modelRegistry.getAvailable?.() ?? []) : [];
		const targets = this.computeTargets(config, available);
		const nextIds = new Set(targets.map((t) => t.virtualId));

		// Unregister stale virtual models that are no longer in the target list.
		for (const oldId of [...this.registeredIds]) {
			if (!nextIds.has(oldId)) {
				pi.unregisterVirtualModel?.(ORCHESTRATOR_PROVIDER, oldId);
				this.registeredIds.delete(oldId);
				this.targetByVirtualId.delete(oldId);
			}
		}

		for (const target of targets) {
			const physicalMatch = this.findPhysicalForSpec(target.targetSpec, available);
			const thinkingLevels: readonly ModelThinkingLevel[] =
				physicalMatch && !physicalMatch.reasoning ? ["off"] : VALID_EFFORTS;

			this.targetByVirtualId.set(target.virtualId, target.targetSpec);
			this.registeredIds.add(target.virtualId);

			pi.registerVirtualModel<OrchestratorRouteState>({
				provider: ORCHESTRATOR_PROVIDER,
				id: target.virtualId,
				name: target.displayLabel,
				thinkingLevels,
				contextWindow: physicalMatch?.contextWindow,
				maxTokens: physicalMatch?.maxTokens,
				input: physicalMatch?.input ?? ["text", "image"],
				route: (request: ModelRouteRequest<OrchestratorRouteState>, routeCtx: ExtensionContext): ModelRoute<OrchestratorRouteState> => {
					const physicalAvailable = physicalModelsOnly(routeCtx.modelRegistry.getAvailable?.() ?? []);
					const fallback = this.lastPhysicalModel ?? physicalAvailable[0];
					if (!fallback) {
						throw new Error("No physical model available to route Orchestrator request.");
					}

					let chosen: Model<Api> | undefined;

					// Prefer the target spec bound to this virtual model entry.
					try {
						chosen = resolveTargetModel(target.targetSpec, fallback, physicalAvailable);
					} catch {
						chosen = undefined;
					}

					// Fallback to branch route state (preserves session resume if default model changed).
					if (!chosen && request.state) {
						chosen = routeCtx.modelRegistry.find(
							request.state.physicalProvider,
							request.state.physicalModelId,
						);
					}

					if (!chosen) {
						chosen = fallback;
					}

					this.rememberPhysicalModel(chosen);

					const nextState: OrchestratorRouteState = {
						physicalProvider: chosen.provider,
						physicalModelId: chosen.id,
					};
					const sameState =
						request.state?.physicalProvider === nextState.physicalProvider &&
						request.state?.physicalModelId === nextState.physicalModelId;

					return {
						model: chosen,
						thinkingLevel: chosen.reasoning ? request.thinkingLevel : "off",
						state: sameState ? request.state : nextState,
					};
				},
			});
		}

		return targets;
	}

	private computeTargets(config: OrchestratorConfig, available: readonly Model<Api>[]): RegisteredVirtualTarget[] {
		const specs: string[] = [];

		if (config.plannerModels.length > 0) {
			specs.push(...config.plannerModels);
		} else if (config.plannerModel) {
			specs.push(config.plannerModel);
		} else if (this.lastPhysicalModel) {
			specs.push(`${this.lastPhysicalModel.provider}/${this.lastPhysicalModel.id}`);
		} else {
			const piDefault = readPiDefaultModelSpec();
			if (piDefault) {
				specs.push(piDefault);
			} else if (available[0]) {
				specs.push(`${available[0].provider}/${available[0].id}`);
			} else {
				specs.push("default");
			}
		}

		const seen = new Set<string>();
		const out: RegisteredVirtualTarget[] = [];
		for (const spec of specs) {
			const matched = this.findPhysicalForSpec(spec, available);
			const virtualId = formatOrchestratorModelId(matched ? matched.id : spec);
			if (seen.has(virtualId)) continue;
			seen.add(virtualId);
			out.push({
				virtualId,
				targetSpec: matched ? `${matched.provider}/${matched.id}` : spec,
				displayLabel: virtualId,
			});
		}
		return out;
	}

	private findPhysicalForSpec(spec: string, available: readonly Model<Api>[]): Model<Api> | undefined {
		if (available.length === 0) return undefined;
		const fallback = this.lastPhysicalModel ?? available[0];
		try {
			return resolveTargetModel(spec, fallback, available);
		} catch {
			return undefined;
		}
	}
}
