// Pi's MCP servers from the Sprite's own list of connectors, so no gateway address is written down anywhere: each
// connected custom MCP connector is an entry in Pi's `mcp.json`, named after it. Run at each start of Pi Roam.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const LIST = process.env.ROAM_SPRITE_CONNECTORS ?? "http://sprite.internal/v1/gateway/list";
const GATEWAY = "http://sprite.internal/v1/gateway/";

/** `config` (an `mcp.json`) with the entries at the Sprite's gateway replaced by `connections`' and the others kept. */
export function withConnectors(config, connections) {
	const kept = Object.entries(config.mcpServers ?? {}).filter(([, server]) => !server.url?.startsWith(GATEWAY));
	const servers = new Map(kept);
	for (const { provider, display_name, id, usage_snippet } of connections) {
		if (provider !== "custom_mcp" || !URL.canParse(usage_snippet) || !usage_snippet.startsWith(GATEWAY)) continue;
		const name =
			display_name
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "") || "mcp";
		servers.set(servers.has(name) ? `${name}-${id.slice(0, 4).toLowerCase()}` : name, { url: usage_snippet });
	}
	return { ...config, mcpServers: Object.fromEntries(servers) };
}

/** Brings `file` up to date; the names of the servers in it. A list that can't be read changes nothing. */
export async function writeConnectors(file) {
	const answer = await fetch(LIST, { signal: AbortSignal.timeout(10_000) });
	const { connections } = await answer.json();
	if (!answer.ok || !Array.isArray(connections)) throw new Error(`the Sprite's connectors: ${answer.status}`);
	const before = await readFile(file, "utf8").catch((error) => {
		if (error.code === "ENOENT") return "{}";
		throw error;
	});
	const config = withConnectors(JSON.parse(before), connections);
	const text = `${JSON.stringify(config, null, "\t")}\n`;
	if (text !== before) {
		await mkdir(dirname(file), { recursive: true });
		await writeFile(`${file}.new`, text, { mode: 0o600 });
		await rename(`${file}.new`, file);
	}
	return Object.keys(config.mcpServers);
}
