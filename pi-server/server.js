'use strict';
/* Pitwall server for the Raspberry Pi.
   Serves the Pitwall Beta v1.2.6 pages and answers their API under /pitwall/app/api/.
   No outside packages: Node's own http + crypto, data kept in data/store.json.

   Run:            node server.js            (PORT env, default 3000)
   Reset a login:  node server.js reset-password <username> <new-password>
   List logins:    node server.js list-users                                  */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Geotab = require('./geotab.js');
const System = require('./system.js');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.PITWALL_DATA || path.join(__dirname, 'data');
const STORE = path.join(DATA_DIR, 'store.json');
const KEY_FILE = path.join(DATA_DIR, 'secret.key');
const PUB = path.join(__dirname, 'public');
const BACKUP_DIR = process.env.PITWALL_BACKUP_DIR || '/var/backups/pitwall';
const SYNC_MINUTES = 15;
const APP = '/pitwall/app';
const ROLES = ['admin', 'editor', 'staff', 'customer'];
const ADMIN_PATHS = /^(settings|devices|customers)(\/|$)/;
const SESSION_DAYS = 30;

/* ---------------- storage ---------------- */
fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(KEY_FILE)) fs.writeFileSync(KEY_FILE, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const KEY = Buffer.from(fs.readFileSync(KEY_FILE, 'utf8').trim(), 'hex');

function freshStore() {
  return { v: 1, createdAt: iso(), users: [], sessions: {}, unsub: {}, announcement: null, announceLog: [],
    workspaces: { main: newWorkspace('main', 'My workspace', true) } };
}
function newWorkspace(id, name, main) { return { id, name, main: !!main, status: 'active', createdAt: iso(), docs: {}, geo: {}, lastSyncAt: 0 }; }
let S;
try { S = JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch (e) {
  if (fs.existsSync(STORE)) { const bad = STORE + '.unreadable-' + Date.now(); fs.renameSync(STORE, bad); console.error('store.json was unreadable; moved to ' + bad); }
  S = freshStore();
}
let saveTimer = null;
function save(now) {
  clearTimeout(saveTimer);
  const write = () => { const tmp = STORE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(S)); fs.renameSync(tmp, STORE); };
  if (now) write(); else saveTimer = setTimeout(write, 400);
}
if (!['reset-password', 'list-users'].includes(process.argv[2])) save(true);
process.on('SIGTERM', () => { save(true); process.exit(0); });
process.on('SIGINT', () => { save(true); process.exit(0); });

function iso(ms) { return new Date(ms == null ? Date.now() : ms).toISOString(); }
function clone(v) { return v == null ? null : JSON.parse(JSON.stringify(v)); }
function rid(n) { return crypto.randomBytes(n).toString('hex'); }

/* encryption for saved MyGeotab passwords */
function enc(text) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv); const out = Buffer.concat([c.update(String(text), 'utf8'), c.final()]); return [iv, c.getAuthTag(), out].map(b => b.toString('base64')).join('.'); }
function dec(s) { const [iv, tag, data] = String(s).split('.').map(x => Buffer.from(x, 'base64')); const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv); d.setAuthTag(tag); return Buffer.concat([d.update(data), d.final()]).toString('utf8'); }

/* ---------------- people ---------------- */
function hashPw(pw, salt) { return crypto.pbkdf2Sync(String(pw), salt, 120000, 32, 'sha256').toString('hex'); }
function makeUser(o) {
  const salt = rid(16);
  return { id: 'u_' + rid(11), ws: o.ws, username: o.username.toLowerCase(), name: o.name, role: o.role, customerId: o.role === 'customer' ? o.customerId : undefined,
    owner: !!o.owner, salt, hash: hashPw(o.password, salt), mustChangePassword: !!o.mustChangePassword, createdAt: iso(), createdBy: o.createdBy || null };
}
function setPw(u, pw) { u.salt = rid(16); u.hash = hashPw(pw, u.salt); }
function checkPw(u, pw) { const h = hashPw(pw, u.salt); return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(u.hash, 'hex')); }
const userById = id => S.users.find(u => u.id === id) || null;
const goodUsername = s => /^[a-z0-9._@-]{2,64}$/.test(s);
function randomPassword() { const w = 'abcdefghjkmnpqrstuvwxyz23456789'; let s = ''; const b = crypto.randomBytes(12); for (const x of b) s += w[x % w.length]; return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8, 12); }

/* ---------------- CLI helpers ---------------- */
if (process.argv[2] === 'reset-password') {
  const un = String(process.argv[3] || '').toLowerCase(), pw = process.argv[4];
  const u = S.users.find(x => x.username === un);
  if (!u || !pw || pw.length < 8) { console.log('Usage: node server.js reset-password <username> <new-password (8+ chars)>'); if (un && !u) console.log('No login named ' + un); process.exit(1); }
  /* If Pitwall is running it picks this up within a few seconds; otherwise apply it here. */
  const req = path.join(DATA_DIR, 'reset-request.json');
  fs.writeFileSync(req, JSON.stringify({ username: un, password: pw }), { mode: 0o600 });
  let waited = 0;
  const t = setInterval(() => {
    waited += 500;
    if (!fs.existsSync(req)) { clearInterval(t); console.log('Password reset for ' + un + '. They will choose a new one when they sign in.'); process.exit(0); }
    if (waited >= 8000) { clearInterval(t); fs.unlinkSync(req); setPw(u, pw); u.mustChangePassword = true; save(true); console.log('Password reset for ' + un + ' (Pitwall wasn’t running). They will choose a new one when they sign in.'); process.exit(0); }
  }, 500);
}
else if (process.argv[2] === 'list-users') {
  S.users.forEach(u => console.log([u.username, u.role, u.owner ? 'owner' : '', 'workspace=' + u.ws].filter(Boolean).join('  ')));
  if (!S.users.length) console.log('No logins yet. Open Pitwall in a browser to create the first admin.');
  process.exit(0);
}

setInterval(() => {
  const req = path.join(DATA_DIR, 'reset-request.json');
  if (['reset-password', 'list-users'].includes(process.argv[2]) || !fs.existsSync(req)) return;
  try {
    const r = JSON.parse(fs.readFileSync(req, 'utf8')); fs.unlinkSync(req);
    const u = S.users.find(x => x.username === r.username);
    if (u && r.password && String(r.password).length >= 8) { setPw(u, r.password); u.mustChangePassword = true; for (const t of Object.keys(S.sessions)) if (S.sessions[t].uid === u.id) delete S.sessions[t]; save(true); console.log('Password reset for ' + u.username); }
  } catch (e) { console.error('reset request', e.message); }
}, 2000);

/* ---------------- documents (per workspace) ---------------- */
let seq = Date.now(); const changes = {}; // ws -> [{seq, path}]
function W(ws) { return S.workspaces[ws]; }
function getDoc(ws, p) { return W(ws).docs[p] || null; }
function changed(ws, p) { save(); seq++; (changes[ws] = changes[ws] || []).push({ seq, path: p }); if (changes[ws].length > 3000) changes[ws].splice(0, 1000); pushEvent(ws, p); }
function setDoc(ws, p, d) { W(ws).docs[p] = { data: clone(d) }; changed(ws, p); }
function updDoc(ws, p, patch) { const m = Object.assign({}, W(ws).docs[p] ? W(ws).docs[p].data : {}, clone(patch)); Object.keys(m).forEach(k => { if (m[k] && m[k].__delete__ === true) delete m[k]; }); setDoc(ws, p, m); }
function delDoc(ws, p) { if (W(ws).docs[p]) { delete W(ws).docs[p]; changed(ws, p); } }
function addDoc(ws, col, d) { const id = Date.now().toString(36) + rid(3); setDoc(ws, col + '/' + id, d); return id; }
function list(ws, col) { const pre = col + '/', out = [], docs = W(ws).docs; for (const k of Object.keys(docs)) if (k.startsWith(pre) && k.indexOf('/', pre.length) < 0) out.push({ id: k.slice(pre.length), data: docs[k].data }); return out; }
function valid(p, even) { if (typeof p !== 'string' || !p || p.length > 1000) return false; const s = p.split('/'); if (s.some(x => !/^[A-Za-z0-9_\-.~:@+]{1,200}$/.test(x) || x === '.' || x === '..')) return false; return even ? s.length % 2 === 0 : s.length % 2 === 1; }
const locks = {};
function acquire(ws, p, holder, ttl) { const k = ws + '|' + p, l = locks[k]; if (l && l.until > Date.now() && l.holder !== holder) return { acquired: false }; locks[k] = { holder, until: Date.now() + Math.min(+ttl || 5000, 30000) }; return { acquired: true }; }

/* the company wall: what a customer (fleet manager) login may see */
function scopeDoc(ws, u, p, data) {
  if (!u || u.role !== 'customer') return true;
  const cid = u.customerId, s = p.split('/');
  if (s[0] === 'devices') return !!data && data.customerId === cid;
  if (s[0] === 'customers') return s[1] === cid && s.length === 2;
  if (s[0] === 'settings') return s[1] === 'meta' && s.length === 2;
  if (s[0] === 'counters') return s[1] === 'tickets' && s.length === 2;
  if (s[0] === 'tickets') {
    const t = getDoc(ws, 'tickets/' + s[1]);
    if (!t || t.data.customerId !== cid) return false;
    if (s.length === 2) return true;
    return s[2] === 'messages' && s.length === 4 && !(data && data.kind === 'note');
  }
  return false;
}
function customerWrite(ws, u, op, p, b) {
  const s = p.split('/'), cid = u.customerId, t = iso(), deny = [403, { code: 'invalid_argument', error: 'Not allowed for this account.' }];
  const counter = getDoc(ws, 'counters/tickets'), next = counter && +counter.data.next ? +counter.data.next : 1001;
  if (p === 'counters/tickets') {
    if (op === 'acquire') return [200, acquire(ws, p, u.id, b.ttlMs)];
    if (op === 'update' && b.data && b.data.next === next + 1 && Object.keys(b.data).length === 1) { updDoc(ws, p, { next: next + 1 }); return [200, { ok: true }]; }
    return deny;
  }
  if (s[0] === 'tickets' && s.length === 2 && op === 'set') {
    const d = b.data || {}, n = +d.number;
    if (getDoc(ws, p) || d.customerId !== cid || n !== Math.floor(n) || s[1] !== 't' + n || n >= next) return deny;
    setDoc(ws, p, { number: n, subject: String(d.subject || 'Help request').slice(0, 200), customerId: cid, category: 'Other', priority: 'Normal', status: 'new', assignee: null,
      contact: String(d.contact || u.name).slice(0, 200), serials: Array.isArray(d.serials) ? d.serials.slice(0, 200).map(String) : [], vehicles: Array.isArray(d.vehicles) ? d.vehicles.slice(0, 200).map(String) : [],
      source: d.source === 'brief' ? 'brief' : 'customer', briefKey: typeof d.briefKey === 'string' ? d.briefKey.slice(0, 200) : undefined, briefPeriod: typeof d.briefPeriod === 'string' ? d.briefPeriod.slice(0, 20) : undefined,
      createdBy: u.id, createdAt: t, updatedAt: t, firstResponseAt: null, resolvedAt: null });
    return [200, { ok: true }];
  }
  if (s[0] === 'tickets' && s.length === 3 && s[2] === 'messages' && op === 'add') {
    const tk = getDoc(ws, 'tickets/' + s[1]), m = b.data || {};
    if (!tk || tk.data.customerId !== cid) return deny;
    if (m.kind === 'event' && m.event === 'created') return [200, { id: addDoc(ws, p, { kind: 'event', event: 'created', by: u.id, at: t }) }];
    if (m.kind !== 'request') return deny;
    const id = addDoc(ws, p, { kind: 'request', body: String(m.body || '').slice(0, 20000), from: u.name, by: u.id, at: t });
    const nd = Object.assign({}, tk.data, { updatedAt: t });
    if (nd.status === 'waiting' || nd.status === 'resolved') { nd.status = 'open'; nd.resolvedAt = null; }
    setDoc(ws, 'tickets/' + s[1], nd);
    return [200, { id }];
  }
  return deny;
}

/* ---------------- live updates (server-sent events; pages also poll /changes) ---------------- */
const streams = []; // {res, ws, u}
function pushEvent(ws, p) {
  for (const s of streams) {
    if (s.ws !== ws) continue;
    const d = getDoc(ws, p);
    if (s.u.role === 'customer' && !(d && scopeDoc(ws, s.u, p, d.data))) continue;
    try { s.res.write('data: ' + JSON.stringify({ path: p }) + '\n\n'); } catch (e) {}
  }
}
setInterval(() => { for (const s of streams) { try { s.res.write(': ping\n\n'); } catch (e) {} } }, 25000);

/* ---------------- MyGeotab ---------------- */
const geoSessions = {}, syncing = {};
function geoCfg(ws) { const d = getDoc(ws, 'settings/geotab'); return (d && d.data) || { databases: [] }; }
function saveGeoCfg(ws, cfg) { cfg.updatedAt = iso(); setDoc(ws, 'settings/geotab', cfg); }
function setDbStatus(ws, db, patch) { const cfg = geoCfg(ws); cfg.databases = (cfg.databases || []).map(e => e.database === db ? Object.assign({}, e, patch) : e); saveGeoCfg(ws, cfg); }
function chunkDocs(cid, devs) { const docs = {}; for (let i = 0, n = 1; i < devs.length; i += 400, n++) docs[cid + '--' + n] = { customerId: cid, chunk: n, devices: devs.slice(i, i + 400) }; return docs; }
function geoError(e, db, server) {
  const m = (e && (e.geotabName || '') + ' ' + (e.message || '')) || '';
  if (/InvalidUser/i.test(m)) return 'MyGeotab refused the saved login for “' + db + '”. Remove the database and add it again with its current password.';
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|abort|timeout/i.test(m)) return 'Pitwall couldn’t reach MyGeotab at ' + (server || 'my.geotab.com') + '. Check the server name and the Pi’s internet connection.';
  return 'MyGeotab error: ' + (e && e.message || 'unknown');
}
function geoSession(ws, db) {
  const key = ws + '|' + db; if (geoSessions[key]) return geoSessions[key];
  const g = W(ws).geo[db]; if (!g) return null;
  let password = ''; try { password = dec(g.pw); } catch (e) {}
  const s = new Geotab.Session({ database: db, userName: g.userName, password, server: g.server });
  if (g.auth) s.auth = g.auth;
  return (geoSessions[key] = s);
}
function runSync(ws, only) {
  if (syncing[ws]) return syncing[ws];
  const dbs = (geoCfg(ws).databases || []).filter(e => !only || e.database === only); let ok = 0;
  W(ws).lastSyncAt = Date.now(); save();
  syncing[ws] = (async () => {
    for (const entry of dbs) {
      const db = entry.database, g = W(ws).geo[db];
      if (!g) { setDbStatus(ws, db, { status: '', last: { at: iso(), error: 'No MyGeotab login saved for this database. Remove it and add it again.' } }); continue; }
      const s = geoSession(ws, db);
      setDbStatus(ws, db, { status: 'Syncing…' });
      try {
        const r = await Geotab.syncDatabase(s, entry, msg => setDbStatus(ws, db, { status: msg }));
        if (s.auth) { W(ws).geo[db].auth = s.auth; save(); }
        const docs = chunkDocs(r.cid, r.devices);
        Object.keys(docs).forEach(id => setDoc(ws, 'devices/' + id, docs[id]));
        list(ws, 'devices').forEach(d => { if (d.id.split('--')[0] === r.cid && !docs[d.id]) delDoc(ws, 'devices/' + d.id); });
        const ex = getDoc(ws, 'customers/' + r.cid);
        setDoc(ws, 'customers/' + r.cid, Object.assign({}, ex && ex.data, { id: r.cid, name: entry.customer || db, database: db }));
        setDbStatus(ws, db, { status: '', last: { at: iso(), devices: r.devices.length, silent: r.silent, inspected: r.inspected, error: null } });
        ok++;
      } catch (e) {
        delete geoSessions[ws + '|' + db];
        setDbStatus(ws, db, { status: '', last: { at: iso(), error: geoError(e, db, g.server) } });
      }
    }
    if (ok) { const m = getDoc(ws, 'settings/meta'); setDoc(ws, 'settings/meta', Object.assign({}, m && m.data, { asOf: iso(), source: 'mygeotab', syncedAt: iso() })); }
    return ok;
  })().finally(() => { delete syncing[ws]; });
  return syncing[ws];
}
setInterval(() => {
  for (const ws of Object.keys(S.workspaces)) {
    const w = W(ws);
    if (w.status !== 'active' || !(geoCfg(ws).databases || []).length) continue;
    if (Date.now() - (w.lastSyncAt || 0) >= SYNC_MINUTES * 60e3 - 5000) runSync(ws).catch(e => console.error('sync', ws, e.message));
  }
}, 60e3);

/* ---------------- email (optional, through Resend) ---------------- */
const EMAIL_KEY = process.env.RESEND_API_KEY || '', EMAIL_FROM = process.env.PITWALL_EMAIL_FROM || '';
const emailReady = () => !!(EMAIL_KEY && EMAIL_FROM);
const isEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s || '');
function unsubToken(uid) { return crypto.createHmac('sha256', KEY).update('unsub:' + uid).digest('hex').slice(0, 32); }
async function sendEmail(to, subject, html) {
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + EMAIL_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject, html }), signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('Email service answered ' + r.status);
}
function noticeHtml(a, u, origin) {
  const e = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const link = origin + APP + '/login?unsub=' + u.id + '.' + unsubToken(u.id);
  return '<div style="font:15px/1.55 system-ui,sans-serif;color:#0f172a;max-width:520px"><p style="color:#C2410C;font-weight:700;letter-spacing:.08em;font-size:12px;text-transform:uppercase">Pitwall update</p>'
    + '<h2>' + e(a.title) + '</h2><ul>' + a.items.map(i => '<li>' + e(i) + '</li>').join('') + '</ul><p><a href="' + e(origin + APP + '/') + '">Open Pitwall</a></p>'
    + '<p style="font-size:12px;color:#64748b">Don’t want these? <a href="' + e(link) + '">Stop update emails</a>.</p></div>';
}
function recipients(audience) {
  return S.users.filter(u => isEmail(u.username) && !S.unsub[u.id] && W(u.ws) && W(u.ws).status === 'active' && (audience !== 'admins' || u.role === 'admin'));
}

/* ---------------- backups (made nightly by the Pi's backup job) ---------------- */
function backupInfo() {
  let files = [];
  try { files = fs.readdirSync(BACKUP_DIR).filter(f => /^pitwall-.*\.tgz$/.test(f)).map(f => fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs).sort((a, b) => b - a); } catch (e) {}
  const latest = files.length ? new Date(files[0]).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' (' + files.length + ' kept)' : null;
  return { local: { daily: files.length, monthly: 0, latest }, drives: [], configured: files.length ? 1 : 0 };
}

/* ---------------- sessions ---------------- */
function cookies(req) { const o = {}; String(req.headers.cookie || '').split(';').forEach(c => { const i = c.indexOf('='); if (i > 0) o[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); }); return o; }
function secureReq(req) { return req.headers['x-forwarded-proto'] === 'https' || !!req.headers['cf-visitor']; }
function startSession(req, res, u) {
  const t = rid(24); S.sessions[t] = { uid: u.id, ws: u.ws, support: false, at: Date.now() }; save();
  res.setHeader('Set-Cookie', 'pw_session=' + t + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + SESSION_DAYS * 86400 + (secureReq(req) ? '; Secure' : ''));
}
function endSession(req, res) { const t = cookies(req).pw_session; if (t) { delete S.sessions[t]; save(); } res.setHeader('Set-Cookie', 'pw_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'); }
function current(req) {
  const t = cookies(req).pw_session, sess = t && S.sessions[t];
  if (!sess) return null;
  if (Date.now() - sess.at > SESSION_DAYS * 86400e3) { delete S.sessions[t]; save(); return null; }
  const base = userById(sess.uid);
  if (!base) { delete S.sessions[t]; save(); return null; }
  if (!W(sess.ws)) { sess.ws = base.ws; sess.support = false; }
  if (!base.owner && W(base.ws).status !== 'active') return null;   // paused workspace
  if (Date.now() - sess.at > 3600e3) { sess.at = Date.now(); save(); }
  const u = sess.support ? Object.assign({}, base, { role: 'admin', customerId: undefined }) : base;
  return { u, base, sess, ws: sess.ws };
}
function publicUser(c) {
  const u = c.u, w = W(c.ws);
  return { id: u.id, name: u.name, username: u.username, role: u.role, customerId: u.customerId || null, mustChangePassword: !!c.base.mustChangePassword,
    owner: !!c.base.owner, support: !!c.sess.support, workspace: { id: w.id, name: w.name } };
}
setInterval(() => { const cut = Date.now() - SESSION_DAYS * 86400e3; let n = 0; for (const t of Object.keys(S.sessions)) if (S.sessions[t].at < cut) { delete S.sessions[t]; n++; } if (n) save(); }, 6 * 3600e3);

/* ---------------- API routes ---------------- */
const failed = {};
const canEdit = u => u && (u.role === 'admin' || u.role === 'editor');
function wsStats(w) {
  let vehicles = 0; for (const k of Object.keys(w.docs)) if (k.startsWith('devices/')) vehicles += ((w.docs[k].data || {}).devices || []).length;
  const people = S.users.filter(u => u.ws === w.id && !u.owner);
  const meta = w.docs['settings/meta'], geo = w.docs['settings/geotab'];
  return { id: w.id, name: w.name, main: w.main, status: w.status, admins: people.filter(u => u.role === 'admin').map(u => u.name), people: people.length,
    databases: ((geo && geo.data.databases) || []).length, syncedAt: (meta && meta.data.syncedAt) || null,
    customers: Object.keys(w.docs).filter(k => /^customers\/[^/]+$/.test(k)).length, vehicles,
    lastLoginAt: S.users.filter(u => u.ws === w.id).map(u => u.lastLoginAt).filter(Boolean).sort().pop() || null };
}

async function route(req, res, method, p, b) {
  const c = current(req);
  if (p === 'state' && method === 'GET') return [200, { setupNeeded: !S.users.length, setupAllowed: true, user: c ? publicUser(c) : null }];
  if (p === 'setup' && method === 'POST') {
    if (S.users.length) return [409, { error: 'Pitwall is already set up here. Sign in instead.' }];
    const un = String(b.username || '').trim().toLowerCase();
    if (!goodUsername(un) || !b.password || String(b.password).length < 8) return [400, { error: 'Choose a username of letters and numbers and a password of at least 8 characters.' }];
    const nu = makeUser({ ws: 'main', username: un, name: String(b.name || un).trim().slice(0, 100), role: 'admin', password: b.password, owner: true });
    nu.lastLoginAt = iso(); S.users.push(nu); save(true); startSession(req, res, nu);
    return [200, { ok: true, mustChangePassword: false }];
  }
  if (p === 'login' && method === 'POST') {
    const un = String(b.username || '').trim().toLowerCase(), f = failed[un] || { n: 0, until: 0 };
    if (f.until > Date.now()) return [429, { error: 'Too many attempts. Wait a minute and try again, or ask your Pitwall admin to reset your password.' }];
    const x = S.users.find(y => y.username === un);
    const fail = () => { f.n++; if (f.n >= 5) { f.n = 0; f.until = Date.now() + 60e3; } failed[un] = f; return [401, { error: 'That username and password don’t match.' }]; };
    if (!x || !checkPw(x, b.password || '')) return fail();
    if (!x.owner && W(x.ws).status !== 'active') return [403, { error: 'This Pitwall account is paused. Contact Stingray Productions.' }];
    delete failed[un]; x.lastLoginAt = iso(); save(); startSession(req, res, x);
    return [200, { ok: true, mustChangePassword: !!x.mustChangePassword }];
  }
  if (p === 'logout' && method === 'POST') { endSession(req, res); return [200, { ok: true }]; }
  if (p === 'announcement') { const a = S.announcement; return [200, { announcement: a && Date.parse(a.until) > Date.now() ? { id: a.id, title: a.title, items: a.items, until: a.until } : null }]; }
  if (p === 'unsubscribe' && method === 'POST') {
    const id = String(b.u || ''), t = String(b.t || '');
    if (!userById(id) || t.length !== 32 || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(unsubToken(id)))) return [400, { error: 'That link isn’t valid.' }];
    S.unsub[id] = true; save(); return [200, { ok: true }];
  }
  if (!c) return [401, { error: 'Sign in first.' }];
  const u = c.u, ws = c.ws;

  if (p === 'changes' && method === 'POST') {
    const since = +b.since || 0, log = changes[ws] || [];
    if (!since) return [200, { seq, paths: [] }];
    const seen = {}, paths = [];
    for (const e of log) if (e.seq > since && !seen[e.path]) {
      seen[e.path] = 1; const d = getDoc(ws, e.path);
      if (u.role !== 'customer' || (d && scopeDoc(ws, u, e.path, d.data))) paths.push(e.path);
    }
    return [200, { seq, paths }];
  }
  if (p === 'events' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': hi\n\n'); const s = { res, ws, u }; streams.push(s);
    req.on('close', () => { const i = streams.indexOf(s); if (i >= 0) streams.splice(i, 1); });
    return null;
  }

  /* people */
  const inWs = x => x.ws === ws;
  if (p === 'users' && method === 'GET') {
    const team = S.users.filter(inWs);
    if (u.role === 'customer') return [200, { users: team.filter(x => x.role !== 'customer' || x.id === u.id).map(x => ({ id: x.id, name: x.name, isMe: x.id === u.id })) }];
    return [200, { users: team.map(x => ({ id: x.id, name: x.name, username: x.username, role: x.role, customerId: x.customerId || null, isMe: x.id === u.id,
      lastLoginAt: u.role === 'admin' ? x.lastLoginAt || null : undefined, mustChangePassword: u.role === 'admin' ? !!x.mustChangePassword : undefined })) }];
  }
  if (p === 'users' && method === 'POST') {
    if (u.role !== 'admin') return [403, { error: 'Only admins can add people.' }];
    const nun = String(b.username || '').trim().toLowerCase();
    if (!goodUsername(nun) || !b.password || String(b.password).length < 8) return [400, { error: 'Use a username of letters and numbers and a password of at least 8 characters.' }];
    if (S.users.some(x => x.username === nun)) return [409, { error: 'That username is taken.' }];
    const role = ROLES.includes(b.role) ? b.role : 'staff';
    if (role === 'customer' && !getDoc(ws, 'customers/' + b.customerId)) return [400, { error: 'Choose which customer this fleet manager belongs to.' }];
    S.users.push(makeUser({ ws, username: nun, name: String(b.name || nun).trim().slice(0, 100), role, customerId: String(b.customerId || ''), password: b.password, mustChangePassword: true, createdBy: u.id }));
    save(); return [200, { ok: true }];
  }
  if (p === 'users/update' && method === 'POST') {
    if (u.role !== 'admin') return [403, { error: 'Only admins can change people.' }];
    const tg = S.users.find(x => x.id === b.id && inWs(x));
    if (!tg) return [404, { error: 'That person isn’t on the team any more.' }];
    if (tg.owner && tg.id !== c.base.id) return [403, { error: 'The Pitwall owner’s login can only be changed by the owner.' }];
    if (tg.id === u.id && b.role && b.role !== 'admin') return [400, { error: 'You can’t remove your own admin role. Ask another admin.' }];
    if (b.role) {
      if (!ROLES.includes(b.role)) return [400, { error: 'Unknown role.' }];
      if (b.role === 'customer' && !getDoc(ws, 'customers/' + (b.customerId || tg.customerId))) return [400, { error: 'Choose which customer this fleet manager belongs to.' }];
      tg.role = b.role; tg.customerId = b.role === 'customer' ? String(b.customerId || tg.customerId) : undefined;
    }
    if (typeof b.name === 'string' && b.name.trim()) tg.name = b.name.trim().slice(0, 100);
    save(); return [200, { ok: true }];
  }
  if (p === 'users/password' && method === 'POST') {
    const tgt = b.id ? S.users.find(x => x.id === b.id) : c.base;
    if (!tgt || (tgt.id !== c.base.id && (u.role !== 'admin' || !inWs(tgt) || tgt.owner))) return [403, { error: 'Not allowed.' }];
    if (!b.password || String(b.password).length < 8) return [400, { error: 'Use at least 8 characters.' }];
    if (tgt.id === c.base.id && !tgt.mustChangePassword && !checkPw(tgt, b.current || '')) return [400, { error: 'Your current password isn’t right.' }];
    setPw(tgt, b.password); tgt.mustChangePassword = tgt.id !== c.base.id;
    if (tgt.id !== c.base.id) for (const t of Object.keys(S.sessions)) if (S.sessions[t].uid === tgt.id) delete S.sessions[t];
    save(); return [200, { ok: true }];
  }
  if (p === 'users/remove' && method === 'POST') {
    if (u.role !== 'admin') return [403, { error: 'Only admins can remove people.' }];
    if (b.id === c.base.id) return [400, { error: 'You can’t remove yourself.' }];
    const tg = S.users.find(x => x.id === b.id && inWs(x) && !x.owner);
    if (!tg) return [404, { error: 'That person isn’t on the team any more.' }];
    S.users = S.users.filter(x => x !== tg);
    for (const t of Object.keys(S.sessions)) if (S.sessions[t].uid === tg.id) delete S.sessions[t];
    save(); return [200, { ok: true }];
  }

  /* data */
  if (p === 'db' && method === 'POST') {
    const op = b.op, pth = b.path;
    if (op === 'list') return valid(pth, false) ? [200, { docs: list(ws, pth).filter(d => scopeDoc(ws, u, pth + '/' + d.id, d.data)) }] : [400, { error: 'bad path' }];
    if (!valid(pth, op !== 'add')) return [400, { error: 'bad path' }];
    if (op === 'get') { const d = getDoc(ws, pth), vis = d && scopeDoc(ws, u, pth, d.data); return [200, { exists: !!vis, data: vis ? d.data : null }]; }
    if (u.role === 'customer') return customerWrite(ws, u, op, pth, b);
    if (pth === 'settings/geotab' && op !== 'acquire') return [403, { code: 'invalid_argument', error: 'Use the Data page to change MyGeotab databases.' }];
    if (ADMIN_PATHS.test(pth) && !canEdit(u)) return [403, { code: 'invalid_argument', error: 'Only admins and editors can change this.' }];
    if (op === 'set') { setDoc(ws, pth, b.data || {}); return [200, { ok: true }]; }
    if (op === 'update') { updDoc(ws, pth, b.data || {}); return [200, { ok: true }]; }
    if (op === 'delete') { delDoc(ws, pth); return [200, { ok: true }]; }
    if (op === 'add') return [200, { id: addDoc(ws, pth, b.data || {}) }];
    if (op === 'acquire') return [200, acquire(ws, pth, u.id, b.ttlMs)];
    return [400, { error: 'unknown op' }];
  }

  /* MyGeotab */
  if (p === 'geotab/databases' && method === 'POST') {
    if (!canEdit(u)) return [403, { error: 'Only admins and editors can add databases.' }];
    const db = String(b.database || '').trim().replace(/^https?:\/\/[^/]+\//i, '').replace(/[/?#].*$/, '');
    if (!db || !b.userName || !b.password) return [400, { error: 'Enter the database name, a MyGeotab username and its password.' }];
    const server = String(b.server || 'my.geotab.com').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '') || 'my.geotab.com';
    const s = new Geotab.Session({ database: db, userName: String(b.userName).trim(), password: String(b.password), server });
    try { await s.login(); } catch (e) {
      return [400, { error: /InvalidUser/i.test((e.geotabName || '') + e.message) ? 'MyGeotab didn’t accept that login for “' + db + '”. Check the database name, username and password.' : geoError(e, db, server) }];
    }
    W(ws).geo[db] = { userName: String(b.userName).trim(), server, pw: enc(b.password), auth: s.auth, savedAt: iso() };
    geoSessions[ws + '|' + db] = s;
    const cfg = geoCfg(ws);
    cfg.databases = (cfg.databases || []).filter(e => e.database !== db).concat([{ database: db, customer: String(b.customer || db).trim(), userName: String(b.userName).trim(), server, addedAt: iso(), addedBy: u.id }]);
    saveGeoCfg(ws, cfg); runSync(ws, db).catch(() => {});
    return [200, { ok: true }];
  }
  if (p === 'geotab/remove' && method === 'POST') {
    if (!canEdit(u)) return [403, { error: 'Only admins and editors can remove databases.' }];
    const cfg = geoCfg(ws); cfg.databases = (cfg.databases || []).filter(e => e.database !== b.database);
    delete W(ws).geo[b.database]; delete geoSessions[ws + '|' + b.database]; saveGeoCfg(ws, cfg);
    return [200, { ok: true }];
  }
  if (p === 'geotab/sync' && method === 'POST') {
    if (!canEdit(u)) return [403, { error: 'Only admins and editors can sync.' }];
    runSync(ws, b.database || null).catch(() => {}); return [200, { ok: true, syncMinutes: SYNC_MINUTES }];
  }
  if (p === 'geotab/info') { if (u.role === 'customer') return [403, { error: 'Not allowed for this account.' }]; return [200, { syncMinutes: SYNC_MINUTES, syncing: !!syncing[ws] }]; }
  if (p === 'backups') { if (u.role === 'customer') return [403, { error: 'Not allowed for this account.' }]; return [200, backupInfo()]; }

  /* Pi health (Stream Deck plugin, admin tools) */
  if (p === 'system' && method === 'GET') {
    if (u.role !== 'admin' && u.role !== 'editor') return [403, { error: 'Only admins and editors can see server health.' }];
    let storeBytes = null; try { storeBytes = fs.statSync(STORE).size; } catch (e) {}
    const hour = Date.now() - 3600e3;
    return [200, System.snapshot({ pitwall: { users: S.users.length, sessions: Object.keys(S.sessions).length, activeSessions: Object.values(S.sessions).filter(x => x.at > hour).length,
      liveViewers: streams.length, workspaces: Object.keys(S.workspaces).length, storeBytes, syncing: Object.keys(syncing).length, backups: backupInfo().local } })];
  }
  if (p === 'system/control' && method === 'POST') {
    if (!c.base.owner) return [403, { error: 'Only the Pitwall owner can do this.' }];
    if (b.action === 'restart') { save(true); setTimeout(() => process.exit(1), 300); return [200, { ok: true, message: 'Restarting…' }]; }
    if (b.action === 'update') {   // picked up by pitwall-update-request.path (installed by install-updates.sh), which runs pitwall-update as root
      fs.writeFileSync(path.join(DATA_DIR, 'update-request'), iso()); return [200, { ok: true, message: 'Update requested' }];
    }
    if (b.action === 'sync-all') { let n = 0; for (const id of Object.keys(S.workspaces)) if (W(id).status === 'active') { runSync(id).catch(() => {}); n++; } return [200, { ok: true, workspaces: n }]; }
    return [400, { error: 'Unknown action' }];
  }

  /* owner: resellers and beta updates */
  if (p.startsWith('owner/')) {
    if (!c.base.owner) return [403, { error: 'Only the Pitwall owner can do this.' }];
    if (p === 'owner/workspaces' && method === 'GET') return [200, { current: ws, workspaces: Object.values(S.workspaces).sort((a, b2) => (b2.main - a.main) || a.name.localeCompare(b2.name)).map(wsStats) }];
    if (p === 'owner/workspaces' && method === 'POST') {
      const name = String(b.name || '').trim().slice(0, 100), admin = String(b.adminName || '').trim().slice(0, 100), un = String(b.adminUsername || '').trim().toLowerCase();
      if (!name || !admin) return [400, { error: 'Enter the reseller’s company name and their admin’s name.' }];
      if (!goodUsername(un)) return [400, { error: 'Use an email address or a username of letters and numbers for their login.' }];
      if (S.users.some(x => x.username === un)) return [409, { error: 'That username is taken.' }];
      const id = Geotab.slug(name).slice(0, 40) + '-' + rid(2);
      S.workspaces[id] = newWorkspace(id, name, false);
      const pw = randomPassword();
      S.users.push(makeUser({ ws: id, username: un, name: admin, role: 'admin', password: pw, mustChangePassword: true, createdBy: c.base.id }));
      save(true); return [200, { ok: true, id, username: un, password: pw }];
    }
    if (p === 'owner/workspaces/update' && method === 'POST') {
      const w = W(b.id); if (!w) return [404, { error: 'That workspace doesn’t exist.' }];
      if (typeof b.name === 'string' && b.name.trim()) w.name = b.name.trim().slice(0, 100);
      if (b.status === 'paused' || b.status === 'active') {
        if (w.main) return [400, { error: 'Your own workspace can’t be paused.' }];
        w.status = b.status;
        if (w.status === 'paused') for (const t of Object.keys(S.sessions)) { const su = userById(S.sessions[t].uid); if (su && su.ws === w.id && !su.owner) delete S.sessions[t]; }
      }
      save(); return [200, { ok: true }];
    }
    if (p === 'owner/support' && method === 'POST') {
      if (b.id && b.id !== c.base.ws) { if (!W(b.id)) return [404, { error: 'That workspace doesn’t exist.' }]; c.sess.ws = b.id; c.sess.support = true; }
      else { c.sess.ws = c.base.ws; c.sess.support = false; }
      save(); return [200, { ok: true }];
    }
    if (p === 'owner/announce' && method === 'GET') {
      const a = S.announcement;
      return [200, { live: a && Date.parse(a.until) > Date.now() ? { title: a.title, until: a.until } : null, recipients: { all: recipients('all').length, admins: recipients('admins').length },
        testTo: isEmail(c.base.username) ? c.base.username : '', emailReady: emailReady(), log: S.announceLog }];
    }
    if (p === 'owner/announce' && method === 'POST') {
      const title = String(b.title || '').trim().slice(0, 140), items = (Array.isArray(b.items) ? b.items : []).map(s => String(s).trim().slice(0, 300)).filter(Boolean).slice(0, 12);
      const days = Math.min(60, Math.max(1, +b.days || 7)), audience = ['all', 'admins', 'none'].includes(b.audience) ? b.audience : 'none';
      if (!title || !items.length) return [400, { error: 'Add a title and at least one line about what’s new.' }];
      const origin = process.env.PITWALL_PUBLIC_URL || ((secureReq(req) ? 'https://' : 'http://') + req.headers.host);
      if (b.test) {
        if (!emailReady()) return [400, { error: 'Email isn’t set up on this Pitwall server yet (RESEND_API_KEY and PITWALL_EMAIL_FROM in .env).' }];
        if (!isEmail(c.base.username)) return [400, { error: 'Your login isn’t an email address, so there’s nowhere to send a test.' }];
        try { await sendEmail(c.base.username, 'Test: ' + title, noticeHtml({ title, items }, c.base, origin)); } catch (e) { return [502, { error: 'The test email failed: ' + e.message }]; }
        return [200, { ok: true, sentTo: c.base.username }];
      }
      if (audience !== 'none' && !emailReady()) return [400, { error: 'Email isn’t set up on this Pitwall server yet. Choose “No email” to publish the popup only.' }];
      const a = { id: 'a' + Date.now().toString(36), title, items, until: iso(Date.now() + days * 86400e3), at: iso() };
      S.announcement = a;
      let sent = 0, failedN = 0;
      if (audience !== 'none') for (const r of recipients(audience)) { try { await sendEmail(r.username, 'Pitwall update: ' + title, noticeHtml(a, r, origin)); sent++; } catch (e) { failedN++; } }
      S.announceLog.unshift({ title, at: a.at, audience, sent, failed: failedN }); S.announceLog = S.announceLog.slice(0, 50);
      save(); return [200, { ok: true, id: a.id, sent, failed: failedN }];
    }
    if (p === 'owner/announce/stop' && method === 'POST') { if (S.announcement) S.announcement.until = iso(); save(); return [200, { ok: true }]; }
  }
  return [404, { error: 'Not found' }];
}

/* ---------------- pages ---------------- */
const PAGES = { '': 'index.html', 'login': 'login.html', 'team': 'team.html', 'owner': 'owner.html' };
const pageCache = {};
function page(name) {
  if (pageCache[name]) return pageCache[name];
  let html = fs.readFileSync(path.join(PUB, name), 'utf8');
  if (name === 'index.html') html = html.replace('Your WordPress.com site', 'This Pitwall server (Raspberry Pi)').replace('Included in your WordPress.com plan’s site backups', 'Nightly copy, kept 30 days').replace('<td>Per your plan</td>', '<td>30 nightly copies</td>').replace('The password is stored encrypted on your site.', 'The password is stored encrypted on this Pitwall server.');
  return (pageCache[name] = html);
}

function send(res, status, body, type, extra) {
  res.writeHead(status, Object.assign({ 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' }, extra || {}));
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', d => { n += d.length; if (n > 25e6) { reject(new Error('too big')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => { const t = Buffer.concat(chunks).toString('utf8'); if (!t) return resolve({}); try { resolve(JSON.parse(t)); } catch (e) { resolve({}); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  let url; try { url = new URL(req.url, 'http://x'); } catch (e) { return send(res, 400, 'Bad request', 'text/plain'); }
  const p = url.pathname;
  try {
    if (p === '/' || p === '/pitwall' || p === '/pitwall/' || p === APP) return send(res, 302, '', 'text/plain', { Location: APP + '/' });
    if (p === '/healthz') return send(res, 200, 'ok', 'text/plain');
    if (p.startsWith(APP + '/api/')) {
      let method = req.method;
      if (method === 'POST' && req.headers['x-pitwall-get']) method = 'GET';
      if (req.method === 'POST') {
        const site = req.headers['sec-fetch-site'];   // block other websites from posting with a signed-in cookie
        if (site && site !== 'same-origin' && site !== 'none') return send(res, 403, JSON.stringify({ error: 'Cross-site request refused.' }));
      }
      const b = req.method === 'POST' ? await readBody(req) : {};
      const r = await route(req, res, method, p.slice((APP + '/api/').length).replace(/\/+$/, ''), b || {});
      if (r) send(res, r[0], JSON.stringify(r[1]));
      return;
    }
    if (p === APP + '/pages.css') return send(res, 200, fs.readFileSync(path.join(PUB, 'pages.css')), 'text/css; charset=utf-8');
    const rest = p.startsWith(APP + '/') ? p.slice(APP.length + 1).replace(/\/+$/, '') : null;
    if (rest != null && PAGES[rest] != null) return send(res, 200, page(PAGES[rest]), 'text/html; charset=utf-8');
    return send(res, 404, 'Not found', 'text/plain');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, JSON.stringify({ error: 'Something went wrong: ' + e.message }));
  }
});
const CLI = ['reset-password', 'list-users'].includes(process.argv[2]);
if (!CLI) server.listen(PORT, () => console.log('Pitwall listening on port ' + PORT + ' (data in ' + DATA_DIR + ')'));
