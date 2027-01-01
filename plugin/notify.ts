// Tells the person's phone, through Composio's Pushover, what an agent can't: a model provider that must be signed in to
// again, and a trigger's job that failed. Told once; again only after it was well in between. What isn't sent yet is in
// `outbox.json`, and goes when the Sprite is next awake.
//
// On only when `notify.json` (the playbook's `notify`) says of what.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type Ctx,
	idOf,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ModelProvider, type ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, type SessionSummary } from "@earendil-works/pi-roam/v1/sessions";
import { Kept } from "./spool.ts";

export const WATCH_MS = Number(process.env.ROAM_SPRITE_WATCH_MS ?? 30_000);
/** How long after its job a session may still look as it did before. */
const SETTLE_MS = Number(process.env.ROAM_SPRITE_SETTLE_MS ?? 120_000);
/** A notice older than this tells nobody anything. */
const STALE_MS = 24 * 60 * 60 * 1000;

type Config = { readonly on: readonly ("sign-in" | "failed-job")[]; readonly url: string };
type Notice = { readonly title: string; readonly message: string; readonly at: number };

/** `text` short enough for a phone, without what looks like a credential. */
export function brief(text: string): string {
	const clean = text
		.replace(/[\w+/=.-]{32,}/g, "…")
		.replace(/\s+/g, " ")
		.trim();
	return clean.length > 300 ? `${clean.slice(0, 299)}…` : clean;
}

/** Reads a model provider's standing, whatever its kind (`thingAs`). */
type ReadStatus = (
	at: { readonly workspace: WorkspaceId; readonly thing: ProviderId },
	ctx: Ctx<PiRoamPrincipal>,
) => Promise<"signedIn" | "signInAgain">;

export class Notifier {
	readonly #root: string;
	readonly #status: ReadStatus;
	readonly #outbox: Kept<Notice>;
	/** The sessions given a job whose end isn't seen yet: the job's name, and when. */
	readonly #watched: Kept<{ readonly job: string; readonly at: number }>;
	/** The providers told of, until they are signed in again. */
	readonly #told: Kept<true>;

	constructor(root: string, status: ReadStatus) {
		this.#root = root;
		this.#status = status;
		this.#outbox = new Kept(join(root, "outbox.json"));
		this.#watched = new Kept(join(root, "watched.json"));
		this.#told = new Kept(join(root, "told.json"));
	}

	async #config(): Promise<Config | undefined> {
		const file = join(this.#root, "notify.json");
		if (!existsSync(file)) return undefined;
		const config = JSON.parse(await readFile(file, "utf8")) as Config;
		return config.on.length === 0 ? undefined : config;
	}

	async #add(key: string, title: string, message: string): Promise<void> {
		await this.#outbox.set(key, { title, message: brief(message), at: Date.now() });
	}

	/** `job` went to `session`, handed over from `at` on: its end is looked for from now on. */
	async started(session: SessionId, job: string, at: number): Promise<void> {
		if ((await this.#config())?.on.includes("failed-job")) await this.#watched.set(session, { job, at });
	}

	/** `job` never reached a session, after the last try. */
	async dropped(job: string, error: unknown): Promise<void> {
		if ((await this.#config())?.on.includes("failed-job"))
			await this.#add(
				`dropped:${job}:${Date.now()}`,
				`${job} couldn't start`,
				String(error).replace(/^Error: /, ""),
			);
	}

	/** Looks once at what there is to tell, and sends what waits. */
	async look(ctx: Ctx<PiRoamPrincipal>): Promise<void> {
		const config = await this.#config();
		if (config === undefined) return;
		// Each by itself: one that can't be looked at keeps nothing else from being told.
		const report = (error: unknown) => reportError("sprite: looking for what to tell", error, ctx);
		if (config.on.includes("sign-in")) await this.#providers(ctx).catch(report);
		if (config.on.includes("failed-job")) await this.#jobs(ctx).catch(report);
		for (const [key, notice] of await this.#outbox.entries()) {
			if (Date.now() - notice.at < STALE_MS) {
				try {
					await send(notice, config.url, ctx.abortSignal);
				} catch (error) {
					// All go the same way: the others wait too.
					reportError("sprite: a notice waits", error, ctx);
					return;
				}
			}
			await this.#outbox.delete(key);
		}
	}

	async #providers(ctx: Ctx<PiRoamPrincipal>): Promise<void> {
		const workspace = await (await ctx.get(Things, {})).pi({}, ctx);
		const { list } = await ctx.get(ThingsList, { workspace, kind: ModelProvider.name, from: "" });
		for (const row of (await until(list, () => true, ctx)).rows) {
			const thing = idOf(ModelProvider, row);
			if (thing !== undefined) await this.provider(thing, row.name, await this.#status({ workspace, thing }, ctx));
		}
	}

	/** Takes how provider `id` stands. */
	async provider(id: string, name: string, status: "signedIn" | "signInAgain"): Promise<void> {
		const told = (await this.#told.get(id)) === true;
		if (status === "signedIn") {
			if (told) await this.#told.delete(id);
			return;
		}
		if (told) return;
		await this.#add(
			`provider:${id}`,
			`Sign in to ${name} again`,
			`Pi can't use ${name} until you do: its agents and jobs stop.`,
		);
		await this.#told.set(id, true);
	}

	async #jobs(ctx: Ctx<PiRoamPrincipal>): Promise<void> {
		const watched = await this.#watched.entries();
		if (watched.length === 0) return;
		const things = await ctx.get(Things, {});
		for (const [session, { job, at }] of watched) {
			const workspace = session as WorkspaceId;
			const [there] = await things.archivedOf({ workspaces: [workspace] }, ctx);
			if (there?.archived !== false) {
				await this.#watched.delete(session);
				continue;
			}
			const { activity } = await ctx.get(Workspace, { workspace });
			const now = activity === undefined ? undefined : await until(activity, () => true, ctx);
			// The things layer checks a session's summary against its kind's.
			const run = (now?.summary as SessionSummary | null | undefined)?.run ?? "idle";
			if (run === "busy") continue;
			// It may not have begun: what it shows is then of the run before.
			const fresh = (now?.touchedAt ?? 0) >= at;
			if (!fresh && Date.now() - at < SETTLE_MS) continue;
			if (run === "failed" && fresh)
				await this.#add(`run:${session}:${at}`, `${job} failed`, await whyFailed(workspace, ctx));
			else if (run === "idle" && Date.now() - at < SETTLE_MS) continue;
			await this.#watched.delete(session);
		}
	}
}

/** What the newest failed run in `session` said. */
async function whyFailed(session: WorkspaceId, ctx: Ctx<PiRoamPrincipal>): Promise<string> {
	const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const [row] = (await until(things.list, (list) => list.rows.length > 0, ctx)).rows;
	const thing = row === undefined ? undefined : idOf(AgentKind, row);
	if (thing === undefined) return "Open its session to see why.";
	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing });
	const { rows } = await until(agent.conversations, () => true, ctx);
	const failed = rows.find(({ conversation }) => conversation === agent.main.value)?.run;
	return failed?.kind === "failed" ? (failed.detail ?? failed.reason) : "Open its session to see why.";
}

/** Sends `notice` through the Composio MCP server Pi has; rejects unless Pushover took it. */
async function send(notice: Notice, url: string, signal: AbortSignal | undefined): Promise<void> {
	const file = process.env.ROAM_SPRITE_MCP ?? join(homedir(), ".config/pi/server/default/mcp.json");
	const server = JSON.parse(await readFile(file, "utf8")).mcpServers?.composio?.url;
	if (typeof server !== "string") throw new Error("Pi has no MCP server named composio");
	const fields = { title: notice.title, message: notice.message, url, url_title: "Open Pi" };
	// Composio adds the app's token and the person's key; it drops a body.
	const parameters = Object.entries(fields).map(([name, value]) => ({ name, value, type: "query" }));
	const call = {
		name: "COMPOSIO_PROXY_EXECUTE",
		arguments: { toolkit_slug: "pushover", method: "POST", endpoint: "/messages.json", parameters },
	};
	const timeout = AbortSignal.timeout(30_000);
	const response = await fetch(server, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: call }),
		signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
	});
	const text = await response.text();
	const event = text.split("\n").findLast((line) => line.startsWith("data: "));
	const answer = JSON.parse(event === undefined ? text : event.slice("data: ".length));
	const said = answer.result?.content?.[0]?.text;
	const sent = typeof said === "string" ? JSON.parse(said) : undefined;
	if (sent?.data?.data?.status !== 1) throw new Error(`Pushover didn't take it: ${brief(said ?? text)}`);
}
