import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import {
	buildRoutingSnapshot,
	getModelRoleBadges,
	RoutingSelectorComponent,
	type RoutingRole,
	type RoutingSnapshot,
} from "../src/routing-ui.ts";
import { DEFAULT_CONFIG } from "../src/settings.ts";
import type { Effort } from "../src/state.ts";
import { makeModel } from "./helpers.ts";

const plainTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

const mockTui = {
	requestRender() {},
} as unknown as TUI;

describe("RoutingSelectorComponent (/routing TUI)", () => {
	it("shows multiple role badges next to the same model when shared", () => {
		const glm = makeModel("glm-5.3-flash", "opencode-go", true);
		const opus = makeModel("claude-opus-4-6", "anthropic", true);
		const snap = buildRoutingSnapshot({
			config: {
				...DEFAULT_CONFIG,
				plannerModel: "opencode-go/glm-5.3-flash",
				plannerEffort: "high",
				executorModel: "opencode-go/glm-5.3-flash",
				executorEffort: "low",
				reviewerModel: "anthropic/claude-opus-4-6",
				reviewerEffort: "xhigh",
			},
			physicalMain: glm,
			currentThinkingLevel: "high",
			availablePhysical: [glm, opus],
		});

		const glmBadges = getModelRoleBadges(glm, snap);
		assert.deepEqual(
			glmBadges.map((b) => `${b.label}:${b.effortLabel}`),
			["Main:high", "Subagent:low"],
		);

		const opusBadges = getModelRoleBadges(opus, snap);
		assert.deepEqual(
			opusBadges.map((b) => `${b.label}:${b.effortLabel}`),
			["Reviewer:xhigh"],
		);
	});

	it("navigates models -> roles -> effort -> returns to models with updated badges -> Esc exits", async () => {
		const glm = makeModel("glm-5.3-flash", "opencode-go", true);
		const deepseek = makeModel("deepseek-v4.1-flash", "opencode-go", true);
		const opus = makeModel("claude-opus-4-6", "anthropic", true);

		let snapshot: RoutingSnapshot = {
			mainModel: glm,
			mainEffort: "high",
			executorModel: glm,
			executorEffort: "medium",
			executorInherited: true,
			reviewerModel: glm,
			reviewerEffort: "high",
			reviewerInherited: true,
		};

		const assignments: Array<{ role: RoutingRole; id: string; effort: Effort | undefined }> = [];
		let closed = false;

		const ui = new RoutingSelectorComponent({
			tui: mockTui,
			theme: plainTheme,
			models: [glm, deepseek, opus],
			getSnapshot: () => snapshot,
			onAssign: (role, model, effort) => {
				assignments.push({ role, id: model.id, effort });
				if (role === "executor") {
					snapshot = { ...snapshot, executorModel: model, executorEffort: effort, executorInherited: false };
				} else if (role === "reviewer") {
					snapshot = { ...snapshot, reviewerModel: model, reviewerEffort: effort, reviewerInherited: false };
				} else {
					snapshot = { ...snapshot, mainModel: model, mainEffort: effort ?? "high" };
				}
			},
			onClose: () => {
				closed = true;
			},
		});

		// Initial render shows multiple badges on glm-5.3-flash
		const initialLines = ui.render(120).join("\n");
		assert.equal(ui.getCurrentView(), "models");
		assert.ok(initialLines.includes("glm-5.3-flash"));
		assert.ok(initialLines.includes("[Main:high]"));
		assert.ok(initialLines.includes("[Subagent:medium~]"));
		assert.ok(initialLines.includes("[Reviewer:high~]"));

		// Filter to deepseek-v4.1-flash
		for (const ch of "deepseek") ui.handleInput(ch);
		assert.ok(ui.render(120).join("\n").includes("deepseek-v4.1-flash"));

		// Enter -> roles view
		ui.handleInput("\r");
		assert.equal(ui.getCurrentView(), "roles");

		// Esc from roles -> back to models
		ui.handleInput("\x1b");
		assert.equal(ui.getCurrentView(), "models");

		// Enter -> roles -> Down to Subagent (Executor) -> Enter -> effort view
		ui.handleInput("\r");
		ui.handleInput("\x1b[B"); // Down to Subagent (Executor)
		ui.handleInput("\r");
		assert.equal(ui.getCurrentView(), "effort");

		// Move to "low" (index: 0=inherit, 1=off, 2=minimal, 3=low, 4=medium (pre-selected)) -> press Up once to "low"
		ui.handleInput("\x1b[A");
		ui.handleInput("\r");
		await new Promise((r) => setImmediate(r));

		assert.equal(assignments.length, 1);
		assert.deepEqual(assignments[0], { role: "executor", id: "deepseek-v4.1-flash", effort: "low" });
		assert.equal(ui.getCurrentView(), "models");

		// Badge updated immediately next to deepseek-v4.1-flash in the model list
		const afterLines = ui.render(120).join("\n");
		assert.ok(afterLines.includes("deepseek-v4.1-flash"));
		assert.ok(afterLines.includes("[Subagent:low]"));

		// Esc from models view exits
		ui.handleInput("\x1b");
		assert.equal(closed, true);
	});
});
