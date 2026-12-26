// The projects: found by the name a trigger or the playbook gives, and made as the playbook lists them.
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type Ctx,
	type FolderPath,
	type PiRoamPrincipal,
	until,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";

/** The one place named `name` right below `place`, `undefined` for none. */
async function below(place: WorkspaceId, name: string, ctx: Ctx<PiRoamPrincipal>): Promise<WorkspaceId | undefined> {
	// The children are sent only while followed: one look, then let go.
	const { children } = await ctx.get(Workspace, { workspace: place });
	const { rows } = await until(children, () => true, ctx);
	const found = rows.filter((row) => row.name === name && row.kind !== SessionWorkspace.name);
	if (found.length > 1) throw new Error(`Pi has more than one project "${name}"`);
	return found[0]?.workspace;
}

/** The workspace named `project` (`a/b`: b in a), Pi itself when left out. One that isn't there is an error. */
export async function placeOf(project: string | undefined, ctx: Ctx<PiRoamPrincipal>): Promise<WorkspaceId> {
	let place = await (await ctx.get(Things, {})).pi({}, ctx);
	for (const name of project?.split("/") ?? []) {
		const next = await below(place, name, ctx);
		if (next === undefined) throw new Error(`Pi has no project "${name}" (project: "${project}")`);
		place = next;
	}
	return place;
}

/** Makes the projects of `projects.json` in `root` that aren't there yet, the owner's; their names. */
export async function makeProjects(root: string, ctx: Ctx<PiRoamPrincipal>): Promise<string[]> {
	const file = join(root, "projects.json");
	if (!existsSync(file)) return [];
	const things = await ctx.get(Things, {});
	const by = { kind: "person", person: await things.owner({}, ctx) } as const;
	const made: string[] = [];
	for (const { name, folder } of JSON.parse(await readFile(file, "utf8")) as { name: string; folder: FolderPath }[]) {
		const path = name.split("/");
		const last = path.pop() as string;
		const parent = await placeOf(path.length === 0 ? undefined : path.join("/"), ctx);
		await mkdir(folder, { recursive: true });
		if ((await below(parent, last, ctx)) !== undefined) continue;
		await makeWorkspace(things, Project, { workspace: parent, name: last, input: { folder }, by }, ctx);
		made.push(`project ${name}`);
	}
	return made;
}
