// The plugin on a real server: a queued job becomes a session whose agent has the input, once.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it, mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	sessionOf,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import {
	AgentConversation,
	AgentKind,
	type AgentThingId,
	ConversationChoice,
	ROOT_MAIN,
	SessionControl,
} from "@earendil-works/pi-roam/v1/sessions";
import {
	owner,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { offered } from "../plugin/model.ts";
import { Notifier } from "../plugin/notify.ts";
import { inputOf, Spool } from "../plugin/spool.ts";

// The plugin reads these once, as it loads.
process.env.ROAM_SPRITE_WATCH_MS = "200";
process.env.ROAM_SPRITE_SETTLE_MS = "3000";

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
	await put("a.json", {
		id: "a",
		from: "GitHub",
		title: "me/app#7",
		text: "Triage it.",
		folder: join(root, "new", "folder"),
	});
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

it("sends an initial prompt once in a named session, and again once it was archived", async () => {
	await t.close(context);
	t = await testServer({ plugins: [PLUGIN, TEST_MODEL_PROVIDER] }, context);
	const by = await owner(t, context);
	const pi = await piOf();
	await testModelProvider(t, { workspace: pi, by, script: ["ok"] }, context);
	await waitFor(async () => (await t.host.root(offered, context)).length === 2);
	/** Every session's inputs, as its agent has them. */
	const inputs = async () => {
		const client = await t.client(by, context);
		return client.root(async (ctx) => {
			const said: string[] = [];
			for (const session of made) {
				const feed = await ctx.get(AgentConversation, { session: sessionOf(session), conversation: ROOT_MAIN });
				const page = await withTicks(feed, "read")?.entries({ limit: 50, order: "ascending" }, ctx);
				for (const entry of (page?.items ?? []) as EntryRecord[])
					if (entry.kind === "pi.harness.input") said.push(JSON.stringify(entry.model));
			}
			return said;
		}, context);
	};
	const made = new Set<WorkspaceId>();
	const give = async (id: string, job: object) => {
		await put(`${id}.json`, { id, from: "x", title: id, model: "faux-1", ...job });
		await waitFor(async () => (await names("done")).includes(`${id}.json`));
		for (const [, session] of JSON.parse(await readFile(join(root, "sessions.json"), "utf8"))) made.add(session);
	};
	await give("a", { session: "s", initial: "RULES-1", text: "EVENT-a" });
	await give("b", { session: "s", initial: "RULES-1", text: "EVENT-b" });
	// Another trigger's, or an edited one, in the same session.
	await give("c", { session: "s", initial: "RULES-2", text: "EVENT-c" });
	await give("d", { session: "s", initial: "RULES-1", text: "EVENT-d" });
	await waitFor(async () => (await inputs()).length === 4);
	const [a, b, c, d] = await inputs();
	assert.match(a ?? "", /RULES-1\\n\\nEVENT-a/);
	assert.doesNotMatch(b ?? "", /RULES/);
	assert.match(c ?? "", /RULES-2\\n\\nEVENT-c/);
	assert.doesNotMatch(d ?? "", /RULES/);

	// Archived: the next event's session is new, and has it again.
	const [first] = made;
	await (await t.client(by, context)).root(async (ctx) => {
		const here = await ctx.get(Workspace, { workspace: pi });
		await withTicks(here, "move")?.archiveWorkspace({ workspace: first as WorkspaceId, archived: true }, ctx);
	}, context);
	made.clear();
	await give("e", { session: "s", initial: "RULES-1", text: "EVENT-e" });
	await waitFor(async () => (await inputs()).length === 1);
	assert.match((await inputs())[0] ?? "", /RULES-1\\n\\nEVENT-e/);
});

it("puts the initial prompt before each job with a session of its own", () => {
	const job = { id: "a", from: "x", title: "x", text: "EVENT", initial: "RULES" };
	const { text, initial } = inputOf(job, []);
	assert.equal(text, "RULES\n\nEVENT");
	assert.equal(inputOf(job, [initial ?? ""]).text, "RULES\n\nEVENT");
	assert.equal(inputOf({ ...job, session: "s" }, [initial ?? ""]).text, "EVENT");
});

it("makes a session in the project its trigger names, and none when there is no such project", async () => {
	await waitFor(async () => (await names(".")).includes("plugin.sock"));
	const by = { kind: "person", person: (await owner(t, context)).person } as const;
	const pi = await piOf();
	const inner = await t.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const input = { folder: root };
		const { workspace } = await makeWorkspace(things, Project, { workspace: pi, name: "team", input, by }, ctx);
		return (await makeWorkspace(things, Project, { workspace, name: "bots", input, by }, ctx)).workspace;
	}, context);
	await put("a.json", { id: "a", from: "x", title: "a", text: "x", session: "s", project: "team/bots" });
	await waitFor(async () => (await names("done")).includes("a.json"));
	const [[, session]] = JSON.parse(await readFile(join(root, "sessions.json"), "utf8"));
	const info = await t.host.root(
		async (ctx) => (await ctx.get(Workspace, { workspace: session })).info.value,
		context,
	);
	assert.equal(info.present && info.parent, inner);

	await put("b.json", { id: "b", from: "x", title: "b", text: "x", session: "other", project: "nope" });
	await sleep(500);
	assert.deepEqual(await names("inbox"), ["b.json"]);
	assert.equal(JSON.parse(await readFile(join(root, "sessions.json"), "utf8")).length, 1);
});

it("starts a session without a folder in its project's, and without a project in a scratch folder", async () => {
	await waitFor(async () => (await names(".")).includes("plugin.sock"));
	const bots = join(await realpath(root), "bots");
	await writeFile(join(root, "projects.json"), JSON.stringify([{ name: "bots", folder: bots }]));
	await ask("/projects");
	const folderOf = async (id: string, job: object) => {
		await put(`${id}.json`, { id, from: "x", title: id, text: "x", session: id, ...job });
		await waitFor(async () => (await names("done")).includes(`${id}.json`));
		const session = new Map<string, WorkspaceId>(JSON.parse(await readFile(join(root, "sessions.json"), "utf8"))).get(
			id,
		);
		return t.host.root(async (ctx) => {
			const things = await ctx.get(ThingsList, {
				workspace: session as WorkspaceId,
				kind: AgentKind.name,
				from: "",
			});
			const [row] = (await until(things.list, (list) => list.rows.length > 0, ctx)).rows;
			const thing = idOf(AgentKind, row as NonNullable<typeof row>) as AgentThingId;
			return (await ctx.get(AgentKind.contract, { workspace: session as WorkspaceId, thing })).location.value
				?.folder;
		}, context);
	};
	assert.equal(await folderOf("a", { project: "bots" }), bots);
	assert.equal(await folderOf("b", { project: "bots", folder: join(bots, "b") }), join(bots, "b"));
	assert.match((await folderOf("c", {})) ?? "", /\/scratch\//);
});

it("makes the playbook's projects once, one in another too", async () => {
	await waitFor(async () => (await names(".")).includes("plugin.sock"));
	const projects = [
		{ name: "team", folder: join(root, "team") },
		{ name: "team/bots", folder: join(root, "bots") },
	];
	await writeFile(join(root, "projects.json"), JSON.stringify(projects));
	assert.deepEqual(JSON.parse((await ask("/projects")).text), ["project team", "project team/bots"]);
	assert.deepEqual(JSON.parse((await ask("/projects")).text), []);
	await put("a.json", { id: "a", from: "x", title: "a", text: "x", project: "team/bots" });
	await waitFor(async () => (await names("done")).includes("a.json"));
});

it("lists the sessions, archived ones too, and deletes one by its id and nothing else", async () => {
	await waitFor(async () => (await names(".")).includes("plugin.sock"));
	await writeFile(join(root, "projects.json"), JSON.stringify([{ name: "bots", folder: join(root, "bots") }]));
	await ask("/projects");
	for (const [id, project] of [
		["a", "bots"],
		["b", undefined],
		["c", undefined],
	] as const) {
		await put(`${id}.json`, { id, from: "x", title: id, text: "x", session: id, project });
		await waitFor(async () => (await names("done")).includes(`${id}.json`));
	}
	const list = async () =>
		JSON.parse((await ask("/sessions")).text) as { id: WorkspaceId; name: string; place: string; state: string }[];
	const idOf = async (name: string) => (await list()).find((one) => one.name === name)?.id as WorkspaceId;
	const [b, c] = [await idOf("b"), await idOf("c")];
	const person = await owner(t, context);
	const pi = await piOf();
	await (await t.client(person, context)).root(async (ctx) => {
		const here = await ctx.get(Workspace, { workspace: pi });
		await withTicks(here, "move")?.archiveWorkspace({ workspace: b, archived: true }, ctx);
	}, context);
	const shown = async () =>
		(await list())
			.map(({ name, place, state }) => `${place}/${name}${state === "archived" ? " archived" : ""}`)
			.sort();
	assert.deepEqual(await shown(), ["/b archived", "/c", "bots/a"]);
	assert.equal((await ask(`/sessions/delete/${b}`)).text, '"b"');
	assert.equal((await ask(`/sessions/delete/${c}`)).text, '"c"');
	assert.deepEqual(await shown(), ["bots/a"]);
	assert.match((await ask("/projects/delete/bots")).text, /isn't empty: 1/);
	// Neither Pi nor a project is a session, nor is one gone.
	for (const id of [pi, c, "bots"]) assert.equal((await ask(`/sessions/delete/${id}`)).status, 500);
	assert.deepEqual(await shown(), ["bots/a"]);
	// The trigger of a deleted session makes another.
	await put("d.json", { id: "d", from: "x", title: "d", text: "x", session: "c" });
	await waitFor(async () => (await names("done")).includes("d.json"));
	assert.deepEqual(await shown(), ["/c", "bots/a"]);
	await ask(`/sessions/delete/${await idOf("a")}`);
	assert.equal((await ask("/projects/delete/bots")).text, '"bots"');
	assert.match((await ask("/projects/delete/bots")).text, /no project/);
});

/** A Composio that takes notices, or refuses them while `down`. */
async function composio() {
	const taken: Record<string, string>[] = [];
	const state = { down: false };
	const server = createServer(async (incoming, answer) => {
		let body = "";
		for await (const part of incoming) body += part;
		const { parameters } = JSON.parse(body).params.arguments;
		if (!state.down)
			taken.push(
				Object.fromEntries(parameters.map((one: { name: string; value: string }) => [one.name, one.value])),
			);
		const text = JSON.stringify({ successful: true, data: { data: { status: state.down ? 0 : 1 } } });
		answer.end(`event: message\ndata: ${JSON.stringify({ result: { content: [{ type: "text", text }] } })}\n\n`);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	process.env.ROAM_SPRITE_MCP = join(root, "mcp.json");
	await writeFile(process.env.ROAM_SPRITE_MCP, JSON.stringify({ mcpServers: { composio: { url } } }));
	return { taken, state, close: () => server.close() };
}

it("tells of a job whose run failed, once, and not of one that went well", async () => {
	await t.close(context);
	t = await testServer({ plugins: [PLUGIN, TEST_MODEL_PROVIDER] }, context);
	const phone = await composio();
	try {
		await testModelProvider(t, { workspace: await piOf(), by: await owner(t, context), script: ["ok"] }, context);
		await waitFor(async () => (await t.host.root(offered, context)).length === 2);
		await writeFile(
			join(root, "notify.json"),
			JSON.stringify({ on: ["sign-in", "failed-job"], url: "https://pi.example/" }),
		);
		await put("good.json", { id: "good", from: "x", title: "x", text: "x", session: "Good", model: "faux-1" });
		await waitFor(async () => (await names("done")).includes("good.json"));
		// No model is chosen, so its run fails.
		await put("bad.json", { id: "bad", from: "x", title: "x", text: "x", session: "Bad" });
		await waitFor(async () => phone.taken.length > 0);
		await waitFor(async () => (await readFile(join(root, "watched.json"), "utf8")) === "[]");
		await sleep(600);
		assert.deepEqual(
			phone.taken.map(({ title, url }) => [title, url]),
			[["Bad failed", "https://pi.example/"]],
		);
		assert.match(phone.taken[0]?.message ?? "", /model/i);
		// A look at a real provider of Pi's goes through, and finds it well.
		const reported = mock.method(console, "error", () => {});
		await sleep(600);
		assert.deepEqual(
			reported.mock.calls.filter(({ arguments: said }) => String(said).includes("looking for what")),
			[],
		);
		reported.mock.restore();
	} finally {
		phone.close();
	}
});

/** How every provider stands for a notifier made here. */
const standing = "signedIn";

it("keeps a notice that can't be sent, and says nothing without notify.json", async () => {
	const phone = await composio();
	try {
		await waitFor(async () => (await names(".")).includes("plugin.sock"));
		const notifier = new Notifier(root, async () => standing);
		const look = () => t.host.root((ctx) => notifier.look(ctx), context);
		await notifier.dropped("Morning", new Error("no"));
		await look();
		assert.ok(!(await names(".")).includes("outbox.json"));

		phone.state.down = true;
		await writeFile(
			join(root, "notify.json"),
			JSON.stringify({ on: ["failed-job", "sign-in"], url: "https://pi.example/" }),
		);
		await notifier.dropped("Morning", new Error(`Pi offers no model "m" ${"k".repeat(40)}`));
		await look();
		assert.equal(phone.taken.length, 0);
		phone.state.down = false;
		await waitFor(async () => phone.taken.length === 1);
		await sleep(500);
		assert.deepEqual(
			[phone.taken.length, phone.taken[0]?.title, phone.taken[0]?.message],
			[1, "Morning couldn't start", 'Pi offers no model "m" …'],
		);
	} finally {
		phone.close();
	}
});

it("tells of a provider to sign in to once, and again when it ends anew", async () => {
	await waitFor(async () => (await names(".")).includes("plugin.sock"));
	const notifier = new Notifier(root, async () => standing);
	const waiting = async () => JSON.parse(await readFile(join(root, "outbox.json"), "utf8").catch(() => "[]")).length;
	await notifier.provider("p", "OpenAI Codex", "signedIn");
	assert.equal(await waiting(), 0);
	await notifier.provider("p", "OpenAI Codex", "signInAgain");
	assert.equal(await waiting(), 1);
	await rm(join(root, "outbox.json"));
	await notifier.provider("p", "OpenAI Codex", "signInAgain");
	assert.equal(await waiting(), 0);
	await notifier.provider("p", "OpenAI Codex", "signedIn");
	await notifier.provider("p", "OpenAI Codex", "signInAgain");
	assert.equal(await waiting(), 1);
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
