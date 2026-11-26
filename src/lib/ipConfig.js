/**
 * IP management for the server page's Network tab: which IPv4 address each
 * network card has, whether it is static or from DHCP, and setting or changing
 * a static address through netplan.
 *
 * Static vs DHCP is read from the kernel, not from config files: an address a
 * DHCP client obtained carries the `dynamic` flag (it has a lease that runs
 * out); one that was configured does not. That is right whatever wrote it.
 *
 * A change can cut the panel off from the server, so it is made in a way that
 * undoes itself: the current netplan files are copied aside, the new ones are
 * checked with `netplan generate` before anything is switched, and a watchdog
 * on the server puts the copy back after ROLLBACK_SECONDS unless the panel
 * reconnects and confirms (which removes the `pending` marker).
 */

import { exec, rootExec } from './ssh.js';
import { splitSections } from './systemInfo.js';

export const ROLLBACK_SECONDS = 120;
const APPLY_DELAY_SECONDS = 3;
const STATE_DIR = '/run/aj-pilot-ip';
const OUR_FILE = '/etc/netplan/90-aj-pilot-static.yaml';
const CLOUD_CFG = '/etc/cloud/cloud.cfg.d/99-aj-pilot-disable-network.cfg';

const b64 = (text) => Buffer.from(String(text), 'utf8').toString('base64');
const lines = (t) => String(t || '').split('\n').map((l) => l.trim()).filter(Boolean);

/** Interfaces that are not a network card someone would give an address to. */
export const VIRTUAL_IFACE = /^(lo|docker\d*|br-|veth|virbr|vnet|tailscale|zt|wg|tun|tap|cni|flannel|kube|vxlan|cali|lxc|lxdbr|vmnet|podman|cilium|weave|ip6tnl|sit|gre|dummy)/;
const IFACE_NAME = /^[A-Za-z0-9_.-]{1,15}$/;

/* ---------------------------------------------------------- validation */

/** "192.168.1.5" -> 3232235781, or null when it is not a dotted IPv4 address. */
export function ipToInt(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255) || m.slice(1).some((p) => p.length > 1 && p.startsWith('0'))) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

const isUsableIp = (n) => n !== null && n !== 0 && (n >>> 24) !== 127 && (n >>> 28) < 14; // not 0.0.0.0, loopback, multicast or reserved

/**
 * The form, checked before the server ever sees it. Every value that goes on
 * is rebuilt from numbers, so nothing typed reaches netplan as free text.
 */
export function validateStaticIp(body = {}) {
  const iface = String(body.interface || '').trim();
  if (!IFACE_NAME.test(iface)) return { error: 'Choose which network card to change' };

  const raw = String(body.address || '').trim();
  const m = /^([\d.]+)\/(\d{1,2})$/.exec(raw);
  if (!m) return { error: 'Enter the IP address with its prefix, for example 192.168.1.50/24' };
  const ip = ipToInt(m[1]);
  const prefix = Number(m[2]);
  if (!isUsableIp(ip)) return { error: `${m[1]} is not a usable IPv4 address` };
  if (prefix < 8 || prefix > 32) return { error: 'The prefix must be between 8 and 32 (24 is the usual one, meaning 255.255.255.0)' };

  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const network = (ip & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  if (prefix <= 30 && (ip === network || ip === broadcast)) {
    return { error: `${m[1]} is the ${ip === network ? 'network' : 'broadcast'} address of /${prefix} — pick an address inside it` };
  }

  const gwText = String(body.gateway || '').trim();
  const gw = ipToInt(gwText);
  if (!isUsableIp(gw)) return { error: 'Enter the gateway (usually your router), for example 192.168.1.1' };
  if (gw === ip) return { error: 'The gateway cannot be the server\'s own address' };
  if (prefix < 32 && ((gw & mask) >>> 0) !== network) {
    return { error: `The gateway ${gwText} is not inside ${intToIp(network)}/${prefix} — check the address, prefix and gateway` };
  }

  const dnsList = (Array.isArray(body.dns) ? body.dns : String(body.dns || '').split(/[\s,]+/))
    .map((d) => String(d).trim()).filter(Boolean);
  if (!dnsList.length) return { error: 'Enter at least one DNS server, for example 1.1.1.1' };
  if (dnsList.length > 3) return { error: 'At most three DNS servers' };
  const dns = [];
  for (const d of dnsList) {
    const n = ipToInt(d);
    if (n === null || n === 0) return { error: `DNS server "${d.slice(0, 40)}" is not an IPv4 address` };
    if (!dns.includes(intToIp(n))) dns.push(intToIp(n));
  }

  return { value: { interface: iface, ip: intToIp(ip), prefix, cidr: `${intToIp(ip)}/${prefix}`, gateway: intToIp(gw), dns } };
}

export function intToIp(n) {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/* ------------------------------------------------------------- reading */

const READ_SCRIPT = `
echo '@@@addr'; ip -j addr show 2>/dev/null
echo '@@@route'; ip -j -4 route show default 2>/dev/null
echo '@@@dns'; resolvectl dns 2>/dev/null
echo '@@@resolv'; grep -E '^nameserver' /etc/resolv.conf 2>/dev/null
echo '@@@wifi'
for d in /sys/class/net/*; do
  [ -d "$d/wireless" ] || [ -e "$d/phy80211" ] || continue
  n=\${d##*/}
  echo "==iface $n"
  if command -v iw >/dev/null 2>&1; then iw dev "$n" link 2>/dev/null; iw dev "$n" info 2>/dev/null | grep -E '^[[:space:]]*channel '; fi
done
echo '@@@nmwifi'
command -v nmcli >/dev/null 2>&1 && nmcli -t -f IN-USE,DEVICE,SSID,BSSID,CHAN,FREQ,RATE,SIGNAL,SECURITY dev wifi list --rescan no 2>/dev/null | grep '^\\*'
echo '@@@procwifi'; tail -n +3 /proc/net/wireless 2>/dev/null
echo '@@@eth'
for d in /sys/class/net/*; do
  [ "$(cat "$d/type" 2>/dev/null)" = 1 ] || continue
  if [ -d "$d/wireless" ] || [ -e "$d/phy80211" ]; then continue; fi
  echo "==iface \${d##*/}"
  for k in carrier speed duplex mtu address operstate; do echo "$k=$(cat "$d/$k" 2>/dev/null)"; done
  drv=$(readlink "$d/device/driver" 2>/dev/null); echo "driver=\${drv##*/}"
  for k in rx_bytes tx_bytes rx_errors tx_errors rx_dropped; do echo "$k=$(cat "$d/statistics/$k" 2>/dev/null)"; done
done
true
`;

const CHECK_SCRIPT = `
[ "$(id -u)" = 0 ] || { echo "notroot=1"; exit 0; }
echo "root=1"
command -v netplan >/dev/null 2>&1 && echo "netplan=1"
ls /etc/netplan/*.yaml >/dev/null 2>&1 && echo "files=1"
python3 -c 'import yaml' >/dev/null 2>&1 && echo "yaml=1"
grep -qsE '^[[:space:]]*renderer:[[:space:]]*NetworkManager' /etc/netplan/*.yaml && echo "nm=1"
[ -f ${STATE_DIR}/pending ] && echo "pending=1"
if command -v wpa_cli >/dev/null 2>&1; then
  for d in /sys/class/net/*; do
    [ -d "$d/wireless" ] || continue
    k=$(wpa_cli -i "\${d##*/}" status 2>/dev/null | sed -n 's/^key_mgmt=//p')
    [ -n "$k" ] && echo "wpa_\${d##*/}=$k"
  done
fi
true
`;

const parseJson = (t, fallback) => { try { return JSON.parse(t); } catch { return fallback; } };

/** The network cards worth showing, each with its main IPv4 address and how it got it. */
export function parseInterfaces(addrJson, routeJson) {
  const links = parseJson(addrJson, []);
  const routes = parseJson(routeJson, []);
  const def = (Array.isArray(routes) ? routes : []).find((r) => r.dst === 'default' && r.gateway) || null;

  const interfaces = (Array.isArray(links) ? links : [])
    .filter((l) => l.ifname && !VIRTUAL_IFACE.test(l.ifname) && (l.link_type === 'ether' || l.link_type === undefined))
    .map((l) => {
      const v4 = (l.addr_info || []).filter((a) => a.family === 'inet');
      const main = v4.find((a) => !a.secondary) || v4[0] || null;
      return {
        name: l.ifname,
        mac: l.address || null,
        state: String(l.operstate || '').toLowerCase() || null,
        address: main ? main.local : null,
        prefix: main ? Number(main.prefixlen) : null,
        cidr: main ? `${main.local}/${main.prefixlen}` : null,
        mode: main ? (main.dynamic ? 'dhcp' : 'static') : null,
        extra: v4.filter((a) => a !== main).map((a) => `${a.local}/${a.prefixlen}`),
        primary: Boolean(def && def.dev === l.ifname),
      };
    })
    .sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));

  return { interfaces, gateway: def ? { via: def.gateway, dev: def.dev } : null };
}

/** DNS servers: the default interface's from resolved, else any resolved has, else resolv.conf. */
export function parseDns(resolvectl, resolvConf, primary) {
  const ipv4 = (t) => (String(t).match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) || []).filter((ip) => ipToInt(ip) !== null && !ip.startsWith('127.'));
  const out = [];
  const add = (list) => { for (const ip of list) if (!out.includes(ip)) out.push(ip); };
  const rows = lines(resolvectl);
  if (primary) add(rows.filter((r) => r.includes(`(${primary})`)).flatMap((r) => ipv4(r.split(':').slice(1).join(':'))));
  if (!out.length) add(rows.flatMap((r) => ipv4(r.split(':').slice(1).join(':'))));
  if (!out.length) add(ipv4(resolvConf));
  return out.slice(0, 3);
}

/* ---------------------------------------------------------------- wifi */

export const wifiBand = (mhz) => (!mhz ? null : mhz < 3000 ? '2.4 GHz' : mhz < 5925 ? '5 GHz' : '6 GHz');

export function wifiChannel(mhz) {
  if (!mhz) return null;
  if (mhz === 2484) return 14;
  if (mhz >= 2412 && mhz <= 2472) return (mhz - 2407) / 5;
  if (mhz >= 5000 && mhz < 5925) return (mhz - 5000) / 5;
  if (mhz >= 5925 && mhz <= 7125) return (mhz - 5950) / 5;
  return null;
}

/** −50 dBm or better is excellent, below −70 is weak — the usual rule of thumb. */
export const wifiQuality = (dbm) => (dbm === null ? null : dbm >= -50 ? 'excellent' : dbm >= -60 ? 'good' : dbm >= -70 ? 'fair' : 'weak');

/** iw prints SSID bytes outside ASCII as \xNN. */
function decodeSsid(text) {
  const bytes = [];
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const m = /^\\x([0-9a-fA-F]{2})/.exec(s.slice(i, i + 4));
    if (m) { bytes.push(parseInt(m[1], 16)); i += 3; } else bytes.push(...Buffer.from(s[i], 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

const SECURITY = { 'WPA2-PSK': 'WPA2', 'WPA-PSK': 'WPA', SAE: 'WPA3', 'FT-PSK': 'WPA2', 'FT-SAE': 'WPA3', 'WPA2-PSK-SHA256': 'WPA2', NONE: 'Open', 'WPA2/IEEE 802.1X/EAP': 'WPA2-Enterprise', 'WPA/IEEE 802.1X/EAP': 'WPA-Enterprise' };
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };

/**
 * One entry per wireless adapter, merging what the server's tools say:
 * iw (link, channel), the in-use row of nmcli, /proc/net/wireless for the
 * signal, and wpa_cli's key_mgmt (root only) for the security.
 */
export function parseWifi({ iw = '', nm = '', proc = '', wpa = {} } = {}) {
  const byName = new Map();
  const get = (name) => {
    if (!byName.has(name)) {
      byName.set(name, {
        interface: name, connected: false, ssid: null, bssid: null, signalDbm: null, signalPct: null, quality: null,
        frequencyMhz: null, band: null, channel: null, widthMhz: null, rxBitrate: null, txBitrate: null, security: null,
      });
    }
    return byName.get(name);
  };

  let cur = null;
  for (const raw of String(iw).split('\n')) {
    const l = raw.trim();
    let m;
    if ((m = /^==iface (\S+)$/.exec(l))) { cur = get(m[1]); continue; }
    if (!cur || !l) continue;
    if ((m = /^Connected to ([0-9a-f:]{17})/i.exec(l))) { cur.connected = true; cur.bssid = m[1].toLowerCase(); } else if ((m = /^SSID: (.*)$/.exec(l))) cur.ssid = decodeSsid(m[1]);
    else if ((m = /^freq: ([\d.]+)/.exec(l))) cur.frequencyMhz = Math.round(Number(m[1]));
    else if ((m = /^signal: (-?\d+)/.exec(l))) cur.signalDbm = Number(m[1]);
    else if ((m = /^rx bitrate: ([\d.]+ \S+)/.exec(l))) cur.rxBitrate = m[1].replace('MBit/s', 'Mbit/s');
    else if ((m = /^tx bitrate: ([\d.]+ \S+)/.exec(l))) cur.txBitrate = m[1].replace('MBit/s', 'Mbit/s');
    else if ((m = /^channel (\d+) \((\d+) MHz\)(?:, width: (\d+) MHz)?/.exec(l))) {
      cur.channel = Number(m[1]); cur.frequencyMhz ??= Number(m[2]); if (m[3]) cur.widthMhz = Number(m[3]);
    }
  }

  // nmcli -t: fields split on ":" not preceded by "\", then "\:" and "\\" unescaped.
  for (const line of lines(nm)) {
    const f = line.split(/(?<!\\):/).map((v) => v.replace(/\\(.)/g, '$1'));
    if (f[0] !== '*' || !f[1]) continue;
    const w = get(f[1]);
    w.connected = true;
    w.ssid = f[2] || w.ssid;
    w.bssid = w.bssid || (f[3] ? f[3].toLowerCase() : null);
    w.channel = w.channel ?? num(f[4]);
    w.frequencyMhz = w.frequencyMhz ?? num(f[5]);
    w.rxBitrate = w.rxBitrate ?? (f[6] || null);
    w.signalPct = num(f[7]);
    if (f[8] && f[8] !== '--') w.security = f[8].trim().split(/\s+/).join(' / ');
  }

  // " wlan0: 0000   54.  -56.  -256 ..." — the level is in dBm when it is negative.
  for (const line of lines(proc)) {
    const m = /^(\S+):\s+\S+\s+([\d.]+)\s+(-?[\d.]+)/.exec(line);
    if (!m) continue;
    const w = get(m[1]);
    const level = num(m[3]);
    if (w.signalDbm === null && level !== null && level < 0 && level > -110) { w.signalDbm = Math.round(level); w.connected = true; }
  }

  for (const [name, key] of Object.entries(wpa)) {
    const w = get(name);
    if (!w.security) w.security = SECURITY[key] || key;
  }

  return [...byName.values()].map((w) => {
    if (w.signalDbm !== null) w.signalPct = Math.max(0, Math.min(100, 2 * (w.signalDbm + 100)));
    const dbmLike = w.signalDbm ?? (w.signalPct !== null ? w.signalPct / 2 - 100 : null);
    return {
      ...w,
      quality: w.connected ? wifiQuality(dbmLike) : null,
      band: wifiBand(w.frequencyMhz),
      channel: w.channel ?? wifiChannel(w.frequencyMhz),
    };
  }).sort((a, b) => Number(b.connected) - Number(a.connected) || a.interface.localeCompare(b.interface));
}

/* -------------------------------------------------------- wifi password */

/*
 * Looks the SSID up in netplan, then in wpa_supplicant configs. argv: iface,
 * ssid. Prints source=, open=1 / hashed=1, and psk64= (base64) when found.
 */
const WIFI_PW_PY = `
import base64, glob, re, sys
iface, ssid = sys.argv[1], sys.argv[2]
def out(source, psk=None, open_=False, hashed=False):
    print('source=' + source)
    if open_: print('open=1')
    if hashed: print('hashed=1')
    if psk is not None: print('psk64=' + base64.b64encode(psk.encode()).decode())
    sys.exit(0)
try:
    import yaml
    for f in sorted(glob.glob('/etc/netplan/*.yaml')):
        try:
            data = yaml.safe_load(open(f)) or {}
        except Exception:
            continue
        for nid, conf in ((data.get('network') or {}).get('wifis') or {}).items():
            conf = conf or {}
            if nid != iface and conf.get('set-name') != iface:
                continue
            aps = conf.get('access-points') or {}
            if ssid in aps:
                ap = aps[ssid] or {}
            elif not ssid and len(aps) == 1:
                ap = list(aps.values())[0] or {}
            else:
                continue
            pw = ap.get('password') or (ap.get('auth') or {}).get('password')
            if pw:
                out('netplan', str(pw), hashed=bool(re.fullmatch(r'[0-9a-fA-F]{64}', str(pw))))
            out('netplan', open_=True)
except ImportError:
    pass
files = sorted(set(glob.glob('/etc/wpa_supplicant/*.conf') + glob.glob('/etc/wpa_supplicant.conf') + glob.glob('/run/netplan/wpa-%s.conf' % iface)))
for f in files:
    try:
        text = open(f, errors='replace').read()
    except Exception:
        continue
    for block in re.findall(r'network\\s*=\\s*\\{(.*?)\\n\\s*\\}', text, re.S):
        kv = {}
        for line in block.splitlines():
            m = re.match(r'\\s*(\\w+)\\s*=\\s*(.*?)\\s*$', line)
            if m: kv[m.group(1)] = m.group(2)
        s = kv.get('ssid', '')
        try:
            name = s[1:-1] if s.startswith('"') else bytes.fromhex(s).decode('utf-8', 'replace')
        except ValueError:
            name = s
        if ssid and name != ssid:
            continue
        psk = kv.get('psk') or kv.get('sae_password')
        if psk:
            if psk.startswith('"'):
                out('wpa_supplicant', psk[1:-1])
            out('wpa_supplicant', psk, hashed=True)
        if kv.get('key_mgmt', '').upper() == 'NONE':
            out('wpa_supplicant', open_=True)
print('source=')
`;

function wifiPasswordScript(iface) {
  return `set -u
[ "$(id -u)" = 0 ] || { echo "@@notroot" >&2; exit 97; }
IF=${iface}
[ -d "/sys/class/net/$IF/wireless" ] || [ -e "/sys/class/net/$IF/phy80211" ] || { echo "@@notwifi" >&2; exit 96; }
ssid=""
if command -v nmcli >/dev/null 2>&1; then
  con=$(nmcli -t -g GENERAL.CONNECTION device show "$IF" 2>/dev/null)
  if [ -n "$con" ] && [ "$con" != "--" ]; then
    ssid=$(nmcli -t -g 802-11-wireless.ssid connection show "$con" 2>/dev/null)
    km=$(nmcli -t -g 802-11-wireless-security.key-mgmt connection show "$con" 2>/dev/null)
    psk=$(nmcli -s -t -g 802-11-wireless-security.psk connection show "$con" 2>/dev/null)
    echo "ssid64=$(printf '%s' "$ssid" | base64 | tr -d '\\n')"
    if [ -n "$psk" ]; then echo "source=networkmanager"; echo "psk64=$(printf '%s' "$psk" | base64 | tr -d '\\n')"; exit 0; fi
    if [ -z "$km" ] || [ "$km" = "none" ]; then echo "source=networkmanager"; echo "open=1"; exit 0; fi
  fi
fi
[ -n "$ssid" ] || ssid=$(wpa_cli -i "$IF" status 2>/dev/null | sed -n 's/^ssid=//p')
[ -n "$ssid" ] || ssid=$(iw dev "$IF" link 2>/dev/null | sed -n 's/^[[:space:]]*SSID: //p')
echo "ssid64=$(printf '%s' "$ssid" | base64 | tr -d '\\n')"
command -v python3 >/dev/null 2>&1 || { echo "source="; exit 0; }
python3 -c "$(echo ${b64(WIFI_PW_PY)} | base64 -d)" "$IF" "$ssid"
`;
}

/**
 * The saved password of the Wi-Fi an adapter is connected to. Read on
 * demand only — it is never part of ipState and never stored.
 */
export async function wifiPassword(conn, row, iface) {
  if (!IFACE_NAME.test(String(iface || ''))) throw new Error('That is not a network card name');
  const result = await rootExec(conn, row, wifiPasswordScript(iface), { timeout: 20000 });
  if (result.code === 97 || /(a password is required|no tty present|not in the sudoers file|incorrect password attempt)/i.test(result.stderr)) {
    throw new Error(`The SSH login "${row.username}" cannot become root, so the Wi-Fi password cannot be read`);
  }
  if (result.code === 96) throw new Error(`${iface} is not a Wi-Fi adapter`);
  const kv = {};
  for (const l of lines(result.stdout)) {
    const i = l.indexOf('=');
    if (i > 0 && !(l.slice(0, i) in kv)) kv[l.slice(0, i)] = l.slice(i + 1);
  }
  const unb64 = (v) => (v ? Buffer.from(v, 'base64').toString('utf8') : null);
  return {
    interface: iface,
    ssid: unb64(kv.ssid64) ? decodeSsid(unb64(kv.ssid64)) : null,
    password: unb64(kv.psk64),
    open: kv.open === '1',
    hashed: kv.hashed === '1',
    source: kv.source || null,
  };
}

/* ------------------------------------------------------------ ethernet */

/** Wired cards from sysfs: "==iface eth0" then key=value lines. */
export function parseEthernet(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text || '').split('\n')) {
    const l = raw.trim();
    const m = /^==iface (\S+)$/.exec(l);
    if (m) {
      cur = { interface: m[1] };
      out.push(cur);
      continue;
    }
    const kv = /^(\w+)=(.*)$/.exec(l);
    if (cur && kv) cur[kv[1]] = kv[2].trim();
  }
  const int = (v) => (v === undefined || v === '' || !/^-?\d+$/.test(v) ? null : Number(v));
  return out.filter((e) => !VIRTUAL_IFACE.test(e.interface)).map((e) => {
    const speed = int(e.speed);
    return {
      interface: e.interface,
      cable: e.carrier === '1',
      speedMbps: speed !== null && speed > 0 ? speed : null,
      duplex: e.duplex && e.duplex !== 'unknown' ? e.duplex : null,
      mtu: int(e.mtu),
      mac: e.address || null,
      state: e.operstate || null,
      driver: e.driver || null,
      rxBytes: int(e.rx_bytes),
      txBytes: int(e.tx_bytes),
      rxErrors: int(e.rx_errors),
      txErrors: int(e.tx_errors),
      rxDropped: int(e.rx_dropped),
    };
  }).sort((a, b) => Number(b.cable) - Number(a.cable) || a.interface.localeCompare(b.interface));
}

/** Everything the IP management card shows. */
export async function ipState(conn, row) {
  const facts = splitSections((await exec(conn, READ_SCRIPT, { timeout: 15000 })).stdout);
  const { interfaces, gateway } = parseInterfaces(facts.addr, facts.route);
  const dns = parseDns(facts.dns, facts.resolv, gateway?.dev);

  let flags = {};
  try {
    const check = await rootExec(conn, row, CHECK_SCRIPT, { timeout: 15000 });
    flags = Object.fromEntries(lines(check.stdout).map((l) => l.split('=')).filter((p) => p.length === 2));
  } catch { /* treated as no root below */ }

  let reason = null;
  if (!flags.root) reason = `The SSH login "${row.username}" cannot become root, so the IP cannot be changed from here. Connect as root, give it sudo, or store its sudo password on the server.`;
  else if (!flags.netplan || !flags.files) reason = 'This server\'s network is not set up with netplan, so the IP cannot be changed from here.';
  else if (flags.nm) reason = 'This server\'s network is managed by NetworkManager, so the IP cannot be changed from here.';
  else if (!flags.yaml) reason = 'This server is missing python3-yaml (normally installed with netplan), so the IP cannot be changed from here.';

  const wpa = Object.fromEntries(Object.entries(flags).filter(([k]) => k.startsWith('wpa_')).map(([k, v]) => [k.slice(4), v]));
  const wifi = parseWifi({ iw: facts.wifi, nm: facts.nmwifi, proc: facts.procwifi, wpa });

  const ethernet = parseEthernet(facts.eth);

  return { interfaces, gateway, dns, wifi, ethernet, manageable: !reason, reason, pending: Boolean(flags.pending) };
}

/* ------------------------------------------------------------ changing */

/*
 * Runs on the server with the change as base64 JSON in argv[1]. Strips the
 * address settings of the interface from every other netplan file (keeping
 * routes that are not the default one), then writes ours.
 */
const EDIT_PY = `
import base64, glob, json, os, sys, yaml
c = json.loads(base64.b64decode(sys.argv[1]).decode())
iface, ours = c['iface'], c['ours']
DEFAULTS = ('default', '0.0.0.0/0')
found, kind = None, 'ethernets'
for f in sorted(glob.glob('/etc/netplan/*.yaml')):
    if f == ours:
        continue
    with open(f) as h:
        data = yaml.safe_load(h) or {}
    net = data.get('network') or {}
    changed = False
    for k in ('ethernets', 'wifis'):
        for nid, conf in list((net.get(k) or {}).items()):
            conf = conf or {}
            if nid != iface and conf.get('set-name') != iface:
                continue
            found, kind = nid, k
            for key in ('dhcp4', 'addresses', 'gateway4', 'nameservers'):
                if key in conf:
                    del conf[key]
                    changed = True
            if 'routes' in conf:
                keep = [r for r in (conf['routes'] or []) if str((r or {}).get('to')) not in DEFAULTS]
                if keep:
                    conf['routes'] = keep
                else:
                    del conf['routes']
                changed = True
            net[k][nid] = conf
    if changed:
        with open(f, 'w') as h:
            yaml.safe_dump(data, h, default_flow_style=False, sort_keys=False)
        os.chmod(f, 0o600)
mine = {}
if os.path.exists(ours):
    with open(ours) as h:
        mine = yaml.safe_load(h) or {}
net = mine.setdefault('network', {})
net['version'] = 2
nid = found or iface
for k in ('ethernets', 'wifis'):
    if k != kind:
        (net.get(k) or {}).pop(nid, None)
net.setdefault(kind, {})[nid] = {
    'dhcp4': False,
    'addresses': [c['cidr']],
    'routes': [dict({'to': '0.0.0.0/0', 'via': c['gateway']}, **({'on-link': True} if c['cidr'].endswith('/32') else {}))],
    'nameservers': {'addresses': c['dns']},
}
with open(ours, 'w') as h:
    h.write('# Written by AJ Pilot (server page > Network > IP management).\\n')
    yaml.safe_dump(mine, h, default_flow_style=False, sort_keys=False)
os.chmod(ours, 0o600)
`;

const RESTORE = `find /etc/netplan -maxdepth 1 -name '*.yaml' -delete
cp -a ${STATE_DIR}/backup/. /etc/netplan/
[ -f ${STATE_DIR}/cloudcfg ] && rm -f ${CLOUD_CFG}`;

const ROLLBACK_SH = `sleep ${ROLLBACK_SECONDS}
[ -f ${STATE_DIR}/pending ] || exit 0
${RESTORE}
netplan apply
rm -f ${STATE_DIR}/pending
date > ${STATE_DIR}/rolledback
`;

/** Back up, write, check, then switch over a few seconds later with the watchdog armed. */
export function applyScript(value) {
  const change = b64(JSON.stringify({ iface: value.interface, ours: OUR_FILE, cidr: value.cidr, gateway: value.gateway, dns: value.dns }));
  return `set -u
[ "$(id -u)" = 0 ] || { echo "@@notroot" >&2; exit 97; }
D=${STATE_DIR}
[ -f "$D/pending" ] && { echo "@@pending" >&2; exit 98; }
command -v netplan >/dev/null 2>&1 || { echo "@@nonetplan" >&2; exit 99; }
rm -rf "$D"; mkdir -p "$D/backup"; chmod 700 "$D"
cp -a /etc/netplan/. "$D/backup/"
restore() {
${RESTORE}
}
echo ${b64(EDIT_PY)} | base64 -d > "$D/edit.py"
if ! out=$(python3 "$D/edit.py" ${change} 2>&1); then restore; echo "$out" >&2; echo "@@edit" >&2; exit 1; fi
if [ -d /etc/cloud/cloud.cfg.d ] && [ ! -f ${CLOUD_CFG} ]; then
  echo 'network: {config: disabled}' > ${CLOUD_CFG}; touch "$D/cloudcfg"
fi
if ! out=$(netplan generate 2>&1); then restore; netplan generate >/dev/null 2>&1; echo "$out" >&2; echo "@@generate" >&2; exit 1; fi
touch "$D/pending"
echo ${b64(ROLLBACK_SH)} | base64 -d > "$D/rollback.sh"
setsid nohup sh "$D/rollback.sh" >/dev/null 2>&1 < /dev/null &
setsid nohup sh -c 'sleep ${APPLY_DELAY_SECONDS}; netplan apply; touch ${STATE_DIR}/applied' >/dev/null 2>&1 < /dev/null &
echo "@@ok"
`;
}

/** The lines worth showing: netplan's own "Error …" lines when there are any, else the last few. */
function lastLines(t, n = 4) {
  const all = String(t || '').trim().split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('@@'));
  const errors = all.filter((l) => /error/i.test(l));
  return (errors.length ? errors : all).slice(-n).join(' · ').slice(0, 400);
}

/**
 * Set or change the static address. The interface must be one the card
 * showed; returns what the browser needs to reconnect and confirm.
 */
export async function applyStaticIp(conn, row, value) {
  const state = await ipState(conn, row);
  if (!state.manageable) throw new Error(state.reason);
  if (state.pending) throw Object.assign(new Error('An IP change is already waiting to be confirmed on this server — wait two minutes and try again'), { status: 409 });
  const card = state.interfaces.find((i) => i.name === value.interface);
  if (!card) throw new Error(`There is no network card called ${value.interface} on this server`);

  const result = await rootExec(conn, row, applyScript(value), { timeout: 60000 });
  if (result.code === 97) throw new Error(`The SSH login "${row.username}" cannot become root, so the IP cannot be changed`);
  if (result.code === 98) throw Object.assign(new Error('An IP change is already waiting to be confirmed on this server — wait two minutes and try again'), { status: 409 });
  if (result.code === 99) throw new Error('netplan is not installed on this server');
  if (!/@@ok/.test(result.stdout)) {
    const why = /@@generate/.test(result.stderr) ? 'netplan rejected the new settings, so nothing was changed' : 'The new settings could not be written, so nothing was changed';
    const detail = lastLines(result.stderr);
    throw Object.assign(new Error(`${why}${detail ? `: ${detail}` : ''}`), { cause: result.stderr });
  }

  // The panel follows the address only when it was reaching the server by the old one.
  const connectTo = row.host === card.address && card.address !== value.ip ? value.ip : row.host;
  return {
    applying: true,
    rollbackSeconds: ROLLBACK_SECONDS,
    interface: value.interface,
    address: value.cidr,
    previous: card.cidr ? { address: card.cidr, mode: card.mode } : null,
    connectTo,
  };
}

const CONFIRM_SCRIPT = (iface, cidr) => `D=${STATE_DIR}
if [ ! -f "$D/pending" ]; then [ -f "$D/rolledback" ] && echo "@@rolledback" || echo "@@nopending"; exit 0; fi
[ -f "$D/applied" ] || { echo "@@notapplied"; exit 0; }
ip -4 -o addr show dev ${iface} | grep -q "inet ${cidr} " || { echo "@@noaddr"; exit 0; }
rm -f "$D/pending"
echo "@@confirmed"
`;

/**
 * Called on a connection to wherever the server should now be. Disarms the
 * watchdog when the new address is up. `{ retry: true }` means try again.
 */
export async function confirmStaticIp(conn, row, value) {
  const result = await rootExec(conn, row, CONFIRM_SCRIPT(value.interface, value.cidr), { timeout: 15000 });
  const out = result.stdout;
  if (/@@confirmed/.test(out)) return { confirmed: true };
  if (/@@rolledback/.test(out)) return { confirmed: false, rolledBack: true };
  if (/@@nopending/.test(out)) return { confirmed: false, nothingPending: true };
  return { confirmed: false, retry: true, waiting: /@@notapplied/.test(out) ? 'applying' : 'address' };
}
