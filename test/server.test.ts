// The plugin on a real server: a queued job becomes a session whose agent has the input, once.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	sessionOf,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { ConversationChoice, ROOT_MAIN, SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { offered } from "../plugin/model.ts";
import { Spool } from "../plugin/spool.ts";

const PLUGIN = fileURLToPath(new URL("../plugin", import.meta.url));

let root: string;
let t: TestServer;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "rs-"));
	process.env.ROAM_SPRITE_HOME = root;
	t = await testServer({ plugins: [PLUGIN] }, context);
});
afterEach(async () => {
	await t?.close(context);
	await rm(root, { recursive: true, force: true });
});

const names = (folder: string) => readdir(join(root, folder)).catch(() => [] as string[]);

async function waitFor(check: () => Promise<boolean>): Promise<void> {
	for (let i = 0; i < 300; i++) {
		if (await check()) return;
		await sleep(100);
	}
	throw new Error(`timed out; failed/: ${await names("failed")}`);
}

const ask = (path: string) =>
	new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
		request({ socketPath: join(root, "plugin.sock"), path }, async (answer) => {
			let text = "";
			for await (const part of answer) text += part;
			resolve({ status: answer.statusCode, text });
		})
			.on("error", reject)
			.end();
	});

/** Pi's id. */
const piOf = () => t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);

async function put(name: string, job: object): Promise<void> {
	await waitFor(async () => (await names(".")).includes("plugin.sock"));
	await writeFile(join(root, "inbox", `.${name}`), JSON.stringify(job));
	await rename(join(root, "inbox", `.${name}`), join(root, "inbox", name));
	// As the gate does: without it nobody looks.
	assert.equal((await ask("/drain")).status, 200);
}

it("starts a session for a job and moves the job to done", async () => {
	await put("a.json", { id: "a", from: "GitHub", title: "me/app#7", text: "Triage it.", folder: root });
	await waitFor(async () => (await names("done")).includes("a.json"));
	assert.deepEqual(await names("inbox"), []);
	assert.equal(await readFile(join(root, "sessions.json"), "utf8"), "[]");
});

it("gives the jobs of one session name to one session, and to a new one once it was archived", async () => {
	const job = { from: "GitHub", title: "me/app#7 issues.opened", session: "me/app#7" };
	const session = async () => {
		const names = new Map<string, WorkspaceId>(JSON.parse(await readFile(join(root, "sessions.json"), "utf8")));
		return names.get("me/app#7") as WorkspaceId;
	};
	const done = (name: string) => waitFor(async () => (await names("done")).includes(name));
	await put("b.json", { ...job, id: "b", text: "It broke." });
	await done("b.json");
	const first = await session();
	await put("a.json", { ...job, id: "a", text: "Here is a log." });
	await done("a.json");
	assert.equal(await session(), first);
	const said = await t.host.root(async (ctx) => {
		const read = await (await ctx.get(SessionControl, { session: sessionOf(first) })).answer({}, ctx);
		return read.state;
	}, context);
	assert.ok(["working", "idle"].includes(said));

	const person = await owner(t, context);
	await (await t.client(person, context)).root(async (ctx) => {
		const pi = await ctx.get(Workspace, { workspace: await piOf() });
		await withTicks(pi, "move")?.archiveWorkspace({ workspace: first, archived: true }, ctx);
	}, context);
	await put("c.json", { ...job, id: "c", text: "Again." });
	await done("c.json");
	assert.notEqual(await session(), first);
});

it("sets a trigger's model and effort on its session, also on one already there", async () => {
	await t.close(context);
	t = await testServer({ plugins: [PLUGIN, TEST_MODEL_PROVIDER] }, context);
	const by = await owner(t, context);
	await testModelProvider(t, { workspace: await piOf(), by, name: "Mine", script: ["ok"] }, context);
	await waitFor(async () => (await t.host.root(offered, context)).length === 2);
	assert.deepEqual(JSON.parse((await ask("/models")).text)[0], { model: "faux-1", provider: "Mine", efforts: false });

	const done = (name: string) => waitFor(async () => (await names("done")).includes(name));
	const job = { from: "x", title: "x", text: "x", session: "s" };
	const choice = async () => {
		const [[, session]] = JSON.parse(await readFile(join(root, "sessions.json"), "utf8"));
		const conversation = ROOT_MAIN;
		return t.host.root(async (ctx) => {
			const now = (await ctx.get(ConversationChoice, { session: sessionOf(session), conversation })).model.value;
			return now === null ? null : [now.model, now.thinking];
		}, context);
	};
	await put("a.json", { ...job, id: "a", model: "faux-thinking", effort: "high" });
	await done("a.json");
	assert.deepEqual(await choice(), ["faux-thinking", "high"]);
	// The effort alone keeps the model; neither keeps both.
	await put("b.json", { ...job, id: "b", effort: "low" });
	await done("b.json");
	assert.deepEqual(await choice(), ["faux-thinking", "low"]);
	await put("c.json", { ...job, id: "c" });
	await done("c.json");
	assert.deepEqual(await choice(), ["faux-thinking", "low"]);
	await put("d.json", { ...job, id: "d", model: "faux-1", provider: "Mine" });
	await done("d.json");
	assert.equal((await choice())?.[0], "faux-1");

	// One Pi doesn't have isn't swapped for another: the job waits for its next try.
	await put("e.json", { ...job, id: "e", model: "nope" });
	await sleep(500);
	assert.deepEqual(await names("inbox"), ["e.json"]);
	assert.equal((await choice())?.[0], "faux-1");
});

it("tries a broken job again later, sets it aside with why, and holds up nobody", async () => {
	const spool = new Spool(root, [20, 20]);
	const started: string[] = [];
	await waitFor(async () => (await names(".")).includes("plugin.sock"));
	await t.close(context);
	await writeFile(join(root, "inbox", "z.json"), JSON.stringify({ id: "z" }));
	await sleep(10);
	await writeFile(join(root, "inbox", "b.json"), JSON.stringify({ id: "b", from: "x", title: "x", text: "x" }));
	await sleep(10);
	await writeFile(join(root, "inbox", "a.json"), JSON.stringify({ id: "a", from: "x", title: "x", text: "x" }));
	const drain = () =>
		spool.drain(
			async (job) => void started.push(job.id),
			() => {},
		);
	assert.ok(((await drain()) ?? 0) > 0);
	// In the order they came, not by name.
	assert.deepEqual(started, ["b", "a"]);
	await sleep(25);
	await drain();
	await sleep(25);
	assert.equal(await drain(), undefined);
	assert.match(await readFile(join(root, "failed", "z.json.error.txt"), "utf8"), /has no from/);
});

it("reads the jobs queued before it started", async () => {
	await waitFor(async () => (await names(".")).includes("plugin.sock"));
	await t.close(context);
	await writeFile(
		join(root, "inbox", "early.json"),
		JSON.stringify({ id: "early", from: "GitHub", title: "early", text: "Hi." }),
	);
	t = await testServer({ plugins: [PLUGIN] }, context);
	await waitFor(async () => (await names("done")).includes("early.json"));
});

it("answers the gate's commands, and no other", async () => {
	await waitFor(async () => (await names(".")).includes("plugin.sock"));
	assert.equal(JSON.parse((await ask("/radius-status")).text).status, "signedOut");
	assert.equal((await ask("/owner-link")).status, 404);
	assert.equal((await ask("/stop")).status, 404);
});
