// Runs on the Sprite, sent there by `roam.mjs` with `input` before it. Reads or writes the files the playbook manages,
// and keeps what was applied (`~/.roam-sprite/applied.json`: the code's hash, each file's, and the plugins), so that a change made on
// the Sprite since is seen before it is written over.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const STATE = join(homedir(), ".roam-sprite");
const APPLIED = join(STATE, "applied.json");
const hash = (text) => createHash("sha256").update(text).digest("hex");
const json = (file, none) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : none);

function put(path, text, mode) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(`${path}.new`, text, { mode });
	chmodSync(`${path}.new`, mode);
	renameSync(`${path}.new`, path);
}

const applied = json(APPLIED, { code: null, files: {}, plugins: [] });
if (input.write === undefined) {
	const files = Object.fromEntries(
		input.paths.filter((path) => existsSync(path)).map((path) => [path, readFileSync(path, "utf8")]),
	);
	const changed = Object.keys(files).filter((path) => hash(files[path]) !== applied.files[path]);
	console.log(
		JSON.stringify({
			code: applied.code,
			managed: Object.keys(applied.files),
			plugins: applied.plugins ?? [],
			files,
			changed,
		}),
	);
} else {
	mkdirSync(STATE, { recursive: true, mode: 0o700 });
	for (const { path, text, mode } of input.write) put(path, text, mode);
	// One secret for GitHub and one for each hook, made here and kept.
	const secrets = json(join(STATE, "secrets.json"), {});
	const fresh = () => randomBytes(32).toString("hex");
	secrets.github ??= fresh();
	secrets.hooks ??= {};
	for (const name of input.hooks) secrets.hooks[name] ??= fresh();
	put(join(STATE, "secrets.json"), JSON.stringify(secrets, null, 2), 0o600);
	put(
		APPLIED,
		JSON.stringify(
			{
				code: input.code,
				plugins: input.plugins,
				files: Object.fromEntries(input.all.map(({ path, text }) => [path, hash(text)])),
			},
			null,
			2,
		),
		0o600,
	);
}
