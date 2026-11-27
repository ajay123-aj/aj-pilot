# API Reference

All endpoints are JSON over HTTPS under `/api`, called by the panel's own UI with the session cookie. There is no public API key scheme. Third parties integrate only through webhooks.

> **Generated from the route files.** The tables below were produced from `src/routes/*.js`, and the *Permission* column from the rules in `src/lib/authGuard.js`. When a route is added, regenerate or update this file in the same change.

## 1. Conventions

| Topic | Rule |
|-------|------|
| Authentication | HttpOnly cookie `ad_session`, set by `/api/auth/login/verify`. Missing or expired → `401 { needsAuth: true }` |
| CSRF | Every non-GET `/api` request must be same-origin (`Sec-Fetch-Site` / `Origin` / `Referer` checked) → else `403` |
| Tenancy | Every organisation-scoped route acts on the requester's organisation only. Another organisation's id → `404` |
| Plan gate | Organisation routes (servers, apps, installs, runners, credentials, environments, connectors, git OAuth) need an active plan → else `402 { needsPlan: true, trialExpired? }` |
| Plan limits | Creating servers, apps, members, database connections or domains beyond the plan's limit → `403 { limitReached: true, limit }` (the UI shows the message instead of jumping to billing) |
| Errors | `{ error: "sentence" }` with 400 / 401 / 402 / 403 / 404 / 429 / 502 |
| Long work | Deploys and installs return immediately; poll the resource's status |

### Permission column

The permission comes from the HTTP method, applied by `guardMutations` to every signed-in route:

| Method | Needs |
|--------|-------|
| `GET` | `view` |
| `POST` | `create`, **except** read-only POSTs (testing, verifying, browsing) on an explicit allowlist, which need only `view` |
| `PUT` / `PATCH` | `edit` |
| `DELETE` | `delete` |

Some routes check more inside the handler, for example:
- `/api/team/*` and choosing or paying for a plan need `members`.
- Environment and app variable *values* need `edit`.
- `/api/platform/*` is super admin only.

## 2. Endpoints outside the routers

| Method | Path | Access | Purpose |
|--------|------|--------|---------|
| `GET` | `/api/health` | public | Panel status (database reachable, counts for the signed-in organisation) |
| `GET` | `/api/public/plans` | public | Plans for the pricing section |
| `POST` | `/api/public/leads` | public, rate-limited | Landing page "Get started" form |
| `GET` | `/api/public/docs` | public | The guide list |
| `GET` | `/setup/aj-pilot-setup.sh` | public | The machine setup file with default options (or the same query options as `/api/servers/setup-script`), as an attachment — linked from the home page and the docs, and fetched on a new machine with `curl -fsSL <site>/setup/aj-pilot-setup.sh -o aj-pilot-setup.sh`. Holds no secrets. `400` for a bad option |
| `GET` | `/api/activity` | view | Last 50 activity log entries for the organisation |
| `POST` | `/api/hooks/apps/:token` | webhook token | Git push / merge webhook → auto deploy |
| `POST` | `/api/hooks/razorpay` | HMAC signature | Razorpay payment events |
| `GET` (WS) | `/api/connectors/ws` | connector token | Connector relay channel |
| `GET` (WS) | `/api/terminal/ws?server=:id` | session + same origin + `edit` + plan | Browser terminal |
| `GET` | `/vendor/xterm/*`, `/vendor/addon-fit/*` | public | Terminal UI library files |

### WebSocket message formats

**Terminal** (`/api/terminal/ws`)

| Direction | Frame |
|-----------|-------|
| browser → panel | `{"t":"in","d":"<keystrokes>"}`, `{"t":"resize","cols":120,"rows":32}` |
| panel → browser | binary frames = terminal output; `{"t":"ready"}`, `{"t":"error","message"}`, `{"t":"exit","code"}` |
| close codes | `4000 + HTTP status` when refused (e.g. `4401` not signed in, `4403` cross-site or no permission, `4402` no plan, `4429` too many terminals) |

## 3. Endpoints by module

### Sign-in, sign-up, OTP, profile — `/api/auth` (12)

Source: [src/routes/auth.js](../src/routes/auth.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/auth/state` | public | What the browser needs before it can draw anything |
| `POST` | `/api/auth/setup` | public | First run only |
| `POST` | `/api/auth/signup` | public | Anyone can create their own organisation, in three steps |
| `POST` | `/api/auth/signup/verify` | public | Step 2 |
| `POST` | `/api/auth/otp/resend` | public | A new code for a sign-up or sign-in that is waiting on one |
| `POST` | `/api/auth/login` | public | Sign in with an email or a mobile number and the password. `{ login, password }` → `{ ok, user }`. Wrong password → `401`. No account with that email/number **and sign-up open** → `404 { error, noAccount: true, field: "login" }` (the UI opens sign-up pre-filled); with sign-up closed, the same `401` as a wrong password |
| `POST` | `/api/auth/login/otp` | public | Send a sign-in code to a mobile number. No account on that number **and sign-up open** → `404 { error, noAccount: true, field: "phone" }`; otherwise the same answer whether or not the number is known |
| `POST` | `/api/auth/login/verify` | public | Step 2 of signing in |
| `POST` | `/api/auth/verify-email/resend` | public | Send the verification link again |
| `POST` | `/api/auth/logout` | signed in |  |
| `PUT` | `/api/auth/profile` | signed in | Change your own name, mobile number or the email you sign in with |
| `POST` | `/api/auth/password` | signed in | Change your own password |
| `POST` | `/api/auth/organisation` | signed in | A super admin opens a client organisation to work inside it, or (org_id empty) goes back to the platform |

### The organisation's plan and payments — `/api/billing` (7)

Source: [src/routes/billing.js](../src/routes/billing.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/billing` | view |  |
| `POST` | `/api/billing/choose` | create | Pick a plan |
| `POST` | `/api/billing/checkout` | create | Open a Razorpay order for a paid plan; the browser opens Checkout on it |
| `POST` | `/api/billing/checkout/verify` | create | Checkout finished |
| `POST` | `/api/billing/checkout/recheck` | create | Checkout closed without a confirmed answer |
| `POST` | `/api/billing/checkout/failed` | create | Checkout reported a failed or abandoned payment |
| `DELETE` | `/api/billing/request` | delete | Withdraw a request that has not been switched on yet |

### Members and organisations — `/api/team` (8)

Source: [src/routes/team.js](../src/routes/team.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/team/members` | view | Everyone in the organisation you are working in |
| `POST` | `/api/team/members` | create | Add someone to this organisation with a role |
| `PUT` | `/api/team/members/:id` | edit | Change someone's name, role, status or password |
| `DELETE` | `/api/team/members/:id` | delete |  |
| `GET` | `/api/team/organisations` | view | A super admin sees every organisation; everyone else sees only their own |
| `POST` | `/api/team/organisations` | create |  |
| `PUT` | `/api/team/organisations/:id` | edit |  |
| `DELETE` | `/api/team/organisations/:id` | delete | Deleting an organisation takes its servers, credentials and people with it, so it is refused while anything is still in there |

### Platform console — `/api/platform` (24)

Source: [src/routes/platform.js](../src/routes/platform.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/platform/docs` | super admin | Every guide, including the ones only super admins see |
| `GET` | `/api/platform/plans` | super admin |  |
| `POST` | `/api/platform/plans` | super admin |  |
| `PUT` | `/api/platform/plans/:id` | super admin |  |
| `DELETE` | `/api/platform/plans/:id` | super admin | A plan someone is on is archived (hidden, kept); one nobody ever used is deleted |
| `GET` | `/api/platform/organisations` | super admin |  |
| `POST` | `/api/platform/organisations` | super admin | A new organisation, optionally with its first admin and a plan |
| `PUT` | `/api/platform/organisations/:id` | super admin |  |
| `PUT` | `/api/platform/organisations/:id/subscription` | super admin |  |
| `PUT` | `/api/platform/organisations/:id/subscription/expiry` | super admin | End any plan — free or paid — on a date, or now |
| `POST` | `/api/platform/organisations/:id/subscription/activate` | super admin | Switch on the plan an organisation asked for |
| `DELETE` | `/api/platform/organisations/:id/subscription/request` | super admin | Turn down a plan request; whatever the organisation is on stays as it is |
| `GET` | `/api/platform/organisations/:id` | super admin | One organisation in full |
| `POST` | `/api/platform/organisations/:id/users` | super admin | A new person in a client organisation |
| `GET` | `/api/platform/admins` | super admin |  |
| `POST` | `/api/platform/admins` | super admin |  |
| `PUT` | `/api/platform/admins/:id` | super admin |  |
| `DELETE` | `/api/platform/admins/:id` | super admin |  |
| `GET` | `/api/platform/payments` | super admin |  |
| `POST` | `/api/platform/organisations/:id/payments` | super admin |  |
| `DELETE` | `/api/platform/payments/:id` | super admin |  |
| `GET` | `/api/platform/users` | super admin |  |
| `PUT` | `/api/platform/users/:id/organisation` | super admin | Move someone to another organisation (roles, status and passwords go through /api/team) |
| `GET` | `/api/platform/dashboard` | super admin |  |

### Leads CRM — `/api/platform/leads` (11)

Source: [src/routes/leads.js](../src/routes/leads.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/platform/leads` | super admin |  |
| `POST` | `/api/platform/leads` | super admin | A lead typed in by hand — a phone call, a referral |
| `GET` | `/api/platform/leads/analytics` | super admin |  |
| `GET` | `/api/platform/leads/summary` | super admin | How many leads are waiting — for the badge in the side menu |
| `GET` | `/api/platform/leads/:id` | super admin |  |
| `PUT` | `/api/platform/leads/:id` | super admin | Move a lead along, hand it to someone, or correct its details |
| `POST` | `/api/platform/leads/:id/locate` | super admin | Look the lead's IP address up again (or for the first time, for leads from before locations were kept) |
| `POST` | `/api/platform/leads/:id/notes` | super admin |  |
| `DELETE` | `/api/platform/leads/:id/notes/:noteId` | super admin |  |
| `POST` | `/api/platform/leads/:id/convert` | super admin | Turn a lead into a client |
| `DELETE` | `/api/platform/leads/:id` | super admin |  |

### Servers and everything on them — `/api/servers` (76)

Source: [src/routes/servers.js](../src/routes/servers.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/servers` | view |  |
| `GET` | `/api/servers/status` | view | Just the statuses, for the list to poll |
| `POST` | `/api/servers/test` | create |  |
| `GET` | `/api/servers/setup-script` | view | Downloads `aj-pilot-setup.sh` (`text/x-shellscript`, attachment). Query, all optional: `ssh_port` (1–65535, default 22), `timezone` (IANA name), `hostname`, `user` (account to give passwordless sudo; default the one running `sudo`), `ssh_key` (one OpenSSH public key line), `screen_minutes` (1–60, default 1), and on/off flags `sleep`, `lid`, `screen`, `wifi`, `wol`, `time`, `firewall`, `web_ports`, `fail2ban`, `updates`, `sudo`, `swap`, `docker`, `tools` (`1`/`0`; all default on except `docker`). `400` with `{ error }` for a bad value. Contains no secrets |
| `POST` | `/api/servers` | create |  |
| `GET` | `/api/servers/:id` | view |  |
| `GET` | `/api/servers/:id/history` | view | Every profile ever collected for this server, newest first |
| `GET` | `/api/servers/:id/metrics` | view | CPU, memory, disk and load over `?range=daily|weekly|monthly`, from the recorded samples; `?tz=` is the browser's `getTimezoneOffset()` |
| `PUT` | `/api/servers/:id` | edit |  |
| `DELETE` | `/api/servers/:id` | delete |  |
| `GET` | `/api/servers/:id/secrets` | view | The stored password, passphrase and sudo password, for the Show button of the edit form |
| `POST` | `/api/servers/:id/host-key/reset` | create | Forget the remembered SSH host key, after the server was rebuilt or reinstalled |
| `POST` | `/api/servers/:id/test` | view |  |
| `POST` | `/api/servers/:id/facts` | view |  |
| `GET` | `/api/servers/:id/facts` | view |  |
| `GET` | `/api/servers/:id/services` | view | Every systemd service on the host, live |
| `GET` | `/api/servers/:id/services/:unit` | view | One unit in full, with its recent journal |
| `POST` | `/api/servers/:id/services/:unit/action` | create | start / stop / restart / reload / enable / disable a unit |
| `POST` | `/api/servers/:id/services` | create | Create a new systemd service from the add-service form |
| `DELETE` | `/api/servers/:id/services/:unit` | delete | Remove a unit this panel wrote |
| `GET` | `/api/servers/:id/docker` | view | Is Docker there, its networks, and everything running on it |
| `GET` | `/api/servers/:id/docker/stats` | view | What every running container uses right now, and Docker's disk use, in one SSH call → `{ at, host: { cores, memoryBytes }, containers: { [name]: { cpuPct, memoryBytes, memoryLimitBytes, memoryPct, netRxBytes, netTxBytes, blockReadBytes, blockWriteBytes, pids } }, disk: [{ type, total, active, sizeBytes, reclaimableBytes }] }`. `cpuPct` is Docker's (100 = one core). `400` when Docker is missing or stopped |
| `POST` | `/api/servers/:id/docker/networks` | create | A user-defined network, so installed services can reach each other by name |
| `POST` | `/api/servers/:id/docker/login` | create | Sign this server in to a container registry, so it can pull private images |
| `POST` | `/api/servers/:id/docker/logout` | create |  |
| `DELETE` | `/api/servers/:id/docker/volumes/:name` | delete | Remove a named volume — with the data in it |
| `DELETE` | `/api/servers/:id/docker/networks/:name` | delete |  |
| `GET` | `/api/servers/:id/summary` | view | What is on this server, counted — one SSH pass for the Overview tab |
| `GET` | `/api/servers/:id/counts` | view | The numbers beside the server page's tabs, in one light SSH pass (no outside calls, no certbot): `{ counts: { apps, docker: { running, total, problem }, nginx: { installed, running, sites, configOk }, cron: { installed, running, jobs, system }, services: { running, failed }, runners: { units, running }, users }, at, cached }`. The page asks every 8 s while it is open; answers are reused for 5 s per server, so several open pages cost one probe |
| `GET` | `/api/servers/:id/cron` | view | Everything scheduled on this server, wherever it is written down. Also `clock: { now, offsetMinutes, zone }` — the server's time (ISO), its UTC offset and zone name — so the UI can say when each job runs next on the server's own clock |
| `POST` | `/api/servers/:id/cron/install` | create |  |
| `POST` | `/api/servers/:id/cron/jobs` | create | Add a job to a user's crontab |
| `PUT` | `/api/servers/:id/cron/jobs` | edit | Change one job |
| `POST` | `/api/servers/:id/reboot` | create | Restart the machine |
| `POST` | `/api/servers/:id/memory/clean` | edit | Free memory as root. Body `{ target: "cache" \| "swap" }`. `cache` = `sync` + `drop_caches` (3); `swap` = `swapoff -a && swapon -a` → `{ target, before: { availableBytes, buffersBytes, cachedBytes, swapUsedBytes }, after: { … }, freedBytes }` (`freedBytes` = cache + buffers released for `cache`, swap emptied for `swap`). `400` for an unknown target, a login that cannot become root, no swap / nothing in swap, or not enough available RAM (swap in use + 256 MB) to take the swap back |
| `GET` | `/api/servers/:id/network/ip` | view | IP management for the Network tab → `{ ip: { interfaces: [{ name, address, prefix, cidr, mode: static\|dhcp, primary, mac, state }], gateway: { via, dev }, dns: [ip], wifi: [{ interface, connected, ssid, bssid, signalDbm, signalPct, quality: excellent\|good\|fair\|weak, frequencyMhz, band, channel, widthMhz, rxBitrate, txBitrate, security }], manageable, reason, pending } }`. `wifi` is empty on a server without a wireless adapter; any field the server cannot report is `null`. Also `ethernet: [{ interface, cable, speedMbps, duplex, mtu, mac, state, driver, rxBytes, txBytes, rxErrors, txErrors, rxDropped }]` for wired Ethernet cards, virtual links excluded (`speedMbps` is `null` when not reported, as on many VMs) `manageable` is false (with `reason`) when the login cannot become root or the server has no netplan / python3-yaml |
| `POST` | `/api/servers/:id/network/speedtest` | edit | Internet speed test run on the server against `speed.cloudflare.com` (~25 s) → `{ test: { at, provider, connections, latencyMs, latencyDownloadMs, latencyUploadMs, downloadMbps, uploadMbps, downloadBytes, uploadBytes, isp, publicIp, serverColo, serverCity, serverCountry, problems: [text] } }` (Mbps with two decimals; `latencyMs` is idle ping; `isp` / `publicIp` / `server*` come from Cloudflare's `/meta` and are `null` when it does not answer). A value is `null` when that phase moved no data (reason in `problems`). With `?stream=1` the answer is `application/x-ndjson` instead, one object per line while the test runs: `{ type: "phase", phase: latency|download|upload }`, `{ type: "progress", phase, mbps }` (about twice a second), `{ type: "latency", latencyMs }`, and last `{ type: "result", test }` or `{ type: "error", error }` (`409` / `403` / `404` are still plain JSON before the stream starts). `400` when `curl` is not installed or the server cannot be reached; `409` when a test is already running on this server |
| `GET` | `/api/servers/:id/network/speed/stream` | view | SSE for the Network tab's live speed: `sample` = `{ at, intervalSeconds, rxBytesPerSec, txBytesPerSec, interfaces: [{ iface, rxBytesPerSec, txBytesPerSec, rxTotal, txTotal }] }` every `?every=` ms (1000–10000, default 2000), first one after one interval; `rx` = download (received), `tx` = upload (sent); virtual links (loopback, Docker, bridges, veth, VPN) left out of `interfaces` and of the totals; `problem` = `{ error }`, `end`. Shares the `STATS_MAX_STREAMS` / `STATS_MAX_STREAMS_PER_ORG` slots (else `429`) |
| `POST` | `/api/servers/:id/network/ip` | edit | Set or change a static IPv4 address. Body `{ interface, address: "a.b.c.d/nn", gateway, dns: [ip] }` (1–3 DNS). Validated: IPv4, prefix 8–32, not the network/broadcast address, gateway inside the subnet and not the address itself, interface present and eligible. Writes netplan, runs `netplan generate`, then applies in ~3 s with a 120 s automatic rollback → `202 { applying: true, rollbackSeconds: 120, interface, address, previous, connectTo }`. `409` when a change is already pending |
| `GET` | `/api/servers/:id/network/wifi/:iface/password` | edit | The saved password of the Wi-Fi `:iface` is connected to, read as root on demand → `{ interface, ssid, password, open, hashed, source: networkmanager\|netplan\|wpa_supplicant\|null }`. `password` is `null` when the network is open or nothing was found; `hashed: true` means `password` is the 64-hex PSK, not the passphrase. Not cached; every call is logged as `wifi_password_viewed`. `400` when `:iface` is not a wireless adapter or the login cannot become root |
| `POST` | `/api/servers/:id/network/ip/confirm` | edit | No body: the change waiting for this server is held by the panel, not sent by the browser. Reconnects (to the new address when the stored host was the old one), checks the address is up and disarms the rollback → `{ confirmed: true, host, hostChanged }`. `409 { retry: true }` while the server is not reachable or the change is not applied yet; `410` when nothing is waiting (or `rolledBack: true` when the server already undid it) |
| `GET` | `/api/servers/:id/users` | view |  |
| `POST` | `/api/servers/:id/users` | create |  |
| `PUT` | `/api/servers/:id/users/:name` | edit |  |
| `POST` | `/api/servers/:id/users/:name/keys` | create | Add public keys, or have the server make a new pair and hand back the private half once |
| `DELETE` | `/api/servers/:id/users/:name/keys` | delete |  |
| `DELETE` | `/api/servers/:id/users/:name` | delete |  |
| `DELETE` | `/api/servers/:id/cron/jobs` | delete |  |
| `GET` | `/api/servers/:id/runners` | view | The CI runners on this server, as the machine itself reports them |
| `GET` | `/api/servers/:id/stats` | view | One sample, for anything that wants a number rather than a stream |
| `GET` | `/api/servers/:id/memory` | view | What is using memory, grouped by owner. Response `{ ok, at, memory: { totalBytes, usedBytes, availableBytes, usedPct }, groups: [{ key, kind: app\|install\|container\|service\|user\|other, name, appId?, container?, rssBytes, pctOfTotal, processes, top: { pid, command, rssBytes } }] }`, biggest first |
| `GET` | `/api/servers/:id/stats/stream` | view | SSE: `sample`, `problem`, `end` events every `?every=` ms (2000–60000, default 5000) |
| `POST` | `/api/servers/:id/containers/:name/action` | create | start / stop / restart a container, whoever put it there |
| `GET` | `/api/servers/:id/containers/:name` | view | Everything about one container |
| `DELETE` | `/api/servers/:id/containers/:name` | delete | Remove a container that is not one of the panel's own |
| `GET` | `/api/servers/:id/containers/:name/logs` | view |  |
| `GET` | `/api/servers/:id/containers/:name/stream` | view | SSE for the container page: `sample` = `{ at, host, containers:[one], usage }` every `?every=` ms (2000–60000, default 3000); `log` = `{ lines[] }`, each `<RFC 3339 timestamp> <text>`, first the last `?tail=` lines (1–2000, default 200) then new ones as written, resumed after a stop or restart; `problem`, `end`. Shares the `STATS_MAX_STREAMS` / `STATS_MAX_STREAMS_PER_ORG` slots (else `429`) |
| `GET` | `/api/servers/:id/containers/:name/compose` | edit | Download `<name>.docker-compose.yml`, rebuilt from `docker inspect`, environment values included |
| `GET` | `/api/servers/:id/containers/:name/backup` | edit | Download `<name>-backup-<date>.tar.gz`: compose file, `inspect.json`, `README.txt`, `volumes/<volume>.tar.gz` per volume mounted (named or anonymous). `?pause=1` pauses a running container while its volumes are copied |
| `GET` | `/api/servers/:id/docker/volumes/:name/download` | edit | Download one named volume's contents as `<name>.tar.gz` |
| `GET` | `/api/servers/:id/nginx` | view | nginx, its sites and its certificates — everything the tab draws |
| `POST` | `/api/servers/:id/nginx/install` | create |  |
| `POST` | `/api/servers/:id/nginx/action` | create | reload / restart / start / stop / test |
| `POST` | `/api/servers/:id/nginx/upstreams` | create | Add an upstream |
| `PUT` | `/api/servers/:id/nginx/upstreams/:name` | edit | Change an upstream — its servers, ports, weights and balancing — where it is |
| `DELETE` | `/api/servers/:id/nginx/upstreams/:name` | delete |  |
| `POST` | `/api/servers/:id/nginx/sites` | create | Add a domain |
| `GET` | `/api/servers/:id/nginx/sites/:name` | view | The file as it stands, for the edit box |
| `PUT` | `/api/servers/:id/nginx/sites/:name` | edit | Edit a domain — the whole file, or the form's fields again |
| `DELETE` | `/api/servers/:id/nginx/sites/:name` | delete | Remove a domain |
| `POST` | `/api/servers/:id/nginx/ssl` | create | Ask Let's Encrypt for a certificate and let certbot put it into the vhost |
| `POST` | `/api/servers/:id/nginx/ssl/renew` | create | Renew everything due, or one certificate |
| `GET` | `/api/servers/:id/nginx/logs` | view | The access and error logs, analysed — with findings and fixes |
| `POST` | `/api/servers/:id/nginx/logs/analyzer` | create | Add the analyzer's log format (and an empty blocklist) to nginx. `{ installed, logFile, logrotate, includeAdded }` — `includeAdded: true` when nginx did not read `conf.d` and `include /etc/nginx/conf.d/aj-pilot-*.conf;` was added to the main config's `http {}` block (backed up, `nginx -t`, rolled back on failure). `400` only when the main config has no `http {` line |
| `DELETE` | `/api/servers/:id/nginx/logs/analyzer` | delete |  |
| `POST` | `/api/servers/:id/nginx/logs/blocklist` | create |  |
| `DELETE` | `/api/servers/:id/nginx/logs/blocklist` | delete |  |
| `POST` | `/api/servers/:id/nginx/logs/fail2ban` | create | fail2ban with its nginx jails, so repeat offenders are banned without anyone watching |
| `POST` | `/api/servers/:id/exec` | create |  |
| `GET` | `/api/servers/:id/files` | view |  |
| `GET` | `/api/servers/:id/files/content` | view |  |
| `GET` | `/api/servers/:id/files/download` | view |  |
| `PUT` | `/api/servers/:id/files/content` | edit |  |
| `POST` | `/api/servers/:id/files/folder` | create |  |
| `POST` | `/api/servers/:id/files/file` | create |  |
| `POST` | `/api/servers/:id/files/upload` | create |  |
| `PUT` | `/api/servers/:id/files/move` | edit |  |
| `POST` | `/api/servers/:id/files/copy` | create |  |
| `PUT` | `/api/servers/:id/files/permissions` | edit |  |
| `POST` | `/api/servers/:id/files/extract` | create |  |
| `DELETE` | `/api/servers/:id/files` | delete |  |

### Deployed apps, auto deploy, domains, usage — `/api/apps` (27)

Source: [src/routes/apps.js](../src/routes/apps.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `POST` | `/api/apps/folders` | create | The folders in a branch that hold a project of their own, for a repository with several apps in it |
| `POST` | `/api/apps/inspect` | create | Is this repository (or this folder of it) something the panel can deploy, and with what settings? |
| `POST` | `/api/apps/ports` | create | Body `{ server_id, ports[], app_id? }` → `{ busy: [{ port, by }], checked }`. Host ports already published by another app on that server, or listening there (`ss -ltnH` over SSH). `app_id` leaves that app's own ports out. `checked: false` when the server could not be reached (only the panel's own apps were compared) |
| `GET` | `/api/apps` | view | Each app carries `health` — its latest recorded level (`ok` / `warning` / `critical`), or null |
| `GET` | `/api/apps/stats` | view | What every app uses right now — `{ apps: { [id]: usage | { error } } }`; one SSH session per server; `?server_id=` narrows it |
| `GET` | `/api/apps/:id` | view |  |
| `GET` | `/api/apps/:id/metrics` | view | CPU and memory (as a share of the server) over `?range=daily|weekly|monthly` |
| `GET` | `/api/apps/:id/stats/stream` | view | SSE: one app's containers every `?every=` ms — `sample` = `{ at, host, containers[], usage }`; at most `APP_STATS_STREAMS_PER_ORG` open per organisation (else `429`) |
| `POST` | `/api/apps` | create | `409` when a chosen host port is already used on the server (same check as `/api/apps/ports`) |
| `GET` | `/api/apps/:id/auto-deploy` | view | The settings, with the webhook address — secret, so only for people who can edit |
| `PUT` | `/api/apps/:id/auto-deploy` | edit | Turn auto deploy on or off, choose "every push" or "merged requests only", and (re)add the webhook |
| `POST` | `/api/apps/:id/auto-deploy/check` | create | "Check now" |
| `GET` | `/api/apps/:id/deployments` | view |  |
| `GET` | `/api/apps/:id/deployments/:did` | view | One deploy with its full log — the running one reads the live log |
| `PUT` | `/api/apps/:id/settings` | edit |  |
| `POST` | `/api/apps/:id/deploy` | create | Build and run the current branch again — the same path as the first deploy |
| `POST` | `/api/apps/:id/deploy/stop` | create | Stop a deploy that is running — a manual one or an auto deploy |
| `POST` | `/api/apps/:id/deploy/restart` | create | Stop the running deploy and start a fresh one from the branch as it is now |
| `POST` | `/api/apps/:id/domains` | create | Add another domain to an app. Body `{ domain, domain_mode: "dns" \| "zerotrust" \| "nginx", domain_port?, domain_email? }`; `dns` and `zerotrust` also need `domain_cred_id` (Cloudflare), `nginx` takes `domain_ssl: true\|false` and needs no credential. `202` — set up in the background. The same `domain_*` fields (plus `domain_enabled: true`) add a domain in `POST /api/apps` |
| `POST` | `/api/apps/:id/domains/:domainId/retry` | create | Run one domain's setup again |
| `DELETE` | `/api/apps/:id/domains/:domainId` | delete | Take one domain off an app |
| `GET` | `/api/apps/:id/env` | view | The variables as they are, so they can be edited rather than retyped |
| `PUT` | `/api/apps/:id/env` | edit | Replace the environment of a service that is already running |
| `PUT` | `/api/apps/:id/containers` | edit | Add or remove containers, and give each one the port it publishes on. `409` when a new port is already used on the server |
| `POST` | `/api/apps/:id/action` | create |  |
| `GET` | `/api/apps/:id/logs` | view |  |
| `DELETE` | `/api/apps/:id` | delete | Removing takes a while — stopping containers, deleting the image, Cloudflare, nginx and the certificate for every domain — longer than a pro |

### Catalog installations — `/api/installs` (13)

Source: [src/routes/installs.js](../src/routes/installs.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/installs/catalog` | view | What can be installed, and the form each one needs; each entry carries `requires` — the services that must be on the server first |
| `GET` | `/api/installs/requirements` | view | `?server_id=&kind=` → `{ missing: [{ key, label, problem }] }` — the services `kind` needs (catalog `requires`: `docker`, `nginx`) that the server lacks, checked over SSH. `POST /api/installs` refuses the same cases |
| `GET` | `/api/installs` | view |  |
| `GET` | `/api/installs/jobs` | view | Installs running in the background, and those finished in the last 30 min. `?server_id=` narrows to one server. `{ jobs: [{ id, kind, label, icon, host, serverId, serverName, installId, name, status: running\|done\|failed, startedAt, finishedAt, lastLine, error, result }] }` — no log text |
| `GET` | `/api/installs/jobs/:jobId` | view | One job plus its output: `?since=<n>` returns only the log after character `n` — `{ job, log, length }`; `length` is the value to send next time. `404` once it has been dismissed or expired |
| `POST` | `/api/installs/jobs/:jobId/dismiss` | create | Dismiss a finished job from the list (for everyone in the organisation). `409` while it is still running |
| `GET` | `/api/installs/:id` | view |  |
| `POST` | `/api/installs` | create | Validates, then starts the install in the background: **`202 { ok: true, job }`** (see `GET /api/installs/jobs`). Bad input still answers `400` at once; `409` when the server already has an installation of that name, or the same service is already being installed there. The outcome — success, version, port, the connection added under Databases, or the error and log — is on the job |
| `POST` | `/api/installs/:id/refresh` | view | What Docker says about this container right now |
| `POST` | `/api/installs/:id/action` | create |  |
| `GET` | `/api/installs/:id/logs` | view |  |
| `PUT` | `/api/installs/:id/port` | edit | Change the published port |
| `DELETE` | `/api/installs/:id` | delete | Remove the container |

### CI runners — `/api/runners` (6)

Source: [src/routes/runners.js](../src/routes/runners.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/runners` | view | Every runner, or only those for one git account (`credential_id`) or server (`server_id`) |
| `GET` | `/api/runners/:id` | view |  |
| `POST` | `/api/runners` | create |  |
| `POST` | `/api/runners/:id/refresh` | view | Ask the provider what it thinks of this runner right now |
| `POST` | `/api/runners/:id/action` | create | Start, stop or restart the runner's systemd service on its server |
| `DELETE` | `/api/runners/:id` | delete | Unregister the runner with the provider, take it off the server, and forget it here |

### Git, Docker Hub, Cloudflare, MySQL accounts — `/api/credentials` (46)

Source: [src/routes/credentials.js](../src/routes/credentials.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/credentials` | view |  |
| `GET` | `/api/credentials/:id` | view |  |
| `POST` | `/api/credentials` | create |  |
| `PUT` | `/api/credentials/:id` | edit |  |
| `PUT` | `/api/credentials/:id/name` | edit | Rename (the alias shown on cards and pickers). Body `{ "name": "Work GitHub" }`, 1–190 characters after trimming. Changes **only** `name`: token, `extra` (account details, OAuth refresh token, zones) and status are untouched. `400` empty or too long, `404` not in this organisation, `409` another credential of the same provider already has that name. Response: the public credential. Logged as `renamed` in the activity log |
| `DELETE` | `/api/credentials/:id` | delete |  |
| `POST` | `/api/credentials/:id/verify` | view |  |
| `POST` | `/api/credentials/test-mysql` | view | Test MySQL details before saving them |
| `POST` | `/api/credentials/test-git` | view | Authenticate a git token before saving it |
| `POST` | `/api/credentials/:id/git/account` | view | Re-authenticate and refresh the stored account details |
| `POST` | `/api/credentials/:id/git/repositories` | view | Repositories this account can reach. Bitbucket: read workspace by workspace (`GET /2.0/user/workspaces`, then `GET /2.0/repositories/{workspace}`), because Bitbucket removed the cross-workspace `/2.0/repositories` listing |
| `POST` | `/api/credentials/:id/git/branches` | view | Branches of one repository — `full` is "owner/repo" |
| `POST` | `/api/credentials/:id/git/commits` | view | Recent commits on a branch |
| `POST` | `/api/credentials/:id/git/organizations` | view | Organisations (GitHub), groups (GitLab) or workspaces (Bitbucket, from `GET /2.0/user/workspaces`) a runner can be registered in |

Every `/api/credentials/:id/git/*` route answers `400 { ok: false, error }` when the provider refuses. Only a `401` from the provider (token wrong, revoked or expired) marks the credential `invalid`; any other failure (a missing scope, a resource the token cannot see, a provider outage) is returned to the caller and leaves the stored status alone.
| `POST` | `/api/credentials/:id/git/runners` | view | Runners the provider itself knows about for one repository, organisation or group — including ones this panel never installed |
| `GET` | `/api/credentials/dockerhub/token-link` | view | Where the browser flow sends the person to create a token |
| `POST` | `/api/credentials/dockerhub/connect` | create | Finish the browser flow |
| `POST` | `/api/credentials/:id/dockerhub/repositories` | view | Repositories in the account's own namespace, or one of its organisations |
| `POST` | `/api/credentials/:id/dockerhub/repositories/:ns/:repo` | view | One repository with every tag |
| `DELETE` | `/api/credentials/:id/dockerhub/repositories/:ns/:repo/tags/:tag` | delete |  |
| `GET` | `/api/credentials/cloudflare/token-link` | view | The dashboard link that opens a pre-filled "Create API token" form |
| `POST` | `/api/credentials/test-cloudflare` | view | Verify a token and show what it can see, without saving it |
| `POST` | `/api/credentials/cloudflare/connect` | create | Finish the browser flow |
| `POST` | `/api/credentials/:id/cloudflare/account` | view | Re-read the account, its accounts and zones |
| `POST` | `/api/credentials/:id/cloudflare/zones/:zoneId` | view | One zone in full |
| `DELETE` | `/api/credentials/:id/cloudflare/zones/:zoneId` | delete | Remove a domain from Cloudflare |
| `POST` | `/api/credentials/:id/cloudflare/zones/:zoneId/dns/records` | create | Add a DNS record |
| `PUT` | `/api/credentials/:id/cloudflare/zones/:zoneId/dns/records/:recordId` | edit | Change a DNS record |
| `DELETE` | `/api/credentials/:id/cloudflare/zones/:zoneId/dns/records/:recordId` | delete | Delete a DNS record |
| `POST` | `/api/credentials/:id/cloudflare/zones/:zoneId/dns` | view | DNS records of one zone this token can see |
| `POST` | `/api/credentials/:id/cloudflare/accounts/:accountId/zero-trust` | view | Tunnels with public hostnames, private networks, enrolled devices and the team domain of one account. Each part has its own `…Error`. When Cloudflare refuses the Zero Trust reads, the same token is tried on the login's other accounts: if it works there, the answer has `needsRole: true` (the token is fine, the signed-in user's role on this account lacks Zero Trust / Tunnel), otherwise `needsReconnect: true` (the token itself lacks the permissions). "Access is not enabled" is reported as no team domain yet (`team: null`, no error) |
| `POST` | `/api/credentials/:id/mysql/overview` | view |  |
| `POST` | `/api/credentials/:id/mysql/databases/:database` | view |  |
| `POST` | `/api/credentials/:id/mysql/databases/:database/tables/:table` | view |  |
| `POST` | `/api/credentials/:id/mysql/query` | view |  |
| `POST` | `/api/credentials/:id/mysql/charsets` | view |  |
| `POST` | `/api/credentials/:id/mysql/schemas` | create | Creating goes to /schemas so it never matches the read-only /databases/:db pattern.
 |
| `PUT` | `/api/credentials/:id/mysql/databases/:database` | edit |  |
| `DELETE` | `/api/credentials/:id/mysql/databases/:database` | delete |  |
| `POST` | `/api/credentials/:id/mysql/users/list` | view |  |
| `POST` | `/api/credentials/:id/mysql/users` | create |  |
| `PUT` | `/api/credentials/:id/mysql/users` | edit |  |
| `DELETE` | `/api/credentials/:id/mysql/users` | delete |  |
| `POST` | `/api/credentials/:id/mysql/users/grants` | create |  |
| `DELETE` | `/api/credentials/:id/mysql/users/grants` | delete |  |
| `POST` | `/api/credentials/:id/mysql/variables` | view |  |
| `PUT` | `/api/credentials/:id/mysql/variables` | edit |  |

### PostgreSQL, MongoDB, Redis, Elasticsearch — `/api/credentials` (22)

Source: [src/routes/dbEngines.js](../src/routes/dbEngines.js). The engine is picked from the credential's `provider`. For Elasticsearch, "database" in these paths means an **index**, `item` is a field of that index, `users` are security users, `grants` are roles, and `config` is persistent cluster settings. `POST …/db/query` takes Dev Tools syntax, for example `GET /_cat/indices` or `POST /orders/_search` followed by a JSON body. Only `GET` and search-type `POST` (`_search`, `_count`, `_msearch`, `_field_caps`, `_validate/query`, `_sql`) are allowed.

| Method | Path | Permission | Notes |
|---|---|---|---|
| `POST` | `/api/credentials/test-db` | view | Try the details on the add-connection form before saving them |
| `POST` | `/api/credentials/:id/db/overview` | view |  |
| `POST` | `/api/credentials/:id/db/databases` | view |  |
| `POST` | `/api/credentials/:id/db/database` | view |  |
| `POST` | `/api/credentials/:id/db/item` | view |  |
| `POST` | `/api/credentials/:id/db/users/list` | view |  |
| `POST` | `/api/credentials/:id/db/config` | view |  |
| `POST` | `/api/credentials/:id/db/query` | view |  |
| `POST` | `/api/credentials/:id/db/schemas` | create |  |
| `DELETE` | `/api/credentials/:id/db/databases` | delete |  |
| `POST` | `/api/credentials/:id/db/users` | create |  |
| `PUT` | `/api/credentials/:id/db/users` | edit |  |
| `DELETE` | `/api/credentials/:id/db/users` | delete |  |
| `POST` | `/api/credentials/:id/db/users/grants` | create |  |
| `DELETE` | `/api/credentials/:id/db/users/grants` | delete |  |
| `PUT` | `/api/credentials/:id/db/config` | edit |  |
| `POST` | `/api/credentials/:id/redis/scan` | view |  |
| `POST` | `/api/credentials/:id/redis/key` | view |  |
| `POST` | `/api/credentials/:id/redis/keys` | create |  |
| `PUT` | `/api/credentials/:id/redis/key` | edit |  |
| `DELETE` | `/api/credentials/:id/redis/keys` | delete |  |
| `GET` | `/api/credentials/pulse` | view |  |

### Named variable sets — `/api/environments` (6)

Source: [src/routes/environments.js](../src/routes/environments.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/environments` | view |  |
| `GET` | `/api/environments/:id` | view |  |
| `POST` | `/api/environments` | create |  |
| `POST` | `/api/environments/:id/duplicate` | create | A copy under a new name — a staging set made from production, say |
| `PUT` | `/api/environments/:id` | edit | Change the name, description or variables |
| `DELETE` | `/api/environments/:id` | delete | Apps and services made from it keep their own copy of the variables; only the link goes |

### PC relays — `/api/connectors` (5)

Source: [src/routes/connectors.js](../src/routes/connectors.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/connectors` | view |  |
| `POST` | `/api/connectors` | create | A new connector |
| `POST` | `/api/connectors/:id/token` | create | A new token |
| `PUT` | `/api/connectors/:id` | edit |  |
| `DELETE` | `/api/connectors/:id` | delete |  |

### Git OAuth sign-in — `/api/git/oauth` (3)

Source: [src/routes/gitOauth.js](../src/routes/gitOauth.js)

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/git/oauth/providers` | view | Which providers can be used for browser sign-in, and the callback to register |
| `GET` | `/api/git/oauth/start` | view | Step 1 — send the browser to the provider |
| `GET` | `/api/git/oauth/callback` | view | Step 2 — the provider sends the browser back here with a code |

