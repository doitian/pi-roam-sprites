// The playbook: one YAML file that says all of a Sprite, with the files it brings beside it. This file reads it and says
// what is wrong with it.
//
//   PLAYBOOK  the file (default: playbook/playbook.yaml)
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseDocument } from "yaml";
import { problemsOf } from "../gate/triggers.mjs";

export const HOME = "/home/sprite";
const TOP = [
	"org",
	"sprite",
	"labels",
	"spendLimit",
	"timezone",
	"projects",
	"repos",
	"files",
	"plugins",
	"notify",
	"github",
	"hooks",
	"cron",
];
const TRIGGER = ["prompt", "initialPrompt", "session", "project", "folder", "provider", "model", "effort"];

/** `path` on the Sprite, whole: `~` is the home folder there. */
const place = (path) => String(path).replace(/^~(?=\/|$)/, HOME);

/** The playbook at `file` as the scripts use it; throws a list of all that is wrong. */
export function readPlaybook(file = resolve(process.env.PLAYBOOK ?? "playbook/playbook.yaml")) {
	if (!existsSync(file))
		throw new Error(
			`There is no ${file}. Start from the example (cp -R playbook.example playbook) or clone your own to playbook/`,
		);
	const document = parseDocument(readFileSync(file, "utf8"));
	if (document.errors.length > 0) throw new Error(document.errors.map(({ message }) => message).join("\n"));
	return checked(document.toJS() ?? {}, dirname(file));
}

/** `raw` checked and with its defaults; `from` paths start at `folder`. */
export function checked(raw, folder) {
	const problems = [];
	const need = (right, problem) => right || problems.push(problem);
	const known = (where, value, keys) => {
		for (const key of Object.keys(value ?? {}))
			need(keys.includes(key), `${where}${key} is not known (${keys.join(", ")})`);
	};
	known("", raw, TOP);
	need(/^[a-z0-9][a-z0-9-]*$/.test(raw.org ?? ""), "org: your Fly.io organization's name in addresses");
	const sprite = raw.sprite ?? "roam";
	need(/^[a-z0-9][a-z0-9-]*$/.test(sprite), "sprite: small letters, digits and -");
	const labels = raw.labels ?? [];
	need(
		Array.isArray(labels) && labels.every((label) => typeof label === "string" && label !== ""),
		"labels: a list of texts",
	);
	need(raw.spendLimit === undefined || raw.spendLimit > 0, "spendLimit: US dollars a month");
	const projects = (raw.projects ?? []).map((project) => ({ ...project, folder: place(project.folder) }));
	for (const { name, folder: at } of projects)
		need(name && at.startsWith("/"), `projects: ${name} needs a name and a folder`);

	const below = (path) => place(path).startsWith(`${HOME}/`) && !place(path).split("/").includes("..");
	const repos = Object.entries(raw.repos ?? {}).map(([path, given]) => {
		const repo = typeof given === "string" ? { url: given } : (given ?? {});
		known(`repos ${path}: `, repo, ["url", "branch"]);
		need(below(path), `repos ${path}: a path below ~`);
		// `owner/name` is GitHub's.
		const address = String(repo.url ?? "").replace(/^([\w-]+\/[\w.-]+?)(\.git)?$/, "https://github.com/$1.git");
		const url = URL.canParse(address) ? new URL(address) : undefined;
		const open = url?.protocol === "https:" && url.username === "" && url.password === "";
		need(open, `repos ${path}: owner/name on GitHub, or the https address of a public repository`);
		need(repo.branch === undefined || /^\w[\w./-]*$/.test(repo.branch), `repos ${path}: branch is a branch's name`);
		return { path: place(path).replace(/\/+$/, ""), url: address, branch: repo.branch };
	});

	const plugins = (raw.plugins ?? []).map((source) => place(source));
	for (const source of plugins)
		need(
			/^(npm|git):\S+$/.test(source) || (below(source) && !/\/$/.test(source)),
			`plugins: ${source} is no ~/folder, npm:… or git:…`,
		);

	known("notify: ", raw.notify, ["pushover", "on"]);
	const on = raw.notify?.on ?? [];
	const ofWhat = ["sign-in", "failed-job"];
	need(raw.notify === undefined || raw.notify.pushover === true, "notify: pushover: true is the one way there is");
	need(Array.isArray(on) && on.every((one) => ofWhat.includes(one)), `notify: on is a list of ${ofWhat.join(", ")}`);

	const files = Object.entries(raw.files ?? {}).map(([path, given]) => {
		const file = typeof given === "string" ? { text: given } : (given ?? {});
		known(`files ${path}: `, file, ["text", "from", "mode"]);
		const source = file.from === undefined ? undefined : resolve(folder, file.from);
		need((file.text === undefined) !== (source === undefined), `files ${path}: either its text or from`);
		need(source === undefined || existsSync(source), `files ${path}: there is no ${source}`);
		need(below(path), `files ${path}: a path below ~`);
		need(file.mode === undefined || /^0?[0-7]{3}$/.test(file.mode), `files ${path}: mode is a text such as "0600"`);
		const text = source && existsSync(source) ? readFileSync(source, "utf8") : (file.text ?? "");
		return { path: place(path), text, mode: Number.parseInt(file.mode ?? "0644", 8) };
	});

	/** `trigger` with its prompts read in and its folder whole. */
	const placed = (where, trigger) => {
		const whole = { ...trigger };
		for (const field of ["prompt", "initialPrompt"]) {
			const from = whole[field]?.from;
			if (from === undefined) continue;
			known(`${where}.${field}: `, whole[field], ["from"]);
			const source = resolve(folder, from);
			if (need(existsSync(source), `${where}.${field}: there is no ${source}`) === true)
				whole[field] = readFileSync(source, "utf8").trimEnd();
			else whole[field] = "missing";
		}
		if (whole.folder !== undefined) whole.folder = place(whole.folder);
		return whole;
	};
	const each = (part, make) =>
		Object.fromEntries(Object.entries(raw[part] ?? {}).map(([name, trigger]) => [name, make(name, trigger)]));
	const triggers = {
		timezone: raw.timezone ?? "UTC",
		github: (raw.github ?? []).map((rule, at) => placed(`github[${at}]`, rule)),
		hooks: each("hooks", (name, hook) => placed(`hooks.${name}`, hook)),
		cron: each("cron", (name, cron) => placed(`cron.${name}`, cron)),
	};
	for (const [at, rule] of triggers.github.entries())
		known(`github[${at}].`, rule, ["repos", "events", "authors", ...TRIGGER]);
	for (const [name, hook] of Object.entries(triggers.hooks)) {
		known(`hooks.${name}.`, hook, TRIGGER);
		need(/^[\w-]{1,64}$/.test(name), `hooks.${name}: a name is letters, digits, - and _`);
	}
	for (const [name, cron] of Object.entries(triggers.cron)) {
		known(`cron.${name}.`, cron, ["schedule", ...TRIGGER]);
		need(/^[a-zA-Z0-9][\w-]{0,50}$/.test(name), `cron.${name}: a name is letters, digits, - and _`);
		need(/^\S+( \S+){4}$/.test(cron.schedule ?? ""), `cron.${name}: a schedule has five fields, such as "0 9 * * *"`);
	}
	need(validZone(triggers.timezone), `timezone: ${triggers.timezone} is none, such as Europe/London`);
	problems.push(...problemsOf(triggers));
	if (problems.length > 0) throw new Error(`The playbook:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
	return {
		org: raw.org,
		sprite,
		labels,
		spendLimit: raw.spendLimit,
		projects,
		repos,
		files,
		plugins,
		notify: on,
		triggers,
	};
}

function validZone(timeZone) {
	try {
		return Boolean(new Intl.DateTimeFormat("en", { timeZone }));
	} catch {
		return false;
	}
}
