import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AgentDefinition } from "./agents.ts";
import {
	buildArtifactReviewSystemPrompt,
	buildArtifactReviewUserPrompt,
	buildPlanReviewSystemPrompt,
	buildPlanReviewUserPrompt,
} from "./prompts.ts";
import { runSubagent } from "./runner.ts";
import type { OrchestratorConfig } from "./settings.ts";
import type {
	Effort,
	ExecutorRunResult,
	FindingSeverity,
	PlanSubmission,
	ReviewFinding,
	ReviewResult,
	ReviewVerdict,
} from "./state.ts";

const VALID_SEVERITIES = new Set<FindingSeverity>(["critical", "high", "medium", "low"]);

function extractLastJsonBlock(text: string): unknown {
	const fencedMatches = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
	for (let i = fencedMatches.length - 1; i >= 0; i--) {
		const candidate = fencedMatches[i][1]?.trim();
		if (!candidate) continue;
		try {
			return JSON.parse(candidate);
		} catch {
			// Try earlier fenced blocks.
		}
	}

	// Fallback: try parsing the last {...} object in raw output.
	const firstBrace = text.indexOf("{");
	const lastBrace = text.lastIndexOf("}");
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		const slice = text.slice(firstBrace, lastBrace + 1);
		try {
			return JSON.parse(slice);
		} catch {
			// Fall through to fail-closed verdict.
		}
	}

	return undefined;
}

function normalizeVerdict(raw: unknown, mode: "plan" | "artifact"): ReviewVerdict | undefined {
	if (typeof raw !== "string") return undefined;
	const upper = raw.trim().toUpperCase();
	if (mode === "plan") {
		if (upper === "APPROVED" || upper === "PASS" || upper === "APPROVE") return "APPROVED";
		if (upper === "REJECTED" || upper === "REJECT" || upper === "FAIL") return "REJECTED";
	} else {
		if (upper === "PASS" || upper === "APPROVED" || upper === "PASSED") return "PASS";
		if (upper === "REJECT" || upper === "REJECTED" || upper === "FAIL" || upper === "FAILED") return "REJECT";
	}
	return undefined;
}

function normalizeFindings(raw: unknown): ReviewFinding[] {
	if (!Array.isArray(raw)) return [];
	const out: ReviewFinding[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const rawSeverity = typeof rec.severity === "string" ? rec.severity.toLowerCase() : "medium";
		const severity: FindingSeverity = VALID_SEVERITIES.has(rawSeverity as FindingSeverity)
			? (rawSeverity as FindingSeverity)
			: "medium";
		const category = typeof rec.category === "string" && rec.category.trim() ? rec.category.trim() : "general";
		const issue = typeof rec.issue === "string" ? rec.issue.trim() : "";
		const recommendation = typeof rec.recommendation === "string" ? rec.recommendation.trim() : "";
		const location = typeof rec.location === "string" && rec.location.trim() ? rec.location.trim() : undefined;
		if (issue) {
			out.push({ severity, category, issue, recommendation: recommendation || "Resolve this finding.", location });
		}
	}
	return out;
}

export function parseReviewOutput(params: {
	rawOutput: string;
	mode: "plan" | "artifact";
	model: string;
	effort: Effort;
	durationMs: number;
	usage: ReviewResult["usage"];
}): ReviewResult {
	const { rawOutput, mode, model, effort, durationMs, usage } = params;
	const parsed = extractLastJsonBlock(rawOutput);

	if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		const rec = parsed as Record<string, unknown>;
		const verdict = normalizeVerdict(rec.verdict, mode);
		if (verdict) {
			const summary =
				typeof rec.summary === "string" && rec.summary.trim()
					? rec.summary.trim()
					: `${verdict} by Adversarial Reviewer.`;
			const findings = normalizeFindings(rec.findings);
			const requiredChanges = Array.isArray(rec.requiredChanges)
				? rec.requiredChanges.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
				: [];

			// Enforce fail-closed safety: critical/high findings cannot silently pass.
			const hasSevere = findings.some((f) => f.severity === "critical" || f.severity === "high");
			const finalVerdict: ReviewVerdict =
				hasSevere && (verdict === "APPROVED" || verdict === "PASS")
					? mode === "plan"
						? "REJECTED"
						: "REJECT"
					: verdict;

			return {
				verdict: finalVerdict,
				summary,
				findings,
				requiredChanges,
				rawOutput,
				model,
				effort,
				durationMs,
				usage,
			};
		}
	}

	// Fail-closed: malformed reviewer response is treated as REJECTED / REJECT.
	const failVerdict: ReviewVerdict = mode === "plan" ? "REJECTED" : "REJECT";
	return {
		verdict: failVerdict,
		summary: "Adversarial Reviewer did not return a valid structured JSON verdict; failing closed.",
		findings: [
			{
				severity: "high",
				category: "verification",
				issue: "Reviewer output could not be parsed into the required verdict schema.",
				recommendation: "Re-run review or inspect raw reviewer output before proceeding.",
			},
		],
		requiredChanges: ["Re-run adversarial review to obtain a valid structured verdict."],
		rawOutput,
		model,
		effort,
		durationMs,
		usage,
	};
}

export async function runPlanAdversarialReview(params: {
	ctx: ExtensionToolContext;
	runId: string;
	submission: PlanSubmission;
	model: Model<Api>;
	effort: Effort;
	config: OrchestratorConfig;
	agentDefinition?: AgentDefinition;
	signal?: AbortSignal;
	onProgress?: (status: string) => void;
}): Promise<ReviewResult> {
	const { ctx, runId, submission, model, effort, config, agentDefinition, signal, onProgress } = params;
	const res = await runSubagent(ctx, {
		role: "reviewer",
		runId,
		label: `Adversarial Reviewer (${agentDefinition?.name ?? "Plan"})`,
		model,
		effort,
		systemPrompt: buildPlanReviewSystemPrompt(ctx.cwd, agentDefinition),
		userPrompt: buildPlanReviewUserPrompt(submission),
		maxTurns: agentDefinition?.maxTurns ?? config.maxTurnsPerReviewer,
		maxToolCalls: Math.min(config.maxToolCallsPerTask, 16),
		config,
		agentDefinition,
		signal,
		onProgress,
	});

	if (res.status === "aborted") {
		throw new Error("Plan review aborted.");
	}
	if (res.status === "failed" && !res.output) {
		throw new Error(`Adversarial plan review failed: ${res.error ?? "unknown error"}`);
	}

	return parseReviewOutput({
		rawOutput: res.output,
		mode: "plan",
		model: `${model.provider}/${model.id}`,
		effort,
		durationMs: res.durationMs,
		usage: res.usage,
	});
}

export async function runArtifactAdversarialReview(params: {
	ctx: ExtensionToolContext;
	runId: string;
	plan?: PlanSubmission;
	executors: ExecutorRunResult[];
	attempt: number;
	extraNotes?: string;
	model: Model<Api>;
	effort: Effort;
	config: OrchestratorConfig;
	agentDefinition?: AgentDefinition;
	signal?: AbortSignal;
	onProgress?: (status: string) => void;
}): Promise<ReviewResult> {
	const { ctx, runId, plan, executors, attempt, extraNotes, model, effort, config, agentDefinition, signal, onProgress } = params;
	const res = await runSubagent(ctx, {
		role: "reviewer",
		runId,
		label: `Adversarial Reviewer (${agentDefinition?.name ?? `Audit #${attempt}`})`,
		model,
		effort,
		systemPrompt: buildArtifactReviewSystemPrompt(ctx.cwd, agentDefinition),
		userPrompt: buildArtifactReviewUserPrompt({ plan, executors, attempt, extraNotes }),
		maxTurns: agentDefinition?.maxTurns ?? config.maxTurnsPerReviewer,
		maxToolCalls: Math.min(config.maxToolCallsPerTask, 20),
		config,
		agentDefinition,
		signal,
		onProgress,
	});

	if (res.status === "aborted") {
		throw new Error("Artifact review aborted.");
	}
	if (res.status === "failed" && !res.output) {
		throw new Error(`Adversarial artifact review failed: ${res.error ?? "unknown error"}`);
	}

	return parseReviewOutput({
		rawOutput: res.output,
		mode: "artifact",
		model: `${model.provider}/${model.id}`,
		effort,
		durationMs: res.durationMs,
		usage: res.usage,
	});
}

export function formatReviewForModel(title: string, review: ReviewResult, planId?: string): string {
	const lines: string[] = [
		`=== ${title} ===`,
		planId ? `Plan ID: ${planId}` : "",
		`Verdict: ${review.verdict}`,
		`Reviewer Model: ${review.model} (effort: ${review.effort}, ${review.durationMs}ms)`,
		`Summary: ${review.summary}`,
	];

	if (review.findings.length > 0) {
		lines.push("", "Findings:");
		for (const [i, f] of review.findings.entries()) {
			const loc = f.location ? ` (${f.location})` : "";
			lines.push(`  ${i + 1}. [${f.severity.toUpperCase()} / ${f.category}]${loc} ${f.issue}`);
			lines.push(`     Recommendation: ${f.recommendation}`);
		}
	}

	if (review.requiredChanges.length > 0) {
		lines.push("", "Required Changes:");
		for (const [i, change] of review.requiredChanges.entries()) {
			lines.push(`  ${i + 1}. ${change}`);
		}
	}

	return lines.filter((line) => line !== "").join("\n");
}
