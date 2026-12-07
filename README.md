# Caddy plugin for Ervisio

Manage the [Caddy](https://caddyserver.com) web server from [Ervisio](https://github.com/Ervisio/ervisio). It works
with Caddy installed on the system (caddy.service) and with Caddy in a Docker container, and finds both by itself.

* **Sites**: each site with what answers it and whether that answers, its HTTPS state, and a form to add or change
  reverse proxies, static sites, PHP sites and redirects. The form writes only the lines of the site it changes.
* **Sites on Tor**: publish a site at a `.onion` address, or a copy of an existing site with Tor Browser told about it
  (Onion-Location). Tor creates the address; Caddy serves the site on 127.0.0.1 only.
* **Caddyfile**: an editor with versions, formatting, `caddy validate`, and checks for backends and DNS. A change
  Caddy refuses is rolled back by itself.
* **Certificates**: time left, renewals and why they fail, the local root certificate.
* **Logs**: traffic of the last hour, who gets errors, and each request explained.
* An Overview widget.

## Install

In Ervisio, open Plugins › Browse, find Caddy and choose Install. The dialog lists the permissions below. The build
in the marketplace is signed by the Ervisio team.

## How it reaches Caddy

| Caddy runs… | Config | Reload | Certificates, logs |
|---|---|---|---|
| as caddy.service | read and written in `/etc/caddy` | `systemctl reload caddy.service` | `/var/lib/caddy/.local/share/caddy`, the journal, `/var/log/caddy` |
| in a container | read and written inside the container with `cat` and `sh` (works whether the Caddyfile is mounted or not) | `caddy reload` in the container | Caddy's data folder in the container, the container's output |

Before every save the plugin keeps the files as they are, writes the new ones, runs `caddy validate` and reloads. If
the check or the reload fails it writes the old files back. Versions live in `/var/lib/ervisio-caddy/history/system`
for the system service and in `~/.config/ervisio/plugins/caddy/history/` for containers (members of the docker group
manage those without administrator rights).

A site turned off stays in the Caddyfile as lines starting with `#ervisio:off `, so it comes back as it was.

## Sites on Tor

In a new site choose **Tor (.onion)**, or open a site and choose **Also on Tor**. Tor must be installed on this machine
(`apt install tor`, `pacman -S tor`, `dnf install tor`); the plugin does the rest:

1. It picks a free port from 18080 up and adds an onion service to `/etc/tor/ervisio-caddy.torrc`, a file of its own
   that `/etc/tor/torrc` includes (one `%include` line, added the first time). Each service keeps its keys in
   `/var/lib/tor/ervisio-caddy-<id>`.
2. It runs `tor --verify-config`, then reloads Tor (or starts and enables it), and reads the address Tor wrote. A
   change Tor refuses puts the old files back.
3. It adds the site to the Caddyfile as `http://<address>.onion:<port>` with `bind 127.0.0.1`, so the site answers
   only through Tor and cannot be traced to the server's public IP. The editor warns about a `.onion` site without it.

Deleting the site removes its onion service and the Onion-Location lines that point to it. Tor keeps the keys in
`/var/lib/tor`, so the address is not lost by accident. Tor runs on the host: a Caddy in a container works only on the
host network.

Not supported: Caddy configured with JSON or `--resume`, caddy-docker-proxy (configured by labels), a system Caddyfile
outside `/etc/caddy`, and containers without a shell. The plugin says so instead of showing the editor.

## Permissions

The manifest is [plugin/manifest.json](plugin/manifest.json).

* **Commands as you**: `systemctl show caddy.service`, `caddy version`, `id -un` / `id -Gn` (your name for the
  history, and whether you are in the docker group), `test -S /var/run/docker.sock`, `journalctl -u caddy.service`
  (read and follow), `curl` to check that a backend answers (one request, 4 seconds) and to read the certificate a
  site presents on 127.0.0.1:443, `ip -j addr` and `ss -ltnH` (addresses for the DNS check, open ports as
  suggestions and free ports for sites on Tor), `tor --version` and `systemctl show tor.service`.
* **Commands with administrator rights** (the app asks to unlock): `systemctl start|stop|restart|reload
  caddy.service`, `caddy validate` on a file in `/etc/caddy` (with a scratch data folder in `/run`, so Caddy's storage
  is never touched), `journalctl` when your account cannot read the journal, `tail` of logs in `/var/log/caddy`;
  for sites on Tor `systemctl start|reload|restart tor.service` and `systemctl enable --now tor.service`,
  `tor --verify-config`, and `cat` of the `hostname` file of the plugin's own onion services (never their keys).
* **Folders**: `/etc/caddy`, `/etc/tor` and `/var/lib/ervisio-caddy` (read as you, written as administrator), Caddy's storage
  `/var/lib/caddy/.local/share/caddy` and `/var/log/caddy` (read as administrator), `~/.config/ervisio/plugins/caddy`
  (your settings and the history of containers).
* **Docker API** on `/var/run/docker.sock`: list and inspect containers, start/stop/restart, read their output, and
  run commands in them (exec), which the plugin uses to read and write a container's Caddyfile, check and reload it.
  Members of the docker group use it as themselves, other administrators unlock. Access to the Docker API is
  equivalent to root on the machine.
* **Network**: `cloudflare-dns.com`, for DNS over HTTPS (does a domain point to this server?).
* **Visible to** members of `wheel`, `sudo` and `docker` (administrators always see it).

## Development

Requires Node.js 22 or newer.

```sh
npm ci
npm test            # Caddyfile parser and X.509 reader
npm run build       # typecheck, bundle to dist/caddy/index.js, copy plugin/* next to it
npm run dev         # rebuild on change
npm run pack        # dist/caddy-<version>.tar.gz and .sha256 (what a release publishes)
```

Turn on developer mode in Ervisio (`plugins.dev = true`, or a daemon started with `--dev`) and load `dist/caddy`
from Plugins › Developer; after a rebuild use "Reload" there.

A Caddy to try it with, in Docker:

```sh
docker network create caddytest
docker run -d --name whoami --network caddytest traefik/whoami
printf 'app.localhost {\n\treverse_proxy whoami:80\n}\n' > Caddyfile
docker run -d --name caddy --network caddytest -p 127.0.0.1:8443:443 -v "$PWD/Caddyfile:/etc/caddy/Caddyfile" caddy:2
```

## Releasing

On GitHub: **Actions › Release › Run workflow**, choose `patch`, `minor` or `major`, optionally type the release notes
(empty: the commit subjects since the last release), and run it. The workflow bumps the version, writes the
`CHANGELOG.md` section, tags, builds, validates and releases, then tells the Ervisio registry: an update that asks for
no new permissions is in the marketplace a few minutes later. The steps live in
[Ervisio/plugin-sdk](https://github.com/Ervisio/plugin-sdk/blob/main/docs/publishing.md).


## ErvisiOS interface

When the account uses ErvisiOS, this plugin opens a desktop workspace with a persistent list of Caddy instances, direct navigation to sites, Caddyfile, certificates and logs, and a status bar showing the active configuration. Site editing, validation, reload and configuration history use the same backend as Classic. The original header, instance menu and tabs remain available in Classic.

The page opts in with `contributes.pages[].ervisios.view: "caddy-desktop"` and registers both views from the same entry module. This version requires Ervisio 0.7.0 or later and builds with plugin SDK 0.4.0 (contract 4). No additional server permissions are requested.
