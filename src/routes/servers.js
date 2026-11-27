import { Router } from 'express';
import { all, one, run, logActivity } from '../db/index.js';
import { encrypt } from '../lib/crypto.js';
import { connectionFromRow, withConnection, testConnection, exec, rootExec } from '../lib/ssh.js';
import { collectSystemInfo } from '../lib/systemInfo.js';
import {
  listServices, describeService, controlService, createService, deleteService,
  validateServiceSpec, validateUnit, maskUnitSecrets,
} from '../lib/services.js';
import {
  dockerState, createNetwork, removeNetwork, removeVolume, validateName,
  registryLogin, registryLogout, registryLabel, DOCKER_HUB,
  requireDocker, DockerMissingError, containerAction, containerLogs, containerDetails, removeAnyContainer, CONTAINER_ACTIONS,
  followLogs, containerCompose, prepareContainerBackup, prepareVolumeArchive, validateVolumeName,
} from '../lib/docker.js';
import { collectLiveStats, collectContainerStats, collectAllContainerStats, collectMemoryUsage, appUsage, readNetCounters, netSpeed, runSpeedTest } from '../lib/liveStats.js';
import { metricSeries, latestLevels } from '../lib/metrics.js';
import { runnerState } from '../lib/runnerInstall.js';
import { collectSummary, collectTabCounts } from '../lib/serverSummary.js';
import {
  cronState, installCron, addJob, updateJob, deleteJob,
  validateUser, validateSchedule, validateCommand,
} from '../lib/cron.js';
import { liveStatus } from '../lib/healthMonitor.js';
import {
  usersState, createUser, updateUser, removeKey, deleteUser, NOT_PERMITTED,
  validateUsername, validatePassword, validateShell, validateFullName, validateGroups, validatePublicKeys, validateKeyComment,
} from '../lib/sysUsers.js';
import { can } from '../lib/auth.js';
import { ipState, validateStaticIp, applyStaticIp, confirmStaticIp, wifiPassword } from '../lib/ipConfig.js';
import { config } from '../config.js';
import {
  nginxState, nginxAction, installNginx, installCertbot, buildSiteConfig,
  writeSite, readSite, removeSite, toggleSite, issueCertificate, renewCertificates,
  validateDomain, validateSiteName, validateUpstream, saveUpstream, deleteUpstream,
} from '../lib/nginx.js';
import {
  nginxLogReport, installAnalyzer, removeAnalyzer, blockIps, unblockIps, installFail2ban, validateBlockTarget, parseCidr,
} from '../lib/nginxLogs.js';
import { decrypt } from '../lib/crypto.js';
import { setupOptionsFrom, buildSetupScript } from '../lib/setupScript.js';
import { requirePermission } from '../lib/authGuard.js';
import {
  listDir, readFile, writeFile, uploadFile, downloadTo, makeFolder, makeFile, move, copy, remove, setPermissions, extract,
  sendTempFile,
} from '../lib/files.js';

export const serversRouter = Router();

/** Strip every secret column before a row leaves the API. */
/**
 * The status to show: whichever is newer of the stored one and the monitor's
 * latest probe, so the list, the server page and the status poll always agree.
 */
function currentStatus(row) {
  const now = liveStatus().get(row.id);
  if (!now || row.status === 'rebooting') return {};
  const stored = row.last_checked_at ? new Date(row.last_checked_at).getTime() : 0;
  if (new Date(now.checkedAt).getTime() < stored) return {};
  return { status: now.status, last_error: now.error, last_checked_at: now.checkedAt };
}

function publicServer(row) {
  if (!row) return null;
  const { password_enc, private_key_enc, passphrase_enc, sudo_password_enc, ...rest } = row;
  return {
    ...rest,
    ...currentStatus(row),
    tags: row.tags ? row.tags.split(',').filter(Boolean) : [],
    hasPassword: Boolean(password_enc),
    hasPrivateKey: Boolean(private_key_enc),
  };
}

/** "production, web " -> "production,web" */
function normalizeTags(tags) {
  const raw = Array.isArray(tags) ? tags.join(',') : String(tags || '');
  return raw.split(',').map((t) => t.trim()).filter(Boolean).join(',');
}

function validate(body, { partial = false } = {}) {
  const errors = [];
  const v = {
    name: (body.name || '').trim(),
    host: (body.host || '').trim(),
    port: Number(body.port || 22),
    username: (body.username || '').trim(),
    auth_type: body.auth_type === 'key' ? 'key' : 'password',
    password: body.password || '',
    private_key: body.private_key || '',
    passphrase: body.passphrase || '',
    sudo_password: body.sudo_password || '',
    tags: normalizeTags(body.tags),
    notes: (body.notes || '').trim(),
  };

  if (!partial || body.name !== undefined) {
    if (!v.name) errors.push('name is required');
  }
  if (!partial || body.host !== undefined) {
    if (!v.host) errors.push('host (IP or domain) is required');
  }
  if (!partial || body.username !== undefined) {
    if (!v.username) errors.push('username is required');
  }
  if (!Number.isInteger(v.port) || v.port < 1 || v.port > 65535) errors.push('port must be between 1 and 65535');

  if (!partial) {
    if (v.auth_type === 'password' && !v.password) errors.push('password is required for password authentication');
    if (v.auth_type === 'key' && !v.private_key) errors.push('private_key is required for key authentication');
  }
  return { value: v, errors };
}

const getRow = (id, orgId) => one('SELECT * FROM servers WHERE id = ? AND org_id = ?', [id, orgId]);

/**
 * The start of a command, for the activity log. Everyone in the organisation
 * can read the log, and commands often carry a password or token further along.
 */
const logSnippet = (t) => (t.length > 80 ? `${t.slice(0, 80)}…` : t);

function markStatus(id, status, error = null) {
  return run('UPDATE servers SET status = ?, last_error = ?, last_checked_at = NOW() WHERE id = ?', [status, error, id]);
}

/** MySQL returns JSON columns already parsed; older drivers hand back a string. */
const asJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

/* ---------------------------------------------------------------- list */

serversRouter.get('/', async (req, res, next) => {
  try {
    const rows = await all('SELECT * FROM servers WHERE org_id = ? ORDER BY created_at DESC', [req.orgId]);
    const latest = rows.length ? await all(`
      SELECT server_id, collected_at, payload FROM server_facts
       WHERE id IN (SELECT MAX(id) FROM server_facts GROUP BY server_id)
         AND server_id IN (${rows.map(() => '?').join(',')})
    `, rows.map((r) => r.id)) : [];
    const byServer = new Map(latest.map((f) => [f.server_id, f]));
    const health = await latestLevels('server', rows.map((r) => r.id));

    res.json(rows.map((row) => {
      const fact = byServer.get(row.id);
      let summary = null;
      if (fact) {
        const p = asJson(fact.payload);
        // The card shows the disk the system lives on: "/", or the first one when "/" is not listed.
        const disk = p.disks?.find((d) => d.mount === '/') || p.disks?.[0] || null;
        summary = {
          collectedAt: fact.collected_at,
          os: p.os?.pretty,
          kernel: p.identity?.kernel,
          cpuCores: p.cpu?.cores,
          memoryTotalBytes: p.memory?.totalBytes,
          memoryUsedPct: p.memory?.usedPct,
          memoryUsedBytes: p.memory?.usedBytes ?? null,
          diskUsedPct: disk?.usedPct ?? null,
          disk: disk ? { mount: disk.mount, sizeBytes: disk.sizeBytes, usedBytes: disk.usedBytes, availableBytes: disk.availableBytes } : null,
          // Load over the last minute, as a share of the cores: 100% means every core busy.
          cpuLoadPct: p.load?.one != null && p.cpu?.cores ? Math.round((p.load.one / p.cpu.cores) * 100) : null,
          uptime: p.uptime?.human,
        };
      }
      return { ...publicServer(row), summary, health: health.get(row.id) || null };
    }));
  } catch (err) { next(err); }
});

/** CPU, memory, disk and load over the last day, week or month, from the recorded samples. */
serversRouter.get('/:id/metrics', async (req, res, next) => {
  try {
    if (!await getRow(req.params.id, req.orgId)) return res.status(404).json({ error: 'Server not found' });
    res.json(await metricSeries('server', Number(req.params.id), req.orgId, String(req.query.range || 'daily'), req.query.tz));
  } catch (err) { next(err); }
});

/* ------------------------------------------------------ live statuses */

/**
 * Just the statuses, for the list to poll.
 *
 * The monitor keeps its latest answer in memory and only writes to the row when
 * a server changes state, so this reads the stored row and lays the live answer
 * over it. It is deliberately tiny: no system profiles, no joins.
 */
serversRouter.get('/status', async (req, res, next) => {
  try {
    const rows = await all('SELECT id, name, status, last_error, last_checked_at FROM servers WHERE org_id = ?', [req.orgId]);
    const live = liveStatus();

    res.json({
      at: new Date().toISOString(),
      everySeconds: Math.round(config.monitor.intervalMs / 1000),
      servers: rows.map((row) => {
        const now = live.get(row.id);
        const shown = { ...row, ...currentStatus(row) };
        return {
          id: row.id,
          name: row.name,
          status: shown.status,
          latencyMs: now?.latencyMs ?? null,
          lastError: shown.last_error,
          checkedAt: shown.last_checked_at,
          // Reachable is not the same as usable; the sign-in check says which.
          signIn: now?.authOk === undefined ? null : now.authOk,
          signInError: now?.authError || null,
          signInCheckedAt: now?.authCheckedAt || null,
        };
      }),
    });
  } catch (err) { next(err); }
});

/* -------------------------------------------------- test before saving */

/**
 * The one-file setup for a blank machine, as a download. It holds only the
 * options in the query — nothing secret — so anyone who can see servers may have it.
 */
serversRouter.get('/setup-script', (req, res) => {
  const opts = setupOptionsFrom(req.query);
  if (opts.error) return res.status(400).json({ error: opts.error });
  res.set({
    'Content-Type': 'text/x-shellscript; charset=utf-8',
    'Content-Disposition': 'attachment; filename="aj-pilot-setup.sh"',
    'Cache-Control': 'no-store',
  });
  res.send(buildSetupScript(opts.value));
});

serversRouter.post('/test', async (req, res, next) => {
  try {
    // Testing an edit: the secret boxes are empty when they are unchanged, so
    // the stored one stands in and the details on screen are still what is tried.
    const saved = req.body.server_id ? await getRow(Number(req.body.server_id), req.orgId) : null;
    const { value, errors } = validate(req.body, { partial: Boolean(saved) });
    if (errors.length) return res.status(400).json({ error: errors.join('; ') });

    const secret = { privateKey: value.private_key, passphrase: value.passphrase, password: value.password };
    if (saved) {
      if (!secret.privateKey && saved.private_key_enc) secret.privateKey = decrypt(saved.private_key_enc);
      if (!secret.passphrase && saved.passphrase_enc) secret.passphrase = decrypt(saved.passphrase_enc);
      if (!secret.password && saved.password_enc) secret.password = decrypt(saved.password_enc);
    }
    if (value.auth_type === 'key' && !secret.privateKey) return res.status(400).json({ error: 'private_key is required for key authentication' });
    if (value.auth_type === 'password' && !secret.password) return res.status(400).json({ error: 'password is required for password authentication' });

    try {
      const result = await testConnection({
        host: value.host || saved?.host,
        // The host came from the form, so the panel only dials it itself when it is public.
        guardTarget: true,
        port: value.port,
        username: value.username || saved?.username,
        ...(value.auth_type === 'key'
          ? { privateKey: secret.privateKey, ...(secret.passphrase ? { passphrase: secret.passphrase } : {}) }
          : { password: secret.password }),
        readyTimeout: 15000,
        tryKeyboard: true,
        // A running connector is used when the panel cannot reach the host itself.
        orgId: req.orgId,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      // Only the friendly message: the raw socket error would tell a caller
      // which internal addresses and ports answer.
      res.status(400).json({ ok: false, error: err.message });
    }
  } catch (err) { next(err); }
});

/* -------------------------------------------------------------- create */

serversRouter.post('/', async (req, res, next) => {
  const { value, errors } = validate(req.body);
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });

  try {
    if (await one('SELECT id FROM servers WHERE name = ? AND org_id = ?', [value.name, req.orgId])) {
      return res.status(409).json({ error: `A server named "${value.name}" already exists` });
    }

    const { insertId } = await run(
      `INSERT INTO servers (org_id, name, host, port, username, auth_type, password_enc, private_key_enc,
         passphrase_enc, sudo_password_enc, tags, notes)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [req.orgId, value.name, value.host, value.port, value.username, value.auth_type,
        value.auth_type === 'password' ? encrypt(value.password) : null,
        value.auth_type === 'key' ? encrypt(value.private_key) : null,
        encrypt(value.passphrase), encrypt(value.sudo_password), value.tags, value.notes]
    );

    await logActivity('server', insertId, 'created', `Added server ${value.name} (${value.username}@${value.host}:${value.port})`);
    res.status(201).json(publicServer(await getRow(insertId, req.orgId)));
  } catch (err) { next(err); }
});

/* ---------------------------------------------------------------- read */

serversRouter.get('/:id', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const fact = await one('SELECT * FROM server_facts WHERE server_id = ? ORDER BY id DESC LIMIT 1', [row.id]);
    res.json({
      ...publicServer(row),
      facts: fact ? { collectedAt: fact.collected_at, durationMs: fact.duration_ms, ...asJson(fact.payload) } : null,
    });
  } catch (err) { next(err); }
});

/** Every profile ever collected for this server, newest first. */
serversRouter.get('/:id/history', async (req, res, next) => {
  try {
    if (!await getRow(req.params.id, req.orgId)) return res.status(404).json({ error: 'Server not found' });
    const rows = await all(
      'SELECT id, collected_at, duration_ms FROM server_facts WHERE server_id = ? ORDER BY id DESC LIMIT 50',
      [req.params.id]
    );
    res.json(rows);
  } catch (err) { next(err); }
});

/* -------------------------------------------------------------- update */

serversRouter.put('/:id', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });

    const { value, errors } = validate({ ...req.body }, { partial: true });
    if (errors.length) return res.status(400).json({ error: errors.join('; ') });

    // Server names are unique, so say which one is in the way rather than
    // letting the database raise a duplicate-key error at the browser.
    if (value.name && value.name !== row.name
      && await one('SELECT id FROM servers WHERE name = ? AND id <> ? AND org_id = ?', [value.name, row.id, req.orgId])) {
      return res.status(409).json({ error: `Another server is already called "${value.name}"` });
    }

    // Switching to key authentication needs a key, unless one is already stored.
    if (req.body.auth_type === 'key' && !value.private_key && !row.private_key_enc) {
      return res.status(400).json({ error: 'Paste the private key to switch this server to key authentication' });
    }
    if (req.body.auth_type === 'password' && !value.password && !row.password_enc) {
      return res.status(400).json({ error: 'Enter the password to switch this server to password authentication' });
    }

    // A different address is a different machine, so its host key is learnt afresh.
    const moved = (value.host && value.host !== row.host) || (req.body.port !== undefined && value.port !== row.port);
    await run(
      `UPDATE servers SET name=?, host=?, port=?, username=?, auth_type=?, password_enc=?,
         private_key_enc=?, passphrase_enc=?, sudo_password_enc=?, tags=?, notes=?${moved ? ', host_key=NULL' : ''} WHERE id=?`,
      [
        value.name || row.name,
        value.host || row.host,
        value.port || row.port,
        value.username || row.username,
        req.body.auth_type ? value.auth_type : row.auth_type,
        // Blank secret fields mean "keep what is stored".
        value.password ? encrypt(value.password) : row.password_enc,
        value.private_key ? encrypt(value.private_key) : row.private_key_enc,
        value.passphrase ? encrypt(value.passphrase) : row.passphrase_enc,
        value.sudo_password ? encrypt(value.sudo_password) : row.sudo_password_enc,
        req.body.tags !== undefined ? value.tags : row.tags,
        req.body.notes !== undefined ? value.notes : row.notes,
        row.id,
      ]
    );

    await logActivity('server', row.id, 'updated', `Updated server ${value.name || row.name}`);
    res.json(publicServer(await getRow(row.id, req.orgId)));
  } catch (err) { next(err); }
});

/* -------------------------------------------------------------- delete */

serversRouter.delete('/:id', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    await run('DELETE FROM servers WHERE id = ?', [row.id]);
    await logActivity('server', null, 'deleted', `Removed server ${row.name}`);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

/* ------------------------------------------------- connect / test saved */

/**
 * The stored password, passphrase and sudo password, for the Show button of the
 * edit form. Only for people who may edit the server, and every look is logged.
 */
serversRouter.get('/:id/secrets', requirePermission('edit'), async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    await logActivity('server', row.id, 'secrets_viewed', `Viewed the stored passwords of ${row.name}`);
    res.json({
      password: row.password_enc ? decrypt(row.password_enc) : '',
      passphrase: row.passphrase_enc ? decrypt(row.passphrase_enc) : '',
      sudo_password: row.sudo_password_enc ? decrypt(row.sudo_password_enc) : '',
    });
  } catch (err) { next(err); }
});

/**
 * Forget the remembered SSH host key, after the server was rebuilt or reinstalled.
 * The next connection learns the new one.
 */
serversRouter.post('/:id/host-key/reset', requirePermission('edit'), async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    await run('UPDATE servers SET host_key = NULL WHERE id = ? AND org_id = ?', [row.id, req.orgId]);
    await logActivity('server', row.id, 'host_key_reset', `Reset the remembered SSH host key of ${row.name}`);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

serversRouter.post('/:id/test', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    try {
      const result = await testConnection({ ...connectionFromRow(row), guardTarget: true });
      await markStatus(row.id, 'online');
      await logActivity('server', row.id, 'connected', `Connected to ${row.host} in ${result.latencyMs}ms`);
      res.json({ ok: true, ...result });
    } catch (err) {
      // Same verdict the background monitor writes, so the two never disagree.
      await markStatus(row.id, 'offline', err.message);
      await logActivity('server', row.id, 'connect_failed', err.message, 'error');
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/* --------------------------------------------------- collect all facts */

serversRouter.post('/:id/facts', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    try {
      const facts = await withConnection({ ...connectionFromRow(row), guardTarget: true }, (conn) => collectSystemInfo(conn));
      await run('INSERT INTO server_facts (server_id, duration_ms, payload) VALUES (?,?,?)',
        [row.id, facts.meta.durationMs, JSON.stringify(facts)]);
      await markStatus(row.id, 'online');
      await logActivity('server', row.id, 'facts_collected',
        `Collected system details from ${row.host} in ${facts.meta.durationMs}ms`);
      res.json({ ok: true, collectedAt: facts.meta.collectedAt, ...facts });
    } catch (err) {
      await markStatus(row.id, 'error', err.message);
      await logActivity('server', row.id, 'facts_failed', err.message, 'error');
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

serversRouter.get('/:id/facts', async (req, res, next) => {
  try {
    if (!await getRow(req.params.id, req.orgId)) return res.status(404).json({ error: 'Server not found' });
    const fact = await one('SELECT * FROM server_facts WHERE server_id = ? ORDER BY id DESC LIMIT 1', [req.params.id]);
    if (!fact) return res.status(404).json({ error: 'No system details collected yet' });
    res.json({ collectedAt: fact.collected_at, durationMs: fact.duration_ms, ...asJson(fact.payload) });
  } catch (err) { next(err); }
});

/* ----------------------------------------------------------- services */

/** Run `fn` against an open connection to this server, or 404/400 cleanly. */
function serverRoute(handler) {
  return async (req, res, next) => {
    try {
      const row = await getRow(req.params.id, req.orgId);
      if (!row) return res.status(404).json({ error: 'Server not found' });
      try {
        res.json({ ok: true, ...(await withConnection(connectionFromRow(row), (conn) => handler(conn, row, req))) });
      } catch (err) {
        res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
      }
    } catch (err) { next(err); }
  };
}

/** Every systemd service on the host, live. */
serversRouter.get('/:id/services', serverRoute(async (conn, row) => {
  const result = await listServices(conn);
  await markStatus(row.id, 'online');
  // Mark the units this panel created, so they can be deleted from the UI.
  const mine = await all('SELECT unit FROM managed_services WHERE server_id = ?', [row.id]);
  const created = new Set(mine.map((m) => m.unit));
  for (const svc of result.services) svc.createdHere = created.has(svc.unit);
  return result;
}));

/** One unit in full, with its recent journal. */
serversRouter.get('/:id/services/:unit', serverRoute(async (conn, row, req) => {
  const service = await describeService(conn, row, req.params.unit);
  // Environment= values are often passwords; only people who may change the server see them.
  if (!can(req.user, 'edit')) service.unitFile = maskUnitSecrets(service.unitFile);
  return { service };
}));

/** start / stop / restart / reload / enable / disable a unit. */
serversRouter.post('/:id/services/:unit/action', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const action = String(req.body.action || '').trim();
    try {
      const result = await withConnection(connectionFromRow(row), (conn) => controlService(conn, row, req.params.unit, action));
      await logActivity('server', row.id, `service_${action}`, `${action} ${result.unit} on ${row.name} → ${result.active}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      await logActivity('server', row.id, 'service_action_failed', `${action} ${req.params.unit} on ${row.name}: ${err.message}`, 'error');
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/** Create a new systemd service from the add-service form. */
serversRouter.post('/:id/services', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });

    const { spec, error } = validateServiceSpec(req.body);
    if (error) return res.status(400).json({ error });

    try {
      const result = await withConnection(connectionFromRow(row), (conn) => createService(conn, row, spec));
      await run(
        `INSERT INTO managed_services (org_id, server_id, unit, description, exec_start, unit_file)
         VALUES (?,?,?,?,?,?)
         ON DUPLICATE KEY UPDATE description = VALUES(description), exec_start = VALUES(exec_start), unit_file = VALUES(unit_file)`,
        [req.orgId, row.id, result.unit, spec.description || null, spec.execStart, result.unitFile]
      );
      await logActivity('server', row.id, 'service_created', `Created service ${result.unit} on ${row.name} (${result.active})`);
      res.status(201).json({ ok: true, ...result });
    } catch (err) {
      await logActivity('server', row.id, 'service_create_failed', `${spec.unit} on ${row.name}: ${err.message}`, 'error');
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/** Remove a unit this panel wrote. */
serversRouter.delete('/:id/services/:unit', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const { unit, error } = validateUnit(req.params.unit);
    if (error) return res.status(400).json({ error });
    try {
      const result = await withConnection(connectionFromRow(row), (conn) => deleteService(conn, row, unit));
      await run('DELETE FROM managed_services WHERE server_id = ? AND unit = ?', [row.id, unit]);
      await logActivity('server', row.id, 'service_deleted', `Deleted service ${unit} from ${row.name}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------- docker */

/** Is Docker there, its networks, and everything running on it. */
serversRouter.get('/:id/docker', serverRoute(async (conn, row) => ({
  docker: await dockerState(conn, row),
})));

/** What every running container uses now, and Docker's disk use — the Docker tab's cards poll this. */
serversRouter.get('/:id/docker/stats', serverRoute(async (conn, row) => collectAllContainerStats(conn, row)));

/** A user-defined network, so installed services can reach each other by name. */
serversRouter.post('/:id/docker/networks', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });

    const named = validateName(req.body.name, 'network name');
    if (named.error) return res.status(400).json({ error: named.error });
    const driver = ['bridge', 'macvlan', 'overlay'].includes(req.body.driver) ? req.body.driver : 'bridge';

    try {
      const result = await withConnection(connectionFromRow(row), (conn) => createNetwork(conn, row, named.value, driver));
      await logActivity('server', row.id, 'docker_network_created', `Created Docker network "${named.value}" on ${row.name}`);
      res.status(201).json({ ok: true, ...result, driver });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/**
 * Sign this server in to a container registry, so it can pull private images.
 * The credentials are either typed in or taken from a stored Docker Hub one.
 */
serversRouter.post('/:id/docker/login', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });

    let username = String(req.body.username || '').trim();
    let password = String(req.body.secret || '');
    const registry = String(req.body.registry || '').trim() || DOCKER_HUB;

    // A saved Docker Hub credential saves typing the token in again.
    if (req.body.credential_id) {
      const cred = await one('SELECT * FROM credentials WHERE id = ? AND org_id = ?', [Number(req.body.credential_id), req.orgId]);
      if (!cred) return res.status(400).json({ error: 'That credential does not exist' });
      if (cred.provider !== 'dockerhub') return res.status(400).json({ error: 'That credential is not a Docker Hub account' });
      username = cred.username;
      password = decrypt(cred.secret_enc);
    }

    if (!username) return res.status(400).json({ error: 'A registry username is required' });
    if (!password) return res.status(400).json({ error: 'A password or access token is required' });
    if (registry !== DOCKER_HUB && !/^[A-Za-z0-9.:_-]+(\/[A-Za-z0-9._-]+)*$/.test(registry)) {
      return res.status(400).json({ error: `"${registry}" is not a valid registry address` });
    }

    try {
      const result = await withConnection(connectionFromRow(row), (conn) => registryLogin(conn, row, { username, password, registry }));
      await logActivity('server', row.id, 'docker_login',
        `Signed ${row.name} in to ${registryLabel(registry)} as ${username}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      await logActivity('server', row.id, 'docker_login_failed', `${registryLabel(registry)} on ${row.name}: ${err.message}`, 'error');
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

serversRouter.post('/:id/docker/logout', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const registry = String(req.body.registry || '').trim() || DOCKER_HUB;
    try {
      const result = await withConnection(connectionFromRow(row), (conn) => registryLogout(conn, row, registry));
      await logActivity('server', row.id, 'docker_logout', `Signed ${row.name} out of ${registryLabel(registry)}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/** One named volume's contents as a .tar.gz. */
serversRouter.get('/:id/docker/volumes/:name/download', requirePermission('edit'), downloadRoute(async (conn, row, req) => {
  const named = validateVolumeName(req.params.name);
  if (named.error) throw new Error(named.error);
  return {
    ...await prepareVolumeArchive(conn, row, named.value),
    activity: 'docker_volume_downloaded',
    summary: `Downloaded the Docker volume "${named.value}"`,
  };
}));

/** Remove a named volume — with the data in it. */
serversRouter.delete('/:id/docker/volumes/:name', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const named = validateName(req.params.name, 'volume name');
    if (named.error) return res.status(400).json({ error: named.error });

    // A volume this panel installed something onto belongs to that install.
    const install = await one('SELECT name FROM installations WHERE server_id = ? AND volume = ?', [row.id, named.value]);
    if (install && req.query.force !== '1') {
      return res.status(409).json({
        error: `"${named.value}" holds the data for "${install.name}", which this panel installed. `
          + 'Remove that service instead — it will offer to delete the volume with it.',
      });
    }

    try {
      const result = await withConnection(connectionFromRow(row), (conn) => removeVolume(conn, row, named.value));
      await logActivity('server', row.id, 'docker_volume_removed',
        `Removed Docker volume "${named.value}" from ${row.name}`, 'warn');
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

serversRouter.delete('/:id/docker/networks/:name', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const named = validateName(req.params.name, 'network name');
    if (named.error) return res.status(400).json({ error: named.error });
    try {
      const result = await withConnection(connectionFromRow(row), (conn) => removeNetwork(conn, row, named.value));
      await logActivity('server', row.id, 'docker_network_removed', `Removed Docker network "${named.value}" from ${row.name}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------- summary */

/**
 * What is on this server, counted — one SSH pass for the Overview tab.
 *
 * The machine is asked for what it is running; the panel's own tables are
 * asked for what it was told to run. Both are returned, because the gap
 * between them is usually the interesting part.
 */
serversRouter.get('/:id/summary', serverRoute(async (conn, row, req) => {
  const [live, apps, installs, runners] = await Promise.all([
    collectSummary(conn, row),
    all('SELECT status FROM apps WHERE server_id = ? AND org_id = ?', [row.id, req.orgId]),
    all('SELECT status FROM installations WHERE server_id = ? AND org_id = ?', [row.id, req.orgId]),
    all('SELECT status FROM runners WHERE server_id = ? AND org_id = ?', [row.id, req.orgId]),
  ]);

  const countBy = (rows, matches) => rows.filter((r) => matches.includes(r.status)).length;

  return {
    summary: {
      ...live,
      // What this panel put here, from its own tables.
      apps: {
        total: apps.length,
        running: countBy(apps, ['running']),
        deploying: countBy(apps, ['deploying']),
        broken: countBy(apps, ['error', 'exited', 'missing']),
      },
      installs: {
        total: installs.length,
        running: countBy(installs, ['running']),
        broken: countBy(installs, ['error', 'exited', 'missing']),
      },
      registeredRunners: {
        total: runners.length,
        online: countBy(runners, ['online', 'idle', 'busy']),
      },
    },
  };
}));

/**
 * The numbers beside the server page's tabs, which the page asks for every few
 * seconds. One light SSH pass, reused for a few seconds and shared by every
 * page asking at once, so ten open tabs still cost one probe.
 */
const COUNTS_FRESH_MS = 5000;
const countsCache = new Map(); // server id → { at, promise }

serversRouter.get('/:id/counts', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const apps = await all('SELECT COUNT(*) AS n FROM apps WHERE server_id = ? AND org_id = ?', [row.id, req.orgId]);

    let hit = countsCache.get(row.id);
    const cached = Boolean(hit && Date.now() - hit.at < COUNTS_FRESH_MS);
    if (!cached) {
      hit = { at: Date.now(), promise: withConnection(connectionFromRow(row), (conn) => collectTabCounts(conn, row)) };
      countsCache.set(row.id, hit);
      // A failure is not kept: the next ask tries again.
      hit.promise.catch(() => { if (countsCache.get(row.id) === hit) countsCache.delete(row.id); });
    }
    try {
      const counts = await hit.promise;
      res.json({ ok: true, at: new Date(hit.at).toISOString(), cached, counts: { ...counts, apps: Number(apps[0]?.n) || 0 } });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, counts: { apps: Number(apps[0]?.n) || 0 } });
    }
  } catch (err) { next(err); }
});

/* ---------------------------------------------------------------- cron */

/** Everything scheduled on this server, wherever it is written down. */
serversRouter.get('/:id/cron', serverRoute(async (conn, row) => ({
  cron: await cronState(conn, row),
})));

serversRouter.post('/:id/cron/install', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    try {
      const result = await withConnection(connectionFromRow(row), (conn) => installCron(conn, row));
      await logActivity('server', row.id, 'cron_installed', `Installed cron on ${row.name}`);
      res.status(201).json({ ok: true, ...result });
    } catch (err) {
      await logActivity('server', row.id, 'cron_install_failed', `${row.name}: ${err.message}`, 'error');
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/** The schedule and command from the form, checked before cron ever sees them. */
function cronJobFromBody(body) {
  const user = validateUser(body.user);
  if (user.error) return { error: user.error };

  const schedule = validateSchedule(body.schedule);
  if (schedule.error) return { error: schedule.error };

  const command = validateCommand(body.command);
  if (command.error) return { error: command.error };

  return { value: { user: user.value, schedule: schedule.value, command: command.value } };
}

/** Add a job to a user's crontab. */
serversRouter.post('/:id/cron/jobs', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });

    const { value, error } = cronJobFromBody(req.body);
    if (error) return res.status(400).json({ error });

    try {
      const result = await withConnection(connectionFromRow(row), (conn) => addJob(conn, row, value));
      await logActivity('server', row.id, 'cron_job_added',
        `Added a cron job for ${value.user} on ${row.name}: ${value.schedule} ${logSnippet(value.command)}`);
      res.status(201).json({ ok: true, ...result, job: value });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/**
 * Change one job. `old_line` is the line as it was on screen, so an edit made
 * from a stale page is refused rather than overwriting something else.
 */
serversRouter.put('/:id/cron/jobs', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });

    const { value, error } = cronJobFromBody(req.body);
    if (error) return res.status(400).json({ error });

    const oldLine = String(req.body.old_line || '');
    if (!oldLine.trim()) return res.status(400).json({ error: 'Which job to change was not sent — reload the page and try again' });

    try {
      const result = await withConnection(connectionFromRow(row), (conn) => updateJob(conn, row, { ...value, oldLine }));
      await logActivity('server', row.id, 'cron_job_updated',
        `Changed a cron job for ${value.user} on ${row.name}: ${value.schedule} ${logSnippet(value.command)}`);
      res.json({ ok: true, ...result, job: value });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/* --------------------------------------------------------------- reboot */

/**
 * Restart the machine. The reboot is started detached a couple of seconds
 * later, so this SSH session can answer before the connection drops.
 */
serversRouter.post('/:id/reboot', requirePermission('edit'), serverRoute(async (conn, row, req) => {
  if (String(req.body?.confirm || '') !== row.name) {
    throw Object.assign(new Error('Type the server name to confirm the reboot'), { status: 400 });
  }
  const result = await rootExec(conn, row, `set -u
[ "$(id -u)" = 0 ] || { echo "@@notroot" >&2; exit 97; }
setsid nohup sh -c 'sleep 2; systemctl reboot || shutdown -r now || reboot' >/dev/null 2>&1 < /dev/null &
echo scheduled`, { timeout: 20000 });
  if (result.code === 97 || /(a password is required|no tty present|not in the sudoers file|incorrect password attempt)/i.test(result.stderr)) {
    throw new Error(`You are not permitted to reboot this server — the SSH login "${row.username}" cannot become root. Connect as root, give it sudo, or store its sudo password on the server.`);
  }
  if (!/scheduled/.test(result.stdout)) {
    throw new Error(`The reboot could not be started${result.stderr ? `: ${result.stderr.trim().split('\n').slice(-2).join(' · ').slice(0, 200)}` : ''}`);
  }
  await markStatus(row.id, 'rebooting');
  await logActivity('server', row.id, 'server_rebooted', `${req.user.name} rebooted ${row.name}`);
  return { rebooting: true };
}));

/* --------------------------------------------------------- memory clean */

/** Spare RAM `swapoff` must leave, on top of what comes back from swap. */
const SWAPOFF_MARGIN_KB = 256 * 1024;

const MEMINFO_READ = `awk '/^(MemAvailable|Buffers|Cached|SwapTotal|SwapFree):/ { printf "%s=%s ", $1, $2 } END { print "" }' /proc/meminfo`;

function parseMeminfoLine(line) {
  const kb = {};
  for (const m of String(line || '').matchAll(/(\w+):=(\d+)/g)) kb[m[1]] = Number(m[2]);
  const swapUsed = Math.max(0, (kb.SwapTotal || 0) - (kb.SwapFree || 0));
  return {
    availableBytes: (kb.MemAvailable || 0) * 1024,
    buffersBytes: (kb.Buffers || 0) * 1024,
    cachedBytes: (kb.Cached || 0) * 1024,
    swapUsedBytes: swapUsed * 1024,
  };
}

/**
 * Free memory as root: drop the page cache, dentries and inodes ("cache"), or
 * move everything in swap back into RAM ("swap"). Swap is refused unless the
 * RAM that is available can take it with room to spare.
 */
serversRouter.post('/:id/memory/clean', requirePermission('edit'), serverRoute(async (conn, row, req) => {
  const target = String(req.body?.target || '');
  if (target !== 'cache' && target !== 'swap') {
    throw Object.assign(new Error('Choose what to clean: cache or swap'), { status: 400 });
  }
  const action = target === 'cache'
    ? 'sync; echo 3 > /proc/sys/vm/drop_caches || exit 96'
    : `total=$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)
free=$(awk '/^SwapFree:/ {print $2}' /proc/meminfo)
avail=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
[ "\${total:-0}" -gt 0 ] || exit 93
used=$((total - free))
[ "$used" -gt 0 ] || exit 94
[ "\${avail:-0}" -ge $((used + ${SWAPOFF_MARGIN_KB})) ] || { echo "@@need $used $avail" >&2; exit 95; }
swapoff -a && swapon -a || exit 96`;
  const result = await rootExec(conn, row, `set -u
[ "$(id -u)" = 0 ] || { echo "@@notroot" >&2; exit 97; }
echo "@@before $(${MEMINFO_READ})"
${action}
echo "@@after $(${MEMINFO_READ})"`, { timeout: target === 'swap' ? 300000 : 60000 });

  if (result.code === 97 || /(a password is required|no tty present|not in the sudoers file|incorrect password attempt)/i.test(result.stderr)) {
    throw new Error(`You are not permitted to clean memory on this server — the SSH login "${row.username}" cannot become root. Connect as root, give it sudo, or store its sudo password on the server.`);
  }
  if (result.code === 93) throw new Error('This server has no swap set up');
  if (result.code === 94) throw new Error('Nothing is in swap — there is nothing to clean');
  if (result.code === 95) {
    const [, used, avail] = (result.stderr.match(/@@need (\d+) (\d+)/) || []).map(Number);
    throw new Error(`Not enough free RAM to take swap back safely: ${Math.round((used || 0) / 1024)} MB is in swap but only ${Math.round((avail || 0) / 1024)} MB of RAM is available (needs swap + 256 MB). Free some memory first.`);
  }
  const before = parseMeminfoLine(result.stdout.match(/@@before (.*)/)?.[1]);
  const afterLine = result.stdout.match(/@@after (.*)/)?.[1];
  if (result.code !== 0 || !afterLine) {
    const why = result.stderr.trim().split('\n').slice(-2).join(' · ').slice(0, 200);
    throw new Error(`Memory could not be cleaned${why ? `: ${why}` : ''}`);
  }
  const after = parseMeminfoLine(afterLine);
  const freedBytes = target === 'cache'
    ? Math.max(0, (before.buffersBytes + before.cachedBytes) - (after.buffersBytes + after.cachedBytes))
    : Math.max(0, before.swapUsedBytes - after.swapUsedBytes);
  const mb = Math.round(freedBytes / 1048576);
  await logActivity('server', row.id, 'memory_cleaned',
    `${req.user.name} cleaned ${target === 'cache' ? 'buffers and cache' : 'swap'} on ${row.name} (${mb} MB freed)`);
  return { target, before, after, freedBytes };
}));

/* -------------------------------------------------------- IP management */

/** Each network card, its IPv4 address, and whether it is static or from DHCP. */
serversRouter.get('/:id/network/ip', serverRoute(async (conn, row) => ({ ip: await ipState(conn, row) })));

/**
 * The saved password of the Wi-Fi an adapter is on, for the eye on the Wi-Fi
 * card. Never part of the tab's data, never stored; editors only, every look logged.
 */
serversRouter.get('/:id/network/wifi/:iface/password', requirePermission('edit'), serverRoute(async (conn, row, req) => {
  const result = await wifiPassword(conn, row, req.params.iface);
  await logActivity('server', row.id, 'wifi_password_viewed',
    `${req.user.name} viewed the Wi-Fi password of ${result.ssid || req.params.iface} on ${row.name}`);
  return result;
}));

/**
 * Internet speed test, run on the server against speed.cloudflare.com: what the
 * line can do, as opposed to the traffic the speed stream shows. One at a time
 * per server — two at once would each measure half the line.
 */
const speedTests = new Set(); // server ids with a test running
serversRouter.post('/:id/network/speedtest', requirePermission('edit'), (req, res, next) => {
  const key = String(req.params.id);
  if (speedTests.has(key)) return res.status(409).json({ error: 'A speed test is already running on this server. Wait for it to finish.' });
  speedTests.add(key);
  res.on('close', () => speedTests.delete(key));
  next();
}, async (req, res, next) => {
  const logTest = async (row, test) => {
    const fmt = (v) => (v === null ? '—' : `${v} Mbps`);
    await logActivity('server', row.id, 'network_speed_test',
      `${req.user.name} ran a speed test on ${row.name}: download ${fmt(test.downloadMbps)}, upload ${fmt(test.uploadMbps)}`);
  };

  // Plain JSON: one answer at the end.
  if (req.query.stream !== '1') {
    return serverRoute(async (conn, row) => {
      const test = await runSpeedTest(conn);
      await logTest(row, test);
      return { test };
    })(req, res, next);
  }

  // Streamed: one JSON object per line while the test runs, so the gauge moves.
  let row;
  try {
    row = await getRow(req.params.id, req.orgId);
  } catch (err) {
    return next(err);
  }
  if (!row) return res.status(404).json({ error: 'Server not found' });

  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  let open = true;
  res.on('close', () => { open = false; });
  const send = (obj) => { if (open) res.write(`${JSON.stringify(obj)}\n`); };

  try {
    const test = await withConnection(connectionFromRow(row), (conn) => runSpeedTest(conn, send));
    await logTest(row, test);
    send({ type: 'result', test });
  } catch (err) {
    send({ type: 'error', error: err.message });
  }
  res.end();
});

/**
 * The change each server is waiting to have confirmed, kept here rather than
 * taken from the browser so /confirm can only ever dial the server's stored
 * host or the address this panel itself just set. Lost on a restart, which is
 * safe: the server's watchdog then undoes the change.
 */
const pendingIp = new Map(); // serverId → { interface, cidr, connectTo, expires }

/**
 * Set or change a static IP. Switched over a few seconds later with a
 * watchdog on the server that undoes it unless /confirm gets through.
 */
serversRouter.post('/:id/network/ip', requirePermission('edit'), async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const { value, error } = validateStaticIp(req.body);
    if (error) return res.status(400).json({ error });
    try {
      const result = await withConnection(connectionFromRow(row), (conn) => applyStaticIp(conn, row, value));
      pendingIp.set(row.id, {
        interface: value.interface, cidr: value.cidr, connectTo: result.connectTo,
        expires: Date.now() + (result.rollbackSeconds + 30) * 1000,
      });
      await logActivity('server', row.id, 'static_ip_applying',
        `${req.user.name} set ${value.interface} on ${row.name} to static ${value.cidr} (was ${result.previous ? `${result.previous.address}, ${result.previous.mode}` : 'no address'}) — waiting for the panel to reconnect`);
      res.status(202).json({ ok: true, ...result });
    } catch (err) {
      await logActivity('server', row.id, 'static_ip_failed', `${row.name}: ${err.message}`, 'error');
      res.status(err.status || 400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/** Reconnect after a change; keeps it (and follows the address) only when that works. */
serversRouter.post('/:id/network/ip/confirm', requirePermission('edit'), async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const target = pendingIp.get(row.id);
    if (!target || target.expires < Date.now()) {
      pendingIp.delete(row.id);
      return res.status(410).json({ ok: false, error: 'There is no IP change from this panel waiting to be confirmed — if one was made, the server undoes it by itself within two minutes' });
    }
    const { interface: iface, connectTo } = target;
    const ip = target.cidr.split('/')[0];

    let result;
    try {
      result = await withConnection(connectionFromRow({ ...row, host: connectTo }), (conn) => confirmStaticIp(conn, row, target));
    } catch (err) {
      return res.status(409).json({ ok: false, retry: true, error: `Not reachable at ${connectTo} yet: ${err.message}` });
    }
    if (result.retry) return res.status(409).json({ ok: false, retry: true, error: result.waiting === 'applying' ? 'The new settings are still being switched on' : `${ip} is not up on ${iface} yet` });
    pendingIp.delete(row.id);
    if (result.rolledBack) {
      await logActivity('server', row.id, 'static_ip_rolled_back', `${row.name}: the IP change on ${iface} was not confirmed in time and was undone`, 'error');
      return res.status(410).json({ ok: false, rolledBack: true, error: 'The change was not confirmed in time, so the server went back to its old settings' });
    }
    if (result.nothingPending) return res.status(410).json({ ok: false, error: 'There is no IP change waiting to be confirmed on this server' });

    const hostChanged = connectTo !== row.host;
    if (hostChanged) await run('UPDATE servers SET host = ? WHERE id = ? AND org_id = ?', [connectTo, row.id, req.orgId]);
    await markStatus(row.id, 'online');
    await logActivity('server', row.id, 'static_ip_set',
      `${req.user.name} confirmed static ${target.cidr} on ${iface} for ${row.name}${hostChanged ? ` — the panel now connects to ${connectTo}` : ''}`);
    res.json({ ok: true, confirmed: true, host: connectTo, hostChanged });
  } catch (err) { next(err); }
});

/* --------------------------------------------------------- ubuntu users */

/**
 * Linux accounts can grant root, so the panel role is checked first: looking
 * needs "edit" (an editor or an admin), adding "create", changing "edit",
 * deleting "delete". Then the server itself is asked whether the SSH login
 * can become root — without it nothing is read.
 */
const usersAccess = (action) => (req, res, next) => {
  if (can(req.user, 'edit') && can(req.user, action)) return next();
  res.status(403).json({
    error: `${NOT_PERMITTED}. Your role (${String(req.user?.role || 'viewer').replace('_', ' ')}) cannot ${action === 'delete' ? 'delete' : action === 'create' ? 'add' : 'change'} server users — ask an admin of your organisation.`,
    forbidden: true, notPermitted: true,
  });
};

/** Run fn with the server's current users, answering "not permitted" rather than failing when the login is not root. */
function usersRoute(action, fn) {
  return [usersAccess(action), async (req, res, next) => {
    try {
      const row = await getRow(req.params.id, req.orgId);
      if (!row) return res.status(404).json({ error: 'Server not found' });
      try {
        res.json({ ok: true, ...(await withConnection(connectionFromRow(row), (conn) => fn(conn, row, req))) });
      } catch (err) {
        if (err.notPermitted) return res.status(403).json({ ok: false, error: err.message, notPermitted: true, sshNotRoot: true });
        res.status(err.status || 400).json({ ok: false, error: err.message, detail: err.cause || null });
      }
    } catch (err) { next(err); }
  }];
}

const refuse = (message, status = 400) => Object.assign(new Error(message), { status });

/** The account being changed, and whether the panel may change it in this way. */
async function targetUser(conn, row, name, want) {
  const state = await usersState(conn, row);
  const u = state.users.find((x) => x.name === name);
  if (!u) throw refuse(`There is no user called "${name}" on this server — refresh the page`, 404);
  if (u.kind === 'system') throw refuse(`"${name}" is a system account that belongs to a package; the panel does not change it`);
  if (u.kind === 'root' && want.some((w) => !['password', 'keys'].includes(w))) {
    throw refuse('For root the panel only changes the password and SSH keys — it is never deleted, locked or renamed');
  }
  if (u.isLogin && want.includes('delete')) throw refuse(`"${name}" is the account this panel logs in with — deleting it would cut the panel off from the server`);
  if (u.isLogin && want.includes('lock')) throw refuse(`"${name}" is the account this panel logs in with — locking it would cut the panel off from the server`);
  if (u.isLogin && want.includes('unsudo')) throw refuse(`"${name}" is the account this panel logs in with — it has to keep sudo`);
  if (u.isLogin && want.includes('noshell')) throw refuse(`"${name}" is the account this panel logs in with — it needs a login shell`);
  return u;
}

serversRouter.get('/:id/users', ...usersRoute('edit', async (conn, row) => ({ users: await usersState(conn, row) })));

serversRouter.post('/:id/users', ...usersRoute('create', async (conn, row, req) => {
  const b = req.body || {};
  const checks = {
    username: validateUsername(b.username, { creating: true }),
    fullName: validateFullName(b.full_name),
    shell: validateShell(b.shell),
    password: validatePassword(b.password),
    groups: validateGroups(b.groups),
    keys: validatePublicKeys(b.public_keys),
    keyComment: validateKeyComment(b.key_comment),
  };
  const bad = Object.values(checks).find((c) => c.error);
  if (bad) throw refuse(bad.error);
  const spec = Object.fromEntries(Object.entries(checks).map(([k, c]) => [k, c.value]));
  spec.sudo = Boolean(b.sudo);
  spec.noPasswordSudo = Boolean(b.sudo && b.no_password_sudo);
  spec.generateKey = Boolean(b.generate_key);
  if (!spec.password && !spec.keys.length && !spec.generateKey) {
    throw refuse('Give the user a password, an SSH key, or both — otherwise nobody can log in as them');
  }

  const result = await createUser(conn, row, spec);
  await logActivity('server', row.id, 'os_user_created',
    `Added the user ${spec.username} on ${row.name}${spec.sudo ? ' (sudo)' : ''}${spec.keys.length || spec.generateKey ? ' with an SSH key' : ''}`);
  return { username: spec.username, ...result };
}));

serversRouter.put('/:id/users/:name', ...usersRoute('edit', async (conn, row, req) => {
  const b = req.body || {};
  const name = validateUsername(req.params.name);
  if (name.error) throw refuse(name.error);

  const spec = {};
  const want = [];
  if (b.full_name !== undefined) { const v = validateFullName(b.full_name); if (v.error) throw refuse(v.error); spec.fullName = v.value; want.push('profile'); }
  if (b.shell !== undefined) {
    const v = validateShell(b.shell); if (v.error) throw refuse(v.error);
    spec.shell = v.value; want.push('profile');
    if (/(nologin|false)$/.test(v.value)) want.push('noshell');
  }
  if (b.groups !== undefined) { const v = validateGroups(b.groups); if (v.error) throw refuse(v.error); spec.groups = v.value; want.push('groups'); }
  if (b.password) { const v = validatePassword(b.password); if (v.error) throw refuse(v.error); spec.password = v.value; want.push('password'); }
  if (b.sudo !== undefined) {
    spec.sudo = Boolean(b.sudo); spec.noPasswordSudo = Boolean(b.sudo && b.no_password_sudo);
    want.push(spec.sudo ? 'sudo' : 'unsudo');
  }
  if (b.locked !== undefined) { spec.locked = Boolean(b.locked); want.push(spec.locked ? 'lock' : 'unlock'); }

  const u = await targetUser(conn, row, name.value, want);
  // Nothing actually moving on sudo is not a change worth refusing or logging.
  if (spec.sudo !== undefined && spec.sudo === u.sudo && spec.noPasswordSudo === u.noPasswordSudo) delete spec.sudo;
  if (spec.fullName === u.fullName) delete spec.fullName;
  if (spec.shell === u.shell) delete spec.shell;

  await updateUser(conn, row, name.value, spec);
  const what = [
    spec.password && 'password', spec.fullName !== undefined && 'name', spec.shell && `shell ${spec.shell}`,
    spec.groups && 'groups', spec.sudo !== undefined && (spec.sudo ? 'sudo on' : 'sudo off'),
    spec.locked === true && 'locked', spec.locked === false && 'unlocked',
  ].filter(Boolean);
  if (what.length) await logActivity('server', row.id, 'os_user_updated', `Changed the user ${name.value} on ${row.name}: ${what.join(', ')}`);
  return { changed: what };
}));

/** Add public keys, or have the server make a new pair and hand back the private half once. */
serversRouter.post('/:id/users/:name/keys', ...usersRoute('create', async (conn, row, req) => {
  const b = req.body || {};
  const name = validateUsername(req.params.name);
  if (name.error) throw refuse(name.error);
  const keys = validatePublicKeys(b.public_keys);
  if (keys.error) throw refuse(keys.error);
  const comment = validateKeyComment(b.key_comment);
  if (comment.error) throw refuse(comment.error);
  const generateKey = Boolean(b.generate_key);
  if (!keys.value.length && !generateKey) throw refuse('Paste a public key, or choose to generate a new one');

  await targetUser(conn, row, name.value, ['keys']);
  const result = await updateUser(conn, row, name.value, { keys: keys.value, generateKey, keyComment: comment.value });
  await logActivity('server', row.id, 'os_user_key_added',
    `${generateKey ? 'Generated a new SSH key' : `Added ${keys.value.length} SSH key${keys.value.length > 1 ? 's' : ''}`} for ${name.value} on ${row.name}`);
  return result;
}));

serversRouter.delete('/:id/users/:name/keys', ...usersRoute('delete', async (conn, row, req) => {
  const name = validateUsername(req.params.name);
  if (name.error) throw refuse(name.error);
  const fp = String(req.body?.fingerprint || '').trim();
  if (!/^(SHA256|MD5):[A-Za-z0-9+/=:]+$/.test(fp)) throw refuse('Which key to remove was not sent — refresh the page');
  await targetUser(conn, row, name.value, ['keys']);
  await removeKey(conn, row, name.value, fp);
  await logActivity('server', row.id, 'os_user_key_removed', `Removed the SSH key ${fp} from ${name.value} on ${row.name}`);
  return {};
}));

serversRouter.delete('/:id/users/:name', ...usersRoute('delete', async (conn, row, req) => {
  const name = validateUsername(req.params.name);
  if (name.error) throw refuse(name.error);
  const removeHome = ['1', 'true', 'on'].includes(String(req.query.remove_home || req.body?.remove_home || ''));
  await targetUser(conn, row, name.value, ['delete']);
  await deleteUser(conn, row, name.value, { removeHome });
  await logActivity('server', row.id, 'os_user_deleted', `Deleted the user ${name.value} from ${row.name}${removeHome ? ' with its home folder' : ''}`);
  return { removeHome };
}));

serversRouter.delete('/:id/cron/jobs', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });

    const user = validateUser(req.body.user);
    if (user.error) return res.status(400).json({ error: user.error });
    const oldLine = String(req.body.old_line || '');
    if (!oldLine.trim()) return res.status(400).json({ error: 'Which job to remove was not sent — reload the page and try again' });

    try {
      const result = await withConnection(connectionFromRow(row),
        (conn) => deleteJob(conn, row, { user: user.value, oldLine }));
      await logActivity('server', row.id, 'cron_job_removed',
        `Removed a cron job from ${user.value} on ${row.name}: ${oldLine.slice(0, 120)}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/* ------------------------------------------------------------- runners */

/**
 * The CI runners on this server, as the machine itself reports them.
 *
 * The runners list elsewhere shows what the provider thinks; this asks the
 * server. A runner whose service has died still sits in GitHub's list, and a
 * runner somebody installed by hand is not in the panel's list at all — so
 * both are worth saying out loud on the server's own page.
 */
serversRouter.get('/:id/runners', serverRoute(async (conn, row, req) => {
  const rows = await all('SELECT * FROM runners WHERE server_id = ? AND org_id = ? ORDER BY created_at DESC',
    [row.id, req.orgId]);

  const state = await runnerState(conn, row, rows.map((r) => r.service_name).filter(Boolean));
  const byService = new Map(state.units.map((u) => [u.service, u]));

  const runners = rows.map((r) => {
    const unit = r.service_name ? byService.get(r.service_name) : null;
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      scope: r.scope,
      target: r.target,
      labels: (r.labels || '').split(',').filter(Boolean),
      serviceName: r.service_name,
      // What the provider last said, kept apart from what the machine says.
      providerStatus: r.status,
      lastError: r.last_error,
      live: unit || null,
      running: Boolean(unit?.running),
    };
  });

  // The row's status is what the rest of the panel reads, so bring it in line
  // with what the server just said rather than leaving it stale.
  for (const r of runners) {
    if (!r.live) continue;
    const status = r.running ? 'online' : 'offline';
    if (status !== r.providerStatus && ['online', 'offline', 'error', 'missing', 'pending'].includes(r.providerStatus)) {
      await run('UPDATE runners SET status = ? WHERE id = ?', [status, r.id]);
      r.providerStatus = status;
    }
  }

  // Runner services on the machine that no row of ours accounts for.
  const known = new Set(rows.map((r) => r.service_name).filter(Boolean));
  const unknown = state.found.filter((f) => !known.has(f.service));

  return {
    runners,
    unknown,
    jobsRunning: state.jobsRunning,
    workers: state.workers,
    totals: {
      installed: runners.length,
      running: runners.filter((r) => r.running).length,
      stopped: runners.filter((r) => r.live && !r.running).length,
      missing: runners.filter((r) => r.serviceName && !r.live).length,
    },
  };
}));

/* ------------------------------------------------------ live statistics */

/** One sample, for anything that wants a number rather than a stream. */
serversRouter.get('/:id/stats', serverRoute(async (conn, row, req) => ({
  stats: await collectLiveStats(conn, row, { withDocker: req.query.docker !== '0' }),
})));

/**
 * What is using the memory, biggest first. Containers are named after the
 * panel's own apps and installed services where they belong to one.
 */
serversRouter.get('/:id/memory', serverRoute(async (conn, row, req) => {
  const [usage, apps, installs] = await Promise.all([
    collectMemoryUsage(conn, row),
    all('SELECT id, name, container_id, containers FROM apps WHERE server_id = ? AND org_id = ?', [row.id, req.orgId]),
    all('SELECT id, name, container_id FROM installations WHERE server_id = ?', [row.id]),
  ]);

  // Container id or name → the app or install it belongs to. Ids may be stored short.
  const owners = [];
  for (const a of apps) {
    const refs = [a.container_id, ...(asJson(a.containers) || []).flatMap((c) => [c.id, c.name])].filter(Boolean);
    owners.push({ refs, kind: 'app', name: a.name, appId: a.id });
  }
  for (const i of installs) owners.push({ refs: [i.container_id, i.name].filter(Boolean), kind: 'install', name: i.name });
  const ownerOf = (id, name) => owners.find((o) => o.refs.some((r) => r === name || (r.length >= 12 && id.startsWith(r))));

  const total = usage.memory.totalBytes;
  const groups = usage.groups.map((g) => {
    const owner = g.kind === 'container' ? ownerOf(g.container, g.name) : null;
    return {
      key: g.key,
      kind: owner ? owner.kind : g.kind,
      name: owner && owner.name !== g.name ? `${owner.name} (${g.name})` : g.name,
      ...(owner?.appId ? { appId: owner.appId } : {}),
      ...(g.kind === 'container' ? { container: g.name } : {}),
      rssBytes: g.rssBytes,
      pctOfTotal: total ? Math.round((g.rssBytes / total) * 1000) / 10 : 0,
      processes: g.processes,
      top: g.top,
    };
  }).sort((a, b) => b.rssBytes - a.rssBytes);

  const { totalBytes, usedBytes, availableBytes, usedPct } = usage.memory;
  return { at: usage.at, memory: { totalBytes, usedBytes, availableBytes, usedPct }, groups };
}));

/**
 * The live view: one SSH connection held open, a sample pushed every few
 * seconds over server-sent events.
 *
 * Polling would open a connection per sample — an SSH handshake every three
 * seconds per watcher — so the connection is kept and the samples are pushed
 * instead. The stream ends itself after a while; EventSource reconnects on its
 * own, which also means a watcher who walks away does not hold a session open
 * forever.
 */
const MAX_STREAMS = Number(process.env.STATS_MAX_STREAMS || 8);
// No one organisation may hold every slot and lock the others out.
const MAX_STREAMS_PER_ORG = Number(process.env.STATS_MAX_STREAMS_PER_ORG || 4);
const STREAM_MINUTES = Number(process.env.STATS_STREAM_MINUTES || 15);
let openStreams = 0;
const streamsByOrg = new Map(); // orgId → open live views

/**
 * Take a live-view slot, or null when the panel or the organisation is full.
 * The server's Live tab and a container page share the pool; whoever takes a
 * slot must call the returned release exactly once.
 */
function takeStreamSlot(orgId) {
  if (openStreams >= MAX_STREAMS || (streamsByOrg.get(orgId) || 0) >= MAX_STREAMS_PER_ORG) return null;
  openStreams += 1;
  streamsByOrg.set(orgId, (streamsByOrg.get(orgId) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openStreams = Math.max(0, openStreams - 1);
    const left = (streamsByOrg.get(orgId) || 1) - 1;
    if (left > 0) streamsByOrg.set(orgId, left); else streamsByOrg.delete(orgId);
  };
}

/** Open a server-sent events response. */
function startEvents(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Tells nginx, if the panel is behind one, not to buffer this.
    'X-Accel-Buffering': 'no',
  });
  res.write(`retry: 5000\n\n`);
  res.flushHeaders?.();
}

/**
 * One SSE stream over one held SSH session: `makeTick(conn)` is called once the
 * session is up and returns a function that produces one sample (or null to
 * send nothing this tick). Takes a live-view slot and always gives it back.
 */
async function sshEventStream(req, res, next, { minMs, maxMs, defaultMs, makeTick }) {
  let row;
  try {
    row = await getRow(req.params.id, req.orgId);
  } catch (err) {
    return next(err);
  }
  if (!row) return res.status(404).json({ error: 'Server not found' });
  // From here a slot is taken, so every path below has to give it back.
  const release = takeStreamSlot(req.orgId);
  if (!release) return res.status(429).json({ error: 'Too many live views are open at once. Close one and try again.' });
  try {
    const intervalMs = Math.max(minMs, Math.min(maxMs, Number(req.query.every) || defaultMs));
    startEvents(res);

    let open = true;
    const stop = () => { open = false; };
    req.on('close', stop);
    req.on('aborted', stop);

    const send = (event, payload) => {
      if (!open) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    const endAt = Date.now() + STREAM_MINUTES * 60000;

    try {
      await withConnection(connectionFromRow(row), async (conn) => {
        const tick = makeTick(conn, row);
        let failures = 0;

        while (open && Date.now() < endAt) {
          const started = Date.now();
          try {
            const sample = await tick();
            failures = 0;
            if (sample) send('sample', sample);
          } catch (err) {
            failures += 1;
            send('problem', { error: err.message });
            if (failures >= 3) break;
          }
          const wait = Math.max(0, intervalMs - (Date.now() - started));
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
      });
    } catch (err) {
      send('problem', { error: err.message, fatal: true });
    }

    send('end', { reason: open ? 'The live view timed out — it will reconnect.' : 'closed' });
    res.end();
  } catch (err) {
    // The stream's headers are long gone by now, so an error can only be said
    // down the stream itself — handing it to express would try to set them again.
    if (res.headersSent) {
      res.write(`event: problem\ndata: ${JSON.stringify({ error: err.message, fatal: true })}\n\n`);
      res.end();
    } else {
      next(err);
    }
  } finally {
    release();
  }
}

serversRouter.get('/:id/stats/stream', (req, res, next) => sshEventStream(req, res, next, {
  minMs: 2000, maxMs: 60000, defaultMs: 5000,
  makeTick: (conn, row) => {
    // The first sample says whether Docker is even there, so the expensive
    // `docker stats` call is skipped from then on when it is not.
    let withDocker = true;
    return async () => {
      const sample = await collectLiveStats(conn, row, { withDocker });
      withDocker = sample.docker.running;
      return sample;
    };
  },
}));

/**
 * The Network tab's live download / upload speed. Much lighter than the full
 * live view: one read of /proc/net/dev per tick, the rate worked out against
 * the tick before. The first tick is the baseline and sends nothing.
 */
serversRouter.get('/:id/network/speed/stream', (req, res, next) => sshEventStream(req, res, next, {
  minMs: 1000, maxMs: 10000, defaultMs: 2000,
  makeTick: (conn) => {
    let prev = null;
    return async () => {
      const now = await readNetCounters(conn);
      const sample = prev ? netSpeed(prev, now) : null;
      prev = now;
      return sample;
    };
  },
}));

/* ------------------------------------------- any container on the host */

/** start / stop / restart a container, whoever put it there. */
serversRouter.post('/:id/containers/:name/action', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const named = validateName(req.params.name, 'container name');
    if (named.error) return res.status(400).json({ error: named.error });
    const action = String(req.body.action || '');
    if (!CONTAINER_ACTIONS.includes(action)) {
      return res.status(400).json({ error: `action must be one of ${CONTAINER_ACTIONS.join(', ')}` });
    }

    try {
      const result = await withConnection(connectionFromRow(row), async (conn) => {
        await requireDocker(conn, row);
        return containerAction(conn, row, named.value, action);
      });
      await logActivity('server', row.id, `container_${action}`, `${action} ${named.value} on ${row.name} → ${result.state}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, dockerMissing: err instanceof DockerMissingError });
    }
  } catch (err) { next(err); }
});

/** Everything about one container: state, stats, ports, mounts, networks, processes, logs. */
serversRouter.get('/:id/containers/:name', serverRoute(async (conn, row, req) => {
  const named = validateName(req.params.name, 'container name');
  if (named.error) throw new Error(named.error);
  await requireDocker(conn, row);
  const container = await containerDetails(conn, row, named.value);
  // A container's command line often carries a password (redis --requirepass, say),
  // so only people who may change the server see it.
  if (!can(req.user, 'edit') && container.command) container.command = '•••••• (hidden — needs edit permission)';
  return { container };
}));

/** Remove a container that is not one of the panel's own. */
serversRouter.delete('/:id/containers/:name', serverRoute(async (conn, row, req) => {
  const named = validateName(req.params.name, 'container name');
  if (named.error) throw new Error(named.error);
  await requireDocker(conn, row);
  const volumes = req.body?.volumes === true;
  const result = await removeAnyContainer(conn, row, named.value, { volumes });
  await logActivity('server', row.id, 'container_removed', `Removed the container ${named.value} from ${row.name}${volumes ? ' with its anonymous volumes' : ''}`, 'warn');
  return result;
}));

serversRouter.get('/:id/containers/:name/logs', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const named = validateName(req.params.name, 'container name');
    if (named.error) return res.status(400).json({ error: named.error });
    try {
      const logs = await withConnection(connectionFromRow(row), async (conn) => {
        await requireDocker(conn, row);
        return containerLogs(conn, row, named.value, Number(req.query.tail) || 200);
      });
      res.json({ ok: true, name: named.value, logs });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  } catch (err) { next(err); }
});

/** Docker's timestamps drop trailing zeros; padded to nanoseconds they sort as text. */
const sortableTs = (ts) => String(ts || '').replace(/(?:\.(\d+))?Z$/, (_, frac = '') => `.${frac.padEnd(9, '0')}Z`);

/**
 * Keep following a container's output until the stream ends. `docker logs -f`
 * returns when the container stops, so a stop and start — or a restart — is
 * picked up again a few seconds later from the last line already sent, with no
 * line repeated.
 */
async function followContainer(conn, row, name, { tail, endAt, signal, send }) {
  let since = null;
  let failures = 0;
  while (!signal.aborted && Date.now() < endAt) {
    try {
      await followLogs(conn, row, name, {
        tail,
        since,
        seconds: (endAt - Date.now()) / 1000,
        signal,
        onLines: (lines) => {
          const last = since ? sortableTs(since) : null;
          const fresh = last ? lines.filter((l) => sortableTs(l.split(' ')[0]) > last) : lines;
          const ts = lines[lines.length - 1].split(' ')[0];
          if (/^\d{4}-\d\d-\d\dT/.test(ts)) since = ts;
          if (fresh.length) send('log', { lines: fresh });
        },
      });
      failures = 0;
    } catch (err) {
      failures += 1;
      send('problem', { error: err.message, source: 'logs' });
      if (failures >= 3) return;
    }
    if (signal.aborted) return;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 4000);
      signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    });
  }
}

/**
 * The container page's live feed: a stats `sample` every few seconds and its
 * output as `log` events as it is written, both over one SSH connection and
 * one live-view slot. Leaving the page closes the request, which closes the
 * log channel; the stream also ends itself after STATS_STREAM_MINUTES.
 */
serversRouter.get('/:id/containers/:name/stream', async (req, res, next) => {
  let row;
  try {
    row = await getRow(req.params.id, req.orgId);
  } catch (err) {
    return next(err);
  }
  if (!row) return res.status(404).json({ error: 'Server not found' });
  const named = validateName(req.params.name, 'container name');
  if (named.error) return res.status(400).json({ error: named.error });
  const release = takeStreamSlot(req.orgId);
  if (!release) return res.status(429).json({ error: 'Too many live views are open at once. Close one and try again.' });

  try {
    const intervalMs = Math.max(2000, Math.min(60000, Number(req.query.every) || 3000));
    const tail = Math.max(1, Math.min(2000, Number(req.query.tail) || 200));
    startEvents(res);

    const stopLogs = new AbortController();
    let open = true;
    req.on('close', () => { open = false; stopLogs.abort(); });
    const send = (event, payload) => {
      if (open) res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    const endAt = Date.now() + STREAM_MINUTES * 60000;
    try {
      await withConnection(connectionFromRow(row), async (conn) => {
        const logs = followContainer(conn, row, named.value, {
          tail, endAt, signal: stopLogs.signal, send,
        });

        let failures = 0;
        while (open && Date.now() < endAt) {
          const started = Date.now();
          try {
            const sample = await collectContainerStats(conn, row, [named.value]);
            failures = 0;
            send('sample', { ...sample, usage: appUsage(sample.containers, sample.host) });
          } catch (err) {
            failures += 1;
            send('problem', { error: err.message, source: 'stats' });
            if (failures >= 3) break;
          }
          await new Promise((resolve) => setTimeout(resolve, Math.max(0, intervalMs - (Date.now() - started))));
        }
        stopLogs.abort();
        await logs;
      });
    } catch (err) {
      send('problem', { error: err.message, fatal: true });
    }
    send('end', { reason: open ? 'The live view timed out — it will reconnect.' : 'closed' });
    res.end();
  } catch (err) {
    if (res.headersSent) {
      res.write(`event: problem\ndata: ${JSON.stringify({ error: err.message, fatal: true })}\n\n`);
      res.end();
    } else {
      next(err);
    }
  } finally {
    release();
  }
});

/**
 * A download the server packs first. Until the first byte goes out an error is
 * an ordinary JSON 400; after that the only way to say so is to cut the transfer.
 */
function downloadRoute(prepare) {
  return async (req, res, next) => {
    try {
      const row = await getRow(req.params.id, req.orgId);
      if (!row) return res.status(404).json({ error: 'Server not found' });
      try {
        await withConnection(connectionFromRow(row), async (conn) => {
          const file = await prepare(conn, row, req);
          res.setHeader('Content-Disposition', `attachment; filename="${file.fileName.replace(/["\\\r\n]/g, '_')}"`);
          if (file.text !== undefined) {
            res.setHeader('Content-Type', file.contentType || 'text/plain; charset=utf-8');
            res.end(file.text);
          } else {
            res.setHeader('Content-Type', 'application/gzip');
            if (file.size) res.setHeader('Content-Length', String(file.size));
            await sendTempFile(conn, row, file.tmp, res);
            res.end();
          }
          await logActivity('server', row.id, file.activity, `${file.summary} from ${row.name}`);
        });
      } catch (err) {
        if (res.headersSent) return res.destroy(err);
        res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
      }
    } catch (err) { next(err); }
  };
}

const containerNamed = (req) => {
  const named = validateName(req.params.name, 'container name');
  if (named.error) throw new Error(named.error);
  return named.value;
};

/** The container as a docker-compose.yml — environment values included, so `edit` only. */
serversRouter.get('/:id/containers/:name/compose', requirePermission('edit'), downloadRoute(async (conn, row, req) => {
  const name = containerNamed(req);
  return {
    fileName: `${name}.docker-compose.yml`,
    contentType: 'application/yaml; charset=utf-8',
    text: await containerCompose(conn, row, name),
    activity: 'container_compose_downloaded',
    summary: `Downloaded the compose file of ${name}`,
  };
}));

/** This container only: compose file, inspect and every named volume, as one .tar.gz. */
serversRouter.get('/:id/containers/:name/backup', requirePermission('edit'), downloadRoute(async (conn, row, req) => {
  const name = containerNamed(req);
  const pause = req.query.pause === '1';
  const file = await prepareContainerBackup(conn, row, name, { pause });
  const vols = file.volumes.length;
  return {
    ...file,
    activity: 'container_backup_downloaded',
    summary: `Downloaded a backup of ${name}${vols ? ` with ${vols} volume${vols === 1 ? '' : 's'}` : ''}${pause ? ' (paused while copying)' : ''}`,
  };
}));

/* -------------------------------------------------------------- nginx */

/** nginx, its sites and its certificates — everything the tab draws. */
serversRouter.get('/:id/nginx', serverRoute(async (conn, row) => ({
  nginx: await nginxState(conn, row),
})));

serversRouter.post('/:id/nginx/install', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const what = req.body.what === 'certbot' ? 'certbot' : 'nginx';
    try {
      const result = await withConnection(connectionFromRow(row),
        (conn) => (what === 'certbot' ? installCertbot(conn, row) : installNginx(conn, row)));
      await logActivity('server', row.id, `${what}_installed`,
        `Installed ${what} on ${row.name}${result.version ? ` (${result.version})` : ''}`);
      res.status(201).json({ ok: true, what, ...result });
    } catch (err) {
      await logActivity('server', row.id, `${what}_install_failed`, `${row.name}: ${err.message}`, 'error');
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/** reload / restart / start / stop / test. */
serversRouter.post('/:id/nginx/action', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const action = String(req.body.action || '');
    try {
      const result = await withConnection(connectionFromRow(row), (conn) => nginxAction(conn, row, action));
      await logActivity('server', row.id, `nginx_${action}`, `nginx ${action} on ${row.name}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/* ----------------------------------------------------- nginx: upstreams */

const describeUpstream = (spec) => `${spec.name} → ${spec.servers.map((s) => s.address).join(', ')}`;

/** Add an upstream. */
serversRouter.post('/:id/nginx/upstreams', serverRoute(async (conn, row, req) => {
  const { value, error } = validateUpstream(req.body);
  if (error) throw new Error(error);
  const result = await saveUpstream(conn, row, { spec: value });
  await logActivity('server', row.id, 'nginx_upstream_created', `Added nginx upstream ${describeUpstream(value)} on ${row.name}`);
  return result;
}));

/** Change an upstream — its servers, ports, weights and balancing — where it is. */
serversRouter.put('/:id/nginx/upstreams/:name', serverRoute(async (conn, row, req) => {
  const { value, error } = validateUpstream(req.body);
  if (error) throw new Error(error);
  const result = await saveUpstream(conn, row, { spec: value, originalName: req.params.name, file: req.body.file });
  await logActivity('server', row.id, 'nginx_upstream_updated', `Changed nginx upstream ${describeUpstream(value)} on ${row.name}`);
  return result;
}));

serversRouter.delete('/:id/nginx/upstreams/:name', serverRoute(async (conn, row, req) => {
  const result = await deleteUpstream(conn, row, req.params.name);
  await logActivity('server', row.id, 'nginx_upstream_deleted', `Removed nginx upstream ${req.params.name} from ${row.name}`, 'warn');
  return result;
}));

/* --------------------------------------------------------- nginx: sites */

/**
 * Turn the add/edit form into a vhost.
 *
 * `config` sent on its own is the file exactly as typed — that is how a site
 * nginx already had, or one certbot has rewritten, stays editable without the
 * panel insisting on its own shape.
 */
function siteFromBody(body) {
  const domains = [];
  for (const raw of String(body.domains || '').split(/[\s,]+/).filter(Boolean)) {
    const checked = validateDomain(raw);
    if (checked.error) return { error: checked.error };
    if (!domains.includes(checked.value)) domains.push(checked.value);
  }
  if (!domains.length) return { error: 'Give at least one domain for this site' };
  if (domains.length > 20) return { error: 'That is more domains than one site should carry' };

  const named = validateSiteName(body.name || domains[0]);
  if (named.error) return { error: named.error };

  // Raw editing wins: what is in the box is what is written.
  if (typeof body.config === 'string' && body.config.trim()) {
    if (body.config.length > 200000) return { error: 'That configuration is too long' };
    return { value: { name: named.value, domains, content: body.config.replace(/\r\n/g, '\n') } };
  }

  const kind = body.kind === 'static' ? 'static' : 'proxy';
  const spec = {
    name: named.value,
    domains,
    kind,
    spa: body.spa === true || body.spa === 'true',
    websockets: body.websockets === undefined ? true : (body.websockets === true || body.websockets === 'true'),
    maxBodySize: /^\d{1,4}[kmg]$/i.test(String(body.max_body_size || '')) ? String(body.max_body_size).toLowerCase() : '25m',
  };

  if (kind === 'static') {
    const root = String(body.root || '').trim();
    if (!/^\/[A-Za-z0-9._/-]{1,190}$/.test(root)) {
      return { error: 'The folder to serve must be an absolute path such as /var/www/example.com' };
    }
    spec.root = root.replace(/\/+$/, '');
  } else {
    const target = String(body.upstream || '').trim();
    const port = Number(body.port);
    if (target) {
      if (!/^https?:\/\/[A-Za-z0-9._-]+(:\d{1,5})?(\/[A-Za-z0-9._~/-]*)?$/.test(target)) {
        return { error: 'What it proxies to must look like http://127.0.0.1:3000' };
      }
      spec.upstream = target;
    } else {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { error: 'Give the port on this server that the site should be proxied to' };
      }
      spec.upstream = `http://127.0.0.1:${port}`;
    }
  }

  return { value: { name: spec.name, domains, content: buildSiteConfig(spec) } };
}

/** Add a domain. */
serversRouter.post('/:id/nginx/sites', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });

    const { value, error } = siteFromBody(req.body);
    if (error) return res.status(400).json({ error });

    try {
      const result = await withConnection(connectionFromRow(row), async (conn) => writeSite(conn, row, {
        name: value.name,
        content: value.content,
        enable: req.body.enabled !== false,
        mustBeNew: true,
      }));
      await logActivity('server', row.id, 'nginx_site_created',
        `Added ${value.domains.join(', ')} to nginx on ${row.name}`);
      res.status(201).json({ ok: true, ...result, domains: value.domains });
    } catch (err) {
      await logActivity('server', row.id, 'nginx_site_failed', `${value.name} on ${row.name}: ${err.message}`, 'error');
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/** The file as it stands, for the edit box. */
serversRouter.get('/:id/nginx/sites/:name', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const named = validateSiteName(req.params.name);
    if (named.error) return res.status(400).json({ error: named.error });
    try {
      res.json({ ok: true, ...(await withConnection(connectionFromRow(row), (conn) => readSite(conn, row, named.value))) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  } catch (err) { next(err); }
});

/** Edit a domain — the whole file, or the form's fields again. */
serversRouter.put('/:id/nginx/sites/:name', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const named = validateSiteName(req.params.name);
    if (named.error) return res.status(400).json({ error: named.error });

    // Switching a site on or off changes nothing inside the file.
    if (req.body.enabled !== undefined && !req.body.config && !req.body.domains) {
      try {
        const result = await withConnection(connectionFromRow(row),
          (conn) => toggleSite(conn, row, named.value, req.body.enabled === true || req.body.enabled === 'true'));
        await logActivity('server', row.id, 'nginx_site_toggled',
          `${result.enabled ? 'Enabled' : 'Disabled'} ${named.value} on ${row.name}`);
        return res.json({ ok: true, ...result });
      } catch (err) {
        return res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
      }
    }

    const { value, error } = siteFromBody({ ...req.body, name: named.value });
    if (error) return res.status(400).json({ error });

    try {
      const result = await withConnection(connectionFromRow(row), (conn) => writeSite(conn, row, {
        name: named.value,
        content: value.content,
        enable: req.body.enabled !== false,
      }));
      await logActivity('server', row.id, 'nginx_site_updated', `Updated ${named.value} in nginx on ${row.name}`);
      res.json({ ok: true, ...result, domains: value.domains });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/** Remove a domain. The certificate, if it has one, is left alone. */
serversRouter.delete('/:id/nginx/sites/:name', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const named = validateSiteName(req.params.name);
    if (named.error) return res.status(400).json({ error: named.error });
    try {
      const result = await withConnection(connectionFromRow(row), (conn) => removeSite(conn, row, named.value));
      await logActivity('server', row.id, 'nginx_site_removed', `Removed ${named.value} from nginx on ${row.name}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/* -------------------------------------------------------- nginx: SSL */

/** Ask Let's Encrypt for a certificate and let certbot put it into the vhost. */
serversRouter.post('/:id/nginx/ssl', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });

    const domains = [];
    for (const raw of String(req.body.domains || '').split(/[\s,]+/).filter(Boolean)) {
      const checked = validateDomain(raw);
      if (checked.error) return res.status(400).json({ error: checked.error });
      if (!domains.includes(checked.value)) domains.push(checked.value);
    }
    if (!domains.length) return res.status(400).json({ error: 'Pick the domain to get a certificate for' });

    const email = String(req.body.email || '').trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: `"${email}" is not an email address` });
    }

    try {
      const result = await withConnection(connectionFromRow(row), (conn) => issueCertificate(conn, row, {
        domains,
        email,
        redirect: req.body.redirect !== false,
        staging: req.body.staging === true || req.body.staging === 'true',
      }));
      await logActivity('server', row.id, 'ssl_issued', `Issued a certificate for ${domains.join(', ')} on ${row.name}`);
      res.status(201).json({ ok: true, ...result });
    } catch (err) {
      await logActivity('server', row.id, 'ssl_failed', `${domains.join(', ')} on ${row.name}: ${err.message}`, 'error');
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/** Renew everything due, or one certificate. */
serversRouter.post('/:id/nginx/ssl/renew', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const certName = req.body.cert_name ? String(req.body.cert_name).trim() : null;
    if (certName && !/^[A-Za-z0-9][A-Za-z0-9._*-]{0,120}$/.test(certName)) {
      return res.status(400).json({ error: 'That is not a certificate on this server' });
    }
    try {
      const result = await withConnection(connectionFromRow(row), (conn) => renewCertificates(conn, row, {
        certName,
        force: req.body.force === true || req.body.force === 'true',
      }));
      await logActivity('server', row.id, 'ssl_renewed',
        `Renewal run on ${row.name}${certName ? ` for ${certName}` : ''} — ${result.upToDate ? 'nothing was due' : 'certificates renewed'}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, detail: err.cause || null });
    }
  } catch (err) { next(err); }
});

/* ------------------------------------------------------- nginx: logs */

/** The access and error logs, analysed — with findings and fixes. */
serversRouter.get('/:id/nginx/logs', serverRoute(async (conn, row, req) => ({
  report: await nginxLogReport(conn, row, { lines: Number(req.query.lines) || 20000 }),
})));

/** Add the analyzer's log format (and an empty blocklist) to nginx. */
serversRouter.post('/:id/nginx/logs/analyzer', serverRoute(async (conn, row) => {
  const result = await installAnalyzer(conn, row);
  await logActivity('server', row.id, 'nginx_logs_installed', `Installed the nginx log analyzer on ${row.name}`);
  return result;
}));

serversRouter.delete('/:id/nginx/logs/analyzer', serverRoute(async (conn, row) => {
  const result = await removeAnalyzer(conn, row);
  await logActivity('server', row.id, 'nginx_logs_removed', `Removed the nginx log analyzer from ${row.name}`, 'warn');
  return result;
}));

/** The addresses as sent, each checked; one bad one refuses the lot. */
function blockTargets(body, { forUnblock = false } = {}) {
  const list = (Array.isArray(body.ips) ? body.ips : [body.ip]).map((v) => String(v || '').trim()).filter(Boolean);
  if (!list.length) throw new Error('Give at least one IP address');
  if (list.length > 500) throw new Error('At most 500 addresses at a time');
  return list.map((ip) => {
    // Unblocking takes anything well-formed, so a range added by hand can still be taken out.
    if (forUnblock) {
      const parsed = parseCidr(ip);
      if (!parsed) throw new Error(`"${ip.slice(0, 60)}" is not an IP address or range`);
      return parsed.text;
    }
    const { value, error } = validateBlockTarget(ip);
    if (error) throw new Error(error);
    return value;
  });
}

serversRouter.post('/:id/nginx/logs/blocklist', serverRoute(async (conn, row, req) => {
  const ips = blockTargets(req.body);
  const result = await blockIps(conn, row, ips, String(req.body.note || '').slice(0, 120));
  if (result.added.length) {
    await logActivity('server', row.id, 'nginx_ip_blocked',
      `Blocked ${result.added.length} IP(s) in nginx on ${row.name}: ${result.added.slice(0, 10).join(', ')}${result.added.length > 10 ? '…' : ''}`, 'warn');
  }
  return result;
}));

serversRouter.delete('/:id/nginx/logs/blocklist', serverRoute(async (conn, row, req) => {
  const ips = blockTargets(req.body, { forUnblock: true });
  const result = await unblockIps(conn, row, ips);
  if (result.removed.length) {
    await logActivity('server', row.id, 'nginx_ip_unblocked', `Unblocked ${result.removed.join(', ')} in nginx on ${row.name}`);
  }
  return result;
}));

/** fail2ban with its nginx jails, so repeat offenders are banned without anyone watching. */
serversRouter.post('/:id/nginx/logs/fail2ban', serverRoute(async (conn, row) => {
  const result = await installFail2ban(conn, row);
  await logActivity('server', row.id, 'fail2ban_installed', `fail2ban set up on ${row.name} with jails: ${result.jails.join(', ') || 'none'}`);
  return result;
}));

/* ------------------------------------------------ ad-hoc command (read) */

serversRouter.post('/:id/exec', async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    const command = (req.body.command || '').trim();
    if (!command) return res.status(400).json({ error: 'command is required' });
    try {
      const result = await withConnection(connectionFromRow(row), (conn) => exec(conn, command));
      await logActivity('server', row.id, 'exec', logSnippet(command));
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  } catch (err) { next(err); }
});

/* ---------------------------------------------------------------- files */

/*
 * The Storage tab's file manager. Listing is open to anyone who can see the
 * server; reading a file's contents or downloading needs "edit", because the
 * files worth reading (.env, keys, configs) are the secrets. Changes need
 * create / edit / delete as usual.
 */

serversRouter.get('/:id/files', serverRoute(async (conn, row, req) => listDir(conn, row, req.query.path || '/')));

serversRouter.get('/:id/files/content', requirePermission('edit'), serverRoute(async (conn, row, req) => readFile(conn, row, req.query.path)));

serversRouter.get('/:id/files/download', requirePermission('edit'), async (req, res, next) => {
  try {
    const row = await getRow(req.params.id, req.orgId);
    if (!row) return res.status(404).json({ error: 'Server not found' });
    try {
      await withConnection(connectionFromRow(row), (conn) => downloadTo(conn, row, req.query.path, res, {
        onInfo: ({ name, size }) => {
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/["\\r\n]/g, '_')}"`);
          if (size) res.setHeader('Content-Length', String(size));
        },
      }));
      await logActivity('server', row.id, 'file_downloaded', `Downloaded ${req.query.path} from ${row.name}`);
      res.end();
    } catch (err) {
      if (res.headersSent) return res.destroy(err);
      res.status(400).json({ ok: false, error: err.message });
    }
  } catch (err) { next(err); }
});

/** A change to the filesystem, logged as what it did. */
const fileChange = (action, handler) => serverRoute(async (conn, row, req) => {
  const result = await handler(conn, row, req.body || {});
  await logActivity('server', row.id, `file_${action}`, `${result.summary} on ${row.name}`, action === 'deleted' ? 'warn' : 'info');
  return result;
});

serversRouter.put('/:id/files/content', fileChange('edited', async (conn, row, b) => {
  const r = await writeFile(conn, row, b.path, b.content);
  return { ...r, summary: `Saved ${r.path}` };
}));
serversRouter.post('/:id/files/folder', fileChange('folder_created', async (conn, row, b) => {
  const r = await makeFolder(conn, row, b.dir, b.name);
  return { ...r, summary: `Created the folder ${r.path}` };
}));
serversRouter.post('/:id/files/file', fileChange('created', async (conn, row, b) => {
  const r = await makeFile(conn, row, b.dir, b.name);
  return { ...r, summary: `Created ${r.path}` };
}));
serversRouter.post('/:id/files/upload', fileChange('uploaded', async (conn, row, b) => {
  const r = await uploadFile(conn, row, b.dir, b.name, b.data, { overwrite: b.overwrite === true });
  return { ...r, summary: `Uploaded ${r.path} (${r.size} bytes)` };
}));
serversRouter.put('/:id/files/move', fileChange('moved', async (conn, row, b) => {
  const r = await move(conn, row, b.from, b.to);
  return { ...r, summary: `Moved ${r.from} to ${r.to}` };
}));
serversRouter.post('/:id/files/copy', fileChange('copied', async (conn, row, b) => {
  const r = await copy(conn, row, b.from, b.to);
  return { ...r, summary: `Copied ${r.from} to ${r.to}` };
}));
serversRouter.put('/:id/files/permissions', fileChange('permissions', async (conn, row, b) => {
  const r = await setPermissions(conn, row, b.path, { mode: b.mode, owner: b.owner, group: b.group, recursive: b.recursive === true });
  return { ...r, summary: `Changed ${[b.mode && `mode ${b.mode}`, (b.owner || b.group) && `owner ${b.owner || ''}${b.group ? `:${b.group}` : ''}`].filter(Boolean).join(', ')} of ${r.path}${b.recursive ? ' (recursively)' : ''}` };
}));
serversRouter.post('/:id/files/extract', fileChange('extracted', async (conn, row, b) => {
  const r = await extract(conn, row, b.path);
  return { ...r, summary: `Extracted ${r.path} into ${r.into}` };
}));
serversRouter.delete('/:id/files', fileChange('deleted', async (conn, row, b) => {
  const r = await remove(conn, row, b.path);
  return { ...r, summary: `Deleted ${r.path}` };
}));
