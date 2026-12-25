// Keeps the Sprite awake while there is work. A Sprite sleeps 30 s after its last inbound connection, and neither a
// working agent nor Radius's link (a connection this Pi opens itself) counts as one. A session's worker runs while its
// agent works or a page has it open, and for 5 minutes after, so "a worker runs" is the sign of work. A page open elsewhere
// in Pi (Home, Settings) shows as a connection to Pi Roam's own port, which Radius's link makes for it.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Long enough to outlast a missed renewal, short enough that the Sprite sleeps soon after the work ends. */
const LEASE = "3m";
export const RENEW_MS = 60_000;

/** Takes a keep-awake lease; does nothing where `sprite-env` is missing (a Pi that isn't on a Sprite). */
export async function keepAwake(): Promise<void> {
	try {
		await run("sprite-env", ["keep-awake", "--for", LEASE], { timeout: 15_000 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

/** Whether a page has a connection to `port` of this device open (read from Linux's `/proc`; `false` elsewhere). */
export async function pageOpen(port: number | undefined): Promise<boolean> {
	if (port === undefined) return false;
	const tables = await Promise.all(
		["tcp", "tcp6"].map((name) => readFile(`/proc/net/${name}`, "utf8").catch(() => "")),
	);
	return tables.some((table) => connected(table, port));
}

/** Whether `/proc/net/tcp`'s `table` has an established connection whose local port is `port`. */
export function connected(table: string, port: number): boolean {
	const local = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
	return table.split("\n").some((line) => {
		const [, address, , state] = line.trim().split(/\s+/);
		return state === "01" && address?.endsWith(local) === true;
	});
}
