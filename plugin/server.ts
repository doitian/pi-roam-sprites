// Pi Roam on a Fly.io Sprite: gives each job the gate queued (a webhook, a schedule) to its session, keeps the Sprite
// awake while a session works, and answers the gate over a private socket (whether Radius reaches this Pi, and the
// sign-in to Radius).
import { once } from "node:events";
import { chmod, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	contribute,
	defineFacet,
	type JsonValue,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
	sessionOf,
	until,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	makeWorkspace,
	OneThing,
	ServerCommands,
	ServerRuntime,
	Things,
	WorkerRunners,
} from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { keepAwake, pageOpen, RENEW_MS } from "./awake.ts";
import { offered, setModel } from "./model.ts";
import { spritePlugin } from "./plugin.ts";
import { inputOf, type Job, Kept, Spool } from "./spool.ts";

/** The commands of Pi Roam's own the gate may ask for over the socket. */
const COMMANDS = new Set(["radius-pis", "radius-status", "radius-login"]);

export default defineFacet((host) => {
	contribute(host, spritePlugin.id("host"), (self) => {
		const root = process.env.ROAM_SPRITE_HOME ?? join(homedir(), ".roam-sprite");
		const runtime = self.registry(ServerRuntime);
		const runners = self.registry(WorkerRunners);
		const commands = self.registry(ServerCommands);
		const spool = new Spool(root);
		const kept: Memory = {
			names: new Kept(join(root, "sessions.json")),
			initials: new Kept(join(root, "initials.json")),
		};
		// Set by the gate's `drain` once it queued a job. The socket is open before the queue is first read, so a job
		// whose `drain` found no socket is read then.
		const queued = new Signal();

		self.open(
			async () => {
				await spool.open();
				return listen(join(root, "plugin.sock"), async (name) => {
					if (name === "drain") {
						queued.set();
						return { answer: null };
					}
					if (name === "models") return { answer: await runtime.value.host.root(offered, BACKGROUND_CONTEXT) };
					const command = COMMANDS.has(name) ? commands.value.get(name) : undefined;
					return command === undefined ? undefined : { answer: await command.run(BACKGROUND_CONTEXT) };
				});
			},
			(server) => void server.close(),
		);

		self.onLive(async (ctx) => {
			for (;;) {
				const again = await spool.drain(
					(job) => runtime.value.host.root((root) => start(job, kept, root), ctx),
					(name, error) => reportError(`sprite: job ${name}`, error, ctx),
				);
				await queued.wait(again, ctx.abortSignal);
			}
		});

		self.onLive(async (ctx) => {
			for (;;) {
				const workers = Object.values(runners.value?.state() ?? {});
				const working = spool.retrying || workers.some(({ status }) => status !== "failed");
				if (working || (await pageOpen(runtime.value.listening()?.port)))
					await keepAwake().catch((error: unknown) => reportError("sprite: keep-awake", error, ctx));
				await sleep(RENEW_MS, undefined, { signal: ctx.abortSignal });
			}
		});
	});
});

/** A flag one loop waits for; set while the loop is busy, its next wait ends at once. */
class Signal {
	#set = false;
	#wake: (() => void) | undefined;

	set(): void {
		this.#set = true;
		this.#wake?.();
	}

	/** Resolves once it is set, or after `ms` when given; rejects when `signal` aborts. */
	async wait(ms: number | undefined, signal: AbortSignal | undefined): Promise<void> {
		signal?.throwIfAborted();
		if (!this.#set) {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const abort = () => reject(signal?.reason);
			const timer = ms === undefined ? undefined : setTimeout(resolve, ms);
			this.#wake = resolve;
			signal?.addEventListener("abort", abort, { once: true });
			try {
				await promise;
			} finally {
				clearTimeout(timer);
				signal?.removeEventListener("abort", abort);
				this.#wake = undefined;
			}
		}
		this.#set = false;
	}
}

/** Serves `run`'s answers at `path`, a socket only this user can open: `GET /<command>`. */
async function listen(
	path: string,
	run: (name: string) => Promise<{ answer: JsonValue } | undefined>,
): Promise<Server> {
	await rm(path, { force: true });
	const server = createServer(async (request, response) => {
		try {
			const ran = await run((request.url ?? "").slice(1));
			if (ran === undefined) return void response.writeHead(404).end();
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ran.answer));
		} catch (error) {
			response.writeHead(500).end(String(error));
		}
	});
	server.listen(path);
	await once(server, "listening");
	await chmod(path, 0o600);
	return server;
}

/** What the plugin remembers of the sessions. */
type Memory = {
	/** The session each name a trigger gives stands for. */
	readonly names: Kept<string>;
	/** The initial prompts each session has had, by their hashes. */
	readonly initials: Kept<string[]>;
};

/** Gives `job` to its session's agent. */
async function start(job: Job, { names, initials }: Memory, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	const session = await sessionFor(job, names, ctx);
	await setModel(session, job, ctx);
	const had = (await initials.get(session)) ?? [];
	const { text, initial } = inputOf(job, had);
	await (await ctx.get(SessionControl, { session })).send(
		{
			text,
			author: { kind: "plugin", plugin: spritePlugin.name, name: job.from },
			requestId: job.id,
			// An agent still at work on an earlier event finishes it first.
			whenBusy: "followUp",
		},
		ctx,
	);
	// Once the agent has it: a send that failed sends it again.
	if (job.session === undefined) await names.delete(ownName(job));
	else if (initial !== undefined) await initials.set(session, [...had, initial]);
}

/** The workspace named `project` (see `Job`), Pi itself when left out. One that isn't there is an error, never made. */
async function placeOf(project: string | undefined, ctx: Ctx<PiRoamPrincipal>): Promise<WorkspaceId> {
	let place = await (await ctx.get(Things, {})).pi({}, ctx);
	if (project === undefined) return place;
	for (const name of project.split("/")) {
		// The children are sent only while followed: one look, then let go.
		const { children } = await ctx.get(Workspace, { workspace: place });
		const { rows } = await until(children, () => true, ctx);
		const found = rows.filter((row) => row.name === name && row.kind !== SessionWorkspace.name);
		if (found.length !== 1)
			throw new Error(
				`Pi has ${found.length === 0 ? "no" : "more than one"} project "${name}" (project: "${project}")`,
			);
		place = (found[0] as (typeof found)[number]).workspace;
	}
	return place;
}

/** The name of a job's own session, kept until it has the job: a try after a failed send uses the session made before it. */
const ownName = (job: Job) => `job:${job.id}`;

/** The session `job` goes to: its name's while that one is there and not archived, else a new one, the owner's. */
async function sessionFor(job: Job, names: Kept<string>, ctx: Ctx<PiRoamPrincipal>): Promise<SessionId> {
	const things = await ctx.get(Things, {});
	const name = job.session ?? ownName(job);
	const kept = (await names.get(name)) as WorkspaceId | undefined;
	if (kept !== undefined) {
		// A deleted session is left out of the answer.
		const [found] = await things.archivedOf({ workspaces: [kept] }, ctx);
		if (found?.archived === false) return sessionOf(kept);
	}
	const machine = (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value as MachineId;
	const { workspace } = await makeWorkspace(
		things,
		SessionWorkspace,
		{
			workspace: await placeOf(job.project, ctx),
			name: (job.session ?? job.title).slice(0, 80),
			input:
				job.folder === undefined ? {} : { location: { kind: "folder", location: { machine, folder: job.folder } } },
			by: { kind: "person", person: await things.owner({}, ctx) },
		},
		ctx,
	);
	await names.set(name, workspace);
	return sessionOf(workspace);
}
