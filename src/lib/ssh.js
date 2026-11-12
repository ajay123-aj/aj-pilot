import crypto from 'node:crypto';
import net from 'node:net';
import { Client } from 'ssh2';
import { config } from '../config.js';
import { decrypt } from './crypto.js';
import { openViaConnector, liveConnectorIds } from './connectorHub.js';
import { safeTarget } from './netGuard.js';
import { run } from '../db/index.js';

/** Build the ssh2 connect config from a stored server row. */
export function connectionFromRow(row) {
  const base = {
    host: row.host,
    port: row.port || 22,
    username: row.username,
    readyTimeout: config.ssh.connectTimeout,
    keepaliveInterval: 10000,
    tryKeyboard: true,
    // Whose connectors may carry this connection when the panel cannot reach it itself.
    orgId: row.org_id ?? null,
    // Which row remembers this server's host key, and the key it remembers.
    serverId: row.id ?? null,
    hostKey: row.host_key ?? null,
  };
  if (row.auth_type === 'key') {
    base.privateKey = decrypt(row.private_key_enc);
    const pass = decrypt(row.passphrase_enc);
    if (pass) base.passphrase = pass;
  } else {
    base.password = decrypt(row.password_enc);
  }
  return base;
}

/*
 * Reaching a server, automatically.
 *
 * The panel always tries a server directly first. When it cannot reach it — an
 * office machine behind a VPN, say — and one of the organisation's connectors
 * is running, the connection goes through that PC instead (and so through its
 * VPN). Which way worked is remembered for a while, so later connections do
 * not wait for the direct attempt again.
 */
const DIRECT_PROBE_MS = 3000;
const ROUTE_TTL_MS = 10 * 60000;
const routes = new Map(); // "org|host:port" → { via: 'direct' | connectorId, at }

/** Can this machine open a TCP connection to host:port? */
export function tcpReachable(host, port, timeoutMs = DIRECT_PROBE_MS) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * A socket to the server through whichever running connector reaches it first,
 * or null when the panel should dial it itself.
 */
export async function routeSocket({ orgId, host, port = 22, readyTimeout }, { connectorOnly = false } = {}) {
  const connectors = liveConnectorIds(orgId);
  if (!connectors.length) return null;

  const key = `${orgId}|${host}:${port}`;
  const known = routes.get(key);
  const timeoutMs = readyTimeout || config.ssh.connectTimeout;
  if (known && Date.now() - known.at < ROUTE_TTL_MS) {
    if (known.via === 'direct' && !connectorOnly) return null;
    if (connectors.includes(known.via)) {
      try { return await openViaConnector(known.via, host, port, { timeoutMs }); } catch { routes.delete(key); }
    }
  }

  if (!connectorOnly && await tcpReachable(host, port)) {
    routes.set(key, { via: 'direct', at: Date.now() });
    return null;
  }

  // Every running connector at once; the first PC that can reach it wins.
  const attempts = connectors.map((id) => openViaConnector(id, host, port, { timeoutMs }).then((sock) => ({ id, sock })));
  try {
    const winner = await Promise.any(attempts);
    routes.set(key, { via: winner.id, at: Date.now() });
    for (const a of attempts) a.then(({ sock }) => { if (sock !== winner.sock) sock.destroy(); }, () => {});
    return winner.sock;
  } catch (err) {
    routes.delete(key);
    const reasons = (err.errors || []).map((e) => e.message);
    const e = new Error(`${host}:${port} cannot be reached from the panel, nor through the running connector${connectors.length > 1 ? 's' : ''} — `
      + `is the VPN connected on that PC? ${reasons[0] ? `(${reasons[0]})` : ''}`.trim());
    e.passThrough = true;
    throw e;
  }
}

/*
 * Staying clear of fail2ban.
 *
 * Servers usually ban an address after a handful of failed sign-ins, and the
 * panel signs in on its own many times an hour (health checks, metrics, live
 * views). Three rules keep those sign-ins from ever looking like guessing:
 *
 *   - one sign-in method per attempt, so a wrong password is one failure, not two;
 *   - after a failed sign-in the same credentials are paused for a while instead
 *     of being retried by every poller (new credentials, or a user's "Test
 *     connection", still go through at once);
 *   - only a few handshakes at a time per server, below sshd's MaxStartups,
 *     which otherwise drops connections and logs lines fail2ban counts.
 */
const authFailures = new Map(); // credential key → { at, until }
const handshakes = new Map(); // "host:port" → { active, queue }

/** Identifies a host + user + the exact secret, without keeping the secret itself. */
function credentialKey(cfg) {
  const secret = crypto.createHash('sha256')
    .update(`${cfg.privateKey || ''}\0${cfg.passphrase || ''}\0${cfg.password || ''}`)
    .digest('hex').slice(0, 24);
  return `${cfg.host}|${cfg.port || 22}|${cfg.username}|${secret}`;
}

function pausedSignIn(key) {
  const hit = authFailures.get(key);
  if (!hit) return null;
  if (Date.now() >= hit.until) { authFailures.delete(key); return null; }
  return hit;
}

const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);

/** Wait for a free handshake slot on this host; resolves to a release function (safe to call twice). */
function acquireHandshake(id) {
  let slot = handshakes.get(id);
  if (!slot) { slot = { active: 0, queue: [] }; handshakes.set(id, slot); }
  const makeRelease = () => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = slot.queue.shift();
      if (next) return next(makeRelease()); // the slot passes straight to the next in line
      slot.active -= 1;
      if (slot.active <= 0 && !slot.queue.length) handshakes.delete(id);
    };
  };
  if (slot.active < config.ssh.maxHandshakesPerHost) {
    slot.active += 1;
    return Promise.resolve(makeRelease());
  }
  return new Promise((resolve) => slot.queue.push(resolve));
}

/**
 * ssh2's own order with `tryKeyboard` sends a password as "password" and then
 * again as "keyboard-interactive" — two failures logged for one wrong password —
 * and offers a key server an empty keyboard-interactive answer. This sends
 * "none" (to learn what the server offers), then exactly one real method.
 */
function singleMethodAuth(cfg) {
  let step = 0;
  return (methodsLeft) => {
    step += 1;
    if (step === 1) return 'none';
    if (step > 2) return false;
    const offered = methodsLeft || [];
    if (cfg.privateKey) return offered.includes('publickey') ? 'publickey' : false;
    if (cfg.password === undefined) return false;
    if (offered.includes('password')) return 'password';
    if (cfg.tryKeyboard && offered.includes('keyboard-interactive')) return 'keyboard-interactive';
    return false;
  };
}

/**
 * Open a connection, hand it to `fn`, and always close it afterwards.
 *
 * `guardTarget: true` is for hosts typed into a request: the panel only dials
 * them itself when they resolve to a public address (and then dials that
 * address, so DNS cannot change in between). A private one is still reachable,
 * but only through one of the organisation's running connectors.
 *
 * `explicitTry: true` is a person pressing "Test connection": it is tried even
 * while the same credentials are paused after a failure.
 */
export async function withConnection(connectCfg, fn) {
  const { orgId, guardTarget, serverId, hostKey, explicitTry, ...cfg } = connectCfg;

  const credKey = credentialKey(cfg);
  const paused = pausedSignIn(credKey);
  if (paused && !explicitTry) {
    const e = new Error(`Sign-in to ${cfg.host} failed at ${clock(paused.at)}, so the panel will not try these credentials again `
      + `until ${clock(paused.until)} — that keeps the server's fail2ban from banning the panel. `
      + 'Update the password or key, or press Test connection to try now.');
    e.authPaused = true;
    throw e;
  }

  let connectorOnly = false;
  if (guardTarget) {
    try {
      // A server on your own LAN is fine; the panel's loopback and cloud metadata are not.
      cfg.host = await safeTarget(cfg.host, { allowLan: true });
    } catch (err) {
      if (!liveConnectorIds(orgId).length) throw err;
      connectorOnly = true;
    }
  }

  // Taken before the socket opens: an open socket waiting its turn already counts against MaxStartups.
  const release = await acquireHandshake(`${cfg.host}:${cfg.port || 22}`);
  let sock;
  try {
    sock = await routeSocket({ ...connectCfg, host: cfg.host }, { connectorOnly });
    if (connectorOnly && !sock) throw new Error(`${cfg.host} cannot be reached through any running connector`);
  } catch (err) {
    release();
    throw err;
  }

  const finalCfg = { ...cfg, authHandler: singleMethodAuth(cfg), ...(sock ? { sock } : {}) };
  return directConnection(finalCfg, fn, {
    serverId,
    hostKey,
    onHandshake: (err) => {
      release();
      if (!err) authFailures.delete(credKey);
      else if (err.authFailed) {
        const at = Date.now();
        authFailures.set(credKey, { at, until: at + config.ssh.authCooldownMs });
      }
    },
  });
}

/** The OpenSSH-style fingerprint of a raw host key, e.g. "SHA256:abc…". */
export const hostKeyFingerprint = (key) => `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;

const HOST_KEY_CHANGED = 'The server\'s SSH host key has changed — possible man-in-the-middle. '
  + 'If you rebuilt or reinstalled the server, reset its host key on the server page and connect again.';

function directConnection(connectCfg, fn, { serverId = null, hostKey = null, onHandshake = null } = {}) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    let seenKey = null;
    let keyMismatch = false;
    let handshakeDone = false;

    // Told once: when the session is ready, or when it failed before that.
    const handshake = (err) => {
      if (handshakeDone) return;
      handshakeDone = true;
      onHandshake?.(err);
    };

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      handshake(err || null);
      try { conn.end(); } catch { /* already closed */ }
      err ? reject(err) : resolve(value);
    };

    /*
     * Trust on first use: the first key a saved server shows is remembered, and
     * every later connection must show the same one. Connections that are not
     * for a saved server (a test before saving) have nothing to compare with.
     */
    const hostVerifier = (key) => {
      seenKey = hostKeyFingerprint(key);
      if (hostKey && seenKey !== hostKey) {
        keyMismatch = true;
        return false;
      }
      return true;
    };

    conn.on('ready', async () => {
      handshake(null);
      if (serverId && !hostKey && seenKey) {
        // Only fills an empty slot, so two first connections cannot overwrite each other.
        await run('UPDATE servers SET host_key = ? WHERE id = ? AND host_key IS NULL', [seenKey, serverId])
          .catch(() => { /* remembered next time instead */ });
      }
      try {
        finish(null, await fn(conn));
      } catch (err) {
        finish(err);
      }
    });

    // Some hosts answer password auth as keyboard-interactive.
    conn.on('keyboard-interactive', (_n, _i, _l, prompts, cb) => {
      cb(prompts.map(() => connectCfg.password || ''));
    });

    const keyError = () => {
      const e = new Error(HOST_KEY_CHANGED);
      e.hostKeyChanged = true;
      return e;
    };
    conn.on('error', (err) => finish(keyMismatch ? keyError() : normalizeSshError(err)));
    conn.on('close', () => finish(keyMismatch ? keyError() : new Error('SSH connection closed before completing')));

    try {
      conn.connect({ ...connectCfg, hostVerifier });
    } catch (err) {
      finish(normalizeSshError(err));
    }
  });
}

/**
 * Run one command and collect stdout/stderr/exit code. Never throws on a non-zero exit.
 * `onOutput(text)` sees stdout and stderr as they arrive, for anything that shows live progress.
 * Aborting `signal` closes the channel, for a command that follows output until told to stop.
 */
export function exec(conn, command, { timeout = config.ssh.execTimeout, stdin = null, onOutput = null, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    conn.exec(command, { pty: false }, (err, stream) => {
      if (err) return reject(err);
      let stdout = '';
      let stderr = '';
      let code = null;

      const timer = setTimeout(() => {
        stream.close();
        resolve({ stdout, stderr: `${stderr}\n[timed out after ${timeout}ms]`, code: 124, timedOut: true });
      }, timeout);

      stream.on('close', (exitCode) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, code: exitCode ?? code ?? 0, timedOut: false });
      });
      stream.on('data', (d) => { const t = d.toString('utf8'); stdout += t; onOutput?.(t); });
      stream.stderr.on('data', (d) => { const t = d.toString('utf8'); stderr += t; onOutput?.(t); });
      if (signal) {
        if (signal.aborted) stream.close();
        else signal.addEventListener('abort', () => stream.close(), { once: true });
      }

      if (stdin !== null) {
        stream.write(stdin);
        stream.end();
      }
    });
  });
}

/**
 * Run a script with root privileges.
 *
 * The script is base64-encoded into the command line so quoting, newlines and
 * heredocs survive the trip, and only the sudo password ever travels on stdin.
 * Order of preference: already root → passwordless sudo → sudo with the stored
 * sudo password (falling back to the login password, which is what most people
 * set up on a fresh Ubuntu box).
 */
export function rootExec(conn, row, script, options = {}) {
  const payload = Buffer.from(script, 'utf8').toString('base64');
  const inner = `echo ${payload} | base64 -d | bash -s`;

  if (row.username === 'root') return exec(conn, `bash -c '${inner}'`, options);

  const password = sudoPassword(row);
  if (!password) return exec(conn, `sudo -n bash -c '${inner}'`, options);
  return exec(conn, `sudo -S -p '' bash -c '${inner}'`, { ...options, stdin: `${password}\n` });
}

/** Whatever this server can answer a sudo prompt with, if anything. */
function sudoPassword(row) {
  const stored = row.sudo_password_enc ? decrypt(row.sudo_password_enc) : null;
  if (stored) return stored;
  return row.auth_type === 'password' && row.password_enc ? decrypt(row.password_enc) : null;
}

/** Turn a privileged command's non-zero exit into a readable error. */
export function assertOk(result, what) {
  if (result.code === 0) return result;
  const detail = (result.stderr || result.stdout || '').trim().split('\n').slice(-6).join('\n');
  if (/sudo:.*(password is required|no tty|incorrect password)/i.test(detail)) {
    throw new Error(`${what} needs root on this server, but sudo asked for a password the panel does not have. `
      + 'Connect as root, give the SSH user passwordless sudo, or store its sudo password on the server.');
  }
  const err = new Error(`${what} failed${detail ? `: ${detail.slice(0, 400)}` : ` (exit code ${result.code})`}`);
  err.cause = detail;
  throw err;
}

/** Cheap reachability + identity probe used by "Test connection". */
export async function testConnection(connectCfg) {
  const started = Date.now();
  // A person pressed the button, so paused credentials are tried anyway.
  const result = await withConnection({ ...connectCfg, explicitTry: true }, async (conn) => {
    const who = await exec(conn, 'id -un; hostname; . /etc/os-release 2>/dev/null && echo "$PRETTY_NAME" || echo unknown', { timeout: 10000 });
    const [user, hostname, ...os] = who.stdout.trim().split('\n');
    return { user, hostname, os: os.join(' ').trim() || 'unknown' };
  });
  return { ...result, latencyMs: Date.now() - started };
}

function normalizeSshError(err) {
  const msg = String(err?.message || err);
  const map = [
    [/All configured authentication methods failed/i, 'Authentication failed — check the username, password or private key.'],
    [/ECONNREFUSED/i, 'Connection refused — the SSH port is closed or sshd is not running.'],
    [/ETIMEDOUT|Timed out while waiting/i, 'Connection timed out — check the host/IP, firewall and security group rules.'],
    [/ENOTFOUND|EAI_AGAIN/i, 'Host not found — the hostname could not be resolved.'],
    [/EHOSTUNREACH|ENETUNREACH/i, 'Host unreachable from this machine.'],
    [/Cannot parse privateKey|Unsupported key format/i, 'Private key could not be parsed — paste the full PEM/OpenSSH key including header and footer lines.'],
    [/Encrypted private key detected|no passphrase given/i, 'The private key is encrypted — supply its passphrase.'],
  ];
  for (const [re, friendly] of map) {
    if (re.test(msg)) {
      const e = new Error(friendly);
      e.cause = msg;
      // Only a refused sign-in starts the cooldown — not a timeout or a closed port.
      if (err?.level === 'client-authentication' || /All configured authentication methods failed/i.test(msg)) e.authFailed = true;
      return e;
    }
  }
  return err instanceof Error ? err : new Error(msg);
}
