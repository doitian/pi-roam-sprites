// The model and effort a trigger asks for: found by the names people know, and set on its session before the job goes in.
import {
	type Ctx,
	idOf,
	type PiRoamPrincipal,
	type SessionId,
	ThingsList,
	until,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { type ModelChoice, THINKING_LEVELS } from "@earendil-works/pi-roam/v1/harness";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, ConversationChoice, ROOT_MAIN } from "@earendil-works/pi-roam/v1/sessions";

/** What a trigger says of the model; each may be left out. */
export type Wanted = {
	/** The model's id. */
	readonly model?: string;
	/** The model provider's name in Pi, for a model several offer; the nearest one when left out. */
	readonly provider?: string;
	/** Pi's thinking level. */
	readonly effort?: string;
};

/** A model new sessions are offered, as `gate.mjs models` lists it. */
export type Offered = { readonly model: string; readonly provider: string; readonly efforts: boolean };

/** How long the models may take to be listed after a start. */
const LISTED_MS = 20_000;

/** The providers' rows offered to a new session's agents, nearest last. */
async function rows(ctx: Ctx<PiRoamPrincipal>) {
	const workspace = await (await ctx.get(Things, {})).pi({}, ctx);
	const models = await ctx.get(SessionModels, { workspace, agents: "new" });
	const bounded = withAbortSignal(AbortSignal.timeout(LISTED_MS), ctx);
	await until(models.complete, (complete) => complete, bounded).catch(() => {
		throw new Error("Pi's models aren't listed yet");
	});
	const read = withTicks(models, "worker");
	if (read === undefined) throw new Error("Pi's models can't be read");
	return read.list({}, ctx);
}

export async function offered(ctx: Ctx<PiRoamPrincipal>): Promise<Offered[]> {
	return (await rows(ctx)).flatMap(({ name, models }) =>
		models.map(({ model, reasoning }) => ({ model, provider: name, efforts: reasoning })),
	);
}

/** Sets what `wanted` says on `session`'s main conversation; what it leaves out stays as it is there. */
export async function setModel(session: SessionId, wanted: Wanted, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	if (wanted.model === undefined && wanted.effort === undefined) return;
	const effort = wanted.effort === undefined ? undefined : THINKING_LEVELS.find((level) => level === wanted.effort);
	if (wanted.effort !== undefined && effort === undefined)
		throw new Error(`effort "${wanted.effort}" is none of ${THINKING_LEVELS.join(", ")}`);

	const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const [row] = (await until(things.list, (list) => list.rows.length > 0, ctx)).rows;
	const thing = row === undefined ? undefined : idOf(AgentKind, row);
	if (thing === undefined) throw new Error("the session has no agent");
	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing });
	const configure = withTicks(agent, "configure");
	if (configure === undefined) throw new Error("the session's model can't be set");
	const conversation = agent.main.value ?? ROOT_MAIN;
	const now = (await ctx.get(ConversationChoice, { session, conversation })).model.value;

	const chosen = wanted.model === undefined ? now : await find(wanted.model, wanted.provider, ctx);
	if (chosen === null) throw new Error(`effort "${wanted.effort}" needs a model: name one, or choose Pi's default`);
	const model: ModelChoice = {
		provider: chosen.provider,
		model: chosen.model,
		thinking: effort ?? now?.thinking ?? "off",
	};
	if (now?.provider === model.provider && now.model === model.model && now.thinking === model.thinking) return;
	await configure.setModel({ conversation, model }, ctx);
}

async function find(
	model: string,
	provider: string | undefined,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<Pick<ModelChoice, "provider" | "model">> {
	const found = (await rows(ctx))
		.filter(({ name }) => provider === undefined || name === provider)
		.flatMap((row) => row.models.map((info) => ({ provider: row.provider, model: info.model })))
		.findLast((info) => info.model === model);
	if (found === undefined)
		throw new Error(`Pi offers no model "${model}"${provider === undefined ? "" : ` from "${provider}"`}`);
	return found;
}
