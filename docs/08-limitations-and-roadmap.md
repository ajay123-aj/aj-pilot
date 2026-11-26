# Known Limitations, Technical Debt & Roadmap

Everything in sections 1–3 was observed in the code. Section 4 is a recommendation for discussion, not a commitment.

## 1. Architectural limitations

| # | Limitation | Consequence | Direction |
|---|------------|-------------|-----------|
| L1 | **Single process.** Connector sessions, the SSH route cache, health results, terminals, live-stat streams, rate limiters and the payment reconcile throttle all live in memory | Cannot run two instances behind a load balancer: connectors would attach to one instance only, rate limits would be split, and the health monitor and auto-deploy poller would run twice | Move shared state to Redis; elect one leader for background jobs; sticky routing for WebSockets |
| L2 | **Background jobs in the web process** (health monitor, auto-deploy poller) | A slow job competes with API requests; a restart pauses monitoring | Separate worker process or job queue |
| L3 | **Deploys run as SSH sessions held by the panel** | A panel restart loses the live log stream; a stuck deploy is released only after 40 minutes | Run deploys detached on the server with a status file; resume on restart |
| L4 | **Schema migrations are imperative code at boot** | No down-migrations, no migration history table | Versioned migrations (for example a `schema_migrations` table) |
| L5 | **The front end is one large file** (`public/app.js`, ~18k lines) with no build step | Harder to navigate, test and share between pages | Split into ES modules per feature (still no bundler needed) |
| L6 | **Ubuntu-centric server scripts** | Other distributions are unsupported | Abstract package-manager calls if demand appears |
| L7 | **Node.js-only build pipeline** | Python, Go, PHP and others need their own `Dockerfile` | Add buildpacks or templates per language |
| L9 | **Setup file does not register the server** | The default file can be fetched on the machine from the public `/setup/aj-pilot-setup.sh`; a file with custom options is still downloaded in the browser and carried over (USB stick or `scp`). Power-on after a power cut is a BIOS setting no script can change. The machine still has to be added in the panel by hand afterwards (the guide's paste box fills the form) | A one-time token in the file so it can register the server itself; a short-lived public link for a custom-options file |
| L10 | **The panel is not on fail2ban's ignore list** | The 5-second reachability probe opens and closes the SSH port without signing in. fail2ban's default `normal` mode ignores that, but a jail set to `mode = aggressive` or `ddos` counts each probe and bans the panel within seconds. A wrong password is also still tried once per cooldown (10 min) | Add a "panel address" option to the setup file and fail2ban step that writes `ignoreip`; probe reachability with a banner read instead of a bare TCP connect |
| L11 | **Install jobs are held in memory** | A panel restart loses the progress and log of a running install; the server keeps installing on its own, but a container's row is set to *error* at boot and its output is gone. Finished jobs are forgotten after 30 minutes (a container's final log stays in `installations.install_log`) | Run the install detached on the server with a log file, and store jobs in the database |
| L8 | **Build-time env needs BuildKit** | The generated Dockerfile uses `RUN --mount=type=secret` when an app has variables; Docker older than 23 without BuildKit cannot build it. A repository's own Dockerfile gets the vars only if it mounts the `appenv` secret itself | Detect the Docker version in the prepare step and explain, or fall back to building without the variables |

## 2. Product gaps

| Gap | Notes |
|-----|-------|
| No automatic recurring billing | Each cycle is bought on its own; renewals depend on the customer coming back. Razorpay Subscriptions would automate it |
| No invoices / GST | Payment history exists, but no downloadable invoice |
| No SMS provider | OTPs are fixed or written to the log until one is integrated |
| No email notifications for operations | No email for a server going offline, a failed deploy or a trial about to end |
| Activity log has no filters, retention or export | Only the last 50 entries are shown |
| No backups of managed databases | Installing MySQL/Postgres/Mongo/Redis/Elasticsearch/RabbitMQ does not schedule backups (no Elasticsearch snapshot repository is set up either, and RabbitMQ definitions are not exported) |
| Browser sign-in matches a git account by name | Re-connecting a git account through the browser updates the existing account only when the alias given matches its current name; after a **Rename**, signing in again with an empty alias adds a second account named `login@provider`. **Re-authenticate** on the card (token re-check) is unaffected. Matching on provider + login would fix it |
| RabbitMQ is install-only | It is installed and run as a container with its management UI, but the panel has no RabbitMQ screen of its own (queues, users, vhosts are managed in RabbitMQ's management UI) and it is not added under Databases. A single node only — no clustering, no TLS listener |
| Container backups are download-only | The container page's *Backup* archive has no restore button, no schedule and no remote storage; bind-mounted host folders are listed but not copied, and without *pause* a busy database's volume copy may be inconsistent. Restoring is by hand: untar each volume into a fresh volume, then `docker compose up -d` |
| No rollback to a previous release | Redeploy builds the current branch head; there is no "deploy this earlier SHA" |
| Terminal permission | Editors can open a shell, which is broader than "never delete". Needs a product decision |
| `projects` table is unused | Left from an early design; can be dropped |
| Bitbucket repository list is capped | Repositories are read per workspace (up to 2 pages of 100 per workspace, workspaces read in parallel), then sorted by last update. A workspace the token cannot read is skipped; the list fails only if every workspace fails. Very large workspaces show their 200 most recently updated repositories |
| Memory breakdown is a snapshot of RSS | The *what is using memory* list sums each process's resident memory, so shared pages (shared libraries, a forked worker's copy-on-write memory) count once per process and the total can exceed *used*. Page cache and kernel memory are not attributed to anyone. There is no history: it shows only the moment it was read. Reading each cgroup's `memory.current` would be exact on cgroup v2 hosts |
| IP management is IPv4 + netplan only | The Network tab can set or change a static IPv4 address on one interface at a time. There is no switch back to DHCP from the panel, no IPv6, no Wi-Fi credentials, bonds, VLANs or extra addresses; servers managed by NetworkManager profiles, ifupdown or a cloud provider's own agent are shown read-only. Rewritten netplan files lose their comments (a copy is kept in `/run/aj-pilot-ip/backup` until the next reboot). If the server reboots inside the 120 s window, the watchdog is lost and the new config stays |
| Speed test is basic | It starts by itself the first time an editor opens a server's Network tab in a page session, so each page load costs one test's data (≈ 125 MB each way on 100 Mbps); there is no setting to turn the automatic run off. One provider (Cloudflare), fixed 4 connections and 10 s per direction, no choice of test server; results are not stored by the panel (no history or scheduled tests); needs `curl` on the server; other traffic on the server during the test lowers the result; multi-gigabit lines may read low with 4 connections |
| Network traffic is live only | The Network tab's current download/upload traffic is measured from the interface counters while the tab is open; it keeps the last 2 minutes in the browser and nothing on the panel — no speed history, no speed test against the internet, no per-process or per-container breakdown. Traffic on VPN interfaces (WireGuard, Tailscale, tun) is left out of the totals together with the other virtual links |
| Wi-Fi is shown, not managed | The Network tab shows the connected Wi-Fi (SSID, signal, band, speed, security) but cannot scan, join, forget networks or change the Wi-Fi password. Details depend on `iw` or NetworkManager being installed; security needs NetworkManager or root (`wpa_cli`). No signal history. The password can be shown (editors, root on the server) but not changed; WPA-Enterprise (802.1X) credentials and passwords kept in a user keyring rather than the system connection are not found |
| No server history chart in the UI | The server *Statistics* chart (CPU, memory, disk over a day, week or month) was taken off the Live tab on request. Samples are still recorded (they drive the cards' health level) and `GET /api/servers/:id/metrics` still answers, so the chart can come back elsewhere, for example on the Overview, if wanted |

## 3. Engineering health

| Area | Current state | Recommendation |
|------|---------------|----------------|
| Automated tests | `npm test`: 130 end-to-end tests (public site, auth, platform, roles and tenancy, billing and Razorpay webhook, servers over real SSH incl. terminal, integrations, front-end static checks). See [tests/](../tests/) | Add a real git repo + Docker host to cover deploys, domains and installs; add unit tests for `nodeApp` detection |
| CI | No pipeline in the repository | Run `npm test` on every pull request (needs MySQL + Docker in CI) |
| Linting / formatting | No config committed | ESLint + Prettier matching the current style |
| Types | Plain JavaScript | JSDoc types or a gradual move to TypeScript in `src/lib` |
| Observability | Console logs only | Structured logs (JSON), request ids, metrics (deploy duration, SSH errors, payments) |
| Dependency hygiene | `npm audit` reports issues | Review and update; pin versions for production builds |
| Documentation | Root README (user guide) + this folder | Keep the API Reference generated and checked in CI |

## 4. Suggested roadmap

### Now: launch readiness (0–1 month)
1. `OTP_MODE=random` + an SMS provider (e.g. MSG91 or Twilio).
2. Decide the terminal permission (admin-only, or a new `shell` permission).
3. Razorpay webhook configured in production; a reconciliation alert on orders that stay unpaid with an error.
4. Smoke tests for sign-up → payment → plan active, and add server → deploy → domain.
5. Backup automation for the panel database and documented key escrow.

### Next: retention and revenue (1–3 months)
1. Recurring billing (Razorpay Subscriptions) and GST invoices (PDF) in payment history.
2. Notifications by email and webhook: deploy failed, server offline, plan ending in 5 days.
3. Rollback to a previous successful deployment.
4. Activity log filters, export and retention.
5. Scheduled backups for installed databases, to S3-compatible storage.

### Later: scale and breadth (3–6 months)
1. Shared state in Redis and a separate worker → multiple panel instances.
2. Build templates for Python, Go and PHP; Docker Compose stacks from a repository.
3. TOTP two-factor and OIDC single sign-on for teams.
4. Public API with per-organisation API keys, for CI integrations.
5. Second payment gateway (Stripe) for markets outside India.

## 5. Decision log (to maintain)

Record significant decisions here as they are made:

| Date | Decision | Reason | Alternatives considered |
|------|----------|--------|-------------------------|
| — | SSH only, no agent on managed servers | Nothing to install or keep updated; works with any VPS | Agent-based (more real-time, more maintenance) |
| — | No front-end build step | Simplicity; static files served directly | React/Vite SPA |
| — | Paid plan activates only after server-side verification | Browser responses can be forged | Trust the checkout callback |
| — | xterm.js served from `node_modules`, not a CDN | Keeps the CSP to self + Razorpay | CDN with CSP exception |
