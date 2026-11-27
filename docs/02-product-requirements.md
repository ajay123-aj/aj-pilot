# Product Requirements Document (PRD)

This document lists what each module must do. The IDs (`FR-xx`) can be referenced from tickets and test cases. The [root README](../README.md) shows how each feature looks to a user.

---

## 1. Roles and permissions

| Permission | Super admin | Admin | Editor | Viewer |
|------------|:-:|:-:|:-:|:-:|
| `view` — see everything in the organisation | ✓ | ✓ | ✓ | ✓ |
| `create` — add things (any `POST`) | ✓ | ✓ | ✓ | — |
| `edit` — change things (any `PUT`), open the terminal, see secret values | ✓ | ✓ | ✓ | — |
| `delete` — remove things (any `DELETE`) | ✓ | ✓ | — | — |
| `members` — manage people, choose and pay for the plan | ✓ | ✓ | — | — |
| `orgs` — organisations, plans, platform console | ✓ | — | — | — |

- **FR-R1:** Permissions are enforced by the API on every request. The UI hides controls a role cannot use, but the API is the authority.
- **FR-R2:** Some `POST` endpoints only read (test a connection, collect facts, verify a credential, browse a database). These stay open to viewers through an explicit allowlist.
- **FR-R3:** The only super admin cannot be deleted, demoted or disabled.
- **FR-R4:** Changing a person's role, status or password ends all of that person's sessions immediately.

## 2. Modules and functional requirements

### 2.1 Accounts and sign-in

| ID | Requirement |
|----|-------------|
| FR-A1 | First run (no accounts): a setup form creates the super admin and the first organisation. `SUPER_ADMIN_*` in `.env` can also enforce the owner account on every boot. |
| FR-A2 | Self sign-up (when `ALLOW_SIGNUP=true`) collects name, email, mobile, password, company, a plan and a billing cycle, plus acceptance of the Terms. |
| FR-A3 | Sign-up proves the mobile number with a 6-digit one-time code (OTP), with resend limits and expiry (`OTP_MINUTES`), and signs straight in. Sign-in offers two tabs: **Email & password** (signs in directly) or **Mobile & OTP** (a code sent to the number; on with `OTP_MODE=random`, or with `OTP_LOGIN=on`). A number on several accounts must use email. When sign-up is open, an email or number with no account is told so and the card switches straight to the sign-up form with it filled in (both tabs); when sign-up is closed, it gets the same "do not match" answer as a wrong password and never receives a code. |
| FR-A4 | A new account is emailed a verification link and may **verify later**: it continues to payment and the dashboard, which shows an "Email verification pending" banner with **Resend link** until the link is clicked. |
| FR-A5 | Sessions use an HttpOnly cookie and last `AUTH_SESSION_DAYS` (default 14). |
| FR-A6 | Admins and super admins must add a mobile number before they continue. |

### 2.2 Plans, billing and payments

| ID | Requirement |
|----|-------------|
| FR-B1 | The billing page shows the current plan, trial progress, usage against limits, available plans (monthly/yearly toggle) and payment history. |
| FR-B2 | Choosing a free plan activates it at once (only if the organisation has never used the free trial). |
| FR-B3 | Choosing a paid plan, with Razorpay configured, **opens Razorpay Checkout directly**. With no keys configured, it creates a request for the super admin. |
| FR-B4 | After checkout the server verifies the signature and the captured payment, then activates the plan and shows a **"Payment successful — your plan is active"** dialog with plan, amount, renewal date and payment ID. |
| FR-B5 | If checkout closes without an answer, the server asks Razorpay whether the payment went through and activates the plan if so. |
| FR-B6 | Razorpay's webhook (`payment.captured`, `order.paid`, `payment.failed`) completes or fails orders independently of the browser. |
| FR-B7 | A paid plan picked at sign-up opens Razorpay automatically on first sign-in, once per request per browser. |
| FR-B8 | Payment history lists paid, failed and incomplete payments with date, plan, method, reference, status and amount. |
| FR-B9 | An ended plan locks every page except Plan & Billing. Nothing is deleted. |
| FR-B10 | Creating a resource over a plan limit is refused with a message naming the limit. |

### 2.3 Servers

| ID | Requirement |
|----|-------------|
| FR-S1 | Add a server with host, port, username and a password or private key (with optional passphrase and sudo password). Test the connection before saving. |
| FR-S2 | Collect a **system profile** (hardware, storage, network, ports, processes, services, updates, security, tooling, Docker, MySQL) and keep each collection as a snapshot. |
| FR-S3 | Health monitor: a TCP probe of the SSH port every 5 s, plus a real sign-in check every 10 min. Show the result as online/offline and "cannot sign in". |
| FR-S4 | Live view: CPU, memory, network, disk I/O and processes, streamed while the tab is open. Its headline tiles show each number with a small bar (as on a server card), not a chart, and the Live view has no history chart. Samples are still recorded every 5 min and kept 35 days: they set the health level on server and app cards, and an app's page keeps its *Statistics* chart (CPU and memory over a day, week or month). |
| FR-S4a | Memory breakdown: clicking the Live view's **Memory** tile, or *See what is using it* on a memory warning, opens a list of everything using memory, biggest first. Every process is counted and grouped by owner — an AJ Pilot app, an installed service, any other Docker container, a systemd service, a user's login sessions, or other — with memory, share of the server, process count and the largest process. Searchable, refreshable; app, installed and container rows open the container page. |
| FR-S5 | Pin the host key on first use. A changed key blocks the connection until an admin resets it. |
| FR-S5a | **Setup file for a blank machine.** The "Start from a blank machine" guide generates one Bash script (`aj-pilot-setup.sh`) from ticked options: SSH (always) and its port, never sleep, lid ignored, console blanking, Wi-Fi power save off, Wake-on-LAN, time zone + NTP, ufw (SSH, optionally 80/443), fail2ban, unattended upgrades, passwordless sudo for the invoking user, swap under 4 GB, Docker (opt-in), hostname and an SSH public key (optional). The script re-runs safely, detects VM / container / laptop / Wi-Fi / GRUB / systemd and skips what does not apply, validates SSH and sudoers changes and rolls them back on failure, waits for the apt lock, checks the network, refuses non-Ubuntu/Debian, supports `--dry-run` and `--help`, logs to `/var/log/aj-pilot-setup.log`, and ends with a per-step summary plus the address, port and username to enter in the panel. |
| FR-S5b | **Public server-setup guide.** The home page has a "Server setup" section (linked in the header menu and footer) with the whole path — download Ubuntu Server, write the USB stick, install with OpenSSH, get and run the setup file, connect in the panel — and a download button for the default file. The same guide is a docs page (`/docs/ubuntu-server-setup`, first in *Getting started* and linked in the docs header menu). Both use the public `/setup/aj-pilot-setup.sh`, so a new machine can fetch the file with one `curl` command. |
| FR-S6 | Server tabs: Overview, Storage (file manager), Network, Processes, System, Live, Apps, Docker, Nginx, Nginx Logs, Cron, Users, Services, Runners, Terminal. The counts beside Apps, Docker, Nginx, Cron, Users, Services and Runners show as soon as the page opens — without opening each tab — and refresh every 8 seconds while the page is on screen (paused in a hidden browser tab); a red count means something there needs attention. |
| FR-S7 | **Terminal:** an interactive shell in the browser (xterm.js over WebSocket), for roles with `edit`. It closes after 30 min with no input; a user can have at most 5 open. Opening and closing are logged; keystrokes are not. |
| FR-S8 | Reboot the server (`edit`). |
| FR-S8g | **Clean memory (Overview tab).** The *Memory* section's **RAM** card has **Clean buffers and cache** and the **Swap** card has **Clean swap** (`edit` only; hidden for other roles). Each asks for a clear yes first. *Clean buffers and cache* runs `sync` then drops the kernel's page cache, dentries and inodes (`echo 3 > /proc/sys/vm/drop_caches`) — no data is lost, but disk reads are slower for a while as the cache refills. *Clean swap* moves everything in swap back into RAM (`swapoff -a && swapon -a`); it is refused, with nothing changed, when the server has no swap, nothing is in swap, or available RAM is not at least the swap in use plus 256 MB. Both need an SSH login that can become root. The toast says how much was freed; the system profile is then re-collected so the cards show the new figures. Each run is written to the activity log. |
| FR-S8f | **Internet speed test (Network tab).** A *Speed test* card at the top of the Network tab measures what the server's internet connection can do — the figure a speed-test website shows, comparable to the network plan (e.g. 98 Mbps on a 100 Mbps plan). The test **starts by itself** the first time the Network tab is opened for a server in a browser session (for `edit` roles; the result is kept for that page session, so switching tabs does not re-run it); **GO** runs it again. Other roles cannot start it and see GO disabled. It runs on the server itself, about 25 s: latency (median TCP connect time of 3 tries), then **download** for 10 s over 4 parallel connections, then **upload** for 10 s over 4 parallel connections (each connection fetches or sends 25 MB pieces back to back until its 10 s are up — Cloudflare refuses a single request of 100 MB or more), against Cloudflare's public speed-test service (`speed.cloudflare.com`). While it runs, a speedometer-style **gauge** shows the speed live like a speed-test website: the needle and the big Mbps figure follow the current download, then upload, speed (updated about twice a second, scale stretching from 100 Mbps up to 1 / 10 Gbps as needed), with the phase named under it (Latency → Download → Upload) and the figures already finished shown beside it. Layout: a large round **GO** button on the left (it becomes the gauge while the test runs; viewers see it disabled); on the right **DOWNLOAD Mbps** and **UPLOAD Mbps** as large numbers with two decimals (live during the test, final after), then a **Ping ms** row with three figures — idle, during download and during upload (median TCP connect time; loaded ping is probed every 2 s while that phase runs); below, three detail rows: *Connections* (Multi, 4), the *provider* (the ISP's name from Cloudflare's lookup of the server's public IP, with that IP), and the *test server* (Cloudflare and its data-centre code, e.g. BOM, with the server's located city). Final results in Mbps (1 Mbps = 1,000,000 bit/s) and the time it ran; the Ethernet link speed is shown beside it when known. One test per server at a time (a second request gets `409`). It uses real data — roughly 10 s × the line speed in each direction (≈ 125 MB each way on 100 Mbps) — and competes with live traffic while it runs. Needs `curl` on the server; without it the card says so. Each run is written to the activity log. The result is kept only in the open page. |
| FR-S8e | **Live network traffic (Network tab).** Below the speed test the Network tab shows the server's current **Download** (received) and **Upload** (sent) traffic — what it is using right now, not what the line can do (an idle server shows close to 0), updated every 2 s while the tab is open, always in Mbps (megabits per second, 1 Mbps = 1,000,000 bit/s; two decimals below 10 Mbps, one below 100, whole numbers above) with bytes per second beneath, a small chart of the last 2 minutes, and the peak in that window. Below the two tiles each real network interface (same virtual-link filter as IP management) lists its own download and upload speed. Totals add up only those real interfaces, so container traffic is not counted twice. The stream stops when another tab is opened or the server page is left and starts again on return. Read unprivileged from `/proc/net/dev`; read-only; every role. It takes one live-view slot (`STATS_MAX_STREAMS` / `STATS_MAX_STREAMS_PER_ORG`); when none is free the panel says so. |
| FR-S8a | **IP management (Network tab).** The Network tab opens with a live list of the server's real network interfaces (loopback, Docker, bridge, veth and VPN links excluded), each with its IPv4 address/prefix and a **Static** or **DHCP** badge; the interface carrying the default route is marked. Static vs DHCP comes from the kernel's address flags (a DHCP lease is `dynamic`), so it is correct whatever configured it. A static interface shows "Static IP set" with **Change static IP**; a DHCP one shows **Set static IP**. Both open one form prefilled with the current address/prefix, gateway and DNS (max 3). Viewers see the list only; changing needs `edit` and an SSH login that can become root, and is offered only when the server uses netplan (otherwise a note says why). Saving: back up `/etc/netplan`, write the change, `netplan generate` (failure restores and reports), apply after a short delay, then the browser asks the panel to reconnect; a 120 s watchdog on the server restores the backup unless the panel confirms. The server's saved `host` changes to the new address only when it equalled the old one and the reconnect to the new one succeeded. Cloud-init network rendering is disabled on the server when it is present. Every change, confirmation and failure is in the activity log. |
| FR-S8b | **Wi-Fi details (Network tab).** Below IP management, when at least one Wi-Fi adapter is connected, a live *Wi-Fi* section lists each wireless adapter (`/sys/class/net/*/wireless`) with: connected or not, SSID, signal in dBm with a percentage bar and a label (Excellent ≥ −50, Good ≥ −60, Fair ≥ −70, Weak below; Weak shown as a warning), band (2.4 / 5 / 6 GHz), channel, frequency and width, receive and transmit bitrate, security, access point BSSID, and the adapter's IPv4 address with its static/DHCP mode. Read in the same SSH pass as IP management, unprivileged, from `iw` and NetworkManager (`nmcli`) where present, with `/proc/net/wireless` as a last resort for signal; security also from `wpa_cli` when the login can become root. Missing values show "—". A server without a Wi-Fi adapter says so. Read-only: no scanning or joining networks. Visible to every role. |
| FR-S8d | **Wi-Fi password (Network tab).** Each connected Wi-Fi card has a *Password* row, masked by default, with an eye toggle (`edit` only; other roles see "Hidden"). The password is not part of the tab's data: the eye fetches it on demand from the server as root, it is never stored by the panel, and each fetch is written to the activity log (`wifi_password_viewed`). Hiding drops it from the page. Sources in order: NetworkManager (`nmcli -s` on the device's active connection), netplan (`wifis.<if>.access-points.<ssid>.password` / `auth.password`), wpa_supplicant config (`/etc/wpa_supplicant/*.conf`, `/run/netplan/wpa-<if>.conf`). An open network says so; a 64-hex `psk` is shown as a hashed key; nothing found says so. |
| FR-S8c | **Ethernet (LAN) details (Network tab).** When no Wi-Fi adapter is connected, the section shows *Ethernet (LAN)* instead: one card per wired Ethernet interface (sysfs `type` 1, not wireless, and not named like a virtual link — Docker, bridge, veth, VPN — so the `eth0` of an LXC/OpenVZ VPS still shows) with cable state (carrier; Unplugged as an error), speed and duplex (below 1 Gbit/s or half duplex as a warning; "—" when not reported), IPv4 address and static/DHCP mode, gateway and DNS on the default-route card, MAC, MTU, driver, and bytes received/sent since boot with errors and drops (any as a warning). Wi-Fi adapters that are present but not connected are named in one line above. Read unprivileged from sysfs in the same SSH pass; read-only; every role. |
| FR-S9 | **Connectors:** a downloadable program for a user's PC that relays SSH to servers only that PC can reach (behind a VPN). The panel tries direct SSH first and falls back to a connector automatically. |

### 2.4 Server administration

| ID | Requirement |
|----|-------------|
| FR-SA1 | systemd: list, start/stop/restart/enable units, read the journal, create units. Delete only units the panel created. |
| FR-SA1a | Services tab layout: counters (running, failed, stopped, on boot, created here, all) that act as filters; a banner naming failed units with Restart and Logs; rows with a state dot, friendly name and description, an on-boot switch and actions, failed first then created-here; units that keep the server reachable marked. The detail dialog carries Start / Stop / Restart / Delete. The add form has four steps (what to run with command templates and a live absolute-path warning; where and as whom; environment; keep it running as choice cards with boot / start-now switches) and an Advanced section (type, after, overwrite). |
| FR-SA2 | Cron: list jobs and add, edit and remove them in user crontabs. Install cron if it is missing. Each job shows its schedule in plain English and its next run, computed on the server's clock and time zone; jobs are grouped as Your jobs / System / Scripts / Log, with a search. |
| FR-SA3 | Ubuntu users: add, edit, lock and delete users; set passwords and sudo; add and remove SSH keys; generate key pairs (the private key is shown once and never stored). |
| FR-SA4 | File manager: browse, read, edit, upload (up to 50 MB), download, move, copy, chmod, extract and delete, as root. |
| FR-SA5 | Nginx: install it, test and reload (reload is refused if the config test fails), manage sites and upstreams, issue and renew Let's Encrypt certificates. |
| FR-SA5a | Nginx tab layout: a one-line health header (running, version, ports, config test, auto-renew) with the main actions; counters for domains, SSL-secured, needing attention (no SSL, certificate < 14 days, disabled) and certificates; domains as searchable, filterable cards (All / Secure / Not secure / Disabled) naming the AJ Pilot app a site proxies to; load balancing, ports & proxies and certificates in collapsible sections. Upstreams show as cards with a health pill, the balancing method in plain words, each server's state, owning AJ Pilot app and share of traffic (by weight, excluding backup and paused servers), and the sites using it. The upstream dialog has three steps (name; servers with one-click chips for the server's apps and listening ports; balancing as choice cards), with per-server failure limits and keepalive under "More". Certificates: a status strip (certbot version and nginx plugin, auto-renew with a "Turn on" action that re-runs the certbot install to enable `certbot.timer`, healthy / expiring / expired counts), a banner with "Renew everything due" when any need attention, and cards sorted by expiry with days left, a 90-day lifetime bar, domains, the nginx sites using the certificate and Renew. The Get SSL dialog shows a before-you-start checklist with the server's address, chips for unsecured domains, a redirect switch and staging under Advanced. The Add domain dialog starts with three choice cards (AJ Pilot app, port, static folder), shows the A-record target, and keeps rare settings under Advanced. |
| FR-SA6 | Nginx logs: analyse access and error logs, block IPs, set up fail2ban. |
| FR-SA6a | Installing the analyzer works on any nginx: it writes its two files to `conf.d` and confirms with `nginx -T` that nginx loads them. When nginx does not read `conf.d` at all, the analyzer adds one `include` for only its own files to the `http {}` block of the main config instead of asking the user to edit it; the original is backed up, `nginx -t` must pass, and anything that fails is put back. Only a main config with no `http {` line of its own is refused, with the reason. |
| FR-SA7 | Docker: containers (inspect, logs, start/stop/remove), networks, volumes, registry login. |
| FR-SA7a | Docker tab layout: a status header (engine running and version, Compose, registry) with the main actions; counters for running and stopped containers, volumes and networks; containers first as cards (state edge, owner mark app / installed / other, name, status, image, published ports as chips linking to `http://server:port`, actions) with search and All / Running / Stopped / Apps / Installed filters, troubled containers first; installed services, volumes, networks and registry as collapsible sections that stay open across refreshes; a container's name or *Details* opens its own page (FR-SA7b), not a popup. Each volume in the Volumes section has *Download* (`edit`). Live usage: each running card shows CPU (share of the server), memory (bar against its limit), network rx/tx, block I/O and PIDs; a Docker usage strip totals CPU and memory, names the busiest container and shows `docker system df` (images, containers, volumes, build cache, reclaimable). Loaded after the page, refreshed every 15 s while the tab is visible, with a pause control. |
| FR-SA7b | **Container page** (`#/servers/:id/containers/:name`, survives refresh and the back button): a header with a link back to the server's Docker tab, state and health badges, Start / Stop / Pause / Resume / Restart / Remove, and a **Download** menu (`edit`) with *Compose file (YAML)* and *Backup (.tar.gz)*. Tabs: **Overview** (state, restarts, size, image, command, limits, labels); **Live stats** (CPU, memory against limit, network and disk I/O rates with sparklines, PIDs, uptime, restarts, every 3 s); **Logs** (live: the last 200 lines then new lines as they are written, picked up again after a stop or restart; follow — dropped when you scroll up, restored at the bottom — pause, clear, filter, timestamps on/off, error and warning lines coloured, the newest 5,000 lines kept, and *Download .log*); **Volumes** (every mount: named volumes with size, mountpoint, other containers using it and *Download* (`edit`); bind mounts and tmpfs listed with their host path); **Ports & networks**; **Environment** (names only); **Processes**. Live stats and logs come over one stream that stops when the page is left. |
| FR-SA7c | **Container downloads** (`edit`, written to the activity log). *Compose file*: a `docker-compose.yml` rebuilt from `docker inspect` — image, command, environment **with values**, ports, volumes and bind mounts, networks, restart policy, limits, labels, healthcheck — so the container can be recreated with `docker compose up -d`. *Backup*: one `.tar.gz` with that compose file, the raw `inspect.json`, a `README.txt` with restore steps, and one `volumes/<name>.tar.gz` per volume the container uses (named or anonymous); bind-mounted host folders are listed in `README.txt` but not copied. An option pauses the container while the volumes are copied, for a consistent copy of a database. *Volume download*: one named volume's contents as `<volume>.tar.gz`. |

### 2.5 Installations

| ID | Requirement |
|----|-------------|
| FR-I1 | The catalog has Docker, Docker Compose and Nginx (installed on the host; Nginx needs no Docker) and MySQL, PostgreSQL, MongoDB, Redis, EMQX, RabbitMQ and Elasticsearch (as containers). RabbitMQ publishes AMQP plus its management UI on a second port, needs a password, and is install-only (no connection under Databases). |
| FR-I2 | The user chooses the port, version, network and credentials. Ports can be changed later. Passwords are encrypted at rest. |
| FR-I1a | Each catalog entry lists what must already be on the server (Docker for containers and Compose, Nginx for the log analyzer). The install form checks the chosen server first and, when something is missing, warns and offers to install it there first; the API refuses the install too. |
| FR-I1b | **Installs run in the background.** Pressing **Install** closes the popup as soon as the request is accepted (bad input still shows in the popup). The install continues on the panel, and an **Installing** strip on that server's page (any tab) and on the Installations page shows each one: icon, service, server, elapsed time, the latest line of output, and **Logs**, which opens the full output and follows it live. When it ends the row turns to ✓ *Installed* (version, or port and the Databases connection) or ✗ *Failed* with the reason and its log; finished rows stay until dismissed or for 30 minutes. The same flow applies to every catalog service, host or container. Only one install of the same service can run on a server at a time. |
| FR-I3 | Removing an installation keeps its data volume unless the user explicitly asks to delete it. |

### 2.6 Apps (custom services)

| ID | Requirement |
|----|-------------|
| FR-D1 | Inspect the repository through the git API before cloning. Refuse it if there is no `package.json` or no start command, and say why. |
| FR-D2 | Detect the project type (Next.js, NestJS, Nuxt, Node service, Angular, React/Vite/Vue, static), the Node version, the package manager and the build/start commands. All are editable. |
| FR-D3 | Build a Docker image on the target server. Static front ends are served by nginx with an SPA fallback. A repository's own `Dockerfile` can be used instead; then no build or start command is required, since the Dockerfile provides both. |
| FR-D4 | Run one or several containers on chosen ports, with named volumes (default `<name>-data` at `/app/data`), environment variables, a network and a restart policy. |
| FR-D4a | The new-service form offers only servers whose status is `online`. A host port already published by another app on the same server, or already listening on the server, is flagged while typing and refused on create and on a container change, naming the holder. |
| FR-D4b | The app's environment variables are available to the build command as well as to the running containers, passed as a BuildKit secret (`id=appenv`) so they are never stored in an image layer. A repository's own Dockerfile receives the same secret and may mount it. |
| FR-D4c | A failed build is explained with the build's own error lines (type errors, missing modules, missing variables), not Docker's closing summary. |
| FR-D5 | The previous release keeps running until the new image has built. |
| FR-D6 | Deploys run in the background. The UI shows progress; a second deploy of the same app while one is running is refused; a deploy stuck for 40 minutes is released. |
| FR-D7 | Optionally push the image to Docker Hub. |
| FR-D8 | Per app: redeploy, logs (container and build), environment editor (`edit` only), container set changes, start/stop/restart, remove (volumes kept unless chosen). |
| FR-D9 | **Auto deploy:** by webhook or polling, on every commit or only on merges, for the app's branch. Each run is recorded with its commit/PR, author, status and log. |
| FR-D10 | **Domains:** attach a domain using Cloudflare DNS + nginx + Let's Encrypt, a Cloudflare tunnel, or **direct nginx** (no Cloudflare: the customer points DNS themselves; SSL optional). Retry or remove it. |
| FR-D10a | **Direct nginx domains** can be added while creating an app, from the app's page, or from a server's Nginx tab ("A custom app on AJ Pilot": choose server → app → container). With SSL required, the setup waits for the domain to resolve to the server and fails with a clear "point an A record at …" message if it does not; without SSL the app is served on HTTP. |
| FR-D10b | The Nginx tab's plain **Add domain** form has an **SSL required** option that requests a certificate right after the site is written. |
| FR-D11 | Git tokens in clone URLs are base64-encoded in transit and scrubbed from every stored or displayed log. |
| FR-D12 | **Usage:** each app card shows the app's CPU, memory and network (refreshed every 20 s while visible). The app's *Live stats* tab streams CPU, memory, network and disk I/O every 5 s for the app and each container (state, uptime, PIDs, restarts, health, OOM kills), and warns when a container is down, restarting, unhealthy or near a limit. The Overview shows the app's CPU and memory history over a day, week or month. |

### 2.7 Databases

| ID | Requirement |
|----|-------------|
| FR-DB1 | Connect to MySQL, PostgreSQL, MongoDB, Redis and Elasticsearch, directly or tunnelled through a server's SSH. |
| FR-DB2 | Overview statistics; browse databases, tables and collections; manage databases, users, grants and settings. |
| FR-DB3 | The query console is **read-only**. |
| FR-DB4 | Redis: find keys with SCAN (never KEYS), read large values page by page, edit and delete keys. |
| FR-DB5 | Elasticsearch: connect over HTTP or HTTPS with the `elastic` user (or none when security is off). Show cluster health, nodes, heap, disk and shards; list indices (system indices hidden from changes); create an index with shard and replica counts; delete an index after its name is typed back; per index show documents, size, shards, aliases, settings and field mappings; per field show how many documents have it and its top values. Manage security users (create, password, enable / disable, delete) and give them a built-in or custom role, or read / write / full access to an index pattern. Change a short list of persistent cluster settings. Query console takes Dev Tools syntax (`GET /path` plus an optional JSON body) and allows only `GET` and search-type `POST` requests. |
| FR-DB6 | Installing Elasticsearch from Installations adds its connection under Databases by itself, as the `elastic` user when a password was set. |

### 2.8 Accounts and integrations

| ID | Requirement |
|----|-------------|
| FR-C1 | Git: connect GitHub, GitLab and Bitbucket by OAuth (with PKCE and token refresh) or by pasting a token. Supports self-hosted GitHub Enterprise and GitLab. |
| FR-C2 | Docker Hub and Cloudflare: guided creation of a personal token, then verify and browse (repositories and tags; zones and DNS records; Zero Trust). |
| FR-C3 | CI runners: register and install GitHub/GitLab self-hosted runners on a server, check their status, control and remove them. |
| FR-C4 | Environments: named, encrypted sets of variables, created by importing a `.env` file, duplicated, and attached to apps and installations. Viewers see key names only. |

### 2.9 Teams and audit

| ID | Requirement |
|----|-------------|
| FR-T1 | Admins add, edit and remove members of their own organisation and assign roles (never super admin). |
| FR-T2 | The activity log records every change, with the organisation and the user who made it. |

### 2.10 Platform console (super admin)

| ID | Requirement |
|----|-------------|
| FR-P1 | Dashboard: organisations, subscriptions, revenue (this month vs last month), recent payments. |
| FR-P2 | Organisations: create, edit, suspend, delete; set the plan and its expiry; accept or decline requests; record payments; enter an organisation to work inside it. |
| FR-P3 | Plans: create, edit, archive; set prices, currency, limits, features, visibility and the highlight flag. |
| FR-P4 | Admins and users: manage platform admins and move users between organisations. |
| FR-P5 | Leads CRM: list, filter, analytics, notes, status pipeline, locate by IP, convert to an organisation. |

### 2.11 Public site

| ID | Requirement |
|----|-------------|
| FR-W1 | A server-rendered landing page with live pricing, FAQ, structured data (JSON-LD), sitemap and robots.txt. The header menu holds Features, How it works, Server setup, Pricing, Docs and Contact, plus a single **Sign in** button (no separate Sign up — sign-in leads a new visitor to sign-up, see FR-A3); FAQ and Terms are linked from the footer only. |
| FR-W2 | Public documentation at `/docs` and `/docs/<slug>`, with the same guides inside the app. |
| FR-W3 | A rate-limited lead form that captures UTM and referrer data and silently ignores bots (honeypot field). |
| FR-W4 | Terms & Conditions page, versioned (`TERMS_VERSION`). |

## 3. Key user journeys

### 3.1 Sign up and pay

```mermaid
sequenceDiagram
  actor U as Visitor
  participant P as Panel
  participant R as Razorpay
  U->>P: Sign-up form (plan + cycle)
  P-->>U: OTP to mobile
  U->>P: OTP
  P-->>U: Verify-email link
  U->>P: Clicks link, then signs in (OTP)
  alt Paid plan chosen
    P-->>U: Billing page + Razorpay Checkout opens
    U->>R: Pays
    R-->>P: order/payment ids + signature
    P->>R: Fetch payment (captured? right amount?)
    P-->>U: "Payment successful — plan active"
  else Free plan
    P-->>U: Panel unlocked (trial day 1 of N)
  end
```

### 3.2 Bare server to live app

1. **Add server** (SSH credentials), then the panel collects the system profile.
2. **Install Docker** from Installations.
3. **Connect a git account** (OAuth).
4. **+ Custom service**: pick the git account, repo and branch (the git account, repository and branch dropdowns each have a search box inside that filters the list; the value changes only when an entry is picked, by click or arrow keys + Enter; git accounts show the account name with the login and provider in small text; repositories show the repository name with the owning account in small text and a *private* tag; the search matches either line), review the detected settings, then **Build & deploy**. While the project folders are scanned and while the repository is checked, the dialog shows a spinner, an indeterminate progress bar and a running elapsed-time counter; the detected-settings banner ends with how long detection took (*Detected in 2.4 s*), and a refusal or error reports the time as well.
5. **Add a domain**: Cloudflare DNS + nginx + Let's Encrypt run automatically — or, without Cloudflare, direct nginx with optional SSL after the customer points the A record. On the deploy form the choice is two-step: **Cloudflare** or **Direct** first; only Cloudflare then shows the account, the **DNS / Zero Trust** choice, and (for Zero Trust) the tunnel. Without a connected Cloudflare account only Direct is offered.
6. Optionally **turn on auto deploy** for the branch.

### 3.2a Name and rename an account

The sidebar entry is **Accounts** (git, Cloudflare and Docker Hub, one tab each).

1. Every way of adding an account asks for an optional **Alias name**: git browser sign-in and token, Cloudflare browser sign-in and token, and Docker Hub. Left empty, the default is `login@provider` for git, the Cloudflare email for Cloudflare, and the Docker ID for Docker Hub.
2. Each account card has a **Rename** (pencil) button. It asks for the new name, prefilled with the current one, and saves it with `PUT /api/credentials/:id/name`. Needs `edit`.
3. The name is only a label. Apps, domains and registries refer to the account by id, so nothing that uses it breaks. Names are unique per provider within an organisation, so a taken name is refused with a clear message.
4. **Card and page layout.** Every account card (`accountCard`) has a banner tinted in the provider's colour with the provider name (git: plus API host) and the status pill; the avatar or provider mark overlaps the banner beside the name and login; three facts in one divided strip (git: sign-in, scopes, token expiry); details as a ruled list; *Checked …* above the buttons. Each account's own page (git, Cloudflare, Docker Hub) opens with the same banner as a profile header (`accountHero`): large avatar or mark, name, login/email, tag chips, and a strip of headline numbers (git: repositories, archived, token, API budget with a bar — amber below 25 %, red below 10 %). The git page lists repositories as rows (lock icon for private, owner / name, visibility and archived tags, description, language with a colour dot, default branch, last update) with a search box (name and description, filtered in the browser) and *All / Private / Public* filter chips with counts; clicking a row opens its branches as before.

### 3.3 Run a command on a server

Server page → **Open terminal** → an interactive shell as the server's SSH user. The shell keeps running while the user moves between tabs and closes when they leave the server page.

## 4. Non-functional requirements

| Area | Requirement |
|------|-------------|
| Security | Every secret is encrypted with AES-256-GCM at rest; no API returns a stored secret, except where `edit` is explicitly required (environment values, server secrets). |
| Tenancy | Every query is scoped by the requester's organisation. |
| Responsiveness | API calls answer in under a second; long work (deploys, installs) runs in the background with progress shown. |
| Reliability | A failed build leaves the previous release running; payments are idempotent; the health monitor writes only on state changes. |
| Usability | Loading states use skeleton placeholders shaped like the content; light and dark themes. Every page works from 375px wide: on a phone the menu is a slide-in drawer, button rows wrap, figures sit two per row and wide tables scroll inside their card with an edge shadow showing there is more; up to 1100px the sidebar starts as an icon rail. |
| Accessibility | Dialogs trap focus; loading placeholders are announced to screen readers; reduced motion is respected. |
| Portability | No agent on managed servers; only SSH. The UI has no build step. |
