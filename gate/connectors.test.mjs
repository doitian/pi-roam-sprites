import assert from "node:assert/strict";
import { it } from "node:test";
import { withConnectors } from "./connectors.mjs";

const at = (id) => `http://sprite.internal/v1/gateway/custom_mcp/${id}/mcp`;
const mcp = (display_name, id) => ({ provider: "custom_mcp", display_name, id, usage_snippet: at(id) });

it("makes an entry of each MCP connector, replaces an old address and keeps the person's own servers", () => {
	const own = { docs: { url: "https://mcp.example.com/mcp" }, local: { command: "npx", args: ["x"] } };
	const before = { mcpServers: { ...own, composio: { url: at("old") }, gone: { url: at("gone") } } };
	const github = {
		provider: "github",
		display_name: "GitHub",
		id: "g",
		usage_snippet: "http://sprite.internal/v1/gateway/github/g/user",
	};
	assert.deepEqual(withConnectors(before, [mcp("Composio", "NEW1"), mcp("My Tools!", "t"), github]), {
		mcpServers: { ...own, composio: { url: at("NEW1") }, "my-tools": { url: at("t") } },
	});
});

it("doesn't take a person's name, and names two alike apart", () => {
	const own = { mcpServers: { composio: { url: "https://mine.example.com" } } };
	assert.deepEqual(Object.keys(withConnectors(own, [mcp("Composio", "ABCDE")]).mcpServers), [
		"composio",
		"composio-abcd",
	]);
	assert.deepEqual(withConnectors({}, []), { mcpServers: {} });
});
