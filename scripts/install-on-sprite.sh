#!/bin/sh
# Runs on the Sprite, from the folder deploy.mjs unpacked: installs Pi Roam once, and this repository's gate, plugin and
# config over the ones there. Secrets are made here and stay here.
set -eu
umask 022
from=$(cd "$(dirname "$0")/.." && pwd)
app="$HOME/roam-sprite"
state="$HOME/.roam-sprite"
config="$HOME/.config/pi/server/default"

if [ ! -x "$HOME/.local/bin/pi-roam" ]; then
	curl -fsSL https://pi.dev/roam/install.sh -o /tmp/install-roam.sh
	sh /tmp/install-roam.sh --yes --no-enroll
fi
command -v node >/dev/null || { echo "the Sprite's image has no node" >&2; exit 1; }

mkdir -p "$app" "$config/plugins" "$state"
chmod 700 "$state"
rm -rf "$app/gate" "$config/plugins/sprite"
cp -R "$from/gate" "$app/gate"
cp -R "$from/plugin" "$config/plugins/sprite"
cp "$from/config/triggers.json" "$state/triggers.json"
[ -e "$config/pi.json" ] || cp "$from/config/pi.json" "$config/pi.json"
chmod -R go-w "$HOME/.config/pi"

# One secret for GitHub, one per hook; those there already are kept.
node -e '
const fs = require("node:fs"), { randomBytes } = require("node:crypto");
const [state] = process.argv.slice(1), file = `${state}/secrets.json`;
const secrets = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
const fresh = () => randomBytes(32).toString("hex");
secrets.github ??= fresh();
secrets.hooks ??= {};
for (const name of Object.keys(JSON.parse(fs.readFileSync(`${state}/triggers.json`)).hooks ?? {})) secrets.hooks[name] ??= fresh();
fs.writeFileSync(file, JSON.stringify(secrets, null, 2), { mode: 0o600 });
' "$state"
