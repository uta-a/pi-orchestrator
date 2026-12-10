import type { Usage } from "@earendil-works/pi-ai";

export type Effort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type AgentRole = "main" | "executor" | "reviewer";

export type ReviewVerdict = "APPROVED" | "REJECTED" | "PASS" | "REJECT";

export type FindingSeverity = "critical" | "high" | "medium" | "low";

export interface ReviewFinding {
	severity: FindingSeverity;
	category: string;
	issue: string;
	recommendation: string;
	location?: string;
}

export interface ReviewResult {
	verdict: ReviewVerdict;
	summary: string;
	findings: ReviewFinding[];
	requiredChanges: string[];
	rawOutput: string;
	model: string;
	effort: Effort;
	durationMs: number;
	usage: Usage;
}

export interface PlanSubmission {
	goal: string;
	plan: string;
	targetFiles: string[];
	verification?: string;
	replanIf?: string;
	risks?: string;
}

export interface PlanRecord {
	id: string;
	createdAt: number;
	submission: PlanSubmission;
	status: "approved" | "rejected";
	review: ReviewResult;
}

export interface ToolAuditEntry {
	timestamp: number;
	toolName: string;
	summary: string;
	isError: boolean;
	blockedByGate?: boolean;
	gateReason?: string;
	mutatedPath?: string;
}

export interface ExecutorTaskSpec {
	name: string;
	instruction: string;
	specialist?: string;
	targetFiles?: string[];
	model?: string;
	effort?: Effort;
	maxTurns?: number;
}

export interface ExecutorRunResult {
	taskName: string;
	specialist?: string;
	status: "completed" | "failed" | "aborted" | "escalated";
	output: string;
	error?: string;
	escalationReason?: string;
	model: string;
	effort: Effort;
	turns: number;
	toolCalls: number;
	durationMs: number;
	usage: Usage;
	mutatedFiles: string[];
	auditTrail: ToolAuditEntry[];
}

export interface DispatchAttempt {
	attempt: number;
	executors: ExecutorRunResult[];
	review?: ReviewResult;
}

export interface DispatchDetails {
	kind: "dispatch";
	planId?: string;
	finalStatus: "passed" | "rejected" | "failed" | "aborted" | "completed_no_review";
	attempts: DispatchAttempt[];
	totalDurationMs: number;
}

export interface PlanReviewDetails {
	kind: "plan_review";
	planId: string;
	goal: string;
	review: ReviewResult;
}

export interface ArtifactReviewDetails {
	kind: "artifact_review";
	planId?: string;
	review: ReviewResult;
}

export type OrchestratorToolDetails = DispatchDetails | PlanReviewDetails | ArtifactReviewDetails;

export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
}

export function addUsage(target: Usage, delta?: Partial<Usage>): void {
	if (!delta) return;
	target.input += delta.input ?? 0;
	target.output += delta.output ?? 0;
	target.cacheRead += delta.cacheRead ?? 0;
	target.cacheWrite += delta.cacheWrite ?? 0;
	target.totalTokens += delta.totalTokens ?? (delta.input ?? 0) + (delta.output ?? 0) + (delta.cacheRead ?? 0) + (delta.cacheWrite ?? 0);
	if (delta.cost) {
		target.cost.input += delta.cost.input ?? 0;
		target.cost.output += delta.cost.output ?? 0;
		target.cost.cacheRead += delta.cost.cacheRead ?? 0;
		target.cost.cacheWrite += delta.cost.cacheWrite ?? 0;
		target.cost.total += delta.cost.total ?? 0;
	}
}

export function toolSummary(name: string, args: Record<string, unknown>): string {
	const raw =
		(typeof args.command === "string" && args.command) ||
		(typeof args.path === "string" && args.path) ||
		(typeof args.pattern === "string" && args.pattern) ||
		(typeof args.query === "string" && args.query) ||
		(typeof args.url === "string" && args.url) ||
		"";
	const compact = raw.replace(/\s+/g, " ").trim();
	const clipped = compact.length > 120 ? `${compact.slice(0, 117)}...` : compact;
	return clipped ? `${name}(${clipped})` : name;
}
