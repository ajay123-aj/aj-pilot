/**
 * Catalog installs, running in the background.
 *
 * An install can take minutes (pulling an image, apt, get.docker.com), far
 * longer than anyone should stare at a spinner in a popup. The route checks
 * everything that can fail fast, hands the slow part to `startJob`, and
 * answers at once; the browser then follows the job by polling.
 *
 * Jobs are kept in memory only: what a finished container install printed is
 * also stored on its `installations` row, and a restart loses the rest (see
 * docs/08 L11).
 */

import crypto from 'node:crypto';
import { run } from '../db/index.js';

const KEEP_FINISHED_MS = 30 * 60000;
const MAX_LOG = 200_000;

/** id → job. */
const jobs = new Map();

function prune() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.status !== 'running' && now - job.finishedAtMs > KEEP_FINISHED_MS) jobs.delete(id);
  }
}

/** A job as the browser may see it: everything but the log text. */
export function publicJob(job) {
  return {
    id: job.id,
    kind: job.kind,
    label: job.label,
    icon: job.icon,
    host: job.host,
    serverId: job.serverId,
    serverName: job.serverName,
    installId: job.installId,
    name: job.name,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    lastLine: job.lastLine,
    error: job.error,
    dockerMissing: job.dockerMissing,
    result: job.result,
  };
}

/**
 * Register a job and run `work(log)` without waiting for it.
 * `log(text)` appends output; `work` resolves to the job's result, or throws.
 */
export function startJob(meta, work) {
  prune();
  const job = {
    id: crypto.randomUUID(),
    orgId: meta.orgId,
    serverId: meta.serverId,
    serverName: meta.serverName,
    kind: meta.kind,
    label: meta.label,
    icon: meta.icon || '📦',
    host: Boolean(meta.host),
    name: meta.name || null,
    installId: meta.installId || null,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    finishedAtMs: 0,
    log: '',
    // Text that has not ended in a newline yet, held back so a marker split over two chunks is still caught.
    pending: '',
    lastLine: '',
    error: null,
    dockerMissing: false,
    result: null,
  };
  jobs.set(job.id, job);

  const keep = (line) => {
    // The scripts' own "@@@state" / "@@@logs" section markers mean nothing to a person.
    if (/^@@@\w*\s*$/.test(line)) return;
    job.log += `${line}\n`;
    if (job.log.length > MAX_LOG) job.log = job.log.slice(job.log.length - MAX_LOG);
    if (line.trim()) job.lastLine = line.trim().slice(0, 300);
  };
  const log = (text) => {
    const parts = (job.pending + String(text).replace(/\r(?!\n)/g, '\n').replace(/\r\n/g, '\n')).split('\n');
    job.pending = parts.pop();
    parts.forEach(keep);
  };
  const flush = () => {
    if (job.pending) keep(job.pending);
    job.pending = '';
  };

  Promise.resolve()
    .then(() => work(log))
    .then((result) => {
      flush();
      job.result = result || {};
      job.status = 'done';
    }, (err) => {
      flush();
      job.error = err?.message || String(err);
      job.dockerMissing = Boolean(err?.dockerMissing);
      keep(`✗ ${job.error}`);
      job.status = 'failed';
    })
    .finally(() => {
      job.finishedAtMs = Date.now();
      job.finishedAt = new Date(job.finishedAtMs).toISOString();
    });

  return job;
}

/** This organisation's jobs, newest first; `serverId` narrows to one server. */
export function listJobs(orgId, serverId = null) {
  prune();
  return [...jobs.values()]
    .filter((j) => j.orgId === orgId && (serverId === null || j.serverId === serverId))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export function getJob(orgId, id) {
  prune();
  const job = jobs.get(String(id));
  return job && job.orgId === orgId ? job : null;
}

/** Is this service already being installed on this server? */
export function runningJob(orgId, serverId, kind) {
  return [...jobs.values()].find((j) => j.orgId === orgId && j.serverId === serverId && j.kind === kind && j.status === 'running') || null;
}

/** Forget a finished job. Returns false while it is still running. */
export function dismissJob(orgId, id) {
  const job = getJob(orgId, id);
  if (!job) return null;
  if (job.status === 'running') return false;
  jobs.delete(job.id);
  return true;
}

/** At boot: an install that was running when the panel stopped can no longer be followed. */
export async function markInterruptedInstalls() {
  await run("UPDATE installations SET status = 'error', last_error = ? WHERE status = 'installing'",
    ['The panel restarted while this was installing. Check the server\'s Docker tab, and install again if it is not there.']);
}
