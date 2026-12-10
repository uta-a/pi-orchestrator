import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import type {
	ArtifactReviewDetails,
	DispatchDetails,
	PlanReviewDetails,
	ReviewResult,
} from "./state.ts";

function formatDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

function verdictBadge(verdict: ReviewResult["verdict"], theme: Theme): string {
	if (verdict === "APPROVED" || verdict === "PASS") {
		return theme.fg("success", theme.bold(`✓ ${verdict}`));
	}
	return theme.fg("error", theme.bold(`✗ ${verdict}`));
}

function renderFindings(review: ReviewResult, theme: Theme, expanded: boolean): string[] {
	if (review.findings.length === 0) return [];
	const shown = expanded ? review.findings : review.findings.slice(0, 4);
	const lines = shown.map((f) => {
		const color = f.severity === "critical" || f.severity === "high" ? "error" : f.severity === "medium" ? "warning" : "muted";
		const loc = f.location ? ` (${f.location})` : "";
		return `  ${theme.fg(color, `[${f.severity.toUpperCase()}]`)} ${theme.fg("muted", f.category)}${loc}: ${f.issue}`;
	});
	if (!expanded && review.findings.length > shown.length) {
		lines.push(theme.fg("muted", `  ... +${review.findings.length - shown.length} more findings`));
	}
	return lines;
}

export function renderPlanReviewResult(
	details: PlanReviewDetails | undefined,
	fallbackText: string,
	expanded: boolean,
	theme: Theme,
): Component {
	if (!details) return new Text(fallbackText, 0, 0);
	const { review, planId, goal } = details;
	const lines: string[] = [
		`${verdictBadge(review.verdict, theme)} ${theme.fg("accent", planId)} ${theme.fg("muted", `(${review.model}, ${formatDuration(review.durationMs)})`)}`,
		`${theme.fg("muted", "Goal:")} ${goal}`,
		`${theme.fg("muted", "Summary:")} ${review.summary}`,
		...renderFindings(review, theme, expanded),
	];
	if (review.requiredChanges.length > 0 && expanded) {
		lines.push(theme.fg("warning", "Required changes:"));
		for (const change of review.requiredChanges) {
			lines.push(`  - ${change}`);
		}
	}
	return new Text(lines.join("\n"), 0, 0);
}

export function renderArtifactReviewResult(
	details: ArtifactReviewDetails | undefined,
	fallbackText: string,
	expanded: boolean,
	theme: Theme,
): Component {
	if (!details) return new Text(fallbackText, 0, 0);
	const { review, planId } = details;
	const headerPlan = planId ? ` ${theme.fg("accent", planId)}` : "";
	const lines: string[] = [
		`${verdictBadge(review.verdict, theme)}${headerPlan} ${theme.fg("muted", `(${review.model}, ${formatDuration(review.durationMs)})`)}`,
		`${theme.fg("muted", "Summary:")} ${review.summary}`,
		...renderFindings(review, theme, expanded),
	];
	return new Text(lines.join("\n"), 0, 0);
}

export function renderDispatchResult(
	details: DispatchDetails | undefined,
	fallbackText: string,
	expanded: boolean,
	theme: Theme,
): Component {
	if (!details) return new Text(fallbackText, 0, 0);

	const statusColor =
		details.finalStatus === "passed" || details.finalStatus === "completed_no_review"
			? "success"
			: details.finalStatus === "aborted"
				? "warning"
				: "error";
	const statusIcon =
		details.finalStatus === "passed" || details.finalStatus === "completed_no_review" ? "✓" : "✗";
	const planTag = details.planId ? ` ${theme.fg("accent", details.planId)}` : "";

	const lines: string[] = [
		`${theme.fg(statusColor, theme.bold(`${statusIcon} Dispatch ${details.finalStatus.toUpperCase()}`))}${planTag} ${theme.fg("muted", `(${details.attempts.length} attempt(s), ${formatDuration(details.totalDurationMs)})`)}`,
	];

	for (const attempt of details.attempts) {
		lines.push(theme.fg("muted", `Attempt #${attempt.attempt}:`));
		for (const exec of attempt.executors) {
			const execColor = exec.status === "completed" ? "success" : exec.status === "escalated" ? "warning" : "error";
			const gateBlocks = exec.auditTrail.filter((a) => a.blockedByGate).length;
			const blockInfo = gateBlocks > 0 ? theme.fg("warning", ` · ${gateBlocks} gate block(s)`) : "";
			lines.push(
				`  ${theme.fg(execColor, `[${exec.status}]`)} ${theme.bold(exec.taskName)} ` +
					`${theme.fg("muted", `(${exec.model} · ${exec.toolCalls} calls · ${exec.mutatedFiles.length} file(s) · ${formatDuration(exec.durationMs)})`)}${blockInfo}`,
			);
			if (expanded && exec.mutatedFiles.length > 0) {
				lines.push(theme.fg("muted", `    Files: ${exec.mutatedFiles.join(", ")}`));
			}
			if (exec.escalationReason) {
				lines.push(theme.fg("warning", `    Escalated: ${exec.escalationReason}`));
			}
			if (exec.error) {
				lines.push(theme.fg("error", `    Error: ${exec.error}`));
			}
		}
		if (attempt.review) {
			lines.push(
				`  Audit: ${verdictBadge(attempt.review.verdict, theme)} — ${attempt.review.summary}`,
				...renderFindings(attempt.review, theme, expanded),
			);
		}
	}

	return new Text(lines.join("\n"), 0, 0);
}
