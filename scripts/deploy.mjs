#!/usr/bin/env node
// Puts Pi Roam on the Sprite, or brings the one there up to date with this repository. Safe to run again.
//
//   ROAM_ORG     the Fly.io organization (required)
//   ROAM_SPRITE  the Sprite's name (default: roam)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { problemsOf } from "../gate/triggers.mjs";
import { BASE, fly, liveTriggers, ORG, SPRITE, sameJson, TARGET, TRIGGERS } from "./sprite.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const PREFIX = "roam-";
const GATE = "/home/sprite/roam-sprite/gate/gate.mjs";

// Yours, so not in the repository: which repositories and prompts it names is nobody else's business.
if (!existsSync(TRIGGERS))
	writeFileSync(TRIGGERS, `${JSON.stringify({ timezone: "UTC", github: [], hooks: {}, cron: {} }, null, "\t")}\n`);
const triggers = JSON.parse(readFileSync(TRIGGERS, "utf8"));
const crons = Object.entries(triggers.cron ?? {});
const problems = problemsOf(triggers);
for (const [name] of crons)
	if (!/^[a-zA-Z0-9][\w-]{0,50}$/.test(name)) problems.push(`cron.${name}: a name is letters, digits, - and _`);
if (problems.length > 0) throw new Error(`config/triggers.json:\n${problems.join("\n")}`);

const read = (args) => JSON.parse(fly([...args, "--json"], { stdio: ["ignore", "pipe", "inherit"] }));
const onSprite = (script) => fly(["exec", ...TARGET, "--no-port-forward", "--", "bash", "-lc", script]);
const rows = (value) => (Array.isArray(value) ? value : (Object.values(value ?? {}).find(Array.isArray) ?? []));

if (!rows(read(["list", "-o", ORG])).some(({ name }) => name === SPRITE)) {
	console.log(`Creating Sprite ${SPRITE}`);
	fly(["create", "-o", ORG, SPRITE, "--skip-console"]);
} else {
	// An agent on the Sprite may have changed its triggers since: they aren't overwritten unseen.
	const live = liveTriggers();
	const base = existsSync(BASE) ? JSON.parse(readFileSync(BASE, "utf8")) : undefined;
	if (live !== undefined && !sameJson(live, triggers) && !sameJson(live, base))
		throw new Error("The triggers on the Sprite were changed there. Run `mise run pull` to take them, then deploy.");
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
writeFileSync(BASE, JSON.stringify(triggers));

console.log("Starting services");
const service = (name, args, command) =>
	fly(["services", "register", ...TARGET, name, "--restart", "always", ...args, "--", ...command]);
service(
	"roam",
	["--stop-grace", "20s"],
	[
		"bash",
		"-lc",
		// Pi starts all the same when the connectors can't be read.
		`node ${GATE} connectors; exec /home/sprite/.local/bin/pi-roam server`,
	],
);
service("http", ["--port", "8080"], ["bash", "-lc", `exec node ${GATE} wake`]);
service("hooks", ["--port", "8081"], ["bash", "-lc", `exec node ${GATE} hooks`]);
for (const name of ["roam", "http", "hooks"]) fly(["services", "restart", ...TARGET, name]);
// Only the webhooks' address is public; the wake page keeps Fly.io's sign-in in front.
fly(["config", "update", ...TARGET, "--url-auth", "sprite", "--public-service", "hooks"]);

console.log("Setting schedules");
// Made anew each time: an automation's time zone can't be changed.
for (const { name } of rows(read(["automations", "list", ...TARGET])))
	if (name.startsWith(PREFIX)) fly(["automations", "delete", ...TARGET, name, "--yes"]);
// One without a schedule has its automation made elsewhere, by hand or by an agent: that one is left alone.
for (const [name, { schedule }] of crons.filter(([, cron]) => cron.schedule))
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
