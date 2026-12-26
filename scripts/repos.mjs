// The playbook's public repositories: cloned when missing, pulled when there. Sent to the Sprite by `roam.mjs` with `input`
// before it. A pull only moves forward: a clone with work of its own is left as it is, and said.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

/** Runs git; a repository that wants a password is an error, never a question. */
function git(args, cwd) {
	const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "true", LC_ALL: "C" };
	return execFileSync("git", args, {
		cwd,
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 300_000,
	}).trim();
}

const works = (run) => {
	try {
		run();
		return true;
	} catch {
		return false;
	}
};
const why = (error) => (error.stderr ?? "").trim().split("\n").pop() || error.message;

/** What `repo` ({ path, url, branch }) needs: `clone`, `pull`, `none`, or a `problem` in words. */
export function stateOf({ path, url, branch }) {
	if (!existsSync(path) || readdirSync(path).length === 0) return { does: "clone" };
	if (!existsSync(join(path, ".git"))) return { does: "problem", problem: "a folder is there that is no clone" };
	try {
		const origin = git(["remote", "get-url", "origin"], path);
		if (origin !== url) return { does: "problem", problem: `it is a clone of ${origin}` };
		const now = git(["branch", "--show-current"], path);
		const wanted = branch ?? now;
		if (wanted === "") return { does: "problem", problem: "it is on no branch" };
		const [there] = git(["ls-remote", url, `refs/heads/${wanted}`], path).split(/\s/);
		if (!there) return { does: "problem", problem: `it has no branch ${wanted} at its origin` };
		// Ahead of its origin is as good as level.
		if (now === wanted && works(() => git(["merge-base", "--is-ancestor", there, "HEAD"], path)))
			return { does: "none" };
		return { does: "pull" };
	} catch (error) {
		return { does: "problem", problem: why(error) };
	}
}

/** Clones or pulls `repo`; what was done, as `stateOf` says it. */
export function sync(repo) {
	const state = stateOf(repo);
	const { path, url, branch } = repo;
	try {
		if (state.does === "clone") {
			mkdirSync(dirname(path), { recursive: true });
			git(["clone", "--quiet", ...(branch ? ["--branch", branch] : []), "--", url, path]);
		} else if (state.does === "pull") {
			const now = git(["branch", "--show-current"], path);
			const wanted = branch ?? now;
			git(["fetch", "--quiet", "origin", `+refs/heads/${wanted}:refs/remotes/origin/${wanted}`], path);
			if (now !== wanted) git(["switch", "--quiet", wanted], path);
			git(["merge", "--quiet", "--ff-only", `refs/remotes/origin/${wanted}`], path);
		}
		return state;
	} catch (error) {
		return { does: "problem", problem: `${state.does} failed: ${why(error)}` };
	}
}

if (typeof input !== "undefined") {
	const answer = input.repos.map((repo) => ({ path: repo.path, ...(input.sync ? sync(repo) : stateOf(repo)) }));
	console.log(JSON.stringify(answer));
}
