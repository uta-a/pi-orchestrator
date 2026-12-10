import type { Api, Model } from "@earendil-works/pi-ai";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	fuzzyFilter,
	getKeybindings,
	getSelectPageIndex,
	Input,
	Spacer,
	Text,
	type TUI,
} from "@earendil-works/pi-tui";
import { resolveTargetModel, VALID_EFFORTS, type OrchestratorConfig } from "./settings.ts";
import type { Effort } from "./state.ts";

export type RoutingRole = "main" | "executor" | "reviewer";

export interface RoutingSnapshot {
	mainModel: Model<Api>;
	mainEffort: Effort;
	executorModel: Model<Api>;
	executorEffort: Effort | undefined;
	executorInherited: boolean;
	reviewerModel: Model<Api>;
	reviewerEffort: Effort | undefined;
	reviewerInherited: boolean;
}

export interface RoleBadge {
	role: RoutingRole;
	label: string;
	effortLabel: string;
	inherited: boolean;
}

export interface RoutingSelectorOptions {
	tui: TUI;
	theme: Theme;
	keybindings?: KeybindingsManager;
	models: readonly Model<Api>[];
	getSnapshot: () => RoutingSnapshot;
	onAssign: (role: RoutingRole, model: Model<Api>, effort: Effort | undefined) => Promise<void> | void;
	onClose: () => void;
}

const MAX_VISIBLE = 10;

class HorizontalRule implements Component {
	private readonly theme: Theme;

	constructor(theme: Theme) {
		this.theme = theme;
	}

	render(width: number): string[] {
		return [this.theme.fg("muted", "─".repeat(Math.max(1, width)))];
	}

	invalidate(): void {}
}

function sameModel(a: Model<Api> | undefined, b: Model<Api> | undefined): boolean {
	return Boolean(a && b && a.provider === b.provider && a.id === b.id);
}

export function buildRoutingSnapshot(params: {
	config: OrchestratorConfig;
	physicalMain: Model<Api>;
	currentThinkingLevel: Effort;
	availablePhysical: readonly Model<Api>[];
}): RoutingSnapshot {
	const { config, physicalMain, currentThinkingLevel, availablePhysical } = params;

	const safeResolve = (spec: string | undefined): Model<Api> => {
		try {
			return resolveTargetModel(spec, physicalMain, availablePhysical);
		} catch {
			return physicalMain;
		}
	};

	const mainModel = safeResolve(config.plannerModel);
	const mainEffort = config.plannerEffort ?? currentThinkingLevel;
	const executorModel = safeResolve(config.executorModel);
	const reviewerModel = safeResolve(config.reviewerModel);

	return {
		mainModel,
		mainEffort,
		executorModel,
		executorEffort: config.executorEffort,
		executorInherited: !config.executorModel,
		reviewerModel,
		reviewerEffort: config.reviewerEffort,
		reviewerInherited: !config.reviewerModel,
	};
}

export function getModelRoleBadges(model: Model<Api>, snapshot: RoutingSnapshot): RoleBadge[] {
	const badges: RoleBadge[] = [];
	if (sameModel(model, snapshot.mainModel)) {
		badges.push({
			role: "main",
			label: "Main",
			effortLabel: model.reasoning ? snapshot.mainEffort : "off",
			inherited: false,
		});
	}
	if (sameModel(model, snapshot.executorModel)) {
		badges.push({
			role: "executor",
			label: "Subagent",
			effortLabel: model.reasoning ? (snapshot.executorEffort ?? "inherit") : "off",
			inherited: snapshot.executorInherited,
		});
	}
	if (sameModel(model, snapshot.reviewerModel)) {
		badges.push({
			role: "reviewer",
			label: "Reviewer",
			effortLabel: model.reasoning ? (snapshot.reviewerEffort ?? "inherit") : "off",
			inherited: snapshot.reviewerInherited,
		});
	}
	return badges;
}

function formatRoleBadge(badge: RoleBadge, theme: Theme): string {
	const color = badge.role === "main" ? "accent" : badge.role === "executor" ? "success" : "warning";
	const suffix = badge.inherited ? "~" : "";
	return theme.fg(color, `[${badge.label}:${badge.effortLabel}${suffix}]`);
}

type ViewMode = "models" | "roles" | "effort";

interface RoleChoice {
	role: RoutingRole;
	title: string;
	description: string;
}

interface EffortChoice {
	value: Effort | undefined;
	label: string;
	description: string;
}

export class RoutingSelectorComponent extends Container {
	capturesViewportInput = true;
	private _focused = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly kb: KeybindingsManager;
	private readonly allModels: Model<Api>[];
	private readonly getSnapshot: () => RoutingSnapshot;
	private readonly onAssign: RoutingSelectorOptions["onAssign"];
	private readonly onClose: () => void;

	private readonly searchInput: Input;
	private readonly bodyContainer: Container;

	private view: ViewMode = "models";
	private filteredModels: Model<Api>[] = [];
	private modelIndex = 0;
	private roleIndex = 0;
	private effortIndex = 0;
	private selectedModel: Model<Api> | undefined;
	private selectedRole: RoutingRole | undefined;
	private statusNotice: string | undefined;
	private busy = false;

	constructor(options: RoutingSelectorOptions) {
		super();
		this.tui = options.tui;
		this.theme = options.theme;
		this.kb = options.keybindings ?? (getKeybindings() as unknown as KeybindingsManager);
		this.getSnapshot = options.getSnapshot;
		this.onAssign = options.onAssign;
		this.onClose = options.onClose;
		this.allModels = this.sortModels([...options.models]);

		this.searchInput = new Input();
		this.searchInput.onSubmit = () => {
			if (this.view === "models" && this.filteredModels[this.modelIndex]) {
				this.openRoleView(this.filteredModels[this.modelIndex]);
			}
		};

		this.bodyContainer = new Container();

		this.addChild(new HorizontalRule(this.theme));
		this.addChild(new Spacer(1));
		this.addChild(this.bodyContainer);
		this.addChild(new Spacer(1));
		this.addChild(new HorizontalRule(this.theme));

		this.filterModels("");
		this.rebuildView();
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value && this.view === "models";
	}

	getCurrentView(): ViewMode {
		return this.view;
	}

	private sortModels(models: Model<Api>[]): Model<Api>[] {
		const snap = this.getSnapshot();
		const rank = (m: Model<Api>): number => {
			const badges = getModelRoleBadges(m, snap);
			if (badges.some((b) => b.role === "main")) return 0;
			if (badges.some((b) => b.role === "executor")) return 1;
			if (badges.some((b) => b.role === "reviewer")) return 2;
			return 3;
		};
		return [...models].sort((a, b) => {
			const ra = rank(a);
			const rb = rank(b);
			if (ra !== rb) return ra - rb;
			const prov = a.provider.localeCompare(b.provider);
			if (prov !== 0) return prov;
			return a.id.localeCompare(b.id);
		});
	}

	private filterModels(query: string, keepModel?: Model<Api>): void {
		const sorted = this.sortModels(this.allModels);
		const snap = this.getSnapshot();
		if (query.trim()) {
			this.filteredModels = fuzzyFilter(sorted, query.trim(), (m) => {
				const roleText = getModelRoleBadges(m, snap)
					.map((b) => `${b.label} ${b.role}`)
					.join(" ");
				return `${m.id} ${m.name} ${m.provider} ${roleText}`;
			});
		} else {
			this.filteredModels = sorted;
		}

		if (keepModel) {
			const idx = this.filteredModels.findIndex((m) => sameModel(m, keepModel));
			if (idx >= 0) {
				this.modelIndex = idx;
				return;
			}
		}
		this.modelIndex = query.trim()
			? 0
			: Math.min(this.modelIndex, Math.max(0, this.filteredModels.length - 1));
	}

	private getRoleChoices(model: Model<Api>): RoleChoice[] {
		const snap = this.getSnapshot();
		const mark = (assigned: boolean) => (assigned ? " ✓" : "");
		return [
			{
				role: "main",
				title: `Main (Planner)${mark(sameModel(model, snap.mainModel))}`,
				description: `current: ${snap.mainModel.provider}/${snap.mainModel.id} (${snap.mainEffort})`,
			},
			{
				role: "executor",
				title: `Subagent (Executor)${mark(sameModel(model, snap.executorModel))}`,
				description: `current: ${snap.executorModel.provider}/${snap.executorModel.id}${snap.executorInherited ? " [inherit]" : ""} (${snap.executorEffort ?? "inherit"})`,
			},
			{
				role: "reviewer",
				title: `Reviewer (Adversarial)${mark(sameModel(model, snap.reviewerModel))}`,
				description: `current: ${snap.reviewerModel.provider}/${snap.reviewerModel.id}${snap.reviewerInherited ? " [inherit]" : ""} (${snap.reviewerEffort ?? "inherit"})`,
			},
		];
	}

	private getEffortChoices(model: Model<Api>, role: RoutingRole): EffortChoice[] {
		if (!model.reasoning) {
			return [{ value: "off", label: "off", description: "Non-reasoning model" }];
		}
		const choices: EffortChoice[] = VALID_EFFORTS.map((level) => ({
			value: level,
			label: level,
			description: level === "off" ? "Disable reasoning" : `Thinking effort: ${level}`,
		}));
		if (role !== "main") {
			choices.unshift({
				value: undefined,
				label: "inherit",
				description: "Follow Main thinking level",
			});
		}
		return choices;
	}

	private openRoleView(model: Model<Api>): void {
		this.selectedModel = model;
		this.view = "roles";
		this.roleIndex = 0;
		this.searchInput.focused = false;
		this.rebuildView();
	}

	private openEffortView(role: RoutingRole): void {
		if (!this.selectedModel) return;
		this.selectedRole = role;
		this.view = "effort";
		const snap = this.getSnapshot();
		const currentEffort: Effort | undefined =
			role === "main" ? snap.mainEffort : role === "executor" ? snap.executorEffort : snap.reviewerEffort;
		const choices = this.getEffortChoices(this.selectedModel, role);
		const existingIdx = choices.findIndex((c) => c.value === currentEffort);
		this.effortIndex = existingIdx >= 0 ? existingIdx : 0;
		this.rebuildView();
	}

	private returnToModels(keepModel?: Model<Api>): void {
		this.view = "models";
		this.selectedRole = undefined;
		this.searchInput.focused = this._focused;
		this.filterModels(this.searchInput.getValue(), keepModel);
		this.rebuildView();
	}

	private async commitSelection(choice: EffortChoice): Promise<void> {
		if (!this.selectedModel || !this.selectedRole || this.busy) return;
		this.busy = true;
		const model = this.selectedModel;
		const role = this.selectedRole;
		try {
			await this.onAssign(role, model, choice.value);
			const roleName = role === "main" ? "Main (Planner)" : role === "executor" ? "Subagent (Executor)" : "Reviewer (Adversarial)";
			this.statusNotice = `✓ ${roleName} → ${model.provider}/${model.id} (${choice.label})`;
			this.returnToModels(model);
		} finally {
			this.busy = false;
			this.tui.requestRender();
		}
	}

	private rebuildView(): void {
		this.bodyContainer.clear();
		const snap = this.getSnapshot();

		if (this.view === "models") {
			this.renderModelsView(snap);
		} else if (this.view === "roles") {
			this.renderRolesView();
		} else {
			this.renderEffortView();
		}

		this.tui.requestRender();
	}

	private renderModelsView(snap: RoutingSnapshot): void {
		const header = `${this.theme.fg("accent", this.theme.bold("Model Routing"))} ${this.theme.fg("muted", "(pi-orchestrator)")}`;
		const summary = this.theme.fg(
			"muted",
			`Main: ${snap.mainModel.id} (${snap.mainEffort}) · Subagent: ${snap.executorModel.id} (${snap.executorEffort ?? "inherit"}) · Reviewer: ${snap.reviewerModel.id} (${snap.reviewerEffort ?? "inherit"})`,
		);
		this.bodyContainer.addChild(new Text(header, 0, 0));
		this.bodyContainer.addChild(new Text(summary, 0, 0));
		if (this.statusNotice) {
			this.bodyContainer.addChild(new Text(this.theme.fg("success", this.statusNotice), 0, 0));
		}
		this.bodyContainer.addChild(new Spacer(1));
		this.bodyContainer.addChild(this.searchInput);
		this.bodyContainer.addChild(new Spacer(1));

		if (this.filteredModels.length === 0) {
			this.bodyContainer.addChild(new Text(this.theme.fg("muted", "  No matching models"), 0, 0));
		} else {
			const startIndex = Math.max(
				0,
				Math.min(this.modelIndex - Math.floor(MAX_VISIBLE / 2), this.filteredModels.length - MAX_VISIBLE),
			);
			const endIndex = Math.min(startIndex + MAX_VISIBLE, this.filteredModels.length);

			for (let i = startIndex; i < endIndex; i++) {
				const model = this.filteredModels[i];
				const isSelected = i === this.modelIndex;
				const cursor = isSelected ? this.theme.fg("accent", "→ ") : "  ";
				const idText = isSelected ? this.theme.fg("accent", model.id) : model.id;
				const providerBadge = this.theme.fg("muted", `[${model.provider}]`);
				const badges = getModelRoleBadges(model, snap);
				const badgeText = badges.length > 0 ? `  ${badges.map((b) => formatRoleBadge(b, this.theme)).join(" ")}` : "";
				this.bodyContainer.addChild(new Text(`${cursor}${idText} ${providerBadge}${badgeText}`, 0, 0));
			}

			if (startIndex > 0 || endIndex < this.filteredModels.length) {
				this.bodyContainer.addChild(
					new Text(this.theme.fg("muted", `  (${this.modelIndex + 1}/${this.filteredModels.length})`), 0, 0),
				);
			}

			const selected = this.filteredModels[this.modelIndex];
			if (selected) {
				this.bodyContainer.addChild(new Spacer(1));
				this.bodyContainer.addChild(
					new Text(
						this.theme.fg(
							"muted",
							`  Model Name: ${selected.name} · Reasoning: ${selected.reasoning ? "yes" : "no"}`,
						),
						0,
						0,
					),
				);
			}
		}

		this.bodyContainer.addChild(new Spacer(1));
		this.bodyContainer.addChild(
			new Text(
				this.theme.fg("dim", "  Enter to assign role · ↑↓ to navigate · type to filter · Esc to exit"),
				0,
				0,
			),
		);
	}

	private renderRolesView(): void {
		const model = this.selectedModel!;
		const choices = this.getRoleChoices(model);
		this.bodyContainer.addChild(
			new Text(
				`${this.theme.fg("accent", this.theme.bold("Select Role"))} ${this.theme.fg("muted", "→")} ${this.theme.bold(`${model.provider}/${model.id}`)}`,
				0,
				0,
			),
		);
		this.bodyContainer.addChild(new Text(this.theme.fg("muted", `Model Name: ${model.name}`), 0, 0));
		this.bodyContainer.addChild(new Spacer(1));

		for (let i = 0; i < choices.length; i++) {
			const c = choices[i];
			const isSelected = i === this.roleIndex;
			const cursor = isSelected ? this.theme.fg("accent", "→ ") : "  ";
			const title = isSelected ? this.theme.fg("accent", c.title) : c.title;
			const desc = this.theme.fg("muted", `  (${c.description})`);
			this.bodyContainer.addChild(new Text(`${cursor}${title}${desc}`, 0, 0));
		}

		this.bodyContainer.addChild(new Spacer(1));
		this.bodyContainer.addChild(
			new Text(this.theme.fg("dim", "  Enter to select effort · ↑↓ to navigate · Esc to back"), 0, 0),
		);
	}

	private renderEffortView(): void {
		const model = this.selectedModel!;
		const role = this.selectedRole!;
		const roleLabel =
			role === "main" ? "Main (Planner)" : role === "executor" ? "Subagent (Executor)" : "Reviewer (Adversarial)";
		const choices = this.getEffortChoices(model, role);

		this.bodyContainer.addChild(
			new Text(
				`${this.theme.fg("accent", this.theme.bold("Select Effort"))} ${this.theme.fg("muted", "→")} ${this.theme.bold(roleLabel)} ${this.theme.fg("muted", `(${model.provider}/${model.id})`)}`,
				0,
				0,
			),
		);
		this.bodyContainer.addChild(new Spacer(1));

		for (let i = 0; i < choices.length; i++) {
			const c = choices[i];
			const isSelected = i === this.effortIndex;
			const cursor = isSelected ? this.theme.fg("accent", "→ ") : "  ";
			const label = isSelected ? this.theme.fg("accent", c.label) : c.label;
			const desc = this.theme.fg("muted", `  — ${c.description}`);
			this.bodyContainer.addChild(new Text(`${cursor}${label}${desc}`, 0, 0));
		}

		this.bodyContainer.addChild(new Spacer(1));
		this.bodyContainer.addChild(
			new Text(this.theme.fg("dim", "  Enter to apply & return to models · ↑↓ to navigate · Esc to back"), 0, 0),
		);
	}

	handleInput(keyData: string): void {
		if (this.busy) return;

		if (this.view === "models") {
			this.handleModelsInput(keyData);
		} else if (this.view === "roles") {
			this.handleRolesInput(keyData);
		} else {
			this.handleEffortInput(keyData);
		}
	}

	private matches(keyData: string, action: "tui.select.up" | "tui.select.down" | "tui.select.confirm" | "tui.select.cancel"): boolean {
		if (this.kb.matches(keyData, action)) return true;
		// Explicit fallbacks for unit tests or terminals sending raw sequences.
		if (action === "tui.select.up") return keyData === "\x1b[A";
		if (action === "tui.select.down") return keyData === "\x1b[B";
		if (action === "tui.select.confirm") return keyData === "\r" || keyData === "\n";
		if (action === "tui.select.cancel") return keyData === "\x1b" || keyData === "\x03";
		return false;
	}

	private handleModelsInput(keyData: string): void {
		const pageIndex = getSelectPageIndex(
			this.kb as Parameters<typeof getSelectPageIndex>[0],
			keyData,
			this.modelIndex,
			this.filteredModels.length,
			MAX_VISIBLE,
		);

		if (this.matches(keyData, "tui.select.up")) {
			if (this.filteredModels.length === 0) return;
			this.modelIndex = this.modelIndex === 0 ? this.filteredModels.length - 1 : this.modelIndex - 1;
			this.rebuildView();
			return;
		}
		if (this.matches(keyData, "tui.select.down")) {
			if (this.filteredModels.length === 0) return;
			this.modelIndex = this.modelIndex === this.filteredModels.length - 1 ? 0 : this.modelIndex + 1;
			this.rebuildView();
			return;
		}
		if (pageIndex !== undefined) {
			this.modelIndex = pageIndex;
			this.rebuildView();
			return;
		}
		if (this.matches(keyData, "tui.select.confirm")) {
			const selected = this.filteredModels[this.modelIndex];
			if (selected) this.openRoleView(selected);
			return;
		}
		if (this.matches(keyData, "tui.select.cancel")) {
			this.onClose();
			return;
		}

		this.searchInput.handleInput(keyData);
		this.filterModels(this.searchInput.getValue());
		this.rebuildView();
	}

	private handleRolesInput(keyData: string): void {
		if (!this.selectedModel) return;
		const choices = this.getRoleChoices(this.selectedModel);

		if (this.matches(keyData, "tui.select.up")) {
			this.roleIndex = this.roleIndex === 0 ? choices.length - 1 : this.roleIndex - 1;
			this.rebuildView();
			return;
		}
		if (this.matches(keyData, "tui.select.down")) {
			this.roleIndex = this.roleIndex === choices.length - 1 ? 0 : this.roleIndex + 1;
			this.rebuildView();
			return;
		}
		if (this.matches(keyData, "tui.select.confirm")) {
			const chosen = choices[this.roleIndex];
			if (chosen) this.openEffortView(chosen.role);
			return;
		}
		if (this.matches(keyData, "tui.select.cancel")) {
			this.returnToModels(this.selectedModel);
		}
	}

	private handleEffortInput(keyData: string): void {
		if (!this.selectedModel || !this.selectedRole) return;
		const choices = this.getEffortChoices(this.selectedModel, this.selectedRole);

		if (this.matches(keyData, "tui.select.up")) {
			this.effortIndex = this.effortIndex === 0 ? choices.length - 1 : this.effortIndex - 1;
			this.rebuildView();
			return;
		}
		if (this.matches(keyData, "tui.select.down")) {
			this.effortIndex = this.effortIndex === choices.length - 1 ? 0 : this.effortIndex + 1;
			this.rebuildView();
			return;
		}
		if (this.matches(keyData, "tui.select.confirm")) {
			const chosen = choices[this.effortIndex];
			if (chosen) void this.commitSelection(chosen);
			return;
		}
		if (this.matches(keyData, "tui.select.cancel")) {
			this.view = "roles";
			this.rebuildView();
		}
	}
}
