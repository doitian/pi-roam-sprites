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

it("gives each cron job a folder of its own, in its project's when that is listed", () => {
	const job = { schedule: "0 6 * * *", prompt: "Hi." };
	const cron = {
		a: { ...job, project: "bots" },
		b: { ...job, project: "bots" },
		c: job,
		d: { ...job, folder: "~/here" },
	};
	const { triggers } = checked({ ...least, projects: [{ name: "bots", folder: "~/bots" }], cron }, "/");
	const folders = Object.values(triggers.cron).map(({ folder }) => folder.replace("/home/sprite/", ""));
	assert.deepEqual(folders, ["bots/a", "bots/b", "cron/c", "here"]);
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
