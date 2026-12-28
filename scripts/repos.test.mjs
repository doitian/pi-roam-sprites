import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { pathToFileURL } from "node:url";
import { stateOf, sync } from "./repos.mjs";

let root;
let origin;
let repo;
const git = (cwd, ...args) =>
	execFileSync(
		"git",
		[
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.com",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{ cwd, stdio: "pipe" },
	);
function commit(cwd, file, text) {
	writeFileSync(join(cwd, file), text);
	git(cwd, "add", file);
	git(cwd, "commit", "-qm", text);
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "repos-"));
	origin = join(root, "origin");
	mkdirSync(origin);
	git(origin, "init", "-qb", "main");
	commit(origin, "a", "one");
	repo = { path: join(root, "deep", "clone"), url: pathToFileURL(origin).href };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const text = () => readFileSync(join(repo.path, "a"), "utf8");

it("clones what is missing, pulls what is there, and has nothing to do then", () => {
	assert.equal(stateOf(repo).does, "clone");
	assert.ok(!existsSync(repo.path));
	assert.equal(sync(repo).does, "clone");
	assert.equal(stateOf(repo).does, "none");
	commit(origin, "a", "two");
	assert.equal(stateOf(repo).does, "pull");
	assert.equal(text(), "one");
	assert.equal(sync(repo).does, "pull");
	assert.equal(text(), "two");
	assert.equal(sync(repo).does, "none");
});

it("takes the branch named, also when it changes", () => {
	git(origin, "switch", "-qc", "next");
	commit(origin, "a", "next");
	git(origin, "switch", "-q", "main");
	sync(repo);
	assert.equal(text(), "one");
	repo.branch = "next";
	assert.equal(sync(repo).does, "pull");
	assert.equal(text(), "next");
	assert.match(stateOf({ ...repo, branch: "gone" }).problem, /no branch gone/);
});

it("follows a history written anew, but not over work of its own", () => {
	sync(repo);
	const anew = (value) => {
		git(origin, "checkout", "-q", "--orphan", "new");
		commit(origin, "a", value);
		git(origin, "branch", "-M", "new", "main");
	};
	anew("rewritten");
	writeFileSync(join(repo.path, "notes"), "untracked");
	assert.equal(sync(repo).does, "pull");
	assert.equal(text(), "rewritten");
	assert.equal(readFileSync(join(repo.path, "notes"), "utf8"), "untracked");
	assert.equal(stateOf(repo).does, "none");
	commit(origin, "a", "and on");
	assert.equal(sync(repo).does, "pull");
	assert.equal(text(), "and on");

	anew("again");
	writeFileSync(join(repo.path, "a"), "mine");
	assert.match(sync(repo).problem, /of its own/);
	assert.equal(text(), "mine");
	git(repo.path, "commit", "-qam", "mine");
	assert.match(sync(repo).problem, /of its own/);
	assert.equal(text(), "mine");
});

it("leaves work in a clone alone, and another folder or clone too", () => {
	sync(repo);
	writeFileSync(join(repo.path, "a"), "mine");
	commit(origin, "a", "two");
	assert.match(sync(repo).problem, /^pull failed/);
	assert.equal(text(), "mine");
	git(repo.path, "commit", "-qam", "mine");
	assert.match(sync(repo).problem, /^pull failed/);
	assert.equal(text(), "mine");
	assert.match(stateOf({ ...repo, url: "https://example.com/x.git" }).problem, /clone of file/);
	const plain = join(root, "plain");
	mkdirSync(plain);
	assert.equal(stateOf({ ...repo, path: plain }).does, "clone");
	writeFileSync(join(plain, "x"), "");
	assert.match(stateOf({ ...repo, path: plain }).problem, /no clone/);
});
