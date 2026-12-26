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

1. Turn on Sprites for the organization: <https://fly.io/dashboard/ORG/sprites>.
2. Name your organization in `mise.local.toml` (not committed):

   ```toml
   [env]
   ROAM_ORG = "ORG"
   ```

   Then `mise install`, `fly auth login` and `mise run deploy`. It prints the wake address. Bookmark it.
3. `mise run login` prints a code: approve it to sign the Pi in to Radius. Remote access is already on.
4. Open the wake address, and in Pi choose a model in Global's session defaults. Sessions from webhooks and schedules
   use it.

**A sleeping Pi shows offline in Radius and can't be woken from there**: Radius reaches a Pi only over a connection the
Pi opens, which sleep ends. Open the wake address instead.

## Triggers

Edit `config/triggers.json` (yours, not committed; the first deploy makes an empty one; see `config/triggers.example.json`), then `mise run deploy`.

- **`github`**: the first rule matching `repos` and `events` (`issues` or `issues.opened`) starts a session. By default
  only events written by the repository's owner, members and collaborators count. `"authors": ["*"]` takes anyone's:
  on a public repository that lets strangers put text in front of an agent with a shell. Events that name no author
  (`workflow_run`) need it too.
- **`hooks`**: `curl -X POST -H "x-hook-secret: …" -d '{…}' https://…/hook/<name>`. An `x-delivery-id` header makes a
  retry count once.
- **`cron`**: five fields, in `timezone`. A Sprite holds 10 automations.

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
Make the project first: an event whose project isn't there ends in `failed/`. Without it the session is right below
Global. A session already there stays where it is; move it in Pi and events still find it.

`folder` is where a new session works, else its project's folder; it must exist on the Sprite. Without it the session gets a scratch folder.

In GitHub, add a webhook with the address `https://hooks--roam--default--ORG.sprites.app/github` (check it against
what `mise run deploy` prints), content type `application/json`, and the `github` secret from `mise run secrets`.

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
on the Sprite: `fly sprites labels add <label> <sprite>`.

## Changes made on the Sprite

An agent there can edit `~/.roam-sprite/triggers.json`, and it counts from the next event. `mise run deploy` stops when it
finds such a change: `mise run pull` takes it into `config/triggers.json` first. A schedule without a `schedule` field has
its automation made elsewhere; deploying leaves that alone.

## Security

- **An agent has a shell on the Sprite** and runs as the user that owns everything there: the webhook secrets, Pi's sign-ins
  and any credential you add. Use a Sprite for this alone, and give it credentials that can do little.
- **Webhook text can carry instructions.** Only events *written by* a trusted author start work, and the agent is told
  the event is data, but that is no guarantee. A maintainer's comment on a stranger's issue still brings the stranger's
  title along, and the saved payload has the whole issue. `MEMBER` is every member of the organization and `COLLABORATOR`
  everyone invited, not only people who can push: name `"authors": ["OWNER"]` for less.
- **The webhook address is public.** Unsigned calls are refused, but each still wakes the Sprite. Set a spend limit;
  at the limit the Sprite stops until you raise it or the month ends.
- Secrets are made on the Sprite and stay there. To replace one, remove it from `~/.roam-sprite/secrets.json` there, deploy
  again and give GitHub the new one.
- Payloads are kept on the Sprite for 14 days, private repositories' too, and cleaned up as events arrive.

## Look after it

- `mise run status`, `mise run upgrade`, `mise run test`.
- Jobs are files on the Sprite in `~/.roam-sprite/`: `inbox/`, `done/`, `failed/` (with the error). Kept 14 days.
- An open Pi tab keeps the Sprite awake, and billed. `fly sprites spend-limit set roam 20` caps a month's cost.

## License

[Mozilla Public License 2.0](LICENSE)
