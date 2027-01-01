// The queue the gate (`gate/gate.mjs`) writes and this plugin reads: one JSON file per job in `inbox/`. A job is moved
// to `done/` once its session has its input, or to `failed/` after the last of `RETRY_MS`. It is on disk so a job
// accepted while Pi Roam is still starting, or stopping, isn't lost.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** A job as the gate writes it. */
export type Job = {
	readonly id: string;
	/** Who the agent reads as the sender: "GitHub", "Schedule", a hook's name. */
	readonly from: string;
	/** The name of a session made for this job alone. */
	readonly title: string;
	readonly text: string;
	/** What goes before the text: once in a session its trigger names, always in a session of the job's own. */
	readonly initial?: string;
	/** The session it goes to, by the name its trigger gives it: made when absent. A session of its own when left out. */
	readonly session?: string;
	/** The model its session answers with, set before the job goes in; as the session has it when left out. */
	readonly model?: string;
	readonly provider?: string;
	readonly effort?: string;
	/** The project a session made for it goes in, by name (`a/b`: b in a); right below Global when left out. */
	readonly project?: string;
	/** The folder a session made for it works in; a scratch folder when left out. */
	readonly folder?: string;
};

/** The waits before each further try. Together they fit in the 5 minutes the gate holds the Sprite awake. */
const RETRY_MS = [1_000, 5_000, 30_000, 120_000];

export class Spool {
	readonly #root: string;
	readonly #retryMs: readonly number[];
	/** The jobs that failed so far: how often, and when each is due again. */
	readonly #failed = new Map<string, { readonly tries: number; readonly due: number }>();

	constructor(root: string, retryMs: readonly number[] = RETRY_MS) {
		this.#root = root;
		this.#retryMs = retryMs;
	}

	async open(): Promise<void> {
		for (const folder of ["inbox", "done", "failed"])
			await mkdir(join(this.#root, folder), { recursive: true, mode: 0o700 });
	}

	/** Whether a job waits for another try. */
	get retrying(): boolean {
		return this.#failed.size > 0;
	}

	/**
	 * Gives each job that is due to `start`, in the order they came. Answers in how many milliseconds the next failed one
	 * is due, `undefined` when none waits.
	 */
	async drain(
		start: (job: Job) => Promise<void>,
		failed: (job: string, error: unknown, last: boolean) => void,
	): Promise<number | undefined> {
		for (const name of await this.#waiting()) {
			const before = this.#failed.get(name);
			if (before !== undefined && before.due > Date.now()) continue;
			const from = join(this.#root, "inbox", name);
			let called = name;
			try {
				const job = checked(JSON.parse(await readFile(from, "utf8")));
				called = job.session ?? job.title;
				await start(job);
				await rename(from, join(this.#root, "done", name));
				this.#failed.delete(name);
			} catch (error) {
				const tries = (before?.tries ?? 0) + 1;
				const wait = this.#retryMs[tries - 1];
				failed(called, error, wait === undefined);
				if (wait !== undefined) {
					this.#failed.set(name, { tries, due: Date.now() + wait });
					continue;
				}
				this.#failed.delete(name);
				await writeFile(join(this.#root, "failed", `${name}.error.txt`), String(error), { mode: 0o600 });
				await rename(from, join(this.#root, "failed", name));
			}
		}
		if (this.#failed.size === 0) return undefined;
		return Math.max(0, Math.min(...[...this.#failed.values()].map(({ due }) => due)) - Date.now());
	}

	async #waiting(): Promise<string[]> {
		const inbox = join(this.#root, "inbox");
		const names = (await readdir(inbox)).filter((name) => name.endsWith(".json") && !name.startsWith("."));
		const jobs = await Promise.all(
			names.map(async (name) => ({ name, at: (await stat(join(inbox, name))).mtimeMs })),
		);
		return jobs.sort((a, b) => a.at - b.at).map(({ name }) => name);
	}
}

/**
 * What the agent is sent for `job`, and the hash of the initial prompt in it (`undefined`: none in it). `had`: the hashes
 * its session had before. By its text, so triggers that share a session each have theirs sent, and an edited one again.
 */
export function inputOf(job: Job, had: readonly string[]): { readonly text: string; readonly initial?: string } {
	if (job.initial === undefined) return { text: job.text };
	const initial = createHash("sha256").update(job.initial).digest("hex");
	if (job.session !== undefined && had.includes(initial)) return { text: job.text };
	return { text: `${job.initial}\n\n${job.text}`, initial };
}

/** A map kept in a file of its own, a JSON list of its entries. */
export class Kept<V> {
	readonly #file: string;

	constructor(file: string) {
		this.#file = file;
	}

	async entries(): Promise<[string, V][]> {
		return [...(await this.#read())];
	}

	async get(key: string): Promise<V | undefined> {
		return (await this.#read()).get(key);
	}

	async set(key: string, value: V): Promise<void> {
		await this.#write((await this.#read()).set(key, value));
	}

	async delete(key: string): Promise<void> {
		const map = await this.#read();
		if (map.delete(key)) await this.#write(map);
	}

	async #write(map: Map<string, V>): Promise<void> {
		await writeFile(`${this.#file}.new`, JSON.stringify([...map], null, 2), { mode: 0o600 });
		await rename(`${this.#file}.new`, this.#file);
	}

	async #read(): Promise<Map<string, V>> {
		try {
			return new Map(JSON.parse(await readFile(this.#file, "utf8")) as [string, V][]);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
			throw error;
		}
	}
}

function checked(value: unknown): Job {
	const job = value as Partial<Job> | null;
	for (const field of ["id", "from", "title", "text"] as const)
		if (typeof job?.[field] !== "string" || job[field] === "") throw new Error(`the job has no ${field}`);
	return job as Job;
}
