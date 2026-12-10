import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractMutationPath, FileLocks } from "../src/locks.ts";

describe("FileLocks", () => {
	it("prevents concurrent edits to the same file across parallel executors", () => {
		const locks = new FileLocks();
		const p = extractMutationPath("edit", { path: "src/index.ts" }, process.cwd())!;
		assert.ok(p);

		assert.equal(locks.claim("exec-1", p), undefined);
		// Same owner can re-edit
		assert.equal(locks.claim("exec-1", p), undefined);
		// Different owner is blocked
		const conflict = locks.claim("exec-2", p);
		assert.ok(conflict && conflict.includes("File lock conflict"));

		locks.releaseOwner("exec-1");
		assert.equal(locks.claim("exec-2", p), undefined);
	});
});
