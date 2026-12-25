# Sprite host

Runs this Pi on a Fly.io Sprite: starts a session for each job in `~/.roam-sprite/inbox/` (webhooks and schedules,
queued by `gate/gate.mjs`), keeps the Sprite awake while a session works, and answers the gate over
`~/.roam-sprite/plugin.sock`. See the README at the root of the repository.
