import assert from "node:assert/strict";
import { it } from "node:test";
import { keyOf, planOf } from "./plugins.mjs";

it("knows a source without its version", () => {
	assert.equal(keyOf("/home/sprite/x"), "dir:/home/sprite/x");
	assert.equal(keyOf("npm:@acme/tool@1.2.0"), "npm:@acme/tool");
	assert.equal(keyOf("npm:@acme/tool"), "npm:@acme/tool");
	assert.equal(keyOf("npm:tool@latest"), "npm:tool");
	assert.equal(keyOf("git:github.com/a/b@v1"), "git:github.com/a/b");
});

it("installs what is missing, removes only what the playbook had, and names the rest", () => {
	const there = ["dir:/a", "dir:/old", "npm:by-hand"];
	assert.deepEqual(planOf(["/a", "/b"], ["/a", "/old"], there), {
		install: ["/b"],
		remove: ["dir:/old"],
		extra: ["npm:by-hand"],
	});
	// Taken over by the playbook: there already, and removed only once it is taken out.
	assert.deepEqual(planOf(["/a"], [], ["dir:/a"]), { install: [], remove: [], extra: [] });
	assert.deepEqual(planOf([], ["/gone"], []), { install: [], remove: [], extra: [] });
});

it("installs another version of a package that is there", () => {
	assert.deepEqual(planOf(["npm:t@2"], ["npm:t@1"], ["npm:t"]), { install: ["npm:t@2"], remove: [], extra: [] });
	assert.deepEqual(planOf(["npm:t@2"], ["npm:t@2"], ["npm:t"]).install, []);
});
