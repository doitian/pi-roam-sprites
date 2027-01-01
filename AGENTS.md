# Working here

This repository runs a Pi Roam server on a Fly.io Sprite. **`playbook/playbook.yaml` is the source of truth for the
person's own Sprite**: its name, labels, spend limit, projects, repositories, files, plugins, schedules, GitHub
rules and webhooks.

When the person asks for a change to their Sprite ("run it at 7", "add a webhook", "tell the bookmark job to …", "add a
label"), change the playbook and apply it. Don't change the Sprite by hand (`fly sprites`, a shell there, its files): the
next apply would undo it, or stop because of it.

## Change the Sprite

1. Read `playbook/playbook.yaml`. There is none: ask whether they have a playbook repository to clone to `playbook/`, else
   `cp -R playbook.example playbook`, and ask for the organization and what they want.
2. Edit it, or the file beside it that it takes `from`. Keep the person's words and comments elsewhere as they are.
3. `mise run diff` shows what applying would change, without changing it. Read it: only what was asked may be in it.
4. `mise run apply`. It creates the Sprite when there is none, restarts Pi Roam only when this repository's code changed,
   and ends with what is left for the person to do.
5. `playbook/` is a private Git repository of its own. Commit the change there (`git -C playbook …`), and push it if it has a
   remote. Not one yet: offer to make it.
6. Say what changed, and when it counts: a prompt from the next event, a schedule from its next time.

Ask first when the change isn't what they asked for word by word, and before anything that costs or can't be undone: a new
Sprite, another `sprite` or `org` (that makes a second Sprite and leaves the old one running), a higher `spendLimit`, a
plugin they didn't name (it runs with all Pi can reach), `authors: ["*"]`.

**"CHANGED ON THE SPRITE"**: someone, maybe an agent there, edited a file the playbook manages. `apply` stops and changes
nothing. Show the person the difference (`mise run diff`), bring what they want to keep into the playbook, and only then
`mise run apply --overwrite`.

**A restart** (the plan says "update the code and restart Pi Roam") interrupts agents at work: ask whether now is good.

## The playbook

`playbook.example/playbook.yaml` shows every field with a comment; `scripts/playbook.mjs` checks them and names what is wrong.

| Field | |
| --- | --- |
| `org`, `sprite` | the Fly.io organization; the Sprite's name (`roam` when left out) |
| `labels` | labels to have on the Sprite, for connectors that ask for one. Others there are left alone |
| `spendLimit` | US dollars a month |
| `timezone` | of all schedules, such as `Asia/Shanghai` |
| `projects` | Pi's projects: `name` (`a/b`: b in a) and `folder`. Made when missing, never deleted |
| `repos` | path on the Sprite: a public repository, `owner/name` on GitHub or its https address, or `{ url, branch }`. Each apply clones or pulls it, never over work done in the clone. Private ones aren't supported |
| `files` | path on the Sprite (`~/…`): the text, or `{ from: <file in playbook/>, mode: "0600" }` |
| `plugins` | Pi Roam plugins: `~/<folder>` (one from `repos`), `npm:…` or `git:…`. Taken out: removed from Pi, its data kept |
| `notify` | `{ pushover: true, on: [sign-in, failed-job] }`: a notice on the phone when a provider's sign-in ended or a job failed. Through the Composio connector |
| `cron.<name>` | `schedule` (five fields) and a trigger's fields. At most 10. |
| `github[]` | `repos`, `events`, maybe `authors`, and a trigger's fields |
| `hooks.<name>` | a trigger's fields; called at `/hook/<name>` |

A trigger's fields: `prompt` (each time, required), `initialPrompt` (once in a session with a name), `session`, `project`,
`folder` (else the project's, else a scratch folder), `provider`, `model`, `effort`. README.md, "Triggers", has them in full.

- What is taken out of the playbook: a schedule, rule or webhook stops; a file, label or project stays on the Sprite.
- `prompt` and `initialPrompt` take a text or `{ from: <file in playbook/> }`: a job's long ones and its scripts go in
  `playbook/<job>/`.
- Give each cron job a `folder` of its own (`~/bots/<job>`), its files there too, so jobs stay out of each other's context.
- Short text goes in a block (`|`). Quote schedules and anything with `{…}` or `*` at its start.
- Rules that must hold at every run belong in `prompt` too: in a long session the initial prompt may get summarized.
- Never put a secret in it. Accounts are reached through connectors (Fly.io dashboard) and MCP.
- `mise run models` lists the models and providers this Sprite's Pi has.

## Not in the playbook

Sessions and their history, sign-ins (Radius, model providers), webhook secrets (made on the Sprite: `mise run secrets`) and
files agents write. Deleting the Sprite loses them.

`mise run sessions` lists the sessions, and `mise run sessions delete <id>…` deletes them **for good**. Name the ones you mean
(name, project, last active: names can repeat) and have the person say yes before deleting. A trigger whose session is
deleted makes a new one, with its initial prompt, at its next event. Projects are made by the playbook. To delete one:
take it out there and apply, delete its sessions, then `mise run projects delete <name>`. Its folder stays on the Sprite.

## Change the code

`gate/` answers webhooks and schedules beside Pi Roam, `plugin/` is the Pi Roam plugin that starts sessions, `scripts/` applies
the playbook. `mise run test` checks and tests. This repository is public: `playbook/` is ignored by Git and stays so, and nothing of theirs (names, addresses, prompts) goes in code, examples, commits or messages.
