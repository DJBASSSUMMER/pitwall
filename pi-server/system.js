'use strict';
/* Pi health for the Stream Deck plugin and admin tools: CPU, temperature, memory, disk,
   network, internet / MyGeotab / Cloudflare reachability, version and update status.
   Linux-only bits fail soft (null) so this still runs on a Mac or in dev. No outside packages. */

const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const APP_DIR = __dirname;
const UPDATE_LOG = '/var/log/pitwall-update.log';
const START = Date.now();

const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return null; } };
const run = (cmd, args, ms) => new Promise(res => execFile(cmd, args, { timeout: ms || 3000 }, (e, out) => res(e ? null : String(out).trim())));

/* ---------- samplers (every 5 s) for rates that need two readings ---------- */
let cpuPrev = null, cpuPct = null, cpuCores = [];
let netPrev = null, net = { iface: null, rxBps: 0, txBps: 0, rxTotal: 0, txTotal: 0 };
let diskPrev = null, diskIo = { readBps: 0, writeBps: 0 };

function cpuSample() {
  const cpus = os.cpus().map(c => { const t = c.times; return { idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq }; });
  if (cpuPrev && cpuPrev.length === cpus.length) {
    cpuCores = cpus.map((c, i) => { const dt = c.total - cpuPrev[i].total; return dt > 0 ? Math.round(100 * (1 - (c.idle - cpuPrev[i].idle) / dt)) : 0; });
    cpuPct = Math.round(cpuCores.reduce((a, b) => a + b, 0) / cpuCores.length);
  }
  cpuPrev = cpus;
}
function mainIface() {
  const ifs = os.networkInterfaces();
  for (const pref of ['eth0', 'end0', 'enp1s0', 'wlan0']) if (ifs[pref] && ifs[pref].some(a => a.family === 'IPv4' && !a.internal)) return pref;
  for (const k of Object.keys(ifs)) if (ifs[k].some(a => a.family === 'IPv4' && !a.internal)) return k;
  return null;
}
function netSample() {
  const txt = read('/proc/net/dev'); if (!txt) return;
  const iface = mainIface(); if (!iface) return;
  const line = txt.split('\n').find(l => l.trim().startsWith(iface + ':')); if (!line) return;
  const f = line.split(':')[1].trim().split(/\s+/).map(Number), now = Date.now();
  const cur = { at: now, rx: f[0], tx: f[8], rxErr: f[2], txErr: f[10], drop: f[3] + f[11] };
  if (netPrev && netPrev.iface === iface) {
    const dt = (now - netPrev.at) / 1000;
    net = { iface, rxBps: Math.max(0, Math.round((cur.rx - netPrev.rx) / dt)), txBps: Math.max(0, Math.round((cur.tx - netPrev.tx) / dt)), rxTotal: cur.rx, txTotal: cur.tx, errors: cur.rxErr + cur.txErr, drops: cur.drop };
  }
  netPrev = Object.assign(cur, { iface });
}
function diskSample() {
  const txt = read('/proc/diskstats'); if (!txt) return;
  const line = txt.split('\n').map(l => l.trim().split(/\s+/)).find(p => /^(mmcblk0|nvme0n1|sda)$/.test(p[2])); if (!line) return;
  const now = Date.now(), cur = { at: now, r: +line[5] * 512, w: +line[9] * 512 };
  if (diskPrev) { const dt = (now - diskPrev.at) / 1000; diskIo = { readBps: Math.max(0, Math.round((cur.r - diskPrev.r) / dt)), writeBps: Math.max(0, Math.round((cur.w - diskPrev.w) / dt)) }; }
  diskPrev = cur;
}
function sample() { cpuSample(); netSample(); diskSample(); }
sample(); setInterval(sample, 5000).unref();

/* ---------- reachability (every 60 s) ---------- */
let reach = { internetMs: null, geotabMs: null, githubMs: null, checkedAt: null };
async function timeIt(url) {
  const t = Date.now();
  try { const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(6000) }); return r.status < 600 ? Date.now() - t : null; } catch (e) { return null; }
}
async function checkReach() {
  const [internetMs, geotabMs, githubMs] = await Promise.all([timeIt('https://1.1.1.1/'), timeIt('https://my.geotab.com/'), timeIt('https://github.com/')]);
  reach = { internetMs, geotabMs, githubMs, checkedAt: new Date().toISOString() };
}
checkReach(); setInterval(checkReach, 60e3).unref();

/* ---------- slow facts (every 60 s): services, throttling, Wi-Fi, public IP ---------- */
let slow = {};
async function checkSlow() {
  const [cloudflared, updTimer, throttled, wifi, ssid, model, publicIp, osRel] = await Promise.all([
    run('systemctl', ['is-active', 'cloudflared']),
    run('systemctl', ['show', 'pitwall-update.timer', '--property=NextElapseUSecRealtime', '--value']),
    run('vcgencmd', ['get_throttled']),
    read('/proc/net/wireless'),
    run('iwgetid', ['-r']),
    read('/proc/device-tree/model'),
    fetch('https://api.ipify.org', { signal: AbortSignal.timeout(5000) }).then(r => r.ok ? r.text() : null).catch(() => null),
    read('/etc/os-release')
  ]);
  let wifiDbm = null;
  if (wifi) { const l = wifi.split('\n').find(x => /wlan\d:/.test(x)); if (l) { const p = l.trim().split(/\s+/); wifiDbm = parseFloat(p[3]); } }
  const thr = throttled && /0x([0-9a-f]+)/i.exec(throttled), tv = thr ? parseInt(thr[1], 16) : null;
  slow = {
    tunnel: cloudflared || null,
    nextUpdateCheck: updTimer && updTimer !== 'n/a' ? updTimer : null,
    throttled: tv == null ? null : { now: !!(tv & 0x4), underVoltageNow: !!(tv & 0x1), underVoltageSinceBoot: !!(tv & 0x10000), throttledSinceBoot: !!(tv & 0x40000), raw: '0x' + tv.toString(16) },
    wifiDbm, ssid: ssid || null,
    model: model ? model.replace(/\0/g, '').trim() : null,
    publicIp: publicIp ? publicIp.trim() : null,
    osName: osRel ? ((/PRETTY_NAME="([^"]+)"/.exec(osRel) || [])[1] || null) : null
  };
}
checkSlow(); setInterval(checkSlow, 60e3).unref();

/* ---------- one snapshot ---------- */
function snapshot(extra) {
  const ifs = os.networkInterfaces(), iface = net.iface || mainIface();
  const lan = iface && (ifs[iface] || []).find(a => a.family === 'IPv4');
  let disk = null;
  try { const s = fs.statfsSync(APP_DIR); disk = { total: s.blocks * s.bsize, free: s.bavail * s.bsize }; disk.usedPct = Math.round(100 * (1 - disk.free / disk.total)); } catch (e) {}
  const t = read('/sys/class/thermal/thermal_zone0/temp');
  const mem = { total: os.totalmem(), free: os.freemem() };
  const mi = read('/proc/meminfo'); if (mi) { const av = /MemAvailable:\s+(\d+)/.exec(mi); if (av) mem.free = +av[1] * 1024; const sw = /SwapTotal:\s+(\d+)[\s\S]*SwapFree:\s+(\d+)/.exec(mi); if (sw) mem.swapUsed = (+sw[1] - +sw[2]) * 1024; }
  mem.usedPct = Math.round(100 * (1 - mem.free / mem.total));
  const upd = read(UPDATE_LOG);
  const lastUpd = upd ? upd.trim().split('\n').reverse().find(l => /^\[/.test(l)) || null : null;
  const updM = lastUpd && /^\[([^\]]+)\]\s*(.*)$/.exec(lastUpd);
  return Object.assign({
    at: new Date().toISOString(),
    host: os.hostname(), model: slow.model || null, os: slow.osName || (os.type() + ' ' + os.release()), arch: os.arch(),
    uptimeSec: Math.round(os.uptime()), appUptimeSec: Math.round((Date.now() - START) / 1000),
    cpu: { pct: cpuPct, cores: cpuCores, count: os.cpus().length, load: os.loadavg().map(x => Math.round(x * 100) / 100), tempC: t ? Math.round(+t / 100) / 10 : null },
    throttled: slow.throttled || null,
    mem, disk, diskIo,
    proc: { rss: process.memoryUsage().rss, heap: process.memoryUsage().heapUsed, node: process.version, pid: process.pid },
    net: { iface, lanIp: lan ? lan.address : null, publicIp: slow.publicIp || null, rxBps: net.rxBps, txBps: net.txBps, rxTotal: net.rxTotal, txTotal: net.txTotal, errors: net.errors || 0, drops: net.drops || 0, wifiDbm: slow.wifiDbm, ssid: slow.ssid },
    reach, tunnel: slow.tunnel,
    version: (read(path.join(APP_DIR, '.pitwall-version')) || '').trim() || null,
    pkgVersion: (() => { try { return require('./package.json').version; } catch (e) { return null; } })(),
    update: { last: updM ? updM[2] : null, lastAt: updM ? updM[1] : null, nextCheck: slow.nextUpdateCheck || null, requested: fs.existsSync(path.join(process.env.PITWALL_DATA || path.join(APP_DIR, 'data'), 'update-request')) }
  }, extra || {});
}

module.exports = { snapshot };
