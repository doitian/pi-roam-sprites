#!/bin/sh
# Runs on the Sprite, from the folder roam.mjs unpacked: installs Pi Roam once, and this repository's gate and plugin over
# the ones there.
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
[ -e "$config/pi.json" ] || cp "$from/config/pi.json" "$config/pi.json"
chmod -R go-w "$HOME/.config/pi"
