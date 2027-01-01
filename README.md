# Pi Roam on a Fly.io Sprite

A Pi Roam server on a Sprite (Sprites 2) that sleeps when idle. It wakes when you open its address, when a webhook
arrives, and on a schedule.

| Part | Where | What |
| --- | --- | --- |
| `roam` service | private | Pi Roam, connected to Radius |
| `http` service, :8080 | behind Fly.io's sign-in | Wakes the Pi, waits until Radius has it online, sends the browser there |
| `hooks` service, :8081 | public | `POST /github` (signed), `POST /hook/<name>` (secret); nothing else |
| automations `roam-*` | Fly.io | One per schedule: wakes the Sprite and queues its job |
| plugin `ian.sprite` | in Pi Roam | Gives each job to its session; keeps the Sprite awake while an agent works or a page is open |

## Set up

1. Turn on Sprites for your Fly.io organization: <https://fly.io/dashboard/ORG/sprites>.
2. Get this repository and [mise](https://mise.jdx.dev), then:

   ```sh
   mise trust && mise install
   fly auth login
   cp -R playbook.example playbook   # or git clone <your playbook's repository> playbook
   $EDITOR playbook/playbook.yaml    # set org, and what else you like
   mise run apply
   mise run login                    # a code to approve: signs Pi in to Radius
   ```

3. Open the address `apply` prints, and in Pi sign in to a model provider and choose a model in Global's session defaults.
   Bookmark the address: it wakes your Pi.

Or give an agent this, in a checkout: *Set up my Sprite with this repository. Read AGENTS.md, make me a playbook and
apply it.*

**A sleeping Pi shows offline in Radius and can't be woken from there**: Radius reaches a Pi only over a connection the
Pi opens, which sleep ends. Open the address instead.

## The playbook

`playbook/playbook.yaml` says all of your Sprite: name, labels, spend limit, projects, files and triggers.
`playbook.example/` shows every field. Files and prompts it takes `from` lie beside it. The folder `playbook/` is yours
and Git ignores it here: make it a private repository of its own (`cd playbook && git init`), and on another computer
clone that one to `playbook/`. With it, `mise run apply` makes the same Sprite again from nothing. What it can't bring back: sessions, sign-ins,
webhook secrets, and files agents wrote.

- `mise run diff` shows what would change, `mise run apply` does it. Pi restarts only when this repository's code changed.
- A file changed on the Sprite since stops `apply`. Bring the change into the playbook, then `mise run apply --overwrite`.
- What you take out: a schedule, rule or webhook stops (its Fly automation is removed, one made by hand for a job too); a file, label or project stays on the Sprite.
- `repos` clones public repositories (`owner/name` on GitHub, or an https address) when they are missing, and pulls them at each `mise run apply`. A clone
  with changes or commits of its own is left as it is, with a note.
- `plugins` installs Pi Roam plugins, from a folder (such as one in `repos`), npm or git. One you take out is removed, its data
  stays; one installed in Pi by hand is left alone. After a pull, Pi loads a folder plugin's new code.
- `mise run sessions` lists Pi's sessions, `mise run sessions delete <id>…` deletes them for good.
  `mise run projects delete <name>` deletes an empty project.
- `PLAYBOOK=playbook/other.yaml mise run apply` works on another Sprite.

## Triggers

- **`github`**: the first rule matching `repos` and `events` (`issues` or `issues.opened`) starts a session. By default
  only events written by the repository's owner, members and collaborators count. `"authors": ["*"]` takes anyone's:
  on a public repository that lets strangers put text in front of an agent with a shell. Events that name no author
  (`workflow_run`) need it too.
- **`hooks`**: `curl -X POST -H "x-hook-secret: …" -d '{…}' https://…/hook/<name>`. An `x-delivery-id` header makes a
  retry count once.
- **`cron`**: `schedule` in five fields, in the playbook's `timezone`. A Sprite holds 10 automations.

**`session`** names the session a trigger's events go to. It is made at the first event and used again for the next ones;
once you archive or delete it, the next event makes a new one. Triggers with the same name share a session. Without
`session` each event gets its own.

| `session` | Events go to |
| --- | --- |
| `"GitHub inbox"` | one session for all |
| `"{repo}#{number}"` | one per issue or pull request |
| `"{repo} {ref}"` | one per branch (pushes) |

GitHub rules know `{repo}`, `{number}`, `{event}`, `{ref}` and `{sender}`; hooks know the top-level fields of their JSON.
An event without a field its name uses gets a session of its own. An event that comes while the agent works waits until it
is done. Rename a session in Pi as you like: events still find it.

**`prompt`** is sent with each event. **`initialPrompt`**, if there is one, goes before it: in a session the trigger names
only the first time, and without `session` each time, as each event starts a session then. Put the standing instructions
there and keep `prompt` short. A new session (the old one archived or deleted) has it again. So does one that hasn't had
this text yet: when a second trigger shares the session, when you edit it, or when you add one to a session in use.

**`model`** and **`effort`** say what answers, on any trigger; `mise run models` lists the models. `effort` is `off`,
`minimal`, `low`, `medium`, `high`, `xhigh` or `max`; a model without that level uses the nearest it has. Each event sets
them on its session, one already there too, over a choice made in Pi. What you leave out stays as the session has it: Pi's
default in a new one. If several providers offer the model, `provider` names one. An event whose model Pi doesn't have
ends in `failed/`: no other model takes its place.

**`project`** puts a new session in a project, by its name in Pi (`"bots"`, or `"team/bots"` for one inside another).
List it under `projects`, or make it in Pi: an event whose project isn't there ends in `failed/`. Without it the session is right below
Global. A session already there stays where it is; move it in Pi and events still find it.

**`folder`** is where a new session works, made when missing. Without it: the project's folder, or Pi's scratch folder without
`project` too. Give each cron job its own, such as `~/bots/morning`, so jobs don't read each other's files.

In GitHub, add a webhook with the address `https://hooks--roam--default--ORG.sprites.app/github` (`mise run apply`
prints yours), content type `application/json`, and the `github` secret from `mise run secrets`.

## Notices

With `notify` in the playbook, the plugin in Pi tells your phone through Pushover what no agent could: that a model provider
must be signed in to again (`sign-in`), and that a trigger's job failed or couldn't start (`failed-job`), with why. Each is
told once, and again only after it was well in between. It looks while the Sprite is awake, so an expired sign-in shows at the next job.
A notice that can't be sent waits for the next time, a day at most. It goes through a custom MCP connector named Composio, with
Pushover connected there.

## How an event travels

The `hooks` service checks the event, writes it to `~/.roam-sprite/inbox/` and answers. It then tells the plugin over a
private socket, which hands it to the session at once. If Pi Roam isn't up yet, the plugin reads the queue when it starts.
A job that fails is tried again after 1, 5, 30 and 120 seconds, then set aside in `failed/`.

**Beware of loops**: once an agent can comment on GitHub, its comment is an event too. Under your own account it counts as
yours, so a rule on `issue_comment` would answer itself. Give the agent an account that isn't a collaborator, or leave
that event out.

## MCP servers

Every custom MCP connector the Sprite may use (Fly.io dashboard, Connectors) becomes an MCP server of all sessions, named
after the connector. No address is configured: Pi's `mcp.json` is filled in from the Sprite's own list at each start, or at
once with `mise run connectors`. Servers you add to that file yourself are kept. A connector that asks for a label needs it
on the Sprite: `labels` in the playbook.

## Security

- **An agent has a shell on the Sprite** and runs as the user that owns everything there: the webhook secrets, Pi's sign-ins
  and any credential you add. Use a Sprite for this alone, and give it credentials that can do little.
- **Webhook text can carry instructions.** Only events *written by* a trusted author start work, and the agent is told
  the event is data, but that is no guarantee. A maintainer's comment on a stranger's issue still brings the stranger's
  title along, and the saved payload has the whole issue. `MEMBER` is every member of the organization and `COLLABORATOR`
  everyone invited, not only people who can push: name `"authors": ["OWNER"]` for less.
- **The webhook address is public.** Unsigned calls are refused, but each still wakes the Sprite. Set a spend limit;
  at the limit the Sprite stops until you raise it or the month ends.
- Secrets are made on the Sprite and stay there. To replace one, remove it from `~/.roam-sprite/secrets.json` there, change
  something in the playbook, apply it and give GitHub the new one.
- Payloads are kept on the Sprite for 14 days, private repositories' too, and cleaned up as events arrive.

## Look after it

- `mise run status`, `mise run upgrade`, `mise run test`.
- Jobs are files on the Sprite in `~/.roam-sprite/`: `inbox/`, `done/`, `failed/` (with the error). Kept 14 days.
- An open Pi tab keeps the Sprite awake, and billed. `fly sprites spend-limit set roam 20` caps a month's cost.

## License

[Mozilla Public License 2.0](LICENSE)
