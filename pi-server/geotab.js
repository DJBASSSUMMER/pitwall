'use strict';
/* MyGeotab sync: reads each database through the JSON-RPC API (Authenticate + Get only)
   and turns devices into Pitwall device rows. Same rules as the Pitwall add-in. */
const H = 3600e3, D = 24 * H;
const IDS = { unplugged: 'DiagnosticDeviceHasBeenUnpluggedId', voltage: 'DiagnosticGoDeviceVoltageId', ignition: 'DiagnosticIgnitionId', allPower: 'DiagnosticDeviceRestartedBecauseAllPowerWasRemovedId' };
const CNG_GROUP = 'GroupCompressedNaturalGasId', CNG_NAME = /\bcng\b|compressed natural gas/i;
const MAX_INSPECT = 300, CALLS_PER_BATCH = 100;

class GeotabError extends Error { constructor(msg, name) { super(msg); this.geotabName = name || ''; } }

async function rpc(host, method, params, fetchImpl) {
  const res = await (fetchImpl || fetch)('https://' + host + '/apiv1', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params }), signal: AbortSignal.timeout(120000)
  });
  if (!res.ok) throw new GeotabError('MyGeotab answered HTTP ' + res.status);
  const j = await res.json();
  if (j.error) {
    const e = (j.error.errors && j.error.errors[0]) || j.error;
    throw new GeotabError(e.message || j.error.message || 'MyGeotab error', e.name || j.error.name);
  }
  return j.result;
}

/* One authenticated session per database, re-used until MyGeotab rejects it. */
class Session {
  constructor(cred, fetchImpl) { this.cred = cred; this.fetch = fetchImpl; this.auth = null; }
  async login() {
    const server = this.cred.server || 'my.geotab.com';
    const r = await rpc(server, 'Authenticate', { database: this.cred.database, userName: this.cred.userName, password: this.cred.password }, this.fetch);
    this.auth = { credentials: r.credentials, host: !r.path || r.path === 'ThisServer' ? server : r.path };
  }
  async call(method, params) {
    if (!this.auth) await this.login();
    try { return await rpc(this.auth.host, method, Object.assign({}, params, { credentials: this.auth.credentials }), this.fetch); }
    catch (e) {
      if (/InvalidUser|DbUnavailable|session/i.test(e.geotabName + ' ' + e.message)) { await this.login(); return rpc(this.auth.host, method, Object.assign({}, params, { credentials: this.auth.credentials }), this.fetch); }
      throw e;
    }
  }
  get(typeName, search, resultsLimit) { return this.call('Get', { typeName, search, resultsLimit }); }
  async multi(calls) {
    let out = [];
    for (let i = 0; i < calls.length; i += CALLS_PER_BATCH) out = out.concat(await this.call('ExecuteMultiCall', { calls: calls.slice(i, i + CALLS_PER_BATCH).map(c => ({ method: 'Get', params: c })) }));
    return out;
  }
}

/* What the device reported just before it went quiet (same rules as the add-in). */
function deriveSignal(r) {
  const byTime = (a, b) => Date.parse(a.dateTime) - Date.parse(b.dateTime);
  const volts = (r.volts || []).slice().sort(byTime), ign = (r.ign || []).slice().sort(byTime);
  const logs = (r.logs || []).filter(l => l.latitude || l.longitude).sort(byTime);
  if ((r.faults || []).length) return 'power_removed';
  const lastIgn = ign.length ? ign[ign.length - 1] : null, ignOn = lastIgn ? +lastIgn.data === 1 : null;
  const lastV = volts.length ? +volts[volts.length - 1].data : null;
  const low = volts.filter(v => +v.data > 0 && +v.data < 11.5).length;
  if (lastV != null && lastV < 6 && ignOn !== true) return 'power_removed';
  if (volts.length >= 3 && low / volts.length >= 0.5) return 'low_voltage';
  if (ignOn === true) {
    const lastLog = logs.length ? Date.parse(logs[logs.length - 1].dateTime) : null;
    return lastLog == null || Date.parse(lastIgn.dateTime) - lastLog > 20 * 60e3 ? 'ignition_no_gps' : 'normal';
  }
  if (ignOn === false) return 'normal_shutdown';
  return '';
}

/* CNG battery switch: days in the last 14 when power came back and the
   ignition went on within 15 minutes (driver flips the switch, then starts up). */
function disconnectDays(restarts, ign) {
  const ons = (ign || []).filter(s => +s.data === 1).map(s => Date.parse(s.dateTime)), days = {};
  (restarts || []).forEach(f => { const t = Date.parse(f.dateTime); if (ons.some(o => o >= t && o - t <= 15 * 60e3)) days[new Date(t).toDateString()] = 1; });
  return Object.keys(days).length;
}
/* Shutdown, then silence within 20 minutes, with a healthy resting battery. */
function looksLikeSwitch(o) {
  if (!['power_removed', 'normal_shutdown', ''].includes(o.sig)) return false;
  const byTime = (a, b) => Date.parse(a.dateTime) - Date.parse(b.dateTime);
  const ign = (o.ign || []).slice().sort(byTime), volts = (o.volts || []).filter(v => +v.data >= 6).sort(byTime);
  const resting = volts.length ? +volts[volts.length - 1].data : null, last = Date.parse(o.lastCommAt), lastIgn = ign[ign.length - 1];
  if (resting != null && resting < 11.8) return false;
  if (lastIgn && +lastIgn.data === 0) return !isNaN(last) && last - Date.parse(lastIgn.dateTime) <= 20 * 60e3;
  return !lastIgn && o.routine && o.sig === 'power_removed';
}

function slug(v) { return String(v || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60); }

async function syncDatabase(session, entry, onProgress) {
  const db = entry.database, cid = slug(entry.customer || db), now = new Date(), nowIso = now.toISOString(), asOf = now.getTime();
  onProgress && onProgress('Reading devices…');
  const [devices, statuses, cngGroupList] = await Promise.all([
    session.get('Device', { fromDate: nowIso }, 50000),
    session.get('DeviceStatusInfo', undefined, 50000),
    session.get('Group', { name: '%CNG%' }, 50).catch(() => [])
  ]);
  const cngGroups = { [CNG_GROUP]: 1 }; (cngGroupList || []).forEach(g => { if (g && g.name && CNG_NAME.test(g.name)) cngGroups[g.id] = 1; });
  const st = {}; (statuses || []).forEach(s => { if (s.device) st[s.device.id] = s; });
  const rows = (devices || []).map(d => { const s = st[d.id] || {}; return { id: d.id, serial: d.serialNumber || d.id, vehicle: d.name || d.serialNumber || d.id, activatedAt: d.activeFrom || null, lastCommAt: s.dateTime || null, isCng: (d.groups || []).some(g => g && cngGroups[g.id]) || CNG_NAME.test(d.name || '') }; });
  const silent = rows.filter(x => { const t = Date.parse(x.lastCommAt); return isNaN(t) || asOf - t >= D; })
    .sort((a, b) => (Date.parse(a.lastCommAt) || 0) - (Date.parse(b.lastCommAt) || 0));
  const inspect = silent.slice(0, MAX_INSPECT);
  if (inspect.length) {
    onProgress && onProgress('Checking ' + inspect.length + ' silent device' + (inspect.length === 1 ? '' : 's') + '…');
    const calls = [], from14 = new Date(asOf - 14 * D).toISOString();
    inspect.forEach(x => {
      x.at = calls.length;
      const t = Date.parse(x.lastCommAt), dev = { id: x.id };
      const to = isNaN(t) ? nowIso : new Date(t + 5 * 60e3).toISOString();
      const from = isNaN(t) ? new Date(asOf - 30 * D).toISOString() : new Date(t - 3 * H).toISOString();
      const gpsFrom = isNaN(t) ? from : new Date(t - 40 * 60e3).toISOString();
      calls.push({ typeName: 'FaultData', search: { deviceSearch: dev, diagnosticSearch: { id: IDS.unplugged }, fromDate: from, toDate: nowIso }, resultsLimit: 1 });
      calls.push({ typeName: 'StatusData', search: { deviceSearch: dev, diagnosticSearch: { id: IDS.voltage }, fromDate: from, toDate: to }, resultsLimit: 500 });
      calls.push({ typeName: 'StatusData', search: { deviceSearch: dev, diagnosticSearch: { id: IDS.ignition }, fromDate: from, toDate: to }, resultsLimit: 200 });
      calls.push({ typeName: 'LogRecord', search: { deviceSearch: dev, fromDate: gpsFrom, toDate: to }, resultsLimit: 500 });
      calls.push({ typeName: 'Trip', search: { deviceSearch: dev, fromDate: x.activatedAt || new Date(asOf - 365 * D).toISOString(), toDate: nowIso }, resultsLimit: 1 });
      if (x.isCng) {
        calls.push({ typeName: 'FaultData', search: { deviceSearch: dev, diagnosticSearch: { id: IDS.allPower }, fromDate: from14, toDate: nowIso }, resultsLimit: 200 });
        calls.push({ typeName: 'StatusData', search: { deviceSearch: dev, diagnosticSearch: { id: IDS.ignition }, fromDate: from14, toDate: nowIso }, resultsLimit: 3000 });
      }
    });
    const res = await session.multi(calls);
    inspect.forEach(x => {
      const b = x.at;
      let sig = deriveSignal({ faults: res[b], volts: res[b + 1], ign: res[b + 2], logs: res[b + 3] });
      if (x.isCng) {
        x.disconnects14 = disconnectDays(res[b + 5], res[b + 6]); x.routine = x.disconnects14 >= 2;
        if (looksLikeSwitch({ sig, ign: res[b + 2], volts: res[b + 1], lastCommAt: x.lastCommAt, routine: x.routine })) sig = 'battery_disconnect';
      }
      x.lastSignal = sig;
      x.lastTripAt = (res[b + 4] || []).length ? (x.lastCommAt || res[b + 4][0].stop) : null;
      x.inspected = true;
    });
  }
  const out = rows.map(x => ({
    serial: String(x.serial).replace(/[^A-Za-z0-9_.\-]/g, ''), customerId: cid, vehicle: x.vehicle, lastCommAt: x.lastCommAt,
    lastSignal: x.lastSignal || '', activatedAt: x.activatedAt, lastTripAt: x.inspected ? x.lastTripAt : x.lastCommAt,
    archived: false, milesToService: null, isCng: !!x.isCng, disconnects14: x.disconnects14 == null ? null : x.disconnects14, routine: !!x.routine, source: 'mygeotab', database: db
  }));
  return { cid, devices: out, silent: silent.length, inspected: inspect.length };
}

module.exports = { Session, syncDatabase, slug };
