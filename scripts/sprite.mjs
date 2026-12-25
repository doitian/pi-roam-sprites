// The Sprite the scripts work on, and the triggers there.
//
//   ROAM_ORG     the Fly.io organization (required)
//   ROAM_SPRITE  the Sprite's name (default: roam)
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

export const ORG = process.env.ROAM_ORG;
if (!ORG) throw new Error("Set ROAM_ORG to your Fly.io organization, in mise.local.toml (see README.md)");
export const SPRITE = process.env.ROAM_SPRITE ?? "roam";
export const TARGET = ["-o", ORG, "-s", SPRITE];

export const TRIGGERS = new URL("../config/triggers.json", import.meta.url).pathname;
/** The triggers as last deployed or pulled: what tells a change made on the Sprite from one made here. */
export const BASE = new URL("../config/.triggers.base.json", import.meta.url).pathname;

export const fly = (args, options = {}) =>
	execFileSync("fly", ["sprites", ...args], { encoding: "utf8", stdio: ["ignore", "inherit", "inherit"], ...options });

/** The triggers on the Sprite; `undefined` when it has none yet. */
export function liveTriggers() {
	const script = "cat ~/.roam-sprite/triggers.json 2>/dev/null || true";
	const text = fly(["exec", ...TARGET, "--no-port-forward", "--no-stdin", "--", "bash", "-lc", script], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	return text.trim() === "" ? undefined : JSON.parse(text);
}

export const sameJson = isDeepStrictEqual;
