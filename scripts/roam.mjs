#!/usr/bin/env node
// Works on the Sprite the playbook names (`playbook.mjs`).
//
//   roam.mjs diff                 what applying would change
//   roam.mjs apply [--overwrite]  makes the Sprite as the playbook says; safe to run again
//   roam.mjs login | restart | status | secrets | models | connectors | upgrade | sessions [delete <id>…] | projects delete <name>
//
// `apply` stops when a file it manages was changed on the Sprite since: bring that into the playbook, or `--overwrite`.
// Pi Roam restarts only when the code in this repository changed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HOME, readPlaybook } from "./playbook.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const GATE = `${HOME}/roam-sprite/gate/gate.mjs`;
const PI = `${HOME}/.local/bin/pi-roam`;
const PREFIX = "roam-";
const CODE = ["gate", "plugin", "config", "scripts/install-on-sprite.sh"];
/** Each service: what `fly sprites services register` takes before `--`, and its command. */
const SERVICES = {
	// Pi starts all the same when the connectors can't be read.
	roam: [["--stop-grace", "20s"], `node ${GATE} connectors; exec ${PI} server`],
	http: [["--port", "8080"], `exec node ${GATE} wake`],
	hooks: [["--port", "8081"], `exec node ${GATE} hooks`],
};

process.on("uncaughtException", (error) => {
	console.error(error.message);
	process.exit(1);
});

const book = readPlaybook();
const { org, sprite, triggers } = book;
const TARGET = ["-o", org, "-s", sprite];
/** Runs `fly sprites`. All it is asked here can be done twice, so a connection that drops is tried again. */
function fly(args, options = {}) {
	for (let tries = 1; ; tries++) {
		try {
			return execFileSync("fly", ["sprites", ...args], {
				encoding: "utf8",
				stdio: ["ignore", "inherit", "inherit"],
				...options,
			});
		} catch (error) {
			if (tries === 3)
				throw new Error(`fly sprites ${args.slice(0, 2).join(" ")} failed (${error.status ?? error.code})`, {
					cause: error,
				});
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
		}
	}
}
const ask = (args, input) => fly(args, { input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "inherit"] });
const run = (script) => fly(["exec", ...TARGET, "--no-port-forward", "--no-stdin", "--", "bash", "-lc", script]);
const quietly = (script) => ask(["exec", ...TARGET, "--no-port-forward", "--no-stdin", "--", "bash", "-lc", script]);
const rows = (value) => (Array.isArray(value) ? value : (Object.values(value ?? {}).find(Array.isArray) ?? []));
const list = (args) => rows(JSON.parse(ask([...args, "--json"])));

/** What the playbook's repositories need (`repos.mjs`); with `sync`, cloned and pulled. */
const repositories = (sync) => (book.repos.length === 0 ? [] : remote({ repos: book.repos, sync }, "repos.mjs"));

/** What the playbook's plugins need (`plugins.mjs`), after doing `step` (`remove`, `install`, `reload`) when given. */
const plugins = (step) => remote({ wanted: book.plugins, step }, "plugins.mjs");

/** Runs `file` on the Sprite with `input`; its answer. */
function remote(input, file = "remote.mjs") {
	const script = `const input = ${JSON.stringify(input)};\n${readFileSync(join(ROOT, "scripts", file), "utf8")}`;
	const answer = ask(
		["exec", ...TARGET, "--no-port-forward", "--stdin", "--", "bash", "-lc", "node --input-type=module -"],
		script,
	);
	return answer.trim() === "" ? undefined : JSON.parse(answer);
}

/** Every file the playbook manages: its own, and those it stands for. */
const files = [
	...book.files,
	{ path: `${HOME}/.roam-sprite/triggers.json`, text: `${JSON.stringify(triggers, null, "\t")}\n`, mode: 0o600 },
	{
		path: `${HOME}/.roam-sprite/notify.json`,
		text: `${JSON.stringify({ on: book.notify, url: `https://http--${sprite}--default--${org}.sprites.app/` }, null, "\t")}\n`,
		mode: 0o600,
	},
	{ path: `${HOME}/.roam-sprite/projects.json`, text: `${JSON.stringify(book.projects, null, "\t")}\n`, mode: 0o600 },
];

/** The hash of all that runs on the Sprite from this repository. */
function codeHash() {
	const hash = createHash("sha256").update(JSON.stringify(SERVICES));
	const add = (path) => {
		const at = join(ROOT, path);
		let entries;
		try {
			entries = readdirSync(at, { withFileTypes: true });
		} catch {
			hash.update(path).update(readFileSync(at));
			return;
		}
		for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1)))
			if (!/^\.|\.test\.mjs$/.test(entry.name)) add(join(path, entry.name));
	};
	for (const path of CODE) add(path);
	return hash.digest("hex");
}

const wanted = Object.entries(triggers.cron).map(([name, { schedule }]) => ({
	name: PREFIX + name,
	when: `${schedule} ${triggers.timezone}`,
	argv: ["bash", "-lc", `exec node ${GATE} cron ${name}`],
}));

/** What the Sprite has now, and how it differs from the playbook. */
function look() {
	const found = list(["list", "-o", org]).find(({ name }) => name === sprite);
	if (found === undefined)
		return {
			exists: false,
			code: true,
			changed: files,
			drifted: [],
			dropped: [],
			labels: book.labels,
			repos: book.repos.map(({ path }) => ({ path, does: "clone" })),
			plugins: { install: book.plugins, remove: [], extra: [] },
			extra: [],
			stale: [],
			missing: wanted,
			live: {},
		};
	const info = JSON.parse(ask(["info", ...TARGET, "--json"]));
	const has = info.labels ?? [];
	const live = remote({ paths: files.map(({ path }) => path) });
	const changed = files.filter(({ path, text }) => live.files[path] !== text);
	// Ours by what they run too: one made by hand for a job is as gone as the job.
	const automations = list(["automations", "list", ...TARGET]).filter(
		({ name, action }) =>
			name.startsWith(PREFIX) || (action.argv ?? []).some((part) => part.includes("gate.mjs cron ")),
	);
	const same = (a, b) =>
		a.name === b.name &&
		`${a.when.expression} ${a.when.timezone}` === b.when &&
		JSON.stringify(a.action.argv) === JSON.stringify(b.argv);
	return {
		exists: true,
		code: live.code !== codeHash(),
		changed,
		drifted: changed.filter(({ path }) => live.changed.includes(path)),
		dropped: live.managed.filter((path) => !files.some((file) => file.path === path)),
		labels: book.labels.filter((label) => !has.includes(label)),
		extra: has.filter((label) => !book.labels.includes(label)),
		spend: book.spendLimit !== undefined && info.spend_limit?.amount_cents !== Math.round(book.spendLimit * 100),
		repos: repositories(false),
		plugins: book.plugins.length + live.plugins.length === 0 ? { install: [], remove: [], extra: [] } : plugins(),
		stale: automations.filter((one) => !wanted.some((other) => same(one, other))),
		missing: wanted.filter((one) => !automations.some((other) => same(other, one))),
		live: live.files,
	};
}

/** Prints what `apply` would do; whether there is anything. */
function show(now, inFull) {
	const lines = [];
	if (!now.exists) lines.push(`create Sprite ${sprite} in ${org}, and install Pi Roam`);
	else if (now.code) lines.push("update the code and restart Pi Roam");
	for (const label of now.labels) lines.push(`add label ${label}`);
	if (now.spend || (!now.exists && book.spendLimit)) lines.push(`spend limit $${book.spendLimit} a month`);
	for (const { path } of now.changed)
		lines.push(`write ${path}${now.drifted.some((file) => file.path === path) ? "  (CHANGED ON THE SPRITE)" : ""}`);
	for (const { path, does } of now.repos) if (does === "clone" || does === "pull") lines.push(`${does} ${path}`);
	for (const source of now.plugins.install) lines.push(`install plugin ${source}`);
	for (const key of now.plugins.remove) lines.push(`remove plugin ${key.replace(/^dir:/, "")}`);
	for (const { name } of now.stale)
		if (!now.missing.some((one) => one.name === name)) lines.push(`remove schedule ${name}`);
	for (const { name, when } of now.missing) lines.push(`schedule ${name}: ${when}`);
	console.log(
		lines.length === 0
			? `${sprite} is as the playbook says.`
			: `${sprite}:\n${lines.map((line) => `  ${line}`).join("\n")}`,
	);
	for (const { path, problem } of now.repos) if (problem) console.log(`  note: ${path} is left as it is: ${problem}`);
	for (const key of now.plugins.extra)
		console.log(`  note: plugin ${key.replace(/^dir:/, "")} was installed by other means; it is left there`);
	for (const label of now.extra)
		console.log(`  note: label ${label} is on the Sprite and not in the playbook; it is left there`);
	for (const path of now.dropped)
		console.log(`  note: ${path} is no longer in the playbook; it is left on the Sprite`);
	if (inFull)
		for (const { path, text } of now.changed) if (now.live[path] !== undefined) compare(path, now.live[path], text);
	return lines.length > 0;
}

function compare(path, before, after) {
	const folder = mkdtempSync(join(tmpdir(), "roam-diff-"));
	try {
		writeFileSync(join(folder, "sprite"), before);
		writeFileSync(join(folder, "playbook"), after);
		console.log(`\n${path}`);
		execFileSync("git", ["--no-pager", "diff", "--no-index", "--word-diff=plain", "-U1", "sprite", "playbook"], {
			cwd: folder,
			stdio: "inherit",
		});
	} catch {
		// `git diff` ends with 1 when the two differ.
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

function install() {
	console.log("Installing");
	const archive = join(tmpdir(), `roam-sprite-${process.pid}.tgz`);
	try {
		execFileSync(
			"tar",
			["--no-xattrs", "--exclude", ".*", "--exclude", "*.test.mjs", "-czf", archive, "-C", ROOT, ...CODE],
			{
				env: { ...process.env, COPYFILE_DISABLE: "1" },
			},
		);
		fly(["file", "push", ...TARGET, archive, "/tmp/roam-sprite.tgz"]);
	} finally {
		rmSync(archive, { force: true });
	}
	run("set -e; d=$(mktemp -d); tar -xzf /tmp/roam-sprite.tgz -C $d; sh $d/scripts/install-on-sprite.sh; rm -rf $d");
}

function startServices() {
	for (const [name, [args, command]] of Object.entries(SERVICES))
		fly(["services", "register", ...TARGET, name, "--restart", "always", ...args, "--", "bash", "-lc", command]);
	for (const name of Object.keys(SERVICES)) fly(["services", "restart", ...TARGET, name]);
	// Only the webhooks' address is public; the wake page keeps Fly.io's sign-in in front.
	fly(["config", "update", ...TARGET, "--url-auth", "sprite", "--public-service", "hooks"]);
}

/** Runs `gate.mjs <command>` once Pi Roam answers. */
async function gate(command) {
	for (let tries = 0; ; tries++) {
		try {
			return quietly(`node ${GATE} ${command} 2>&1`);
		} catch (error) {
			if (tries >= 20) throw new Error(`Pi Roam doesn't answer: ${error.cause?.stdout ?? error.message}`);
			await sleep(3000);
		}
	}
}

async function apply(overwrite) {
	const now = look();
	const any = show(now, false);
	if (now.drifted.length > 0 && !overwrite) {
		console.error(
			"\nStopped, nothing was changed: files above were changed on the Sprite since the last apply. See them with " +
				"`mise run diff`, bring what you want to keep into the playbook, then `mise run apply --overwrite`.",
		);
		process.exitCode = 1;
		return;
	}
	if (any) {
		if (!now.exists)
			fly(["create", "-o", org, sprite, "--skip-console", ...book.labels.flatMap((label) => ["--label", label])]);
		else for (const label of now.labels) fly(["labels", "add", "-o", org, label, sprite]);
		if (now.spend || (!now.exists && book.spendLimit))
			fly(["spend-limit", "set", ...TARGET, String(book.spendLimit)]);
		if (now.code) install();
		// Before the files: one may go in a clone, and git clones into no folder with something in it.
		const pulled = [];
		for (const { path, does, problem } of repositories(true))
			if (does !== "none") {
				if (does === "pull") pulled.push(`${path}/`);
				console.log(problem ? `✗ ${path}: ${problem}` : `✓ ${does === "clone" ? "Cloned" : "Pulled"} ${path}`);
			}
		const tell = ({ does }) => {
			for (const { what, name, problem } of does)
				console.log(problem ? `✗ Plugin ${name} not ${what}: ${problem}` : `✓ Plugin ${what}: ${name}`);
		};
		// Before what was applied is written anew: that says which plugins the playbook had.
		if (now.plugins.remove.length > 0) tell(plugins("remove"));
		remote({
			write: now.changed,
			all: files,
			hooks: Object.keys(triggers.hooks),
			code: codeHash(),
			plugins: book.plugins,
		});
		if (now.code) startServices();
		if (now.plugins.install.length > 0) tell(plugins("install"));
		// Pi takes up new code in a folder only when told.
		if (book.plugins.some((source) => pulled.some((path) => `${source}/`.startsWith(path)))) tell(plugins("reload"));
		for (const { name } of now.stale) fly(["automations", "delete", ...TARGET, name, "--yes"]);
		for (const { name, argv } of now.missing) {
			const { schedule } = triggers.cron[name.slice(PREFIX.length)];
			ask([
				"automations",
				"create",
				...TARGET,
				name,
				"--cron",
				schedule,
				"--timezone",
				triggers.timezone,
				"--timeout",
				"5m",
				"--exec",
				"--",
				...argv,
			]);
			console.log(`✓ Scheduled ${name}`);
		}
		const made = (await gate("projects")).trim();
		if (made !== "") console.log(`✓ Made ${made.split("\n").join(", ")}`);
	}
	await remaining();
}

/** Says what only a person can do yet. */
async function remaining() {
	const todo = [];
	if (book.plugins.length > 0)
		for (const label of plugins().restart)
			todo.push(`restart Pi for the new ${label}, when no agent is at work: mise run restart`);
	const { status } = JSON.parse(await gate("status"));
	if (status !== "signedIn") todo.push("sign Pi in to Radius: mise run login");
	const offered = (await gate("models"))
		.trim()
		.split("\n")
		.map((line) => line.split("\t"));
	const all = [...triggers.github, ...Object.values(triggers.hooks), ...Object.values(triggers.cron)];
	const lacking = new Set(
		all
			.filter(
				({ model, provider }) =>
					model && !offered.some(([id, name]) => id === model && (!provider || name === provider)),
			)
			.map(({ model, provider }) => `${model}${provider ? ` from ${provider}` : ""}`),
	);
	for (const model of lacking) todo.push(`sign in to the provider of ${model}: Pi, Global, Settings`);
	console.log(todo.length === 0 ? "\nReady." : `\nLeft for you:\n${todo.map((one) => `- ${one}`).join("\n")}`);
	const { url } = JSON.parse(ask(["info", ...TARGET, "--json"]));
	console.log(`Your Pi, awake or asleep: ${url}`);
	if (triggers.github.length + Object.keys(triggers.hooks).length > 0)
		console.log(
			`Webhooks: https://hooks--${sprite}--default--${org}.sprites.app/github and /hook/<name> (secrets: mise run secrets)`,
		);
}

const [command, ...args] = process.argv.slice(2);
switch (command) {
	case "diff":
		show(look(), true);
		break;
	case "apply":
		await apply(args.includes("--overwrite"));
		break;
	case "login":
	case "models":
	case "connectors":
		run(`node ${GATE} ${command}`);
		break;
	case "projects":
		if (args[0] !== "delete" || args.length !== 2) throw new Error("usage: roam.mjs projects delete <name>");
		if (book.projects.some(({ name }) => name === args[1]))
			throw new Error(`Take "${args[1]}" out of the playbook first`);
		run(`node ${GATE} projects delete '${args[1].replaceAll("'", "'\\''")}'`);
		break;
	case "sessions":
		if (
			args.length > 0 &&
			(args[0] !== "delete" || args.length < 2 || !args.slice(1).every((id) => /^[0-9a-f-]{36}$/.test(id)))
		)
			throw new Error("usage: roam.mjs sessions [delete <id>…], each id whole as the list shows it");
		run([`node ${GATE} sessions`, ...args].join(" "));
		break;
	case "restart":
		fly(["services", "restart", ...TARGET, "roam"]);
		break;
	case "status":
		fly(["info", ...TARGET]);
		run(`node ${GATE} status`);
		break;
	case "secrets":
		run("cat ~/.roam-sprite/secrets.json");
		break;
	case "upgrade":
		run("curl -fsSL https://pi.dev/roam/install.sh | sh -s -- --upgrade --yes --no-enroll");
		fly(["services", "restart", ...TARGET, "roam"]);
		break;
	default:
		console.error(
			"usage: roam.mjs diff | apply [--overwrite] | login | restart | status | secrets | models | connectors | upgrade | sessions [delete <id>…] | projects delete <name>",
		);
		process.exitCode = 1;
}
