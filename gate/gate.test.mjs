// The gate as a process: signed GitHub events and hooks become jobs once, everything else is turned away.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, it } from "node:test";
import { promisify } from "node:util";

import { problemsOf } from "./triggers.mjs";

const GATE = new URL("./gate.mjs", import.meta.url).pathname;
const PORT = 18_081;
const triggers = {
	github: [{ repos: ["me/app"], events: ["issues.opened", "push"], prompt: "Triage it.", session: "{repo}#{number}" }],
	hooks: {
		ci: {
			prompt: "Look at the build.",
			initialPrompt: "You watch builds.",
			folder: "/work",
			project: "ops",
			session: "CI {branch}",
			model: "m-1",
			effort: "high",
		},
	},
	cron: { morning: { schedule: "0 9 * * *", prompt: "Good morning." } },
};
let root;
let env;
const gates = [];

const issue = (association) => ({
	action: "opened",
	repository: { full_name: "me/app" },
	sender: { login: "ann" },
	issue: {
		number: 7,
		title: "It broke",
		body: "Help",
		html_url: "https://github.com/me/app/issues/7",
		author_association: association,
	},
});

async function start(mode, port, extra = {}) {
	const gate = spawn(process.execPath, [GATE, mode], { env: { ...env, PORT: String(port), ...extra } });
	gates.push(gate);
	// It ends before it listens when a gate of an interrupted run still has the port.
	await new Promise((resolve, reject) => {
		gate.stdout.once("data", resolve);
		gate.once("exit", (code) => reject(new Error(`the gate ended (${code}): is port ${port} taken?`)));
	});
}

async function github(payload, { event = "issues", delivery = "d1", secret = "s3cret" } = {}) {
	const body = JSON.stringify(payload);
	const answer = await fetch(`http://127.0.0.1:${PORT}/github`, {
		method: "POST",
		body,
		headers: {
			"content-type": "application/json",
			"x-github-event": event,
			"x-github-delivery": delivery,
			"x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
		},
	});
	return [answer.status, (await answer.text()).trim()];
}

const inbox = async () => (await readdir(join(root, "inbox"))).filter((name) => !name.startsWith("."));

before(async () => {
	root = await mkdtemp(join(tmpdir(), "gate-"));
	env = { ...process.env, ROAM_SPRITE_HOME: root };
	await writeFile(join(root, "triggers.json"), JSON.stringify(triggers));
	await writeFile(join(root, "secrets.json"), JSON.stringify({ github: "s3cret", hooks: { ci: "h00k" } }));
	await start("hooks", PORT);
});
beforeEach(async () => {
	for (const folder of ["inbox", "done"])
		for (const name of await readdir(join(root, folder))) await rm(join(root, folder, name));
});
after(async () => {
	for (const gate of gates) gate.kill();
	await rm(root, { recursive: true, force: true });
});

it("queues a signed event of a trusted author once, also when it was done", async () => {
	assert.deepEqual(await github(issue("OWNER")), [202, "queued"]);
	const [name] = await inbox();
	const job = JSON.parse(await readFile(join(root, "inbox", name), "utf8"));
	assert.equal(job.title, "me/app#7 issues.opened");
	assert.equal(job.session, "me/app#7");
	assert.match(job.text, /^Triage it\.[\s\S]*It broke/);
	await rename(join(root, "inbox", name), join(root, "done", name));
	assert.deepEqual(await github(issue("OWNER")), [202, "already queued"]);
	assert.deepEqual(await inbox(), []);
});

it("ignores strangers, other repositories and events without a known author", async () => {
	assert.deepEqual(await github(issue("NONE")), [202, "ignored"]);
	assert.deepEqual(await github({ ...issue("OWNER"), repository: { full_name: "me/other" } }), [202, "ignored"]);
	assert.deepEqual(await inbox(), []);
});

it("takes a push, which needs write access, into a session of its own: it has no number", async () => {
	const push = { repository: { full_name: "me/app" }, ref: "refs/heads/main", sender: { login: "ann" } };
	assert.deepEqual(await github(push, { event: "push" }), [202, "queued"]);
	const [name] = await inbox();
	assert.equal(JSON.parse(await readFile(join(root, "inbox", name), "utf8")).session, undefined);
});

it("refuses a bad signature, a bad delivery id and other paths", async () => {
	assert.equal((await github(issue("OWNER"), { secret: "wrong" }))[0], 401);
	assert.equal((await github(issue("OWNER"), { delivery: "../x" }))[0], 400);
	const unsigned = await fetch(`http://127.0.0.1:${PORT}/github`, { method: "POST", body: "{}" });
	assert.equal(unsigned.status, 401);
	assert.equal((await fetch(`http://127.0.0.1:${PORT}/`)).status, 404);
	assert.deepEqual(await inbox(), []);
});

it("takes a hook with its secret only", async () => {
	const call = (name, secret) =>
		fetch(`http://127.0.0.1:${PORT}/hook/${name}`, {
			method: "POST",
			body: '{"ok":false,"branch":"main"}',
			headers: { "x-hook-secret": secret },
		});
	assert.equal((await call("ci", "nope")).status, 401);
	assert.equal((await call("constructor", "h00k")).status, 401);
	assert.equal((await call("ci", "h00k")).status, 202);
	const names = await inbox();
	assert.equal(names.length, 1);
	const job = JSON.parse(await readFile(join(root, "inbox", names[0]), "utf8"));
	assert.equal(job.project, "ops");
	assert.equal(job.initial, "You watch builds.");
	assert.match(job.text, /^Look at the build\./);
	assert.deepEqual([job.session, job.model, job.effort, job.provider], ["CI main", "m-1", "high", undefined]);
});

it("queues a schedule and ends once its session started", async () => {
	const run = promisify(execFile)(process.execPath, [GATE, "cron", "morning"], { env });
	let names = [];
	while (names.length === 0) names = await inbox();
	await rename(join(root, "inbox", names[0]), join(root, "done", names[0]));
	assert.match((await run).stdout, /^started cron-morning-/);
});

it("names what is wrong with a config", () => {
	assert.deepEqual(problemsOf(triggers), []);
	const wrong = { github: [{ prompt: "x", effort: "ultra" }], hooks: { a: { provider: "Radius" } } };
	assert.deepEqual(problemsOf(wrong), [
		"github[0]: effort is one of off, minimal, low, medium, high, xhigh, max",
		"hooks.a has no prompt",
		"hooks.a: provider needs a model",
	]);
});

it("sends the browser to Radius once this Pi is online there", async () => {
	let status = "offline";
	const plugin = createServer((request, response) => {
		const answers = {
			"/radius-status": { status: "signedIn", server: "srv" },
			"/radius-pis": { kind: "pis", organization: { id: "org_1" }, pis: [{ server: "srv", status }] },
		};
		response.end(JSON.stringify(answers[request.url]));
	});
	await start("wake", PORT + 1, { ROAM_SPRITE_SETTLE_MS: "0" });
	const open = () => fetch(`http://127.0.0.1:${PORT + 1}/`, { redirect: "manual" });
	assert.match(await (await open()).text(), /Waking your Pi/);
	await new Promise((resolve) => plugin.listen(join(root, "plugin.sock"), resolve));
	assert.match(await (await open()).text(), /Waking your Pi/);
	status = "online";
	const answer = await open();
	assert.equal(answer.status, 302);
	assert.equal(answer.headers.get("location"), "https://radius.earendil.com/pi/org_1/srv");
	plugin.close();
});
