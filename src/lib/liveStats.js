/**
 * Live statistics for one server.
 *
 * Everything here is one sample: the script reads /proc twice a second apart,
 * so rates — CPU busy, network throughput, disk I/O — are worked out on the
 * machine itself rather than guessed at from single readings. Docker is asked
 * for its own numbers in the same pass when it is there.
 *
 * The panel holds one SSH connection open and takes a sample every few seconds,
 * which is what makes this cheap enough to watch.
 */

import { exec, rootExec } from './ssh.js';
import { splitSections } from './systemInfo.js';
import { VIRTUAL_IFACE } from './ipConfig.js';

const lines = (t) => String(t || '').split('\n').map((l) => l.trim()).filter(Boolean);
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** How long the two readings are apart. Rates are divided by this. */
const GAP_SECONDS = 1;

/** What counts as bad enough to say so. */
export const THRESHOLDS = {
  cpuWarn: 75, cpuCritical: 90,
  memoryWarn: 80, memoryCritical: 92,
  swapWarn: 50,
  diskWarn: 80, diskCritical: 90,
  loadWarn: 2, loadCritical: 4, // per core
  iowaitWarn: 25,
};

/**
 * One sample. `withDocker` is off when the server has no Docker, so the
 * expensive `docker stats` call is not made on every tick for nothing.
 */
export async function collectLiveStats(conn, server, { withDocker = true } = {}) {
  const script = `export LC_ALL=C
echo '@@@cpu1'
grep '^cpu' /proc/stat
echo '@@@net1'
cat /proc/net/dev
echo '@@@disk1'
cat /proc/diskstats 2>/dev/null
sleep ${GAP_SECONDS}
echo '@@@cpu2'
grep '^cpu' /proc/stat
echo '@@@net2'
cat /proc/net/dev
echo '@@@disk2'
cat /proc/diskstats 2>/dev/null
echo '@@@mem'
cat /proc/meminfo
echo '@@@load'
cat /proc/loadavg
nproc 2>/dev/null || echo 1
echo '@@@uptime'
cat /proc/uptime
echo '@@@df'
df -PB1 -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null | tail -n +2
echo '@@@proccpu'
ps -eo pid,pcpu,pmem,user:16,comm --sort=-pcpu 2>/dev/null | head -n 7 | tail -n +2
echo '@@@procmem'
ps -eo pid,pcpu,pmem,user:16,comm --sort=-pmem 2>/dev/null | head -n 7 | tail -n +2
echo '@@@sessions'
who 2>/dev/null | wc -l
echo '@@@docker'
if command -v docker >/dev/null 2>&1; then
  if docker info >/dev/null 2>&1; then echo "state=running"; else echo "state=stopped"; fi
else
  echo "state=absent"
fi
${withDocker ? `echo '@@@dockerps'
docker ps -a --format '{{.Names}}\\t{{.State}}\\t{{.Status}}\\t{{.Image}}\\t{{.Ports}}\\t{{.RunningFor}}' 2>/dev/null
echo '@@@dockerstats'
docker stats --no-stream --format '${DOCKER_STATS_FORMAT}' 2>/dev/null` : ''}
echo '@@@done'
echo ok`;

  // Reading /proc and asking Docker both work as root; a non-root user with
  // docker group access would also do, but root is what the panel already has.
  const result = await rootExec(conn, server, script, { timeout: 45000 });
  const s = splitSections(result.stdout);
  if (!s.done) {
    throw new Error('Could not read live statistics from this server: '
      + `${(result.stderr || result.stdout || '').trim().slice(0, 200) || 'the probe returned nothing'}`);
  }

  const cpu = cpuDelta(s.cpu1, s.cpu2);
  const memory = memoryOf(s.mem);
  const load = loadOf(s.load);
  const disks = disksOf(s.df);
  const network = networkDelta(s.net1, s.net2);
  const diskIo = diskDelta(s.disk1, s.disk2);
  const docker = dockerOf(s, withDocker);

  const sample = {
    at: new Date().toISOString(),
    cpu,
    memory,
    load,
    disks,
    network,
    diskIo,
    uptimeSeconds: Math.round(num(lines(s.uptime)[0]?.split(/\s+/)[0])),
    sessions: num(lines(s.sessions)[0]),
    topCpu: processesOf(s.proccpu),
    topMemory: processesOf(s.procmem),
    docker,
  };

  sample.alerts = alertsFor(sample);
  sample.worst = sample.alerts.some((a) => a.level === 'critical') ? 'critical'
    : sample.alerts.length ? 'warning' : 'ok';
  return sample;
}

/* --------------------------------------------------------------- CPU */

const cpuLine = (line) => {
  const [name, ...rest] = line.split(/\s+/);
  const v = rest.map(num);
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = v;
  return {
    name,
    idle: idle + iowait,
    total: user + nice + system + idle + iowait + irq + softirq + steal,
    iowait,
    steal,
    busy: user + nice + system + irq + softirq + steal,
  };
};

/** Busy percentage between the two readings, overall and per core. */
function cpuDelta(before, after) {
  const first = new Map(lines(before).map((l) => [l.split(/\s+/)[0], cpuLine(l)]));
  const cores = [];
  let overall = { usedPct: 0, iowaitPct: 0, stealPct: 0 };

  for (const line of lines(after)) {
    const now = cpuLine(line);
    const then = first.get(now.name);
    if (!then) continue;

    const total = now.total - then.total;
    if (total <= 0) continue;
    const used = Math.max(0, Math.min(100, round1(((now.busy - then.busy) / total) * 100)));

    if (now.name === 'cpu') {
      overall = {
        usedPct: used,
        iowaitPct: Math.max(0, round1(((now.iowait - then.iowait) / total) * 100)),
        stealPct: Math.max(0, round1(((now.steal - then.steal) / total) * 100)),
      };
    } else {
      cores.push({ core: Number(now.name.replace('cpu', '')), usedPct: used });
    }
  }

  cores.sort((a, b) => a.core - b.core);
  return { ...overall, cores };
}

/* ------------------------------------------------------------ memory */

function memoryOf(text) {
  const kb = {};
  for (const line of lines(text)) {
    const m = /^(\w+):\s+(\d+)/.exec(line);
    if (m) kb[m[1]] = Number(m[2]);
  }
  const total = (kb.MemTotal || 0) * 1024;
  // MemAvailable is what can actually be handed out, which is not the same as free.
  const available = (kb.MemAvailable ?? ((kb.MemFree || 0) + (kb.Cached || 0) + (kb.Buffers || 0))) * 1024;
  const used = Math.max(0, total - available);
  const swapTotal = (kb.SwapTotal || 0) * 1024;
  const swapUsed = Math.max(0, swapTotal - (kb.SwapFree || 0) * 1024);

  return {
    totalBytes: total,
    usedBytes: used,
    availableBytes: available,
    cachedBytes: (kb.Cached || 0) * 1024,
    buffersBytes: (kb.Buffers || 0) * 1024,
    usedPct: total ? round1((used / total) * 100) : 0,
    swapTotalBytes: swapTotal,
    swapUsedBytes: swapUsed,
    swapUsedPct: swapTotal ? round1((swapUsed / swapTotal) * 100) : 0,
  };
}

/* -------------------------------------------------------------- load */

function loadOf(text) {
  const rows = lines(text);
  const parts = (rows[0] || '').split(/\s+/);
  const cores = Math.max(1, num(rows[1]) || 1);
  const one = num(parts[0]);
  const running = /^(\d+)\/(\d+)$/.exec(parts[3] || '');
  return {
    one,
    five: num(parts[1]),
    fifteen: num(parts[2]),
    cores,
    perCore: round2(one / cores),
    runnable: running ? Number(running[1]) : null,
    processes: running ? Number(running[2]) : null,
  };
}

/* ------------------------------------------------------------- disks */

function disksOf(text) {
  return lines(text).map((line) => {
    const parts = line.split(/\s+/);
    if (parts.length < 6) return null;
    const [device, size, used, available, capacity, ...mount] = parts;
    return {
      device,
      mount: mount.join(' '),
      sizeBytes: num(size),
      usedBytes: num(used),
      availableBytes: num(available),
      usedPct: num(String(capacity).replace('%', '')),
    };
  }).filter(Boolean).filter((d) => d.sizeBytes > 0);
}

/* ----------------------------------------------------------- network */

/*
 * The Network tab's live speed. Unlike a full sample this reads the counters
 * once per tick and works the rate out against the previous tick, using the
 * machine's own uptime as the clock so SSH latency does not skew it.
 * /proc/net/dev is world-readable, so no root is needed.
 */
export async function readNetCounters(conn) {
  const result = await exec(conn, "LC_ALL=C; echo '@@@net'; cat /proc/net/dev; echo '@@@uptime'; cat /proc/uptime; echo '@@@done'", { timeout: 15000 });
  const s = splitSections(result.stdout);
  if (s.net === undefined || s.uptime === undefined) {
    throw new Error('Could not read the network counters from this server: '
      + `${(result.stderr || result.stdout || '').trim().slice(0, 200) || 'the probe returned nothing'}`);
  }
  const counters = new Map();
  for (const [iface, c] of netTotals(s.net)) if (!VIRTUAL_IFACE.test(iface)) counters.set(iface, c);
  return { uptime: num(lines(s.uptime)[0]?.split(/\s+/)[0]), counters };
}

/** Download (rx) and upload (tx) per second between two readings of readNetCounters. */
export function netSpeed(prev, next) {
  const seconds = next.uptime - prev.uptime;
  const interfaces = [];
  let rx = 0;
  let tx = 0;
  for (const [iface, now] of next.counters) {
    const then = prev.counters.get(iface);
    // A new interface, or a counter that went backwards (reset), has no rate this tick.
    const ok = then && seconds > 0;
    const rxRate = ok && now.rx >= then.rx ? Math.round((now.rx - then.rx) / seconds) : 0;
    const txRate = ok && now.tx >= then.tx ? Math.round((now.tx - then.tx) / seconds) : 0;
    rx += rxRate;
    tx += txRate;
    interfaces.push({ iface, rxBytesPerSec: rxRate, txBytesPerSec: txRate, rxTotal: now.rx, txTotal: now.tx });
  }
  interfaces.sort((a, b) => a.iface.localeCompare(b.iface));
  return {
    at: new Date().toISOString(),
    intervalSeconds: Math.round(Math.max(0, seconds) * 100) / 100,
    rxBytesPerSec: rx,
    txBytesPerSec: tx,
    interfaces,
  };
}

const netTotals = (text) => {
  const out = new Map();
  for (const line of lines(text)) {
    const m = /^([\w.@:-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const iface = m[1];
    if (iface === 'lo') continue;
    const v = m[2].split(/\s+/).map(num);
    out.set(iface, { rx: v[0] || 0, tx: v[8] || 0 });
  }
  return out;
};

function networkDelta(before, after) {
  const first = netTotals(before);
  const interfaces = [];
  let rx = 0;
  let tx = 0;

  for (const [iface, now] of netTotals(after)) {
    const then = first.get(iface);
    if (!then) continue;
    const rxRate = Math.max(0, Math.round((now.rx - then.rx) / GAP_SECONDS));
    const txRate = Math.max(0, Math.round((now.tx - then.tx) / GAP_SECONDS));
    rx += rxRate;
    tx += txRate;
    interfaces.push({ iface, rxBytesPerSec: rxRate, txBytesPerSec: txRate, rxTotal: now.rx, txTotal: now.tx });
  }

  interfaces.sort((a, b) => (b.rxBytesPerSec + b.txBytesPerSec) - (a.rxBytesPerSec + a.txBytesPerSec));
  return { rxBytesPerSec: rx, txBytesPerSec: tx, interfaces };
}

/* ---------------------------------------------------------- disk I/O */

const SECTOR = 512;

/** A partition's bytes are its disk's bytes, so only whole disks are counted. */
function isWholeDisk(name) {
  if (/^(loop|ram|dm-|sr|md|zram|fd)/.test(name)) return false;
  if (/^(sd|vd|hd|xvd)[a-z]+\d+$/.test(name)) return false;
  if (/^nvme\d+n\d+p\d+$/.test(name)) return false;
  if (/^mmcblk\d+p\d+$/.test(name)) return false;
  return true;
}

const diskTotals = (text) => {
  const out = new Map();
  for (const line of lines(text)) {
    const p = line.split(/\s+/);
    if (p.length < 10) continue;
    const name = p[2];
    if (!isWholeDisk(name)) continue;
    out.set(name, { read: num(p[5]), written: num(p[9]) });
  }
  return out;
};

function diskDelta(before, after) {
  const first = diskTotals(before);
  let read = 0;
  let written = 0;
  for (const [name, now] of diskTotals(after)) {
    const then = first.get(name);
    if (!then) continue;
    read += Math.max(0, ((now.read - then.read) * SECTOR) / GAP_SECONDS);
    written += Math.max(0, ((now.written - then.written) * SECTOR) / GAP_SECONDS);
  }
  return { readBytesPerSec: Math.round(read), writeBytesPerSec: Math.round(written) };
}

/* --------------------------------------------------------- processes */

const processesOf = (text) => lines(text).map((line) => {
  const [pid, pcpu, pmem, user, ...command] = line.split(/\s+/);
  return { pid: num(pid), cpuPct: num(pcpu), memoryPct: num(pmem), user, command: command.join(' ') };
}).filter((p) => p.pid);

/* ------------------------------------------------------------ docker */

/** `12.5%` → 12.5, `1.2GiB / 3.8GiB` → bytes. */
const pct = (v) => num(String(v || '').replace('%', ''));

function bytesOf(text) {
  const m = /^([\d.]+)\s*([KMGT]?i?B)$/i.exec(String(text || '').trim());
  if (!m) return null;
  const scale = { b: 1, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4, kb: 1000, mb: 1000 ** 2, gb: 1000 ** 3, tb: 1000 ** 4 };
  return Math.round(Number(m[1]) * (scale[m[2].toLowerCase()] ?? 1));
}

const pairOf = (text) => {
  const [a, b] = String(text || '').split('/').map((x) => bytesOf(x));
  return { a, b };
};

const DOCKER_STATS_FORMAT = '{{.Name}}\\t{{.CPUPerc}}\\t{{.MemUsage}}\\t{{.MemPerc}}\\t{{.NetIO}}\\t{{.BlockIO}}\\t{{.PIDs}}';

/** `docker stats` lines in DOCKER_STATS_FORMAT, by container name. */
function statsByName(text) {
  const stats = new Map();
  for (const line of lines(text)) {
    const [name, cpu, mem, memPct, net, block, pids] = line.split('\t');
    const memory = pairOf(mem);
    const netIo = pairOf(net);
    const blockIo = pairOf(block);
    stats.set(name, {
      cpuPct: pct(cpu),
      memoryBytes: memory.a,
      memoryLimitBytes: memory.b,
      memoryPct: pct(memPct),
      netRxBytes: netIo.a,
      netTxBytes: netIo.b,
      blockReadBytes: blockIo.a,
      blockWriteBytes: blockIo.b,
      pids: num(pids),
    });
  }
  return stats;
}

function dockerOf(s, withDocker) {
  const state = (/state=(\S+)/.exec(s.docker || '') || [])[1] || 'absent';
  const base = {
    installed: state !== 'absent',
    running: state === 'running',
    containers: [],
    counts: { running: 0, exited: 0, restarting: 0, paused: 0, created: 0, dead: 0, total: 0 },
  };
  if (!withDocker || state !== 'running') return base;

  const stats = statsByName(s.dockerstats);

  for (const line of lines(s.dockerps)) {
    const [name, cState, status, image, ports, since] = line.split('\t');
    if (!name) continue;
    const key = String(cState || '').toLowerCase();
    if (base.counts[key] !== undefined) base.counts[key] += 1;
    base.counts.total += 1;
    base.containers.push({
      name,
      state: key,
      status: status || '',
      image: image || '',
      ports: ports || '',
      since: since || '',
      // An unhealthy container says so inside its status text.
      health: /\(healthy\)/.test(status || '') ? 'healthy' : /\(unhealthy\)/.test(status || '') ? 'unhealthy' : null,
      ...(stats.get(name) || {}),
    });
  }

  base.containers.sort((a, b) => (b.cpuPct || 0) - (a.cpuPct || 0));
  return base;
}

/* ---------------------------------------------- one app's containers */

const q = (v) => `'${String(v ?? '').replace(/'/g, `'\\''`)}'`;

/**
 * What a named set of containers is using right now — the containers of one
 * app, or of every app on a server. One pass: `docker inspect` for state,
 * uptime and restarts, then `docker stats` for the ones that are running
 * (asked by name, since a bare `docker stats` would report every container).
 *
 * Network and block I/O come back as totals since the container started; a
 * caller with two samples works out the rate.
 */
export async function collectContainerStats(conn, server, names) {
  const list = names.map(q).join(' ');
  const script = `export LC_ALL=C
echo '@@@host'
nproc 2>/dev/null || echo 1
grep '^MemTotal:' /proc/meminfo
echo '@@@docker'
if ! command -v docker >/dev/null 2>&1; then echo absent
elif ! docker info >/dev/null 2>&1; then echo stopped
else echo running; fi
echo '@@@inspect'
for c in ${list}; do
  docker inspect -f '{{.Name}}|{{.State.Status}}|{{.State.StartedAt}}|{{.RestartCount}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.State.OOMKilled}}' "$c" 2>/dev/null || echo "/$c|missing||0||false"
done
echo '@@@stats'
running=$(for c in ${list}; do docker inspect -f '{{if .State.Running}}{{.Name}}{{end}}' "$c" 2>/dev/null; done | sed 's#^/##')
[ -n "$running" ] && docker stats --no-stream --format '${DOCKER_STATS_FORMAT}' $running 2>/dev/null
echo '@@@done'
echo ok`;

  const result = await rootExec(conn, server, script, { timeout: 30000 });
  const s = splitSections(result.stdout);
  if (!s.done) {
    throw new Error('Could not read container statistics: '
      + `${(result.stderr || result.stdout || '').trim().slice(0, 200) || 'the probe returned nothing'}`);
  }
  const docker = lines(s.docker)[0] || 'absent';
  if (docker !== 'running') {
    throw new Error(docker === 'absent' ? 'Docker is not installed on this server' : 'The Docker daemon is not running');
  }

  const hostRows = lines(s.host);
  const host = {
    cores: Math.max(1, num(hostRows[0]) || 1),
    memoryBytes: num((/MemTotal:\s+(\d+)/.exec(hostRows.join('\n')) || [])[1]) * 1024,
  };

  const stats = statsByName(s.stats);
  const containers = lines(s.inspect).map((line) => {
    const [name, state, startedAt, restarts, health, oom] = line.split('|');
    const clean = String(name || '').replace(/^\//, '');
    return {
      name: clean,
      state: state || 'unknown',
      startedAt: state === 'running' && startedAt && !startedAt.startsWith('0001') ? startedAt : null,
      restarts: num(restarts),
      health: health || null,
      oomKilled: oom === 'true',
      ...(stats.get(clean) || {}),
    };
  });

  return { at: new Date().toISOString(), host, containers };
}

/**
 * Every running container's usage and Docker's own disk use, in one pass —
 * for the Docker tab's cards. Unlike collectContainerStats it does not ask by
 * name: the tab wants all of them, and a bare `docker stats` reports exactly the
 * running ones.
 */
export async function collectAllContainerStats(conn, server) {
  const script = `export LC_ALL=C
echo '@@@host'
nproc 2>/dev/null || echo 1
grep '^MemTotal:' /proc/meminfo
echo '@@@docker'
if ! command -v docker >/dev/null 2>&1; then echo absent
elif ! docker info >/dev/null 2>&1; then echo stopped
else echo running; fi
echo '@@@stats'
docker stats --no-stream --format '${DOCKER_STATS_FORMAT}' 2>/dev/null
echo '@@@df'
docker system df --format '{{.Type}}\\t{{.TotalCount}}\\t{{.Active}}\\t{{.Size}}\\t{{.Reclaimable}}' 2>/dev/null
echo '@@@done'
echo ok`;

  const result = await rootExec(conn, server, script, { timeout: 45000 });
  const s = splitSections(result.stdout);
  if (!s.done) {
    throw new Error(`Could not read Docker statistics: ${(result.stderr || result.stdout || '').trim().slice(0, 200) || 'the probe returned nothing'}`);
  }
  const docker = lines(s.docker)[0] || 'absent';
  if (docker !== 'running') throw new Error(docker === 'absent' ? 'Docker is not installed on this server' : 'The Docker daemon is not running');

  const hostRows = lines(s.host);
  // "1.2GB (35%)" — the size before the bracket is what could be freed.
  const disk = lines(s.df).map((line) => {
    const [type, total, active, size, reclaimable] = line.split('\t');
    return {
      type,
      total: num(total),
      active: num(active),
      sizeBytes: bytesOf(size),
      reclaimableBytes: bytesOf(String(reclaimable || '').split(' ')[0]),
    };
  }).filter((d) => d.type);

  return {
    at: new Date().toISOString(),
    host: {
      cores: Math.max(1, num(hostRows[0]) || 1),
      memoryBytes: num((/MemTotal:\s+(\d+)/.exec(hostRows.join('\n')) || [])[1]) * 1024,
    },
    containers: Object.fromEntries(statsByName(s.stats)),
    disk,
  };
}

/**
 * What is using the server's memory, grouped by owner. Every process's resident
 * memory is added to the group its cgroup puts it in: a Docker container, a
 * systemd service, a user's login sessions, or "other". Containers come back by
 * id and name; the caller names them after the panel's own apps and installs.
 */
export async function collectMemoryUsage(conn, server) {
  const script = `export LC_ALL=C
echo '@@@mem'
cat /proc/meminfo
echo '@@@ps'
ps -eo pid=,rss=,user:32=,cgroup:4096=,comm= 2>/dev/null
echo '@@@containers'
docker ps --no-trunc --format '{{.ID}}\\t{{.Names}}' 2>/dev/null
echo '@@@done'
echo ok`;

  const result = await rootExec(conn, server, script, { timeout: 30000 });
  const s = splitSections(result.stdout);
  if (!s.done) {
    throw new Error(`Could not read memory use: ${(result.stderr || result.stdout || '').trim().slice(0, 200) || 'the probe returned nothing'}`);
  }

  const containerNames = new Map(lines(s.containers).map((l) => l.split('\t')).filter(([id]) => id).map(([id, name]) => [id, name]));
  const groups = new Map();

  for (const line of lines(s.ps)) {
    const [pid, rss, user, cgroup, ...command] = line.split(/\s+/);
    const rssBytes = num(rss) * 1024;
    // Kernel threads hold no resident memory of their own.
    if (!rssBytes) continue;
    const owner = cgroupOwner(cgroup, user);
    if (owner.kind === 'container') owner.name = containerNames.get(owner.container) || owner.container.slice(0, 12);
    const g = groups.get(owner.key) || { ...owner, rssBytes: 0, processes: 0, top: null };
    g.rssBytes += rssBytes;
    g.processes += 1;
    if (!g.top || rssBytes > g.top.rssBytes) g.top = { pid: num(pid), command: command.join(' '), rssBytes };
    groups.set(owner.key, g);
  }

  return { at: new Date().toISOString(), memory: memoryOf(s.mem), groups: [...groups.values()] };
}

/**
 * Who a process belongs to, from `ps -o cgroup`. cgroup v2 prints one
 * "0::/path"; v1 prints every hierarchy, comma-separated, and the memory one
 * (or systemd's) is the path that matters.
 */
export function cgroupOwner(cgroup, user) {
  const entries = String(cgroup || '').split(',');
  const pick = entries.find((e) => /^\d+:memory:/.test(e)) || entries.find((e) => e.startsWith('0::'))
    || entries.find((e) => /:name=systemd:/.test(e)) || entries[0] || '';
  const path = pick.replace(/^\d+:[^:]*:/, '');

  const container = /(?:docker-|\/docker\/)([0-9a-f]{64})/.exec(path);
  if (container) return { key: `container:${container[1]}`, kind: 'container', container: container[1] };
  if (path.includes('/user.slice/')) return { key: `user:${user}`, kind: 'user', name: user };
  const service = /\/system\.slice\/(?:.*\/)?([^/]+)\.service(?:\/|$)/.exec(path);
  if (service) return { key: `service:${service[1]}`, kind: 'service', name: service[1] };
  return { key: 'other', kind: 'other', name: 'Other' };
}

/** One app's containers added up, for a card or a headline tile. */
export function appUsage(containers, host) {
  const sum = (key) => containers.reduce((t, c) => t + (c[key] || 0), 0);
  const cpuPct = round1(sum('cpuPct'));
  const memoryBytes = sum('memoryBytes');
  return {
    running: containers.filter((c) => c.state === 'running').length,
    total: containers.length,
    cpuPct,
    // Docker counts CPU per core — 200% is two cores flat out — so this is the share of the whole server.
    cpuOfHostPct: round1(cpuPct / host.cores),
    memoryBytes,
    memoryOfHostPct: host.memoryBytes ? round1((memoryBytes / host.memoryBytes) * 100) : 0,
    netRxBytes: sum('netRxBytes'),
    netTxBytes: sum('netTxBytes'),
    blockReadBytes: sum('blockReadBytes'),
    blockWriteBytes: sum('blockWriteBytes'),
    pids: sum('pids'),
    restarts: sum('restarts'),
  };
}

/* ------------------------------------------------------------ alerts */

/**
 * What is wrong, in words, with the worst first.
 *
 * Each alert carries a stable `key` so the browser can tell a problem that is
 * still going on from a new one and only shout about the new ones.
 */
export function alertsFor(sample, t = THRESHOLDS) {
  const out = [];
  const add = (level, key, title, detail) => out.push({ level, key, title, detail });

  const cpu = sample.cpu.usedPct;
  if (cpu >= t.cpuCritical) add('critical', 'cpu', `CPU at ${cpu}%`, 'The processor is saturated — everything on this server is waiting for it.');
  else if (cpu >= t.cpuWarn) add('warning', 'cpu', `CPU at ${cpu}%`, 'Busy, with little headroom left.');

  if (sample.cpu.iowaitPct >= t.iowaitWarn) {
    add('warning', 'iowait', `${sample.cpu.iowaitPct}% of CPU time waiting on disk`,
      'The disk, not the processor, is what this server is waiting for.');
  }
  if (sample.cpu.stealPct >= 10) {
    add('warning', 'steal', `${sample.cpu.stealPct}% CPU steal`,
      'The host this VM runs on is giving its time to somebody else.');
  }

  const mem = sample.memory;
  if (mem.usedPct >= t.memoryCritical) {
    add('critical', 'memory', `Memory at ${mem.usedPct}%`,
      'Almost nothing is available — the kernel will start killing processes if this holds.');
  } else if (mem.usedPct >= t.memoryWarn) {
    add('warning', 'memory', `Memory at ${mem.usedPct}%`, 'Little memory left to hand out.');
  }
  if (mem.swapTotalBytes && mem.swapUsedPct >= t.swapWarn) {
    add('warning', 'swap', `Swap ${mem.swapUsedPct}% used`, 'The server is paging to disk, which makes everything slower.');
  }

  const perCore = sample.load.perCore;
  if (perCore >= t.loadCritical) {
    add('critical', 'load', `Load ${sample.load.one} on ${sample.load.cores} core(s)`,
      `${perCore} per core — far more work queued than this server can run.`);
  } else if (perCore >= t.loadWarn) {
    add('warning', 'load', `Load ${sample.load.one} on ${sample.load.cores} core(s)`, `${perCore} per core.`);
  }

  for (const d of sample.disks) {
    if (d.usedPct >= t.diskCritical) {
      add('critical', `disk:${d.mount}`, `${d.mount} is ${d.usedPct}% full`,
        `Only ${formatBytes(d.availableBytes)} left. A full disk stops databases and deployments dead.`);
    } else if (d.usedPct >= t.diskWarn) {
      add('warning', `disk:${d.mount}`, `${d.mount} is ${d.usedPct}% full`, `${formatBytes(d.availableBytes)} left.`);
    }
  }

  const d = sample.docker;
  if (d.installed && !d.running) {
    add('critical', 'docker', 'The Docker daemon is not running', 'Every container on this server is down with it.');
  }
  for (const c of d.containers) {
    if (c.state === 'restarting') {
      add('critical', `container:${c.name}`, `${c.name} is restarting in a loop`, c.status || 'It starts, fails and starts again.');
    } else if (c.state === 'dead') {
      add('critical', `container:${c.name}`, `${c.name} is dead`, c.status || '');
    } else if (c.health === 'unhealthy') {
      add('critical', `container:${c.name}`, `${c.name} is unhealthy`, c.status || 'Its health check is failing.');
    } else if (c.state === 'paused') {
      add('warning', `container:${c.name}`, `${c.name} is paused`, 'It is not answering anything while paused.');
    }
  }

  const order = { critical: 0, warning: 1 };
  return out.sort((a, b) => order[a.level] - order[b.level]);
}

/* ------------------------------------------------------------- utils */

const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

function formatBytes(n) {
  if (!n && n !== 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/* -------------------------------------------------------- speed test */

/*
 * What the server's internet line can do, measured from the server itself
 * against Cloudflare's public speed-test service — the number a speed-test
 * website shows, as opposed to the traffic the Network tab streams. Each
 * phase runs 4 connections at once for at most 10 s; a fast line is cut off
 * by --max-time, which is expected, and curl still prints how much it moved.
 */
const SPEED_HOST = 'https://speed.cloudflare.com';
const SPEED_SECONDS = 10;
const SPEED_STREAMS = 4;
const SPEED_PIECE = 25000000; // bytes per request; Cloudflare refuses __down of 100 MB or more

/*
 * POSIX sh, so it runs whatever the login shell is. While a phase's curls run
 * it prints a tick of the interface byte counters every 0.5 s, which is what
 * moves the gauge; each curl's own result goes to a file read at the end.
 */
export const SPEED_TEST_SCRIPT = `export LC_ALL=C
command -v curl >/dev/null 2>&1 || { echo '@@@nocurl'; exit 0; }
T=$(mktemp -d) || exit 1
trap 'rm -rf "$T"' EXIT
DEV=$(ip route show default 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit }}')
ctr() {
  awk -v d="$DEV" 'NR > 2 { sub(/:/, " "); if ((d != "" && $1 == d) || (d == "" && $1 != "lo")) { rx += $2; tx += $10 } } END { printf "%.0f %.0f", rx, tx }' /proc/net/dev
}
# One connection: 25 MB pieces back to back until the phase's deadline.
# Cloudflare refuses a single download of 100 MB or more (403), hence pieces.
# Any failure but the time-out (28) stops it, so a refused request cannot spin.
worker() {
  end=$(( $(date +%s) + ${SPEED_SECONDS} ))
  while :; do
    left=$(( end - $(date +%s) ))
    [ "$left" -le 0 ] && break
    if [ "$1" = down ]; then
      curl -sf -o /dev/null --max-time "$left" -w '%{size_download} %{time_total}\\n' '${SPEED_HOST}/__down?bytes=${SPEED_PIECE}' >>"$2" 2>/dev/null
    else
      head -c ${SPEED_PIECE} /dev/zero | curl -sf -o /dev/null --max-time "$left" -X POST -T - -H 'Content-Type: application/octet-stream' -w '%{size_upload} %{time_total}\\n' '${SPEED_HOST}/__up' >>"$2" 2>/dev/null
    fi
    rc=$?
    [ "$rc" -eq 0 ] || [ "$rc" -eq 28 ] || break
  done
}
# Each connection's pieces → one "bytes seconds" line.
sum_files() {
  for f in "$@"; do
    [ -s "$f" ] && awk '{ b += $1; t += $2 } END { printf "%.0f %.3f\\n", b, t }' "$f"
  done
}
run_phase() {
  P=''
  for i in $(seq ${SPEED_STREAMS}); do
    : >"$T/$1.$i"
    worker "$1" "$T/$1.$i" &
    P="$P $!"
  done
  # Ping while the line is busy: one probe every 2 s for as long as the phase runs.
  ( while :; do
      curl -s -o /dev/null --max-time 3 -w '%{time_namelookup} %{time_connect}\\n' '${SPEED_HOST}/__down?bytes=0' >>"$T/$1.lat" 2>/dev/null
      sleep 2
    done ) &
  L=$!
  while :; do
    alive=''
    for p in $P; do kill -0 "$p" 2>/dev/null && alive=1; done
    [ -z "$alive" ] && break
    echo "@@tick $1 $(cut -d' ' -f1 /proc/uptime) $(ctr)"
    sleep 0.5
  done
  kill "$L" 2>/dev/null
  wait
}
echo '@@@meta'
curl -s --max-time 5 '${SPEED_HOST}/meta' 2>/dev/null
echo
echo '@@@ping'
for i in 1 2 3; do
  curl -s -o /dev/null --max-time 5 -w '%{time_namelookup} %{time_connect}\\n' '${SPEED_HOST}/__down?bytes=0'
done
echo '@@@pingend'
run_phase down
run_phase up
echo '@@@down'
sum_files "$T"/down.[0-9]*
echo '@@@up'
sum_files "$T"/up.[0-9]*
echo '@@@downlat'
cat "$T"/down.lat 2>/dev/null
echo '@@@uplat'
cat "$T"/up.lat 2>/dev/null
echo '@@@done'`;

/** One phase's lines of "bytes seconds" → total bytes and Mbps over the longest connection. */
function speedPhase(text) {
  let total = 0;
  let longest = 0;
  for (const line of lines(text)) {
    const [b, t] = line.split(/\s+/).map(Number);
    if (!Number.isFinite(b) || !Number.isFinite(t)) continue;
    total += b;
    longest = Math.max(longest, t);
  }
  return { bytes: total, mbps: total > 0 && longest > 0 ? Math.round(((total * 8) / longest / 1e6) * 100) / 100 : null };
}

/** Cloudflare's /meta answer: who the server looks like from outside. Anything missing is null. */
function speedMeta(text) {
  let m = {};
  try {
    const parsed = JSON.parse(String(text || '').trim() || '{}');
    if (parsed && typeof parsed === 'object') m = parsed;
  } catch { /* no answer, or not JSON: show the test without the details */ }
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null);
  return {
    isp: str(m.asOrganization),
    publicIp: str(m.clientIp),
    serverColo: str(m.colo),
    serverCity: str(m.city),
    serverCountry: str(m.country),
  };
}

/** Median TCP connect time in ms from the ping lines ("dns connect" in seconds), or null. */
function latencyOf(text) {
  const pings = lines(text)
    .map((l) => l.split(/\s+/).map(Number))
    .filter(([dns, connect]) => Number.isFinite(dns) && Number.isFinite(connect) && connect > 0)
    .map(([dns, connect]) => (connect - dns) * 1000)
    .sort((x, y) => x - y);
  return pings.length ? Math.round(pings[Math.floor(pings.length / 2)] * 10) / 10 : null;
}

/** The script's output → the result the Network tab shows. Tick lines only feed the gauge. */
export function parseSpeedTest(stdout) {
  const s = splitSections(String(stdout || '').split('\n').filter((l) => !l.startsWith('@@tick')).join('\n'));
  if (s.nocurl !== undefined) throw new Error('curl is not installed on this server, so the speed test cannot run. Install it (apt install curl) and try again.');
  if (s.done === undefined) throw new Error('The speed test did not finish on this server.');

  const latencyMs = latencyOf(s.ping);
  const down = speedPhase(s.down);
  const up = speedPhase(s.up);

  const problems = [];
  if (latencyMs === null) problems.push('Could not reach speed.cloudflare.com from this server.');
  if (down.mbps === null) problems.push('No data was downloaded.');
  if (up.mbps === null) problems.push('No data was uploaded.');

  return {
    at: new Date().toISOString(),
    provider: 'Cloudflare (speed.cloudflare.com)',
    connections: SPEED_STREAMS,
    latencyMs,
    latencyDownloadMs: latencyOf(s.downlat),
    latencyUploadMs: latencyOf(s.uplat),
    ...speedMeta(s.meta),
    downloadMbps: down.mbps,
    uploadMbps: up.mbps,
    downloadBytes: down.bytes,
    uploadBytes: up.bytes,
    problems,
  };
}

/**
 * Run the test. `onProgress` (optional) hears, as the script runs:
 * { type: 'phase', phase }, { type: 'latency', latencyMs } and
 * { type: 'progress', phase, mbps } about twice a second.
 */
export async function runSpeedTest(conn, onProgress = null) {
  let partial = '';
  let pingText = '';
  let inPing = false;
  let phase = null;
  let last = null; // { t, rx, tx } of the previous tick in this phase
  const tell = (event) => { try { onProgress?.(event); } catch { /* a listener's problem is not the test's */ } };

  const onLine = (line) => {
    if (line === '@@@ping') { inPing = true; tell({ type: 'phase', phase: 'latency' }); return; }
    if (line === '@@@pingend') { inPing = false; tell({ type: 'latency', latencyMs: latencyOf(pingText) }); return; }
    if (inPing) { pingText += `${line}\n`; return; }
    const m = /^@@tick (down|up) ([\d.]+) (\d+) (\d+)$/.exec(line);
    if (!m) return;
    const tick = { t: Number(m[2]), rx: Number(m[3]), tx: Number(m[4]) };
    const name = m[1] === 'down' ? 'download' : 'upload';
    if (name !== phase) { phase = name; last = null; tell({ type: 'phase', phase }); }
    if (last && tick.t > last.t) {
      const moved = name === 'download' ? tick.rx - last.rx : tick.tx - last.tx;
      tell({ type: 'progress', phase, mbps: Math.max(0, Math.round(((moved * 8) / (tick.t - last.t) / 1e6) * 100) / 100) });
    }
    last = tick;
  };

  const command = `sh -c "$(echo ${Buffer.from(SPEED_TEST_SCRIPT, 'utf8').toString('base64')} | base64 -d)"`;
  const result = await exec(conn, command, {
    timeout: 60000,
    onOutput: (chunk) => {
      partial += chunk;
      const parts = partial.split('\n');
      partial = parts.pop();
      for (const l of parts) onLine(l.trim());
    },
  });
  return parseSpeedTest(result.stdout);
}
