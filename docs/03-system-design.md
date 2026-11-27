# System Design (High-Level Design)

## 1. Context

```mermaid
flowchart LR
  subgraph Users
    B[Browser<br/>single-page app]
    PC[User's PC<br/>connector program]
  end
  subgraph Panel["AJ Pilot panel (Node.js process)"]
    W[Express HTTP API<br/>+ static UI]
    WS[WebSocket hub<br/>connectors · terminal]
    BG[Background jobs<br/>health monitor · auto-deploy poller]
  end
  DB[(MySQL<br/>panel data)]
  K[[Master key<br/>env or data/master.key]]
  S[(Managed Ubuntu servers)]
  G[GitHub / GitLab / Bitbucket]
  DH[Docker Hub]
  CF[Cloudflare<br/>DNS · Zero Trust]
  RZ[Razorpay]
  SM[SMTP]

  B -- HTTPS JSON / SSE --> W
  B -- WebSocket --> WS
  PC -- outgoing WebSocket --> WS
  W --> DB
  W -. decrypt secrets .-> K
  W -- SSH --> S
  WS -- SSH relayed via PC --> S
  BG -- TCP probe / SSH --> S
  W --> G & DH & CF & RZ & SM
  G -- webhooks --> W
  RZ -- webhooks --> W
```

The panel is the **only** component the product ships. Managed servers need nothing beyond an SSH daemon. Everything that happens on a server is a command or script sent over SSH.

## 2. Technology choices

| Concern | Choice | Reason |
|---------|--------|--------|
| Server runtime | Node.js ≥ 20, Express 4, ES modules | One language end to end; strong SSH and DB client libraries |
| UI | Plain JavaScript SPA in `public/`, no bundler | No build step; served as static files |
| Panel database | MySQL 8 via `mysql2` pool | Relational data, JSON columns for profiles and settings |
| SSH | `ssh2` | Exec, interactive shells (PTY), custom sockets for the connector relay |
| Real-time | `ws` (WebSocket), SSE | Two-way streams for terminal and connectors; one-way stream for live stats |
| Managed databases | `mysql2`, `pg`, `mongodb`, `redis`; Elasticsearch over its REST API with `node:http(s)` | Native clients (plain HTTP for Elasticsearch), optionally over an SSH tunnel |
| Email | `nodemailer` | SMTP; falls back to the server log when unset |
| Terminal UI | `@xterm/xterm` + fit addon | Served from `node_modules` at `/vendor/…`, so the CSP needs no CDN |
| Legacy | `better-sqlite3` | One-time import from the old SQLite store |

## 3. Source layout

```
src/
  index.js            app wiring: middleware order, routers, webhooks, startup
  config.js           environment → config object, master key
  db/index.js         pool, schema creation, migrations, query helpers, activity log
  db/importSqlite.js  one-time import from the SQLite version
  routes/             HTTP API, one router per area (see API Reference)
  lib/                domain logic, one module per concern (below)
  lib/engines/        PostgreSQL, MongoDB, Redis, Elasticsearch drivers behind one shape
public/
  index.html, app.js, styles.css   the SPA (landing page + panel)
  connector/aj-pilot-connector.mjs the downloadable connector
  docs/                            media for the public guides
docs/                 these documents
```

### 3.1 Library modules by responsibility

| Area | Modules |
|------|---------|
| Identity and access | `auth` (scrypt, sessions, roles), `authGuard` (session → user, permissions), `context` (AsyncLocalStorage), `verification` (OTP, email links), `superAdmin`, `terms` |
| Tenancy and commerce | `organisations`, `plans` (subscriptions, limits, trial), `razorpay` (orders, verification, webhook, reconciliation) |
| Server access | `ssh` (connect, route, exec, root exec, host keys), `connectorHub` (PC relay over WebSocket), `netGuard` (blocks private targets), `terminal` (interactive shell) |
| Server knowledge | `probe.sh` + `systemInfo` (profile), `liveStats`, `healthMonitor`, `serverSummary` |
| Server onboarding | `setupScript` — builds the one-file `aj-pilot-setup.sh` for a blank Ubuntu machine from the guide's options (pure function, no SSH; served signed-in by `GET /api/servers/setup-script` and publicly, for the home page, docs and `curl` on a new machine, by `GET /setup/aj-pilot-setup.sh`) |
| Server administration | `services` (systemd), `cron`, `sysUsers`, `files`, `nginx`, `nginxLogs`, `docker`, `ipConfig` (static IP via netplan, with a rollback watchdog) |
| Delivery | `nodeApp` (repo inspection, Dockerfile), `deploy` (remote build script), `autoDeploy` (webhooks and polling), `appDomain` (DNS/tunnel/direct nginx + certificate), `envVars`, `environments`, `catalog` (installable services) |
| Integrations | `git`, `gitAccounts`, `oauth`, `dockerhub`, `cloudflare`, `tunnel`, `runnerInstall`, `mysql`, `engines/*` |
| Public site | `landing`, `docs`, `docsPage`, `geoip`, `device`, `mailer` |
| Cross-cutting | `crypto` (AES-256-GCM), `security` (headers, CSP, same-origin, client IP), `envFile` |

## 4. Request pipeline

Order matters. It is set in `src/index.js`:

```mermaid
flowchart TB
  R[Request] --> SH[securityHeaders<br/>CSP, HSTS, COOP, nosniff]
  SH --> ST[Static UI, landing, /docs, /terms, /vendor]
  SH --> HK["/api/hooks/* — app & Razorpay webhooks<br/>(no session; token / HMAC is the key)"]
  SH --> SO["/api → sameOriginOnly + attachUser<br/>(CSRF check on unsafe methods; cookie → user; AsyncLocalStorage context)"]
  SO --> PUB["/api/auth, /api/public/*, /api/health"]
  SO --> RA["requireAuth + guardMutations<br/>(POST→create, PUT→edit, DELETE→delete; read-only POST allowlist)"]
  RA --> LIM["enforceLimits — plan caps on creates"]
  LIM --> TB["/api/team, /api/platform, /api/billing"]
  LIM --> ORG["inOrg = requireOrg + requirePlan"]
  ORG --> DOM["/api/servers, apps, installs, runners, credentials,<br/>environments, connectors, git/oauth"]
```

Every organisation-scoped query adds `WHERE org_id = ?` using the requester's organisation. A record from another organisation is reported as *not found*.

## 5. Executing work on a server

### 5.1 Connection routing

```mermaid
flowchart LR
  A[withConnection] --> G{host typed into a form?}
  G -- yes --> NG[netGuard: public IP only,<br/>else connector-only]
  G -- no --> RT
  NG --> RT{routeSocket}
  RT -- cached route or TCP probe OK --> D[Direct SSH]
  RT -- unreachable --> C[Every live connector of the org in parallel<br/>first to connect wins; cached 10 min]
  D & C --> HV[Host-key check: trust on first use,<br/>reject on change]
  HV --> FN[fn conn → exec / shell / sftp-like scripts]
  FN --> E[Connection always closed afterwards]
```

- **`exec`** runs one command and collects stdout, stderr and the exit code, with a timeout (`SSH_EXEC_TIMEOUT`).
- **`rootExec`** wraps a script so it runs as root. It uses `sudo` when the login user is not root, with the encrypted sudo password sent on **stdin**. Scripts are passed **base64-encoded**, so form input cannot break out of them.
- Names (units, containers, networks, users) are **validated against strict patterns**, not escaped.

### 5.2 Connectors

A connector is a small Node program on a user's PC. It opens an **outgoing** WebSocket to `/api/connectors/ws`, authenticates with a token (only the token's hash is stored), and then carries multiplexed TCP channels to the hosts the panel asks for. Nothing listens on the PC. One copy runs per token; a new token disconnects the old copy. A heartbeat detects dead links.

### 5.3 Browser terminal

```mermaid
sequenceDiagram
  participant B as Browser (xterm.js)
  participant P as Panel /api/terminal/ws
  participant S as Server (sshd)
  B->>P: WebSocket upgrade ?server=id (cookie, Origin)
  P->>P: Origin = own host · session · org · plan · edit permission · server in org · ≤5 per user
  P->>S: SSH shell (PTY xterm-256color)
  P-->>B: {"t":"ready"}
  loop session
    B->>P: {"t":"in","d":"…"} / {"t":"resize",…}
    P->>S: keystrokes / window change
    S-->>P: output
    P-->>B: binary frames
  end
  Note over P: idle 30 min → close · page left → close<br/>open/close written to activity log
```

The connector hub owns the HTTP `upgrade` listener and hands `/api/terminal/ws` to the terminal module.

## 6. Key flows

### 6.1 App deployment

```mermaid
sequenceDiagram
  actor U as User
  participant P as Panel
  participant G as Git provider
  participant S as Server
  U->>P: POST /api/apps/inspect (repo, branch)
  P->>G: Read package.json, lockfile, angular.json, Dockerfile
  P-->>U: Detected type, Node version, commands, port
  U->>P: POST /api/apps/ports (server, ports) while typing
  P->>S: ss -ltnH (who is listening)
  P-->>U: Ports taken, by which app or process
  U->>P: POST /api/apps (settings)
  P->>P: Same port check, 409 if taken
  P-->>U: Reply in under 1 s, card shows "in progress"
  P->>S: One script over SSH: clone → write Dockerfile → docker build → [push] → replace containers
  Note over S: Env vars reach the build as a BuildKit secret (temp file, mode 600, deleted after the build)
  Note over S: Old containers keep running until the image builds
  S-->>P: Exit status + log (tokens scrubbed)
  P->>P: apps.status = running / error, plus a deployments row
  U->>P: Polls status every few seconds while building
```

**Detection progress (browser only).** `/api/apps/folders` and `/api/apps/inspect` are single requests with no progress events, so the Custom service dialog cannot show a percentage. Instead `public/app.js` draws a spinner, an indeterminate `.meter` bar and an elapsed timer (updated every 200 ms) from the moment the request is sent until it settles, then reports the measured time in the result (`Detected in 2.4 s`, or appended to the error). The timer is per request and stops when that request settles; a newer folder scan (another branch picked) stops the older one's timer and replaces its indicator. No server change is involved.

Reading a repository before it is cloned (files, folder listing, the project-folder scan, recent commits) goes through the provider's API with the branch as the ref. Bitbucket's `/src/{ref}/…` and `/commits/{ref}` answer *Commit not found* for a branch name containing `/` (`feature/x`), however it is encoded, so for Bitbucket such a branch is first resolved to its head commit through `/refs/branches/{name}` (then `/refs/tags/{name}`), and the commit hash is used in those URLs. A branch that does not exist reads as empty, as before.

**Auto deploy** reaches the same deploy path from two triggers:

- a **webhook** at `/api/hooks/apps/:token` (GitHub push, GitLab push or merge-request hook, Bitbucket), or
- a **poller** that checks each app's branch head on a timer.

Both check the app's trigger (`push` = every commit, or `merge` = merged pull/merge requests only) and skip a SHA that has already been deployed.

### 6.1a App domain — direct nginx (no Cloudflare)

Reached from the create-app form, the app page, or a server's Nginx tab ("A custom app on AJ Pilot"). All three create an `app_domains` row with `mode: "nginx"` through the app routes; `setupDomain` then runs:

```mermaid
flowchart TD
  A[app_domains row, mode nginx] --> B{nginx installed?}
  B -- no --> B1[install nginx] --> C
  B -- yes --> C[write site: domain → http://127.0.0.1:port, nginx -t, reload]
  C --> D{ssl?}
  D -- no --> P[probe http://domain] --> OK[status active]
  D -- yes --> E[public IP of server]
  E --> F[wait ≤ 2 min for A record via 1.1.1.1 / 8.8.8.8]
  F -- resolves --> G[install certbot, certbot --nginx with redirect] --> P2[probe https://domain] --> OK
  F -- not yet --> X[status error: point an A record at IP, then Retry]
```

Removal deletes the nginx site and the certificate; there is no DNS record to remove, because the customer owns it.

### 6.2 Domain for an app

- **DNS mode:** Cloudflare A record → server's public IP → nginx site proxying to the app's port → Let's Encrypt certificate.
- **Tunnel mode:** Cloudflare Zero Trust tunnel (cloudflared) for servers with no inbound ports.

Each domain is an `app_domains` row with its own status and log, and can be retried or removed.

### 6.3 Plan payment

```mermaid
sequenceDiagram
  participant B as Browser
  participant P as Panel
  participant R as Razorpay
  B->>P: POST /api/billing/checkout {plan, cycle}
  P->>R: Create order (amount in minor units)
  P->>P: payment_orders row (status created)
  P-->>B: order id + key id
  B->>R: Checkout (card / UPI / netbanking / wallet)
  R-->>B: order_id, payment_id, signature
  B->>P: POST /checkout/verify
  P->>P: HMAC(order|payment) == signature?
  P->>R: GET payment → captured (capture if authorized), amount & currency match
  P->>P: fulfilOrder — UPDATE … WHERE status <> 'paid' (exactly once)<br/>→ subscription active → payments row → activity log
  P-->>B: plan active → success dialog
  R-->>P: Webhook payment.captured / order.paid (same fulfilOrder)
  Note over P: Lost answer? /checkout/recheck or the next GET /billing<br/>reconciles the last 5 unpaid orders (7 days, at most once a minute)
```

### 6.4 Health monitoring

- **Tier 1, every `HEALTH_CHECK_INTERVAL_SECONDS` (5 s):** a TCP connect to each server's SSH port, `HEALTH_CHECK_CONCURRENCY` at a time. Results are kept in memory. The database and activity log are written **only when the state changes**.
- **Tier 2, every `HEALTH_CHECK_SIGNIN_MINUTES` (10 min):** a real SSH sign-in that runs one command, to prove the stored credentials still work.
- The UI polls the lightweight `GET /api/servers/status` every 5 s and patches cards in place.

#### Staying clear of fail2ban

Servers usually run fail2ban (the setup file turns it on: 5 failures in 10 min → banned 1 h), and the panel signs in on its own many times an hour (tier 2, metrics, live views). `src/lib/ssh.js` keeps those automatic sign-ins from looking like password guessing:

| Rule | Why |
|------|-----|
| **One sign-in method per attempt.** A custom `authHandler` sends `none` (to learn the offered methods), then exactly one of `publickey` (key servers) or `password`, falling back to `keyboard-interactive` only when the server does not offer `password`. A key server never gets an empty keyboard-interactive answer. | ssh2's default with `tryKeyboard` tried password **and** keyboard-interactive, so one wrong password logged two failures. |
| **Sign-in cooldown.** After "authentication failed", the same host + port + user + credentials are not tried again for `SSH_AUTH_COOLDOWN_MINUTES` (10). Calls fail at once with a message saying when the next try is allowed. Changed credentials (a different hash) are tried immediately; **Test connection** always tries and a success clears the cooldown. | Without it every poller kept retrying bad credentials and the panel's own address was banned within a minute. |
| **At most `SSH_MAX_HANDSHAKES_PER_HOST` (3) handshakes in flight per host:port.** Further connections wait for a slot; the slot is released as soon as the session is ready or fails. | sshd's default `MaxStartups 10:30:100` drops unauthenticated connections beyond 10 and logs "past MaxStartups", which fail2ban counts. |

```mermaid
flowchart TD
  C[withConnection] --> K{"same credentials failed<br/>within the cooldown?"}
  K -- yes, not a test --> E["fail at once: paused until HH:MM"]
  K -- no --> S["wait for a handshake slot<br/>max 3 per host:port"]
  S --> A["none, then one method"]
  A -- ready --> R[release slot, clear cooldown, run fn]
  A -- auth failed --> F[release slot, start cooldown]
```

The tier-1 TCP probe never signs in, so fail2ban's default `normal` mode ignores it; a jail switched to `mode = aggressive` or `ddos` counts those half-open connections and will ban the panel — see `08-limitations-and-roadmap.md`.

**Clean memory (Overview tab).** `POST /api/servers/:id/memory/clean` (`edit`) runs one `rootExec` script. It reads `MemAvailable`, `Buffers`, `Cached`, `SwapTotal` and `SwapFree` from `/proc/meminfo` before and after. Target `cache`: `sync; echo 3 > /proc/sys/vm/drop_caches`. Target `swap`: refuses (exit code → message) when `SwapTotal` is 0, nothing is in swap, or `MemAvailable` < swap used + 256 MB; otherwise `swapoff -a && swapon -a` (timeout 5 min, since paging back in can be slow). The route returns both readings and `freedBytes`, logs `memory_cleaned`, and the browser then calls `POST /facts` and re-renders so the RAM and Swap cards show the new figures.

```mermaid
sequenceDiagram
  participant B as Browser
  participant P as Panel
  participant S as Server (root)
  B->>P: POST /memory/clean { target } (edit)
  P->>S: rootExec: read /proc/meminfo, drop_caches or swapoff/swapon, read again
  S-->>P: before / after figures (or refusal code)
  P-->>B: { before, after, freedBytes } and activity log entry
  B->>P: POST /facts, then re-render Overview
```

### 6.5 Live statistics

`GET /api/servers/:id/stats/stream` is a Server-Sent Events stream backed by one SSH session that samples `/proc` twice, one second apart, and computes rates on the machine itself. It is capped at `STATS_MAX_STREAMS` concurrent streams and `STATS_STREAM_MINUTES` per stream; the browser reconnects after that.

**Speed test (Network tab).** `POST /api/servers/:id/network/speedtest` (`edit`) runs `liveStats.runSpeedTest(conn)`: one unprivileged shell script over SSH (timeout 60 s) that needs `curl` and talks to `speed.cloudflare.com` from the server. Connection details: `curl …/meta` (Cloudflare's JSON about the caller: `clientIp`, `asOrganization`, `colo`, `city`, `country`), printed in a `@@@meta` section and read field by field (any missing field is `null`). Idle latency: 3 × `curl …/__down?bytes=0`, `time_connect − time_namelookup`, median. Loaded latency: while each phase runs, a background loop probes the same way every 2 s into `$T/<phase>.lat`; the medians are `latencyDownloadMs` / `latencyUploadMs`. Download and upload: 4 parallel workers per phase. Each worker loops until its 10 s deadline (`date +%s`): `curl -sf --max-time <seconds left> …/__down?bytes=25000000 -o /dev/null` (download) or `head -c 25000000 /dev/zero | curl -sf -T - -X POST --max-time <seconds left> …/__up` (upload, streamed), appending `size time` per piece to its own file; it stops early on any curl failure other than the time-out (exit 28), so a refused or broken request does not spin. Cloudflare answers `403` to `__down` requests of 100 MB or more, which is why pieces are 25 MB. At the end each worker file is summed by `awk` into one `bytes seconds` line. Each curl writes its result line to a file in a `mktemp -d` directory (removed on exit); while a phase's curls run, the script prints `@@tick <down|up> <uptime> <rx bytes> <tx bytes>` every 0.5 s from `/proc/net/dev` — the default-route interface, or every interface but `lo` when there is no default route. `runSpeedTest(conn, onProgress)` reads the output as it arrives (`exec` `onOutput`), turns consecutive ticks into Mbps (rx for download, tx for upload, ÷ uptime difference) and calls `onProgress({ phase, mbps })`; it also reports `{ phase: 'latency', latencyMs }` when the ping lines are in. With `?stream=1` the route answers `application/x-ndjson`, one JSON object per line: `{ type: 'phase', phase }`, `{ type: 'progress', phase, mbps }`, then `{ type: 'result', test }` or `{ type: 'error', error }`; the browser reads it with `fetch` + `getReader()` and moves the gauge. Without `stream` it answers one JSON body as before. Tick lines are dropped before `parseSpeedTest()`, which turns each phase into Mbps (two decimals) = Σ bytes × 8 ÷ longest connection time ÷ 10⁶; a phase where no bytes moved reports `null` with the reason in `problems`. `curl` still prints its `-w` line when `--max-time` cuts the last piece off, so its partial bytes count. The browser starts the test by itself the first time the Network tab opens for a server (editors only), once per page session. A per-server in-memory set (`speedTests`) refuses a second concurrent run with `409`. The run is logged as `network_speed_test`.

```mermaid
sequenceDiagram
  participant B as Browser
  participant P as Panel
  participant S as Server
  participant C as speed.cloudflare.com
  B->>P: POST /network/speedtest (edit)
  P->>S: SSH: speed-test script (curl)
  S->>C: 3 × connect (latency)
  S->>C: 4 × parallel download, ≤ 10 s
  S->>C: 4 × parallel upload, ≤ 10 s
  S-->>P: bytes + seconds per connection
  P-->>B: { downloadMbps, uploadMbps, latencyMs }
```

**Network traffic (Network tab).** `GET /api/servers/:id/network/speed/stream` is a lighter SSE stream for the Network tab: one SSH session that, every `?every=` ms (default 2000), runs only `cat /proc/net/dev; cat /proc/uptime` unprivileged. `liveStats.readNetCounters()` parses the per-interface byte counters and `liveStats.netSpeed(prev, next)` divides the difference by the machine's own uptime difference, so SSH latency does not skew the rate. Interfaces matching the virtual-link filter shared with IP management (`ipConfig.VIRTUAL_IFACE`: loopback, Docker, bridges, veth, VPN…) are dropped before totalling, so traffic is not counted twice. A counter that goes backwards (interface reset) gives 0 for that tick. The first `sample` is sent after one interval (the first read is the baseline). It takes a slot from the same `STATS_MAX_STREAMS` / `STATS_MAX_STREAMS_PER_ORG` pool and ends after `STATS_STREAM_MINUTES`; the browser closes it when the tab is left.

```mermaid
sequenceDiagram
  participant B as Browser (Network tab)
  participant P as Panel
  participant S as Server
  B->>P: GET /network/speed/stream (EventSource)
  P->>S: SSH connect (one session)
  loop every 2 s
    P->>S: cat /proc/net/dev; cat /proc/uptime
    S-->>P: byte counters + uptime
    P-->>B: event: sample { rxBytesPerSec, txBytesPerSec, interfaces[] }
  end
  B--xP: tab left → request closed → SSH session closed
```

**Memory breakdown.** `GET /api/servers/:id/memory` runs `liveStats.collectMemoryUsage(conn, server)` in one SSH pass: `/proc/meminfo`, `ps -eo pid,rss,user,cgroup,comm` for every process, and `docker ps --no-trunc` for container ids. Each process is put in a group by its cgroup path: `docker-<id>.scope` or `/docker/<id>` is a container, `/system.slice/<name>.service` a systemd service, anything under `/user.slice/` the login sessions of its user, the rest "other". The route then names containers after the panel's own records (`apps.containers` / `apps.container_id` → app, `installations.name` / `container_id` → installed service) and returns the groups sorted by resident memory (RSS).

```mermaid
flowchart LR
  T[Memory tile or warning] --> R[GET /api/servers/:id/memory]
  R --> S[SSH: meminfo + ps cgroup + docker ps]
  S --> G[group by cgroup path]
  R --> DB[(apps, installations)]
  G --> N[name containers after apps / installs]
  DB --> N
  N --> L[list, biggest first]
```

**Per app.** `liveStats.collectContainerStats(conn, server, names)` asks only for an app's containers: `docker inspect` (state, start time, restarts, health, OOM-killed) and `docker stats --no-stream` for the running ones, by name. `appUsage()` adds them up and expresses CPU and memory as a share of the host (Docker reports CPU per core, so 200% is two cores).

| Consumer | Endpoint | Cadence |
|----------|----------|---------|
| App cards | `GET /api/apps/stats` — one SSH session per server, every app on it in one pass; a failing server only marks its own apps | Browser polls every 20 s while the list is visible |
| App *Live stats* tab | `GET /api/apps/:id/stats/stream` (SSE), same lifecycle as the server stream, capped by `APP_STATS_STREAMS_PER_ORG` | Every 5 s |
| Server page tab counts | `GET /api/servers/:id/counts` — `serverSummary.collectTabCounts`, one SSH pass with counts only (containers, nginx sites + `nginx -t`, cron lines, systemd running/failed, runner units, people accounts) plus the app count from the database; the result (or the in-flight probe) is shared per server for 5 s | Browser polls every 8 s while the server page is visible; skipped in a hidden tab |

Network and block I/O come back as totals since the container started; the browser turns two samples into a rate.

**Per container (the container page).** `GET /api/servers/:id/containers/:name/stream` is one SSE stream over one SSH connection carrying two things: a `sample` every `?every=` ms (default 3000) from `collectContainerStats(conn, server, [name])`, and `log` events from a second channel on the same connection running `timeout <seconds left> docker logs -f --tail <n> --timestamps`. `docker logs -f` returns when the container stops, so `followContainer()` follows again every 4 s with `--since <last timestamp sent>` and drops lines at or before it (timestamps padded to nanoseconds to compare), so a stop, start or restart is picked up with no line repeated. The browser applies the same rule on an EventSource reconnect. It takes a slot from the same `STATS_MAX_STREAMS` / `STATS_MAX_STREAMS_PER_ORG` pool as the server stream and ends after `STATS_STREAM_MINUTES`; when the browser leaves the page the request closes, the log channel is closed, and the `timeout` wrapper guarantees `docker logs -f` cannot outlive the stream on the server.

```mermaid
sequenceDiagram
  participant B as Browser (container page)
  participant P as Panel
  participant S as Server (SSH)
  B->>P: GET /servers/:id/containers/:name/stream
  P->>S: one SSH connection
  par stats
    loop every 3 s
      P->>S: docker inspect + docker stats --no-stream <name>
      P-->>B: event: sample
    end
  and logs
    P->>S: timeout 15m docker logs -f --tail 200 <name>
    S-->>P: lines as written
    P-->>B: event: log { lines[] }
  end
  B--xP: page left → request closed → log channel closed
```

**Container downloads.** `docker.js` builds them on the server and the panel streams the result back over SFTP (`files.sendTempFile`), deleting the temporary file afterwards:

| Download | How |
|----------|-----|
| Compose file | `docker inspect` of the container and its image → `composeFromInspect()` in the panel → `docker-compose.yml` text, sent directly. Settings equal to the image's defaults (environment, command, entrypoint, labels, healthcheck) are left out, `com.docker.compose.*` labels are dropped, and every `$` is doubled so compose does not interpolate it |
| Backup | A `mktemp -d` folder on the server gets `docker-compose.yml`, `inspect.json`, `README.txt` and `volumes/<name>.tar.gz` (`tar -czf -C <mountpoint> .`) per volume mounted (named or anonymous), optionally between `docker pause` / `docker unpause` (a `trap` unpauses on any exit); the folder is packed into one `.tar.gz` |
| Volume | `docker volume inspect` → `tar -czf -C <mountpoint> .` into a temp file |

### 6.6 Statistics history

`lib/metrics.js` runs a recorder every `METRICS_EVERY_MINUTES` (5): for each **online** server, `METRICS_CONCURRENCY` at a time, one `collectLiveStats` pass yields a server row and one row per app on it into `metric_samples`, each with a level (`ok` / `warning` / `critical`, from `THRESHOLDS` and `appLevel`). Rows older than `METRICS_KEEP_DAYS` (35) are pruned hourly. `metricSeries()` buckets them per hour (daily), 6 hours (weekly) or day (monthly) in the viewer's time zone for the Overview *Statistics* charts; `latestLevels()` gives the cards their current level. `METRICS_ENABLED=false` turns the recorder off.

### 6.6a Catalog installs as background jobs

`POST /api/installs` does every check that can fail fast (catalog entry, server, name, port, version, network, settings, duplicate name, environment choice, and an install of the same service already running on that server) and answers `400`/`409` while the popup is still open. It then registers a job in `lib/installJobs.js`, answers **`202 { ok, job }`** and runs the install without the request.

- **Jobs live in memory**, keyed by a random id and scoped to the organisation. Each holds kind, label, icon, server, installation id (containers), status `running` / `done` / `failed`, start and end times, a log capped at 200 KB (oldest text dropped first), the error, and the result (version; or name, port and the Databases connection). Finished jobs are dropped after 30 minutes or when dismissed.
- **Output is streamed.** The install scripts (`installEngine`, `installCompose`, `installNginx`, `runContainer`) take an `onOutput` callback that `rootExec` → `exec` already supports, so each line the server prints is appended to the job log as it arrives; `@@@` section markers are left out. The log analyser, which runs several short commands, logs one line per step.
- **Container installs** still write their `installations` row first (`status = 'installing'`) and finish it as before: `running` + `install_log`, or `error` + `last_error`. At boot, rows left in `installing` by a restart are set to `error` with *"The panel restarted while this was installing"*.
- **The browser polls.** The server page and the Installations page ask `GET /api/installs/jobs?server_id=` every 2 s while a job is running (every 15 s otherwise, to pick up installs started elsewhere), and the Logs popup asks `GET /api/installs/jobs/:id?since=<length>` so only new text crosses the wire.

```mermaid
sequenceDiagram
  participant B as Browser
  participant P as Panel
  participant S as Server
  B->>P: POST /api/installs
  P->>P: validate, refuse duplicates
  P-->>B: 202 { job }
  Note over B: popup closes, strip shows the job
  P->>S: SSH: install script (onOutput)
  S-->>P: output lines → job log
  loop every 2 s while running
    B->>P: GET /api/installs/jobs?server_id=
    P-->>B: status, last line, elapsed
  end
  P->>P: done/failed, installation row + activity log
  B->>P: GET /api/installs/jobs/:id?since=n (Logs popup)
```

### 6.7 Static IP change (Network tab)

`lib/ipConfig.js` reads and changes a server's IPv4 settings. **Reading** (`ipState`) runs one root script: `ip -j -4 addr` and `ip -j -4 route show default` for interfaces, addresses and the default gateway; DNS from `resolvectl dns` (falling back to `/etc/resolv.conf`, skipping `127.0.0.53`); and whether the machine can be changed here — root, `netplan` on the path and `python3` with the `yaml` module (a netplan dependency). An address without the kernel's `dynamic` flag is **static**, otherwise **DHCP**. The same pass reads Wi-Fi: for each adapter with `/sys/class/net/<if>/wireless`, `iw dev <if> link` (SSID, BSSID, frequency, signal, bitrates) and `iw dev <if> info` (channel, width); the in-use row of `nmcli -t dev wifi list --rescan no` (SSID, channel, signal, security — merged over `iw`); `/proc/net/wireless` for signal when neither tool is there; and, in the root check, `wpa_cli -i <if> status` for `key_mgmt` (security). Values are merged per adapter by `parseWifi`; nothing is written. For wired cards the pass reads, for each `/sys/class/net/<if>` of `type` 1 (Ethernet) that is not wireless (virtual names are dropped in JS with the same filter as IP management), `carrier`, `speed`, `duplex`, `mtu`, `address`, `operstate`, the driver name (`device/driver` link) and `statistics/{rx,tx}_{bytes,errors}` and `rx_dropped`; `parseEthernet` turns them into `ethernet[]`. The UI shows Wi-Fi when any adapter is connected, Ethernet otherwise. The Wi-Fi password is deliberately **not** in this pass: `wifiPassword(conn, row, iface)` runs a separate root script only when an editor clicks the eye — NetworkManager first (`nmcli -s -g 802-11-wireless-security.psk` on the device's active connection, `key-mgmt` empty means open), else the current SSID (nmcli / `iw` / `wpa_cli`) is looked up by a Python step in netplan (`wifis` entry by key or `set-name`, `access-points.<ssid>.password` or `auth.password`) and then in wpa_supplicant `network={}` blocks (`psk="…"`, a 64-hex `psk` = hashed, `key_mgmt=NONE` = open). The password travels base64-encoded out of the script and is returned once, never stored. Without root the same facts are read unprivileged and `manageable` is false with a reason.

**Changing** (`applyStaticIp`) runs as root:

1. Refuse if a change is already pending (`/run/aj-pilot-ip/pending`). Copy `/etc/netplan` to `/run/aj-pilot-ip/backup`.
2. A Python step loads every `/etc/netplan/*.yaml`, removes `dhcp4`, `addresses`, `gateway4`, `nameservers` and any default route (`to: default` / `0.0.0.0/0`) from the interface's entry wherever it is defined (matched by key or `set-name`; other routes are kept), and adds or replaces the interface in `/etc/netplan/90-aj-pilot-static.yaml` (mode 600) with `dhcp4: false`, the address, a default route via the gateway (`on-link` for a `/32`) and the DNS servers. Other interfaces already in that file are kept.
3. If cloud-init is installed, write `/etc/cloud/cloud.cfg.d/99-aj-pilot-disable-network.cfg` (`network: {config: disabled}`) so the next boot does not regenerate its netplan file.
4. `netplan generate`; on failure restore the backup and return the error — nothing has been switched.
5. Start, detached with `setsid`, `sleep 3; netplan apply` and a watchdog that after 120 s restores the backup (and removes the cloud-init file it added) and runs `netplan apply` if `pending` still exists.

The route keeps the pending change in panel memory (`pendingIp`: interface, address, where to reconnect, expiry), so `/confirm` never takes an address from the browser and can only dial the stored host or the address the panel itself just set. A panel restart forgets it, which is safe: the watchdog undoes the change. `confirmStaticIp` connects (to the new address when the stored `host` was the old one, otherwise as usual), checks the address is on the interface and the apply has run, and deletes `pending`, which disarms the watchdog. Only then is `servers.host` updated.

```mermaid
sequenceDiagram
  participant B as Browser
  participant P as Panel
  participant S as Server
  B->>P: POST /servers/:id/network/ip
  P->>S: backup, write netplan, netplan generate
  P->>S: start apply (3 s) + watchdog (120 s)
  P-->>B: 202 applying, rollbackSeconds
  loop every 5 s, up to ~100 s
    B->>P: POST /servers/:id/network/ip/confirm
    P->>S: SSH (new address if host matched)
    alt reachable and address present
      P->>S: rm pending
      P->>P: update servers.host if it changed
      P-->>B: confirmed
    else not yet
      P-->>B: 409 retry
    end
  end
  Note over S: no confirm in 120 s: restore backup, netplan apply
```

## 7. Multi-tenancy

| Mechanism | Where |
|-----------|-------|
| `org_id` on every owned table; unique names per organisation | `src/db/index.js` (`addOrgScoping` migration) |
| Requester's organisation in AsyncLocalStorage | `authGuard.attachUser` → `context.js` |
| Every route filters by `req.orgId` | all routers (for example `getRow(id, orgId)`) |
| Super admin has no organisation unless one is opened (`active_org_id`) | `orgOf(user)` |
| Plan gate per organisation | `requirePlan`, `enforceLimits`, `blockIfExpired` |
| Connectors are only used for their own organisation's servers | `liveConnectorIds(orgId)` |

## 8. Front-end architecture

- One HTML document holds the landing page, the auth dialogs and every panel view. Views are `<section class="view">` elements that are shown and hidden.
- `app.js` is organised by feature, with section banners. Helpers include `api()` (fetch wrapper with error/plan handling), `show(view)`, `toast`, `askConfirm` / `openAsk` (themed dialogs), `table`, `tile` and `skeleton(kind)` (loading placeholders).
- **Routing:** the hash (`#/servers/12/docker`) mirrors the current page, so refresh, back and bookmarks work.
- **Theming:** CSS custom properties with light and dark sets; the user's choice is kept in `localStorage`.
- **Plan gate:** `body.needs-plan` locks navigation to Billing when there is no active plan.

## 9. Background and in-process state

| State | Lives in | Effect if the process restarts |
|-------|----------|-------------------------------|
| Health results | memory map + DB on change | Rebuilt within one sweep |
| Connector sessions | memory map | Connectors reconnect automatically |
| SSH route cache (direct vs connector) | memory map, 10 min TTL | Re-probed on next connection |
| Terminal sessions, live-stat streams | memory | Browser shows disconnected; user reconnects |
| Razorpay reconcile throttle | memory map | Reconciliation may run once more; harmless |
| Running deploys | `apps.deploy_started_at` | Released after 40 min |
| Static IP change waiting for confirmation (`pendingIp`) | memory map, expires after 150 s | Cannot be confirmed; the server's own watchdog restores the old network settings after 120 s |

Because this state lives in one process, the panel is designed to run as **one instance** (see [Limitations](08-limitations-and-roadmap.md)).

## 10. Error handling conventions

- JSON errors look like `{ error: "Human-readable sentence" }` with a meaningful status code: 400 validation, 401 not signed in (`needsAuth`), 402 plan required or ended (`needsPlan`, `trialExpired`), 403 permission, 404 not found or not yours, 502 upstream failure (Razorpay, git, Cloudflare).
- SSH errors are mapped to plain-language messages (`normalizeSshError`); a changed host key returns a specific instruction.
- Audit-log writes never fail the request they describe.
