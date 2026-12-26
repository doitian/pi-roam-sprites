#!/usr/bin/env node
// The Sprite's front door, in processes of their own beside Pi Roam:
//
//   gate.mjs hooks        public: takes webhooks on :8081 (POST /github, POST /hook/<name>)
//   gate.mjs wake         private (Fly.io sign-in): on :8080, waits until Radius reaches this Pi and sends the browser there
//   gate.mjs cron <name>  run by a Sprite automation: queues schedule <name>
//   gate.mjs models       lists the models a trigger may name
//   gate.mjs connectors   writes the Sprite's MCP connectors into Pi's mcp.json
//   gate.mjs projects     makes the projects of `projects.json` that Pi doesn't have; `projects delete <name>`
//                         deletes an empty one
//   gate.mjs sessions     lists Pi's sessions; `sessions delete <id>…` deletes them for good
//   gate.mjs login        prints Radius's sign-in code; gate.mjs status  how the sign-in stands
//
// A job accepted is a file in `inbox/`, and the plugin in Pi Roam is told of it, so an answer never waits for Pi Roam to
// boot: GitHub gives up on a delivery after 10 seconds and doesn't send it again.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { writeConnectors } from "./connectors.mjs";
import { cronJob, githubJob, hookJob, ruleFor, same, signed } from "./triggers.mjs";

const ROOT = process.env.ROAM_SPRITE_HOME ?? join(homedir(), ".roam-sprite");
const SHELL = process.env.ROAM_SPRITE_SHELL ?? "https://radius.earendil.com";
/** GitHub's largest payload. */
const BODY_MAX = 25 * 1024 * 1024;
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const FOLDERS = ["inbox", "done", "failed", "payloads"];
const ID = /^[\w.-]{1,128}$/;

const json = async (name) => JSON.parse(await readFile(join(ROOT, name), "utf8"));

/** Queues `job` once: an id queued, done or failed before is not queued again. Whether it was new. */
async function queue(job) {
	const name = `${job.id}.json`;
	if (["inbox", "done", "failed"].some((folder) => existsSync(join(ROOT, folder, name)))) return false;
	const temporary = join(ROOT, "inbox", `.${name}.${randomUUID()}`);
	await writeFile(temporary, JSON.stringify(job), { mode: 0o600 });
	await rename(temporary, join(ROOT, "inbox", name));
	// Tells the plugin. While Pi Roam isn't up there is nobody to tell: the plugin reads the queue when it starts.
	ask("drain").catch(() => {});
	return true;
}

/** Holds the Sprite awake while Pi Roam starts and takes the job; its plugin renews while an agent works. */
function keepAwake(time = "5m") {
	execFile("sprite-env", ["keep-awake", "--for", time], (error) => {
		if (error && error.code !== "ENOENT") console.error(`keep-awake: ${error.message}`);
	});
}

async function prune() {
	for (const folder of ["done", "failed", "payloads"])
		for (const name of await readdir(join(ROOT, folder))) {
			const path = join(ROOT, folder, name);
			const at = await stat(path).then(
				({ mtimeMs }) => mtimeMs,
				() => Number.POSITIVE_INFINITY,
			);
			if (Date.now() - at > KEEP_MS) await rm(path, { force: true });
		}
}

/** The request's body; `undefined` when it is too large. */
async function bodyOf(request) {
	if (Number(request.headers["content-length"] ?? 0) > BODY_MAX) return undefined;
	const parts = [];
	let size = 0;
	for await (const part of request) {
		size += part.length;
		if (size > BODY_MAX) return undefined;
		parts.push(part);
	}
	return Buffer.concat(parts);
}

/** A webhook's answer: its status and one word. */
async function hook(request) {
	const path = new URL(request.url, "http://sprite").pathname;
	if (request.method !== "POST") return [404, "not found"];
	const [config, secrets] = [await json("triggers.json"), await json("secrets.json")];
	if (path === "/github") {
		const [event, delivery] = [request.headers["x-github-event"], request.headers["x-github-delivery"]];
		// Anyone can call this address: one who doesn't even claim a signature sends no body.
		if (!/^sha256=[0-9a-f]{64}$/.test(request.headers["x-hub-signature-256"] ?? "")) return [401, "bad signature"];
		const body = await bodyOf(request);
		if (body === undefined) return [413, "too large"];
		if (!signed(secrets.github, body, request.headers["x-hub-signature-256"])) return [401, "bad signature"];
		if (event === "ping") return [200, "pong"];
		if (!ID.test(event ?? "") || !ID.test(delivery ?? "")) return [400, "bad headers"];
		const payload = parsed(body, request);
		if (payload === undefined) return [400, "bad body"];
		const rule = ruleFor(config.github ?? [], event, payload);
		if (rule === undefined) return [202, "ignored"];
		const file = join(ROOT, "payloads", `github-${delivery}.json`);
		return accept(githubJob(rule, event, delivery, payload, file), file, payload);
	}
	const name = /^\/hook\/([\w-]{1,64})$/.exec(path)?.[1];
	if (name === undefined) return [404, "not found"];
	const [known, secret] = [Object.hasOwn(config.hooks ?? {}, name), secrets.hooks?.[name]];
	const given = request.headers["x-hook-secret"];
	if (!known || !secret || typeof given !== "string" || !same(given, secret)) return [401, "unauthorized"];
	const body = await bodyOf(request);
	if (body === undefined) return [413, "too large"];
	const id = ID.test(request.headers["x-delivery-id"] ?? "") ? request.headers["x-delivery-id"] : randomUUID();
	const file = join(ROOT, "payloads", `hook-${name}-${id}.json`);
	const payload = parsed(body, request) ?? body.toString("utf8");
	return accept(hookJob(name, config.hooks[name], `${name}-${id}`, payload, file), file, payload);
}

async function accept(job, file, payload) {
	await writeFile(file, JSON.stringify(payload, null, 2), { mode: 0o600 });
	const fresh = await queue(job);
	if (fresh) keepAwake();
	prune().catch((error) => console.error(`prune: ${error.message}`));
	return [202, fresh ? "queued" : "already queued"];
}

/** The body as JSON; GitHub sends a form with a `payload` field when the webhook isn't set to JSON. */
function parsed(body, request) {
	try {
		const text = body.toString("utf8");
		const form = (request.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded");
		return JSON.parse(form ? (new URLSearchParams(text).get("payload") ?? "") : text);
	} catch {
		return undefined;
	}
}

/** Asks Pi Roam's plugin for command `name`; throws while Pi Roam isn't up. */
function ask(name, timeout = 10_000) {
	return new Promise((resolve, reject) => {
		const asked = httpRequest(
			{ socketPath: join(ROOT, "plugin.sock"), path: `/${name}`, timeout },
			async (answer) => {
				let text = "";
				for await (const part of answer) text += part;
				if (answer.statusCode === 200) resolve(JSON.parse(text));
				else reject(new Error(`${name}: ${answer.statusCode} ${text}`));
			},
		);
		asked.on("timeout", () => asked.destroy(new Error(`${name}: no answer`)));
		asked.on("error", reject);
		asked.end();
	});
}

/**
 * After a sleep Radius still lists this Pi online for a while, over a link that is dead: Pi Roam notices within 5 s
 * and connects again. So the listing counts only this long after the Sprite resumed (the clock jumped) or started.
 */
const SETTLE_MS = Number(process.env.ROAM_SPRITE_SETTLE_MS ?? 8_000);
let resumed = Date.now();
let beat = Date.now();
function watchSleep() {
	setInterval(() => {
		const now = Date.now();
		if (now - beat > 15_000) resumed = now;
		beat = now;
	}, 500);
}

/** This Pi's page at Radius once Radius has it online. */
async function reachable() {
	if (Date.now() - beat > 15_000) resumed = beat = Date.now();
	if (Date.now() - resumed < SETTLE_MS) return { state: "waiting" };
	const { server, status } = await ask("radius-status");
	if (status === "signedOut" || server === null) return { state: "signedOut" };
	const listing = await ask("radius-pis");
	const own = listing.pis?.find((pi) => pi.server === server);
	if (own?.status !== "online") return { state: "waiting" };
	return { state: "ready", url: new URL(`/pi/${listing.organization.id}/${server}`, SHELL).href };
}

const page = (title, text, head = "") =>
	`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">${head}<title>${title}</title>` +
	`<style>body{font:16px system-ui;display:grid;place-content:center;min-height:90vh;text-align:center;color-scheme:light dark}</style>` +
	`<main><h1>${title}</h1><p>${text}</p></main>`;

async function wake(request, response) {
	const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };
	if (new URL(request.url, "http://sprite").pathname !== "/") return void response.writeHead(404).end();
	// Held for as long as opening the page at Radius takes, and a session there starts a worker.
	keepAwake();
	const now = await reachable().catch(() => ({ state: "waiting" }));
	if (now.state === "ready")
		return void response.writeHead(302, { location: now.url, "cache-control": "no-store" }).end();
	if (now.state === "signedOut")
		return void response
			.writeHead(200, headers)
			.end(page("Not signed in to Radius", "Run <code>mise run login</code> on your computer."));
	response
		.writeHead(200, headers)
		.end(
			page(
				"Waking your Pi…",
				"This page opens it in Radius when it's ready.",
				'<meta http-equiv="refresh" content="1">',
			),
		);
}

function serve(port, handler) {
	const server = createServer((request, response) => {
		Promise.resolve(handler(request, response)).catch((error) => {
			console.error(error);
			if (!response.headersSent) response.writeHead(500);
			response.end();
		});
	});
	// An open request keeps the Sprite awake, and billed: a slow one is cut off.
	server.requestTimeout = 30_000;
	server.headersTimeout = 10_000;
	server.maxConnections = 100;
	server.listen(port, "0.0.0.0", () => console.log(`listening on ${port}`));
}

for (const folder of FOLDERS) await mkdir(join(ROOT, folder), { recursive: true, mode: 0o700 });
const [mode, name] = process.argv.slice(2);
switch (mode) {
	case "hooks":
		await prune();
		serve(Number(process.env.PORT ?? 8081), async (request, response) => {
			const [status, said] = await hook(request);
			console.log(
				`${request.method} ${request.url.split("?")[0].slice(0, 100)} ${String(request.headers["x-github-event"] ?? "").slice(0, 40)} ${status} ${said}`,
			);
			response
				.writeHead(status, { "content-type": "text/plain", ...(status >= 400 ? { connection: "close" } : {}) })
				.end(`${said}\n`);
		});
		break;
	case "wake":
		watchSleep();
		serve(Number(process.env.PORT ?? 8080), wake);
		break;
	case "cron": {
		const cron = (await json("triggers.json")).cron?.[name];
		if (cron === undefined) throw new Error(`triggers.json has no schedule ${name}`);
		const job = cronJob(name, cron, new Date());
		keepAwake();
		await queue(job);
		// The automation's exit code says whether the session started.
		for (let waited = 0; !existsSync(join(ROOT, "done", `${job.id}.json`)); waited++) {
			if (waited >= 180) throw new Error(`Pi Roam didn't take ${job.id}`);
			await sleep(1000);
		}
		console.log(`started ${job.id}`);
		break;
	}
	case "connectors":
		console.log((await writeConnectors(join(homedir(), ".config/pi/server/default/mcp.json"))).join("\n"));
		break;
	case "sessions": {
		if (name === "delete") {
			for (const id of process.argv.slice(4))
				console.log(`deleted "${await ask(`sessions/delete/${encodeURIComponent(id)}`, 30_000)}"`);
			break;
		}
		for (const { id, name: title, place, state, active } of await ask("sessions", 30_000)) {
			const when = active === 0 ? "" : new Date(active).toISOString().slice(0, 16).replace("T", " ");
			console.log([id, state.padEnd(8), when.padEnd(16), `${place === "" ? "" : `${place} / `}${title}`].join("  "));
		}
		break;
	}
	case "projects":
		if (name === "delete") {
			const project = process.argv[4] ?? "";
			console.log(`deleted project "${await ask(`projects/delete/${encodeURIComponent(project)}`, 30_000)}"`);
			break;
		}
		for (const made of await ask("projects", 30_000)) console.log(made);
		break;
	case "models":
		for (const { model, provider, efforts } of await ask("models", 30_000))
			console.log(`${model}\t${provider}${efforts ? "\teffort" : ""}`);
		break;
	case "login":
	case "status":
		// Asleep, Pi Roam wouldn't hear that the code was approved.
		if (mode === "login") keepAwake("20m");
		console.log(JSON.stringify(await ask(mode === "login" ? "radius-login" : "radius-status", 30_000), null, 2));
		break;
	default:
		console.error(
			"usage: gate.mjs hooks | wake | cron <name> | connectors | projects [delete <name>] | sessions [delete <id>…] | models | login | status",
		);
		process.exitCode = 1;
}
