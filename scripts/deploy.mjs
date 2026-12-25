#!/usr/bin/env node
// Puts Pi Roam on the Sprite, or brings the one there up to date with this repository. Safe to run again.
//
//   ROAM_ORG     the Fly.io organization (required)
//   ROAM_SPRITE  the Sprite's name (default: roam)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ORG = process.env.ROAM_ORG;
if (!ORG) throw new Error("Set ROAM_ORG to your Fly.io organization, in mise.local.toml (see README.md)");
const SPRITE = process.env.ROAM_SPRITE ?? "roam";
const ROOT = new URL("..", import.meta.url).pathname;
const TARGET = ["-o", ORG, "-s", SPRITE];
const PREFIX = "roam-";
const GATE = "/home/sprite/roam-sprite/gate/gate.mjs";

// Yours, so not in the repository: which repositories and prompts it names is nobody else's business.
const TRIGGERS = join(ROOT, "config/triggers.json");
if (!existsSync(TRIGGERS))
	writeFileSync(TRIGGERS, `${JSON.stringify({ timezone: "UTC", github: [], hooks: {}, cron: {} }, null, "\t")}\n`);
const triggers = JSON.parse(readFileSync(TRIGGERS, "utf8"));
const crons = Object.entries(triggers.cron ?? {});
for (const [name, { schedule, prompt }] of crons)
	if (!/^[a-zA-Z0-9][\w-]{0,50}$/.test(name) || !schedule || !prompt)
		throw new Error(`triggers.json: schedule "${name}" needs a plain name, a schedule and a prompt`);

const fly = (args, options = {}) =>
	execFileSync("fly", ["sprites", ...args], { encoding: "utf8", stdio: ["ignore", "inherit", "inherit"], ...options });
const read = (args) => JSON.parse(fly([...args, "--json"], { stdio: ["ignore", "pipe", "inherit"] }));
const onSprite = (script) => fly(["exec", ...TARGET, "--no-port-forward", "--", "bash", "-lc", script]);
const rows = (value) => (Array.isArray(value) ? value : (Object.values(value ?? {}).find(Array.isArray) ?? []));

if (!rows(read(["list", "-o", ORG])).some(({ name }) => name === SPRITE)) {
	console.log(`Creating Sprite ${SPRITE}`);
	fly(["create", "-o", ORG, SPRITE, "--skip-console"]);
}

console.log("Installing");
const archive = join(tmpdir(), `roam-sprite-${process.pid}.tgz`);
try {
	execFileSync("tar", ["--no-xattrs", "-czf", archive, "-C", ROOT, "gate", "plugin", "config", "scripts"], {
		env: { ...process.env, COPYFILE_DISABLE: "1" },
	});
	fly(["file", "push", ...TARGET, archive, "/tmp/roam-sprite.tgz"]);
} finally {
	rmSync(archive, { force: true });
}
onSprite("set -e; d=$(mktemp -d); tar -xzf /tmp/roam-sprite.tgz -C $d; sh $d/scripts/install-on-sprite.sh; rm -rf $d");

console.log("Starting services");
const service = (name, args, command) =>
	fly(["services", "register", ...TARGET, name, "--restart", "always", ...args, "--", ...command]);
service("roam", ["--stop-grace", "20s"], ["/home/sprite/.local/bin/pi-roam", "server"]);
service("http", ["--port", "8080"], ["bash", "-lc", `exec node ${GATE} wake`]);
service("hooks", ["--port", "8081"], ["bash", "-lc", `exec node ${GATE} hooks`]);
for (const name of ["roam", "http", "hooks"]) fly(["services", "restart", ...TARGET, name]);
// Only the webhooks' address is public; the wake page keeps Fly.io's sign-in in front.
fly(["config", "update", ...TARGET, "--url-auth", "sprite", "--public-service", "hooks"]);

console.log("Setting schedules");
// Made anew each time: an automation's time zone can't be changed.
for (const { name } of rows(read(["automations", "list", ...TARGET])))
	if (name.startsWith(PREFIX)) fly(["automations", "delete", ...TARGET, name, "--yes"]);
for (const [name, { schedule }] of crons)
	fly([
		"automations",
		"create",
		...TARGET,
		PREFIX + name,
		"--cron",
		schedule,
		"--timezone",
		triggers.timezone ?? "UTC",
		"--timeout",
		"5m",
		"--exec",
		"--",
		"bash",
		"-lc",
		`exec node ${GATE} cron ${name}`,
	]);

console.log("\nOpen this address to wake your Pi and go to it in Radius:");
fly(["url", ...TARGET]);
fly(["config", ...TARGET]);
