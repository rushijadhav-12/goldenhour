// GoldenHour backend: Express + SSE + JSON-file persistence
const express = require('express'), fs = require('fs'), path = require('path');
const app = express(); app.use(express.json());
app.set('trust proxy', 1);
app.use(express.static(path.join(__dirname, 'public')));
// Public-deploy protections: rate-limit alert creation; optional ADMIN_KEY for destructive endpoints.
const hits = new Map();
app.use(['/api/crash', '/api/sos'], (req, res, next) => {
  const now = Date.now(), a = (hits.get(req.ip) || []).filter(t => now - t < 60000);
  if (a.length >= 40) return res.status(429).json({ error: 'Too many requests, slow down' });
  a.push(now); hits.set(req.ip, a); next(); });
const admin = (req, res, next) => process.env.ADMIN_KEY && req.get('x-admin-key') !== process.env.ADMIN_KEY
  ? res.status(401).json({ error: 'admin key required' }) : next();
const DB = path.join(__dirname, 'data.json');
const CENTER = { lat: 18.5204, lng: 73.8567 };           // change to your city
const SPEED_KMH = 40, SIM_SPEEDUP = 20;                   // demo: 20x faster travel

const seed = (c = CENTER) => ({ region: { lat: c.lat, lng: c.lng }, hospSource: 'simulated',
  nextId: 1, incidents: [],
  ambulances: [
    { id: 'A1', lat: c.lat + .020, lng: c.lng - .020, status: 'free' },
    { id: 'A2', lat: c.lat - .025, lng: c.lng + .015, status: 'free' },
    { id: 'A3', lat: c.lat + .010, lng: c.lng + .040, status: 'free' },
    { id: 'A4', lat: c.lat - .030, lng: c.lng - .035, status: 'free' }],
  hospitals: [
    { id: 'H1', name: 'City Trauma Centre', level: 1, lat: c.lat + .030, lng: c.lng + .010, bays: 3, blood: true },
    { id: 'H2', name: 'Metro Care Hospital', level: 2, lat: c.lat - .015, lng: c.lng + .030, bays: 2, blood: true },
    { id: 'H3', name: 'District Hospital', level: 3, lat: c.lat - .010, lng: c.lng - .030, bays: 4, blood: false }]
});
let db = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : seed();
const save = () => fs.writeFileSync(DB, JSON.stringify(db, null, 1));

const km = (a, b) => { const R = 6371, r = x => x * Math.PI / 180;
  const dLa = r(b.lat - a.lat), dLn = r(b.lng - a.lng);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h)); };
const eta = d => Math.max(1, Math.round(d / SPEED_KMH * 60));

// Occupant-protection factors: points added to impact score + note for responders (prototype weights)
const FACTORS = { unbelted: [20, 'No belt/helmet: suspect head and spine injury'], rollover: [20, 'Rollover: immobilise neck'],
  trapped: [25, 'Occupant trapped: send fire/rescue (101)'], noAirbag: [10, 'Airbag did not deploy: check chest and face'] };
const flagsOf = b => Object.keys(FACTORS).filter(k => b?.[k] === true);
function severity(g, occupants, flags = []) {
  const score = g + (occupants - 1) * 5 + flags.reduce((t, k) => t + FACTORS[k][0], 0);
  return score >= 95 ? 'CRITICAL' : score >= 60 ? 'SEVERE' : 'MODERATE';
}
function pickHospital(sev, from) {
  const needTrauma = sev !== 'MODERATE';
  let c = db.hospitals.filter(h => h.bays > 0 && (!needTrauma || h.level <= 2) && (sev !== 'CRITICAL' || h.level === 1 || h.blood));
  if (!c.length) c = db.hospitals.filter(h => h.bays > 0);
  return c.sort((a, b) => km(from, a) - km(from, b)).slice(0, 3);   // shortlist, then compare by road time
}

// ---- Location awareness: real hospitals near the person (OpenStreetMap / Overpass) ----
async function fetchHospitals(loc) {
  try {
    const q = `[out:json][timeout:12];nwr["amenity"="hospital"](around:15000,${loc.lat},${loc.lng});out center 30;`;
    const r = await fetch('https://overpass-api.de/api/interpreter', { method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(q) });
    if (!r.ok) return [];
    const j = await r.json();
    return j.elements.map(e => { const er = e.tags?.emergency === 'yes';
      return { id: 'OSM' + e.id, name: e.tags?.name || 'Hospital (unnamed)', lat: e.lat ?? e.center?.lat, lng: e.lon ?? e.center?.lon,
        level: er ? 2 : 3, bays: er ? 3 : 2, blood: er, estimated: true }; })   // OSM has no live bay/blood data: estimates
      .filter(h => Number.isFinite(h.lat) && Number.isFinite(h.lng)).sort((a, b) => km(loc, a) - km(loc, b)).slice(0, 8);
  } catch (e) { return []; }
}
// Load hospitals + ambulance stations around the person. Never disturbs live operations.
async function ensureRegion(loc) {
  if (db.region && km(db.region, loc) < 12) return;
  if (db.incidents.some(i => ['WAITING_FOR_UNIT', 'DISPATCHED', 'ON_SCENE', 'TRANSPORTING'].includes(i.status))) return;
  const list = await fetchHospitals(loc);
  if (list.length) {
    db.hospitals = list; db.hospSource = 'openstreetmap';
    db.ambulances = list.slice(0, 6).map((h, i) => ({ id: 'A' + (i + 1), lat: h.lat + .002, lng: h.lng + .002, status: 'free', base: h.name }));
  } else { const f = seed(loc); db.hospitals = f.hospitals; db.ambulances = f.ambulances; db.hospSource = 'simulated'; }
  db.region = { lat: loc.lat, lng: loc.lng }; push();
}

// ---- Server-Sent Events ----
const clients = new Set();
const push = () => { save(); const s = `data: ${JSON.stringify(state())}\n\n`; clients.forEach(c => c.write(s)); };
const state = () => ({ incidents: db.incidents.filter(i => !i.synthetic).slice(-30).reverse(), ambulances: db.ambulances, hospitals: db.hospitals });
app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(`data: ${JSON.stringify(state())}\n\n`); clients.add(res);
  req.on('close', () => clients.delete(res));
});

// ---- REST API ----
app.get('/api/state', (_, res) => res.json(state()));

const VEHICLES = ['car', 'two-wheeler', 'truck', 'bus', 'pedestrian', 'other'];
const RANK = { CRITICAL: 3, SEVERE: 2, MODERATE: 1 };
function makeBrief(inc, hosp) {
  return { priority: inc.severity, occupants: inc.occupants,
    risks: [...(inc.flags || []).map(k => FACTORS[k][1]), ...(inc.g >= 90 ? ['Possible rollover / entrapment', 'Fire risk: check fuel leak'] : ['Check for airbag deployment'])],
    hospitalPrealert: hosp ? `${hosp.name} trauma team pre-alerted` : 'No hospital bay available: control room to re-route' };
}
const routes = {};                         // incidentId -> {toScene, toHospital}; kept out of SSE/state (large)
// Real road route via OSRM (set OSRM_URL for your own server); falls back to a straight line.
async function getRoute(a, b) {
  const d = km(a, b), straight = { path: [[a.lat, a.lng], [b.lat, b.lng]], km: +d.toFixed(1), durationMin: eta(d), source: 'straight-line' };
  try {
    const base = process.env.OSRM_URL || 'https://router.project-osrm.org';
    const r = await fetch(`${base}/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=simplified&geometries=geojson`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return straight;
    const rt = (await r.json()).routes?.[0]; if (!rt) return straight;
    return { path: rt.geometry.coordinates.map(([lng, lat]) => [lat, lng]), km: +(rt.distance / 1000).toFixed(1),
      durationMin: Math.max(1, Math.round(rt.duration / 60)), source: 'road' };
  } catch (e) { return straight; }
}
// Dispatch one waiting incident. Claims ambulance + hospital bay synchronously so concurrent calls cannot double-assign.
async function assign(inc) {
  if (inc.status !== 'WAITING_FOR_UNIT') return false;
  const near = db.ambulances.filter(a => a.status === 'free').sort((a, b) => km(a, inc) - km(b, inc)).slice(0, 3);
  if (!near.length) return false;
  const hosps = pickHospital(inc.severity, inc);
  const fastest = list => list.sort((x, y) => (x.r.source === 'road' ? 0 : 1) - (y.r.source === 'road' ? 0 : 1) || x.r.durationMin - y.r.durationMin || x.r.km - y.r.km);
  const [ambs, dests] = await Promise.all([
    Promise.all(near.map(async u => ({ u, r: await getRoute(u, inc) }))),
    Promise.all(hosps.map(async u => ({ u, r: await getRoute(inc, u) })))]);
  // Re-check after waiting, then claim with no await in between so nothing is double-assigned.
  if (inc.status !== 'WAITING_FOR_UNIT') return false;
  const A = fastest(ambs).find(x => x.u.status === 'free');
  if (!A) return assign(inc);
  const D = fastest(dests).find(x => x.u.bays > 0);
  const amb = A.u, hosp = D?.u, r1 = A.r, r2 = D?.r || null;
  amb.status = 'en_route'; amb.incident = inc.id; if (hosp) hosp.bays--;
  Object.assign(inc, { status: 'DISPATCHED', ambulance: amb.id, hospital: hosp?.id || null, hospitalName: hosp?.name || null,
    etaMin: eta(km(amb, inc)), ambulanceKm: +km(amb, inc).toFixed(1), hospitalKm: hosp ? +km(inc, hosp).toFixed(1) : null, brief: makeBrief(inc, hosp) });
  Object.assign(inc, { etaMin: r1.durationMin, ambulanceKm: r1.km, routeSource: r1.source, hospitalKm: r2 ? r2.km : null,
    dispatchSec: +((Date.now() - inc.createdAt) / 1000).toFixed(1) });
  routes[inc.id] = { toScene: r1.path, toHospital: r2 ? r2.path : null, source: r1.source };
  runAmbulance(amb, inc, hosp, r1.path, r2 ? r2.path : [[inc.lat, inc.lng]]);
  return true;
}
// Most severe first, then oldest first.
async function dispatchWaiting() {
  const q = db.incidents.filter(i => i.status === 'WAITING_FOR_UNIT')
    .sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.createdAt - b.createdAt);
  for (const i of q) await assign(i);
}

app.post(['/api/crash', '/api/sos'], async (req, res) => {
  const { lat, lng, occupants = 1 } = req.body, vehicle = req.body.vehicle ?? 'car', isSos = req.path === '/api/sos';
  const g = req.body.g ?? (isSos ? 80 : undefined), source = req.body.source ?? (isSos ? 'sos-gps' : 'manual');
  if (![lat, lng, g].every(Number.isFinite)) return res.status(400).json({ error: 'lat, lng and g (numbers) are required' });
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return res.status(400).json({ error: 'invalid coordinates' });
  if (g < 20 || g > 200) return res.status(400).json({ error: 'g must be between 20 and 200' });
  if (!Number.isInteger(occupants) || occupants < 1 || occupants > 20) return res.status(400).json({ error: 'occupants must be 1-20' });
  if (!VEHICLES.includes(vehicle)) return res.status(400).json({ error: 'vehicle must be one of ' + VEHICLES.join(', ') });
  await ensureRegion({ lat, lng });
  const inc = { id: db.nextId++, lat, lng, g, occupants, vehicle, source: String(source).slice(0, 30), flags: flagsOf(req.body), severity: severity(g, occupants, flagsOf(req.body)),
    createdAt: Date.now(), status: 'WAITING_FOR_UNIT', ambulance: null, hospital: null, hospitalName: null, etaMin: null };
  inc.brief = makeBrief(inc, null); inc.brief.hospitalPrealert = 'Waiting for a free ambulance';
  db.incidents.push(inc);
  await dispatchWaiting();               // priority-aware: a critical call may jump the queue
  push(); res.status(201).json({ ...inc, hospSource: db.hospSource });
});

app.get('/api/incidents/:id/route', (req, res) => routes[req.params.id] ? res.json(routes[req.params.id]) : res.status(404).json({ error: 'no route yet' }));
app.post('/api/incidents/:id/close', (req, res) => {
  const inc = db.incidents.find(i => i.id == req.params.id);
  if (!inc) return res.status(404).json({ error: 'not found' });
  inc.status = 'CLOSED'; push(); res.json(inc);
});
app.post('/api/hospitals/:id', (req, res) => {          // hospital updates its readiness
  const h = db.hospitals.find(x => x.id === req.params.id);
  if (!h) return res.status(404).json({ error: 'not found' });
  if (Number.isInteger(req.body.bays) && req.body.bays >= 0) h.bays = req.body.bays;
  if (typeof req.body.blood === 'boolean') h.blood = req.body.blood;
  push(); res.json(h);
});
app.post('/api/reset', admin, (_, res) => { db = seed(); push(); res.json({ ok: true }); });

// ---- Analytics: crash black spots + vehicle safety ----
app.get('/api/analytics', (_, res) => {
  const cells = {}, veh = {};
  for (const i of db.incidents) {
    const la = (Math.round(i.lat / .005) * .005).toFixed(3), ln = (Math.round(i.lng / .005) * .005).toFixed(3), k = la + ',' + ln;
    const c = cells[k] || (cells[k] = { lat: +la, lng: +ln, count: 0, critical: 0, sumG: 0 });
    c.count++; c.sumG += i.g; if (i.severity === 'CRITICAL') c.critical++;
    const vk = i.vehicle || 'car', v = veh[vk] || (veh[vk] = { vehicle: vk, count: 0, critical: 0, severe: 0, sumG: 0 });
    v.count++; v.sumG += i.g; if (i.severity === 'CRITICAL') v.critical++; if (i.severity === 'SEVERE') v.severe++;
  }
  const protection = [['Belt / helmet not used', true], ['Used or not reported', false]].map(([label, u]) => {
    const l = db.incidents.filter(i => !!i.flags?.includes('unbelted') === u);
    return { label, count: l.length, seriousPct: l.length ? Math.round(l.filter(i => i.severity !== 'MODERATE').length / l.length * 100) : 0 }; });
  res.json({ protection, total: db.incidents.length, synthetic: db.incidents.filter(i => i.synthetic).length,
    spots: Object.values(cells).map(c => ({ ...c, avgG: Math.round(c.sumG / c.count) })).sort((a, b) => b.count - a.count || b.critical - a.critical).slice(0, 15),
    vehicles: Object.values(veh).map(v => ({ ...v, avgG: Math.round(v.sumG / v.count), seriousPct: Math.round((v.critical + v.severe) / v.count * 100) })).sort((a, b) => b.seriousPct - a.seriousPct) });
});
// SAMPLE history so the analytics demo is not empty. Flagged synthetic and hidden from the live dashboard.
app.post('/api/seed-history', admin, (req, res) => {
  db.incidents = db.incidents.filter(i => !i.synthetic);
  const firstNew = db.incidents.length;
  if (req.body?.clear) { push(); return res.json({ cleared: true }); }
  const c = db.region || CENTER; let sd = 7; const rnd = () => (sd = (sd * 16807) % 2147483647) / 2147483647;
  const spots = [[.012, .008], [-.015, .02], [.02, -.018], [-.008, -.012]], vw = ['car', 'car', 'car', 'two-wheeler', 'two-wheeler', 'two-wheeler', 'truck', 'bus', 'pedestrian'];
  const gr = { car: [30, 90], 'two-wheeler': [60, 120], truck: [40, 100], bus: [40, 100], pedestrian: [60, 120] };
  for (let n = 0; n < 60; n++) {
    const sp = rnd() < .75 ? spots[Math.min(3, Math.floor(rnd() * rnd() * 4))] : [(rnd() - .5) * .08, (rnd() - .5) * .08];
    const vehicle = vw[Math.floor(rnd() * vw.length)], [lo, hi] = gr[vehicle], g = Math.round(lo + rnd() * (hi - lo)), occupants = 1 + Math.floor(rnd() * 4);
    db.incidents.push({ id: db.nextId++, lat: c.lat + sp[0] + (rnd() - .5) * .004, lng: c.lng + sp[1] + (rnd() - .5) * .004, g, occupants, vehicle,
      source: 'sample', flags: rnd() < .35 ? ['unbelted'] : [], severity: severity(g, occupants, []), createdAt: Date.now() - rnd() * 30 * 864e5, status: 'CLOSED', synthetic: true,
      brief: { risks: [], hospitalPrealert: '' } });
  }
  db.incidents.slice(firstNew).forEach(i => i.severity = severity(i.g, i.occupants, i.flags));
  push(); res.json({ seeded: 60 });
});

// ---- Ambulance simulation: drives along the route polyline ----
function followPath(a, path, cb) {
  const step = SPEED_KMH * SIM_SPEEDUP / 3600; let i = 0;       // km per second (sped up for demos)
  const iv = setInterval(() => {
    let left = step;
    while (left > 0 && i < path.length) {
      const t = { lat: path[i][0], lng: path[i][1] }, d = km(a, t);
      if (d <= left) { a.lat = t.lat; a.lng = t.lng; left -= d; i++; }
      else { a.lat += (t.lat - a.lat) * left / d; a.lng += (t.lng - a.lng) * left / d; left = 0; }
    }
    push();
    if (i >= path.length) { clearInterval(iv); cb(); }
  }, 1000);
}
function runAmbulance(a, inc, h, p1, p2) {
  followPath(a, p1, () => { inc.status = 'ON_SCENE'; a.status = 'on_scene'; push();
    setTimeout(() => { inc.status = 'TRANSPORTING'; a.status = 'transporting'; push();
      followPath(a, p2, () => { inc.status = 'AT_HOSPITAL'; a.status = 'free'; a.incident = null; dispatchWaiting(); push();
        setTimeout(() => { if (h) h.bays++; push(); }, 15000); }); }, 4000); });
}
// On restart: free stuck units, close interrupted incidents (returning their held bays), re-queue waiting ones
db.ambulances.forEach(a => { if (a.status !== 'free') { a.status = 'free'; a.incident = null; } });
db.incidents.forEach(i => { if (['DISPATCHED', 'ON_SCENE', 'TRANSPORTING'].includes(i.status)) {
  const h = db.hospitals.find(x => x.id === i.hospital); if (h) h.bays++; i.status = 'CLOSED'; } });
dispatchWaiting();

const PORT = process.env.PORT || 3000;
if (require.main === module) app.listen(PORT, () => console.log(`GoldenHour running → http://localhost:${PORT}`));
module.exports = app;
