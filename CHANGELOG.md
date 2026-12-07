# Changelog

## 1.2.0 - 2026-12-07

Publish sites on the Tor network (.onion): a new site can go on Tor instead of the web, and any site can get a copy on Tor ("Also on Tor"), announced to Tor Browser with Onion-Location. Tor creates the address from a file of the plugin's own (/etc/tor/ervisio-caddy.torrc), checked with tor --verify-config and rolled back when refused; Caddy serves the site on 127.0.0.1 only. New permissions: Tor's version and service (show, start, reload, restart, enable), tor --verify-config, the hostname of the plugin's own onion services, and the /etc/tor folder.

## [1.1.2] - 2026-11-06

- Keep ErvisiOS content inside the Caddy window, with a fixed header/status bar and scrolling confined to the workspace. Fit the Caddyfile editor to resized windows.

## [1.1.1] - 2026-11-06

- Use the shared folder chooser for host document roots. Container roots retain their own filesystem context.


## 1.1.0 - 2026-11-05

- Add a native ErvisiOS workspace with persistent Caddy instance navigation, direct Sites, Caddyfile, Certificates and Logs views, and the active configuration in the status bar.
- Preserve the Classic interface and the existing site editing, validation, reload and configuration history actions.
- Require Ervisio 0.7.0 or later and build with plugin SDK 0.4.0 (contract 4). No additional server permissions.

## 1.0.1

* The plugin has a logo: the Caddy logo is shown instead of the generic icon in the rail, Plugins and Browse (consoles newer than 0.4.0; older ones keep the icon).

## 1.0.0

First release. Manage Caddy from Ervisio, whether it runs as the system service (caddy.service) or in a Docker
container: the plugin finds every Caddy on the machine and lets you switch between them.

* Sites: every site of the Caddyfile and the files it imports, with what answers it (container, port, folder,
  redirect), whether that backend answers, and the state of its HTTPS certificate. Add, edit, turn off and delete sites
  with a form (reverse proxy, static files, PHP, redirect; compression, security headers, access log, password). The
  form rewrites only the lines of that site and shows them before saving.
* Caddyfile: editor with colours, format, check with `caddy validate`, the blocks of the file and checks (syntax,
  backends that do not answer, domains whose DNS points elsewhere). Every save keeps a version; any version can be
  restored. A change that Caddy refuses is rolled back by itself.
* Certificates: time left, issuer, renewal window, failed renewals explained (DNS, unreachable server, rate limit,
  CAA), Caddy's local root certificate.
* Logs: requests in the last hour, most visited paths, who gets errors, the stream with a plain explanation of failed
  requests, live.
* Overview widget with the sites and their backends.

Permissions: commands to read and control caddy.service and its journal, `caddy validate`, `curl` checks of backends
and certificates, `ip` and `ss`; the folders /etc/caddy, Caddy's storage and logs, /var/lib/ervisio-caddy; the Docker
API (containers, logs, exec) for Caddy in Docker, which is equivalent to root; DNS over HTTPS at cloudflare-dns.com.
See the README for each one and why.
