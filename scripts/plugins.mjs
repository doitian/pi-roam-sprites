// The playbook's Pi Roam plugins: installed when missing, removed once they are taken out of it. Sent to the Sprite by
// `roam.mjs` with `input` before it. One installed by other means is left alone.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The key Pi lists the source `text` by: a folder's path, else the source without its version. */
export function keyOf(text) {
	return text.startsWith("/") ? `dir:${text}` : text.replace(/(?<=[^/:])@[^@/]+$/, "");
}

/** What to do so that Pi's `sources` (keys) are as `wanted`, `applied` being what the playbook had last. */
export function planOf(wanted, applied, sources) {
	const keys = wanted.map(keyOf);
	return {
		// Another version of one that is there is an install too.
		install: wanted.filter(
			(text) => !sources.includes(keyOf(text)) || !(text.startsWith("/") || applied.includes(text)),
		),
		remove: applied.map(keyOf).filter((key) => !keys.includes(key) && sources.includes(key)),
		extra: sources.filter((key) => !keys.includes(key) && !applied.map(keyOf).includes(key)),
	};
}

if (typeof input !== "undefined") {
	const pi = (...args) =>
		execFileSync(join(homedir(), ".local/bin/pi-roam"), args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 300_000,
		});
	const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
	const listed = () => {
		// Pi may still be starting.
		for (let tries = 1; ; tries++) {
			try {
				return JSON.parse(pi("plugin", "sources", "--json")).sources;
			} catch (error) {
				if (tries === 20) throw error;
				pause(3000);
			}
		}
	};
	/** Installs what the plugin in `folder` depends on: Pi runs no npm in a folder of the person's. */
	const dependencies = (folder) => {
		const file = join(folder, "package.json");
		if (!existsSync(file) || Object.keys(JSON.parse(readFileSync(file, "utf8")).dependencies ?? {}).length === 0)
			return;
		const how = existsSync(join(folder, "package-lock.json")) ? ["ci"] : ["install", "--no-package-lock"];
		execFileSync("npm", [...how, "--omit=dev", "--omit=peer", "--ignore-scripts", "--no-audit", "--no-fund"], {
			cwd: folder,
			stdio: "pipe",
		});
	};
	const file = join(homedir(), ".roam-sprite/applied.json");
	const applied = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).plugins ?? []) : [];
	const does = [];
	const attempt = (what, name, run) => {
		try {
			run();
			does.push({ what, name });
		} catch (error) {
			does.push({
				what,
				name,
				problem:
					`${error.stdout ?? ""}${error.stderr ?? ""}`.trim().split("\n").slice(-3).join(" ") || error.message,
			});
		}
	};
	const plan = planOf(
		input.wanted,
		applied,
		listed().map(({ source }) => source),
	);
	if (input.step === "remove")
		for (const key of plan.remove)
			attempt("removed", key.replace(/^dir:/, ""), () => pi("plugin", "remove", key.replace(/^dir:/, "")));
	if (input.step === "install") {
		for (const text of plan.install)
			attempt("installed", text, () => {
				if (text.startsWith("/")) dependencies(text);
				pi("plugin", "install", text, "--yes");
			});
	}
	if (input.step === "reload")
		attempt("reloaded", input.wanted.filter((text) => text.startsWith("/")).join(", "), () => {
			for (const text of input.wanted) if (text.startsWith("/")) dependencies(text);
			pi("apply");
		});
	// A folder whose package.json changed is taken up at Pi's next start only.
	const restart = listed().filter(
		({ source, state }) => input.wanted.map(keyOf).includes(source) && state.kind === "deps_changed",
	);
	console.log(JSON.stringify({ ...plan, does, restart: restart.map(({ label }) => label) }));
}
