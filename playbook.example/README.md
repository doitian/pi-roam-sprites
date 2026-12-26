# My Sprite

The playbook of my Pi Roam Sprite, applied with [pi-roam-sprites](https://github.com/doitian/pi-roam-sprites).
`playbook.yaml` says all of it; what it takes `from` a file lies beside it, a folder for each job. No secrets here.

On a new computer, with this repository's address in place of `<this>`:

```sh
git clone https://github.com/doitian/pi-roam-sprites.git && cd pi-roam-sprites
git clone <this> playbook
mise trust && mise install && fly auth login
mise run diff    # what would change
mise run apply
```
