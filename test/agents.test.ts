import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { AgentRegistry, filterToolsForDefinition, parseAgentMarkdown } from "../src/agents.ts";

describe("AgentRegistry & bundled agents/*.md", () => {
	it("loads all bundled agents shipped in package agents/ directory", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "pi-orch-home-"));
		const fakeCwd = mkdtempSync(join(tmpdir(), "pi-orch-cwd-"));
		try {
			const registry = new AgentRegistry({ homeDir: fakeHome });
			const loaded = registry.load(fakeCwd, undefined, true);
			const names = loaded.map((d) => d.name).sort();
			assert.deepEqual(names, ["executor", "researcher", "reviewer", "security-auditor", "test-engineer"]);
			assert.equal(registry.find("reviewer")?.role, "reviewer");
			assert.equal(registry.find("security-auditor")?.role, "reviewer");
			assert.equal(registry.find("executor")?.role, "executor");
			assert.equal(registry.find("researcher")?.source, "bundled");
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
			rmSync(fakeCwd, { recursive: true, force: true });
		}
	});

	it("applies override priority: project > user > bundled and warns on malformed files", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "pi-orch-home-"));
		const fakeCwd = mkdtempSync(join(tmpdir(), "pi-orch-cwd-"));
		try {
			const userPiDir = join(fakeHome, ".pi", "agent", "agents");
			const projectDir = join(fakeCwd, ".pi", "agents");
			mkdirSync(userPiDir, { recursive: true });
			mkdirSync(projectDir, { recursive: true });

			writeFileSync(
				join(userPiDir, "executor.md"),
				"---\nname: executor\nrole: executor\ndescription: User executor\neffort: low\n---\nUser prompt body\n",
				"utf8",
			);
			writeFileSync(
				join(projectDir, "executor.md"),
				"---\nname: executor\nrole: executor\ndescription: Project executor\nmodel: anthropic/claude-sonnet-4-6\neffort: high\n---\nProject prompt body\n",
				"utf8",
			);
			writeFileSync(
				join(projectDir, "broken.md"),
				"no frontmatter here",
				"utf8",
			);

			const warnings: string[] = [];
			const registry = new AgentRegistry({ homeDir: fakeHome });
			registry.load(fakeCwd, (w) => warnings.push(w), true);

			const exec = registry.find("executor")!;
			assert.equal(exec.source, "project");
			assert.equal(exec.description, "Project executor");
			assert.equal(exec.model, "anthropic/claude-sonnet-4-6");
			assert.equal(exec.effort, "high");
			assert.equal(exec.prompt, "Project prompt body");
			assert.equal(warnings.length, 1);
			assert.ok(warnings[0].includes("broken.md"));
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
			rmSync(fakeCwd, { recursive: true, force: true });
		}
	});

	it("maps Claude Code tool names and filters disallowedTools accurately", () => {
		const def = parseAgentMarkdown(
			[
				"---",
				"name: custom-analyst",
				"role: executor",
				"description: Read-only analyst",
				"tools: Read, Glob, Bash",
				"disallowedTools: Write, Edit",
				"---",
				"Analyze code only.",
			].join("\n"),
			{ source: "project", filePath: "/tmp/custom-analyst.md" },
		);

		const all = ["read", "find", "grep", "bash", "powershell", "edit", "write"].map(
			(name) => ({ name, description: name, parameters: {} }) as unknown as AgentTool,
		);
		const allowed = filterToolsForDefinition(all, def).map((t) => t.name);
		assert.deepEqual(allowed, ["read", "find", "bash", "powershell"]);
	});
});
