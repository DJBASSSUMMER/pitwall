# Pitwall add-in

Hosted files for the Pitwall device-health add-in for MyGeotab. MyGeotab loads `pitwall/pitwall.html` from this site, so every database that has the add-in picks up changes as soon as this repo is updated.

Install in a database: Administration → System → System Settings → Add-Ins → New Add-In → paste `config.json` → Save.

## Pitwall on the Raspberry Pi (`pi-server/`)

`pi-server/` is the self-hosted Pitwall server (Beta v1.2.6 pages, Node.js, no outside packages) that runs pitwall.stingrayproductions.com from a Raspberry Pi.

- **Code only.** Logins, customers, tickets, devices and MyGeotab credentials live on the Pi (`/opt/pitwall/data`), never in this repo.
- **Updates.** The Pi checks this repo's `main` branch nightly (~3:30 AM) and on demand with `sudo pitwall-update`. It backs up first, keeps `data/` and `.env`, and rolls back if the new version doesn't start.
- **One-time setup on the Pi:**
  `curl -fsSL https://raw.githubusercontent.com/DJBASSSUMMER/pitwall/main/pi-server/install-updates.sh | sudo bash`
- **Pages the Pi serves:** `pi-server/public/`. Copy a new `pitwall-app/<version>/` here to ship it to the Pi.
