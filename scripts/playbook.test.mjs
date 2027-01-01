import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { parse } from "yaml";
import { checked, readPlaybook } from "./playbook.mjs";

const least = { org: "acme" };

const example = new URL("../playbook.example/playbook.yaml", import.meta.url).pathname;

it("reads the example, with its triggers in use too", () => {
	const text = readFileSync(example, "utf8");
	const at = text.indexOf("cron: {}");
	const triggersOnly = text
		.slice(at)
		.replace(/^(cron|github|hooks): (\{\}|\[\])$/gm, "$1:")
		.replace(/^#( {2})/gm, "$1");
	const inUse = parse(text.slice(0, at) + triggersOnly);
	const { triggers } = checked(inUse, dirname(example));
	assert.match(triggers.cron.morning.initialPrompt, /^Every weekday/);
	assert.deepEqual(
		[triggers.cron.morning.folder, triggers.github.length, Object.keys(triggers.hooks)],
		["/home/sprite/bots/morning", 1, ["ci"]],
	);

	const book = readPlaybook(example);
	assert.deepEqual(
		[book.org, book.sprite, book.spendLimit, book.triggers.timezone],
		["my-org", "roam", 20, "Europe/London"],
	);
	assert.deepEqual(book.projects, [{ name: "bots", folder: "/home/sprite/bots" }]);
	assert.equal(book.files[0].path, "/home/sprite/.config/pi/AGENTS.md");
});

it("fills in the defaults and the home folder", () => {
	const cron = { daily: { schedule: "0 6 * * *", prompt: "Hi.", folder: "~/bots" } };
	const book = checked({ ...least, cron, files: { "~/a": { text: "x", mode: "0600" } } }, "/");
	assert.equal(book.sprite, "roam");
	assert.equal(book.triggers.cron.daily.folder, "/home/sprite/bots");
	assert.deepEqual(book.files, [{ path: "/home/sprite/a", text: "x", mode: 0o600 }]);
});

it("takes public repositories only, at a path below ~", () => {
	const repos = { "~/code/x/": "https://github.com/a/b.git", "~/y": { url: "https://example.com/y", branch: "next" } };
	assert.deepEqual(checked({ ...least, repos }, "/").repos, [
		{ path: "/home/sprite/code/x", url: "https://github.com/a/b.git", branch: undefined },
		{ path: "/home/sprite/y", url: "https://example.com/y", branch: "next" },
	]);
	const short = { "~/a": "octo-cat/hello.js", "~/b": { url: "a/b.git", branch: "x" } };
	assert.deepEqual(
		checked({ ...least, repos: short }, "/").repos.map(({ url }) => url),
		["https://github.com/octo-cat/hello.js.git", "https://github.com/a/b.git"],
	);
	for (const url of [
		"a",
		"a/b/c",
		"../b",
		"git@github.com:a/b.git",
		"https://token@github.com/a/b.git",
		"file:///etc",
		"--upload-pack=x",
	])
		assert.throws(() => checked({ ...least, repos: { "~/x": url } }, "/"), /public repository/);
	assert.throws(() => checked({ ...least, repos: { "/etc/x": "https://github.com/a/b" } }, "/"), /below ~/);
});

it("takes plugins from folders, npm and git", () => {
	const plugins = ["~/code/x/plugins/y", "npm:@acme/tool@1.2.0", "git:github.com/a/b"];
	assert.deepEqual(checked({ ...least, plugins }, "/").plugins, [
		"/home/sprite/code/x/plugins/y",
		...plugins.slice(1),
	]);
	for (const source of ["y", "/etc/y", "--yes", "~/../y", "npm:a b"])
		assert.throws(() => checked({ ...least, plugins: [source] }, "/"), /is no ~\/folder/);
});

it("takes what to notify of", () => {
	assert.deepEqual(checked(least, "/").notify, []);
	assert.deepEqual(checked({ ...least, notify: { pushover: true, on: ["sign-in"] } }, "/").notify, ["sign-in"]);
	assert.throws(
		() => checked({ ...least, notify: { on: ["signin"] } }, "/"),
		/pushover: true[\s\S]*sign-in, failed-job/,
	);
});

it("reads prompts from files beside the playbook", () => {
	const folder = mkdtempSync(join(tmpdir(), "playbook-"));
	writeFileSync(join(folder, "rules.md"), "# Rules\n\nBe brief.\n");
	const hooks = { ci: { initialPrompt: { from: "rules.md" }, prompt: "Look." } };
	assert.equal(checked({ ...least, hooks }, folder).triggers.hooks.ci.initialPrompt, "# Rules\n\nBe brief.");
	assert.throws(
		() => checked({ ...least, hooks: { ci: { prompt: { from: "gone.md" } } } }, folder),
		/there is no .*gone\.md/,
	);
	rmSync(folder, { recursive: true });
});

it("names all that is wrong at once, a misspelt key too", () => {
	const wrong = {
		org: "My Org",
		label: ["x"],
		timezone: "Mars/Base",
		files: { "/etc/passwd": "x", "~/b": { from: "no-such-file" }, "~/../c": "x" },
		cron: { daily: { shedule: "0 6 * * *", prompt: "Hi." } },
	};
	assert.throws(
		() => checked(wrong, "/"),
		({ message }) =>
			[
				/label is not known/,
				/org:/,
				/Mars\/Base/,
				/\/etc\/passwd/,
				/no-such-file/,
				/\.\.\/c/,
				/cron\.daily\.shedule is not known/,
				/five fields/,
			].every((problem) => problem.test(message)),
	);
});
