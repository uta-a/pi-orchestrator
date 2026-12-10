import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseReviewOutput } from "../src/reviewer.ts";
import { emptyUsage } from "../src/state.ts";

describe("parseReviewOutput", () => {
	it("parses fenced JSON verdict cleanly", () => {
		const raw = [
			"I inspected the plan and files.",
			"```json",
			JSON.stringify({
				verdict: "APPROVED",
				summary: "Plan is clear and safe.",
				findings: [{ severity: "low", category: "scope", issue: "Minor naming note", recommendation: "Keep concise" }],
				requiredChanges: [],
			}),
			"```",
		].join("\n");

		const parsed = parseReviewOutput({
			rawOutput: raw,
			mode: "plan",
			model: "test/reviewer",
			effort: "high",
			durationMs: 120,
			usage: emptyUsage(),
		});

		assert.equal(parsed.verdict, "APPROVED");
		assert.equal(parsed.findings.length, 1);
		assert.equal(parsed.summary, "Plan is clear and safe.");
	});

	it("forces REJECT if high/critical findings exist despite PASS verdict", () => {
		const raw = `\`\`\`json\n${JSON.stringify({
			verdict: "PASS",
			summary: "Looks ok except SQL injection",
			findings: [
				{
					severity: "critical",
					category: "security",
					issue: "Unsanitized SQL interpolation",
					recommendation: "Use parameterized query",
				},
			],
			requiredChanges: ["Parameterize SQL query"],
		})}\n\`\`\``;

		const parsed = parseReviewOutput({
			rawOutput: raw,
			mode: "artifact",
			model: "test/reviewer",
			effort: "high",
			durationMs: 50,
			usage: emptyUsage(),
		});

		assert.equal(parsed.verdict, "REJECT");
	});

	it("fails closed when reviewer output is malformed", () => {
		const parsed = parseReviewOutput({
			rawOutput: "Looks good to me!",
			mode: "artifact",
			model: "test/reviewer",
			effort: "high",
			durationMs: 50,
			usage: emptyUsage(),
		});

		assert.equal(parsed.verdict, "REJECT");
		assert.equal(parsed.findings.length, 1);
	});
});
