// The sessions of this Pi, for `mise run sessions`: listed, archived ones too, and deleted by id. An empty project is
// deleted by name (`mise run projects`).
import {
	ArchivedList,
	type Ctx,
	type PiRoamPrincipal,
	until,
	uuidv7,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { type SessionSummary, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { placeOf } from "./projects.ts";

/** A session as the list shows it: `place` is its projects' names, "" right below Global. */
export type Listed = {
	readonly id: WorkspaceId;
	/** The workspace right above it, whose Delete deletes it. */
	readonly parent: WorkspaceId;
	readonly name: string;
	readonly place: string;
	readonly state: SessionSummary["run"] | "archived";
	/** When it was last active, in milliseconds; 0 for an archived one. */
	readonly active: number;
};

export async function listSessions(ctx: Ctx<PiRoamPrincipal>): Promise<Listed[]> {
	const pi = await (await ctx.get(Things, {})).pi({}, ctx);
	const live = await below(pi, "", ctx);
	const archive = await ctx.get(ArchivedList, { workspace: pi, screen: uuidv7() });
	// A page at a time, until no more follow.
	let list = await until(archive.list, () => true, ctx);
	while (list.moreAfter) {
		const { length } = list.rows;
		await archive.more(ctx);
		list = await until(archive.list, ({ rows, moreAfter }) => rows.length > length || !moreAfter, ctx);
	}
	const archived = list.rows
		.filter((row) => row.kind === SessionWorkspace.name)
		.map((row) => ({
			id: row.workspace,
			parent: row.parent,
			name: row.name,
			place: "",
			state: "archived" as const,
			active: 0,
		}));
	return [...live, ...archived];
}

async function below(place: WorkspaceId, path: string, ctx: Ctx<PiRoamPrincipal>): Promise<Listed[]> {
	const { children } = await ctx.get(Workspace, { workspace: place });
	const found: Listed[] = [];
	for (const row of (await until(children, () => true, ctx)).rows) {
		if (row.kind !== SessionWorkspace.name) {
			if (!row.leaf)
				found.push(...(await below(row.workspace, path === "" ? row.name : `${path}/${row.name}`, ctx)));
			continue;
		}
		const { activity } = await ctx.get(Workspace, { workspace: row.workspace });
		const now = activity === undefined ? undefined : await until(activity, () => true, ctx);
		// The things layer checks a session's summary against its kind's.
		const state = (now?.summary as SessionSummary | null | undefined)?.run ?? "idle";
		found.push({ id: row.workspace, parent: place, name: row.name, place: path, state, active: now?.touchedAt ?? 0 });
	}
	return found;
}

/**
 * Deletes the session `id`, live or archived, for good, as the owner of `ctx` does in Pi; its name. Refused for one at work
 * and for what is no session.
 */
export async function deleteSession(id: string, ctx: Ctx<PiRoamPrincipal>): Promise<string> {
	const session = (await listSessions(ctx)).find((one) => one.id === id);
	if (session === undefined) throw new Error(`Pi has no session ${id}`);
	if (session.state === "busy") throw new Error(`"${session.name}" is at work: stop it first`);
	const move = withTicks(await ctx.get(Workspace, { workspace: session.parent }), "move");
	if (move === undefined) throw new Error(`Pi doesn't let its owner delete "${session.name}"`);
	await move.removeWorkspace({ workspace: session.id }, ctx);
	return session.name;
}

/**
 * Deletes the project `name` (`a/b`: b in a), as the owner of `ctx` does in Pi. Refused while anything is in it, an archived
 * session too: those are deleted first, each by its id.
 */
export async function deleteProject(name: string, ctx: Ctx<PiRoamPrincipal>): Promise<string> {
	const project = await placeOf(name, ctx);
	const parent = await placeOf(name.split("/").slice(0, -1).join("/") || undefined, ctx);
	const { children } = await ctx.get(Workspace, { workspace: project });
	const archive = await ctx.get(ArchivedList, { workspace: project, screen: uuidv7() });
	const [live, archived] = [await until(children, () => true, ctx), await until(archive.list, () => true, ctx)];
	const inside = live.rows.length + archived.rows.length;
	if (inside > 0) throw new Error(`"${name}" isn't empty: ${inside} still in it, archived ones too`);
	const move = withTicks(await ctx.get(Workspace, { workspace: parent }), "move");
	if (move === undefined) throw new Error(`Pi doesn't let its owner delete "${name}"`);
	await move.removeWorkspace({ workspace: project }, ctx);
	return name;
}
