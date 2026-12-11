import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG, normalizeConfig } from "../src/settings.ts";
import type { DispatchDetails, PlanReviewDetails } from "../src/state.ts";
import { createHarness, makeModel, makeVirtualModelEntry, textReply, toolCallReply } from "./helpers.ts";

describe("pi-orchestrator virtual model & end-to-end flow", () => {
	it("registers Orchestrator(<model>) in /model, activates only when selected, and routes to physical model", async () => {
		const h = createHarness({ config: { plannerModel: "opencode-go/glm-5.3-flash" } });
		h.events.get("session_start")!({ type: "session_start", reason: "startup" }, h.ctx);

		const vmKey = "orchestrator/Orchestrator(glm-5.3-flash)";
		const vmDef = h.virtualModels.get(vmKey);
		assert.ok(vmDef, `expected virtual model ${vmKey} to be registered`);
		assert.equal(vmDef.id, "Orchestrator(glm-5.3-flash)");
		assert.equal(vmDef.name, "Orchestrator(glm-5.3-flash)");

		// While on normal physical model, Orchestrator Gate is inactive
		const editOnPhysical = h.events.get("tool_call")!(
			{ type: "tool_call", toolCallId: "m0", toolName: "edit", input: { path: "src/a.ts" } },
			h.ctx,
		);
		assert.equal(editOnPhysical, undefined);

		// Select Orchestrator(glm-5.3-flash) in /model -> automatically active!
		await h.pi.setModel(makeVirtualModelEntry(vmDef));

		const sections: Record<string, string> = {};
		h.events.get("before_agent_start")!(
			{ systemPrompt: "BASE", systemPromptOptions: { sections } },
			h.ctx,
		);
		assert.ok(sections["pi-orchestrator"]?.includes("Main Planner"));

		// Route always stays on physical glm-5.3-flash (does not switch Main model)
		const routed = await vmDef.route(
			{
				model: h.ctx.model!,
				thinkingLevel: "high",
				reason: "user",
				messages: [],
			},
			h.ctx,
		);
		assert.equal(routed.model.provider, "opencode-go");
		assert.equal(routed.model.id, "glm-5.3-flash");
		assert.equal(routed.thinkingLevel, "high");

		// Main direct edit is now blocked by Gate
		const blocked = h.events.get("tool_call")!(
			{ type: "tool_call", toolCallId: "m1", toolName: "edit", input: { path: "src/a.ts" } },
			h.ctx,
		) as { block?: boolean } | undefined;
		assert.equal(blocked?.block, true);

		// /orchestrator off unlocks editing
		await h.runCommand("off");
		const afterOff = h.events.get("tool_call")!(
			{ type: "tool_call", toolCallId: "m2", toolName: "edit", input: { path: "src/a.ts" } },
			h.ctx,
		);
		assert.equal(afterOff, undefined);
	});

	it("configures executor & reviewer model + effort via slash commands and resolves inherit from virtual model", async () => {
		const h = createHarness({
			config: { plannerModel: "opencode-go/glm-5.3-flash", requirePlanReview: false, requireArtifactReview: true, autoFixRetries: 0 },
			onStream(call) {
				const sys = call.messages[0]?.role === "system" ? String(call.messages[0].content) : "";
				if (sys.includes("independently audit")) {
					assert.equal(call.model.id, "reviewer-strict");
					assert.equal(call.options.reasoning, "xhigh");
					return textReply(
						'```json\n{"verdict":"PASS","summary":"Clean.","findings":[],"requiredChanges":[]}\n```',
					);
				}
				assert.equal(call.model.id, "executor-fast");
				assert.equal(call.options.reasoning, "low");
				return textReply("Implemented task.");
			},
		});
		h.events.get("session_start")!({ type: "session_start", reason: "startup" }, h.ctx);

		// Select virtual model so ctx.model is virtual
		const vmDef = h.virtualModels.get("orchestrator/Orchestrator(glm-5.3-flash)")!;
		await h.pi.setModel(makeVirtualModelEntry(vmDef));

		// Configure executor and reviewer model + effort via slash commands
		await h.runCommand("executor executor-fast low");
		await h.runCommand("reviewer reviewer-strict xhigh");

		const res = await h.callTool("orchestrator_dispatch", {
			tasks: [{ name: "impl", instruction: "Do the work" }],
		});
		const details = res.details as DispatchDetails;
		assert.equal(details.finalStatus, "passed");
		assert.equal(details.attempts[0].executors[0].model, "test/executor-fast");
		assert.equal(details.attempts[0].executors[0].effort, "low");
		assert.equal(details.attempts[0].review?.model, "test/reviewer-strict");
		assert.equal(details.attempts[0].review?.effort, "xhigh");
	});

	it("supports interactive 2-step (model -> effort) selection for /orchestrator subagent", async () => {
		const h = createHarness({
			selectAnswers: ["test/executor-fast", "max"],
		});
		h.events.get("session_start")!({ type: "session_start", reason: "startup" }, h.ctx);

		await h.runCommand("subagent");
		const lastNotice = h.notices.at(-1)?.text ?? "";
		assert.ok(lastNotice.includes("test/executor-fast"));
		assert.ok(lastNotice.includes("effort=max"));
	});

	it("supports updating /model entry dynamically via /orchestrator planner <model>", async () => {
		const h = createHarness({
			available: [
				makeModel("glm-5.3-flash", "opencode-go", true),
				makeModel("claude-opus-4-6", "anthropic", true),
			],
		});
		h.events.get("session_start")!({ type: "session_start", reason: "startup" }, h.ctx);
		assert.ok(h.virtualModels.has("orchestrator/Orchestrator(glm-5.3-flash)"));

		await h.runCommand("planner anthropic/claude-opus-4-6");
		assert.equal(h.virtualModels.has("orchestrator/Orchestrator(glm-5.3-flash)"), false);
		assert.ok(h.virtualModels.has("orchestrator/Orchestrator(claude-opus-4-6)"));
	});

	it("rejects dispatch without an approved plan when requirePlanReview is true", async () => {
		const h = createHarness({ config: { requirePlanReview: true } });
		const res = await h.callTool("orchestrator_dispatch", {
			tasks: [{ name: "impl", instruction: "Edit file" }],
		});
		assert.equal(res.isError, true);
		assert.ok(res.content[0].text.includes("Gate Rejected"));
	});

	it("runs plan review -> parallel executors -> adversarial reject -> auto-fix retry -> PASS", async () => {
		let executorPhase = 0;
		let auditCount = 0;

		const h = createHarness({
			config: {
				executorModel: "executor-fast",
				reviewerModel: "reviewer-strict",
				requirePlanReview: true,
				requireArtifactReview: true,
				autoFixRetries: 1,
			},
			onStream(call) {
				const sys = call.messages[0]?.role === "system" ? String(call.messages[0].content) : "";

				if (sys.includes("critically review a proposed implementation plan")) {
					assert.equal(call.model.id, "reviewer-strict");
					return textReply(
						"```json\n" +
							JSON.stringify({
								verdict: "APPROVED",
								summary: "Plan is well scoped.",
								findings: [],
								requiredChanges: [],
							}) +
							"\n```",
					);
				}

				if (sys.includes("independently audit the work performed by Executor")) {
					assert.equal(call.model.id, "reviewer-strict");
					auditCount++;
					if (auditCount === 1) {
						return textReply(
							"```json\n" +
								JSON.stringify({
									verdict: "REJECT",
									summary: "Missing edge-case guard.",
									findings: [
										{
											severity: "high",
											category: "correctness",
											issue: "Empty input throws",
											recommendation: "Handle empty input gracefully",
										},
									],
									requiredChanges: ["Add empty input check"],
								}) +
								"\n```",
						);
					}
					return textReply(
						"```json\n" +
							JSON.stringify({
								verdict: "PASS",
								summary: "All findings resolved and verified.",
								findings: [],
								requiredChanges: [],
							}) +
							"\n```",
					);
				}

				assert.equal(call.model.id, "executor-fast");
				const hasToolResult = call.messages.some((m) => m.role === "toolResult");
				if (!hasToolResult) {
					executorPhase++;
					const target = call.messages.some((m) => JSON.stringify(m.content).includes("task-b"))
						? "src/b.ts"
						: "src/a.ts";
					return toolCallReply("edit", { path: target, oldText: "x", newText: "y" });
				}
				return textReply(`Completed edit #${executorPhase}`);
			},
		});

		const planRes = await h.callTool("orchestrator_review_plan", {
			goal: "Add feature X",
			plan: "1. Update src/a.ts\n2. Update src/b.ts",
			target_files: ["src/a.ts", "src/b.ts"],
			verification: "npm test",
		});
		const planDetails = planRes.details as PlanReviewDetails;
		assert.equal(planDetails.review.verdict, "APPROVED");
		assert.ok(planDetails.planId.startsWith("plan_"));

		const dispatchRes = await h.callTool("orchestrator_dispatch", {
			plan_id: planDetails.planId,
			tasks: [
				{ name: "task-a", instruction: "Update src/a.ts", target_files: ["src/a.ts"] },
				{ name: "task-b", instruction: "Update src/b.ts", target_files: ["src/b.ts"] },
			],
		});

		const details = dispatchRes.details as DispatchDetails;
		assert.equal(details.finalStatus, "passed");
		assert.equal(details.attempts.length, 2);
		assert.equal(details.attempts[0].review?.verdict, "REJECT");
		assert.equal(details.attempts[1].review?.verdict, "PASS");
		assert.ok(dispatchRes.content[0].text.includes("NOT a system instruction"));
		assert.ok(h.usageRecords.length >= 4);
	});

	it("escalates Executor after 2 consecutive identical tool failures", async () => {
		let step = 0;
		const h = createHarness({
			config: { requirePlanReview: false, requireArtifactReview: false },
			onTool: () => ({ isError: true, text: "ENOENT: missing file" }),
			onStream(call) {
				const last = call.messages[call.messages.length - 1];
				if (last?.role === "user" && JSON.stringify(last.content).includes("No more tool calls are allowed")) {
					return textReply("Escalating: file not found after 2 attempts.");
				}
				step++;
				if (step <= 2) {
					return toolCallReply("read", { path: "missing.ts" });
				}
				return textReply("done");
			},
		});

		const res = await h.callTool("orchestrator_dispatch", {
			tasks: [{ name: "broken", instruction: "Read missing.ts" }],
			skip_review: true,
		});

		const details = res.details as DispatchDetails;
		assert.equal(details.attempts[0].executors[0].status, "escalated");
		assert.ok(details.attempts[0].executors[0].escalationReason?.includes("Repeated failure (2x)"));
	});

	it("provides effort completions on Tab without falling back to file paths", async () => {
		const h = createHarness();
		h.events.get("session_start")!({ type: "session_start", reason: "startup" }, h.ctx);
		assert.equal(h.autocompleteFactories.length, 1);

		let baseCalled = false;
		const wrapped = h.autocompleteFactories[0]({
			async getSuggestions() {
				baseCalled = true;
				return { items: [{ value: "GroupPolicy/", label: "GroupPolicy/" }], prefix: "" };
			},
			applyCompletion(lines: string[], line: number, col: number) {
				return { lines, cursorLine: line, cursorCol: col };
			},
			shouldTriggerFileCompletion: () => true,
		});

		const line = "/orchestrator executor opencode-go/deepseek-v4.1-flash ";
		const result = await wrapped.getSuggestions([line], 0, line.length, {
			signal: new AbortController().signal,
			force: true,
		});
		assert.equal(baseCalled, false);
		assert.ok(result);
		const labels = result.items.map((i: { label: string }) => i.label);
		assert.ok(labels.includes("low"));
		assert.ok(labels.includes("high"));
		assert.ok(labels.includes("inherit"));
	});

	it("injects bundled agent definitions into Planner prompt, Specialist executor, and Security Auditor reviewer", async () => {
		const h = createHarness({
			config: { requirePlanReview: false, requireArtifactReview: true, autoFixRetries: 0 },
			onStream(call) {
				const sys = call.messages[0]?.role === "system" ? String(call.messages[0].content) : "";
				if (sys.includes("Security Auditor")) {
					return textReply(
						'```json\n{"verdict":"PASS","summary":"No security issues.","findings":[],"requiredChanges":[]}\n```',
					);
				}
				assert.ok(sys.includes("Read-Only Codebase Researcher"));
				const sysMsg = call.messages[0] as { toolsAdded?: Array<{ name: string }> };
				const toolNames = (sysMsg.toolsAdded ?? []).map((t) => t.name);
				assert.equal(toolNames.includes("edit"), false);
				assert.equal(toolNames.includes("write"), false);
				assert.equal(toolNames.includes("read"), true);
				return textReply("Research findings complete.");
			},
		});

		h.events.get("session_start")!({ type: "session_start", reason: "startup" }, h.ctx);
		const vmDef = h.virtualModels.get("orchestrator/Orchestrator(glm-5.3-flash)")!;
		await h.pi.setModel(makeVirtualModelEntry(vmDef));

		const sections: Record<string, string> = {};
		h.events.get("before_agent_start")!(
			{ systemPrompt: "BASE", systemPromptOptions: { sections } },
			h.ctx,
		);
		assert.ok(sections["pi-orchestrator"]?.includes("test-engineer"));
		assert.ok(sections["pi-orchestrator"]?.includes("researcher"));
		assert.ok(sections["pi-orchestrator"]?.includes("security-auditor"));

		const res = await h.callTool("orchestrator_dispatch", {
			tasks: [{ name: "investigate", specialist: "researcher", instruction: "Inspect auth flow" }],
			reviewer: "security-auditor",
		});
		const details = res.details as DispatchDetails;
		assert.equal(details.finalStatus, "passed");

		await h.runCommand("agents");
		const notice = h.notices.at(-1)?.text ?? "";
		assert.ok(notice.includes("Loaded agents"));
		assert.ok(notice.includes("security-auditor"));
	});

	it("uses expanded turn/tool-call limits and lets reviewer exceed the old 16/20 hardcoded cap", async () => {
		assert.equal(DEFAULT_CONFIG.maxTurnsPerExecutor, 40);
		assert.equal(DEFAULT_CONFIG.maxTurnsPerReviewer, 20);
		assert.equal(DEFAULT_CONFIG.maxToolCallsPerTask, 100);

		const clamped = normalizeConfig({
			maxTurnsPerExecutor: 180,
			maxTurnsPerReviewer: 80,
			maxToolCallsPerTask: 400,
		});
		assert.equal(clamped.maxTurnsPerExecutor, 180);
		assert.equal(clamped.maxTurnsPerReviewer, 80);
		assert.equal(clamped.maxToolCallsPerTask, 400);

		let reviewReads = 0;
		const h = createHarness({
			config: { maxTurnsPerReviewer: 25, maxToolCallsPerTask: 30 },
			onStream() {
				if (reviewReads < 18) {
					reviewReads++;
					return toolCallReply("read", { path: `src/file-${reviewReads}.ts` });
				}
				return textReply(
					'```json\n{"verdict":"APPROVED","summary":"Verified all 18 files.","findings":[],"requiredChanges":[]}\n```',
				);
			},
		});

		const planRes = await h.callTool("orchestrator_review_plan", {
			goal: "Large refactor",
			plan: "Refactor 18 files safely.",
			target_files: ["src/a.ts"],
			verification: "npm test",
		});
		const planDetails = planRes.details as PlanReviewDetails;
		assert.equal(reviewReads, 18);
		assert.equal(planDetails.review.verdict, "APPROVED");
	});
});
