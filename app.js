{
'use strict';
const C = window.RVCore, ST = window.RVStops;
const P = window.RVProviders;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ORS = 'https://api.heigit.org';
const OVERPASS = ['https://overpass.private.coffee/api/interpreter', 'https://overpass-api.de/api/interpreter'];

// Defaults: 2026 Brinkley Model G 3970 behind an F-350 DRW. Height has 2 in of margin over the 13'4" spec.
const DEF = { key: '', heightFt: 13.5, widthFt: 8.5, trailerFt: 45.4, totalFt: 65, weightLb: 31000, pacePct: 10, radiusMi: 10, hours: '3,4,5', duskMin: 60, tankGal: 0, mpg: 0, reservePct: 20, hazmat: true, hide: false, helperUrl: '', appToken: '' };
const store = {
  get(k, d) { try { const v = localStorage.getItem('rvla.' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('rvla.' + k, JSON.stringify(v)); } catch {} },
};
let S = Object.assign({}, DEF, store.get('settings', {}));
let route = store.get('route', null);      // {coords,time,dist,summary,from,to,planned}
let here = null, hereAt = 0;               // [lon,lat], and when that fix was taken (ms)
let fromPt = null, toPt = null;
let results = [], curBand = null, lastSearchT = null, watchId = null;
const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
let stay = { start: today(), nights: 1 };
let reports = Object.create(null);   // campground id -> availability report, replaced on every new search
let searchVersion = 0;               // only the newest search may publish results
function invalidateStops() {
  searchVersion++;
  reports = Object.create(null);     // late answers from an older search land in the retired object
  results = []; searchState = 'idle';
  $('best').innerHTML = '';
  $('refresh').disabled = false;
}
const helperOn = () => !!(P.helper.url && !P.helper.caps.error && P.helper.caps.ok);

const rig = () => ({ heightFt: +S.heightFt, widthFt: +S.widthFt, trailerFt: +S.trailerFt, totalFt: +S.totalFt, weightLb: +S.weightLb });
const rigKey = r => r ? [r.heightFt, r.widthFt, r.trailerFt, r.totalFt, r.weightLb, r.hazmat ? 1 : 0].join('|') : '';
const routeStale = () => !!(route && rigKey(route.rig) !== rigKey(Object.assign(rig(), { hazmat: !!S.hazmat })));
const pace = () => 1 + (+S.pacePct || 0) / 100;
let sooner = false;   // Stop sooner: look at the next 2 hours instead of the usual hours ahead
const bandsNow = () => sooner ? ST.SOONER.map(b => ({ ...b })) : C.makeBands(userHours());
const hoursList = () => sooner ? ST.SOONER.map(b => b.h) : userHours();
const userHours = () => String(S.hours).split(/[ ,]+/).map(Number).filter(h => h > 0 && h < 24).slice(0, 4);
// Busy bar: shows what is running right now, in both the trip card and the results card.
let busyT0 = 0, busyMsg = '', busyTick = null;
const busyPaint = () => {
  const sec = Math.round((Date.now() - busyT0) / 1000);
  for (const id of ['busy', 'busy2']) { const el = $(id); el.hidden = !busyMsg; el.querySelector('span').textContent = busyMsg ? busyMsg + (sec >= 2 ? ` (${sec}s)` : '') : ''; }
};
const busy = (msg) => {
  if (msg && !busyMsg) busyT0 = Date.now();
  busyMsg = msg || '';
  clearInterval(busyTick); busyTick = busyMsg ? setInterval(busyPaint, 1000) : null;
  try { rigState(); } catch {}
  busyPaint();
  if (msg && route) $('resCard').hidden = false;
};
const status = (msg, err) => { const el = $('status'); el.textContent = msg; el.className = err ? 'note err' : 'note'; };
const ftIn = f => { const i = Math.round(f * 12); return Math.floor(i / 12) + "'" + (i % 12) + '"'; };

function rigLine() {
  $('rigLine').textContent = `${ftIn(S.heightFt)} tall, ${S.totalFt} ft long, ${Math.round(S.weightLb / 1000)}k lb` + (S.hazmat ? ', propane aboard' : '') + (S.key || P.helper.caps.ors ? '' : '. Add API key in Settings') + (helperOn() ? '. Live availability on' : '');
}

// ---------- Map ----------
const map = L.map('map', { zoomControl: true }).setView([39.5, -98.35], 4);
const OSM_ATTR = '&copy; OpenStreetMap contributors';
const BASE = {
  'Street': L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: OSM_ATTR }),
  'Satellite': L.layerGroup([
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics' }),
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }),
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 })]),
  'Terrain': L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17, attribution: OSM_ATTR + ', SRTM | &copy; OpenTopoMap (CC-BY-SA)' }),
};
let baseName = localStorage.getItem('rvla.base'); if (!BASE[baseName]) baseName = 'Street';
BASE[baseName].addTo(map);
L.control.layers(BASE, null, { position: 'topright' }).addTo(map);
L.control.scale({ imperial: true, metric: false }).addTo(map);
const zcls = () => { const far = map.getZoom() < 8; map.getContainer().classList.toggle('zfar', far); if (true) { if (far) map.removeLayer(lyr.poi); else map.addLayer(lyr.poi); } };
map.on('zoomend', zcls);
map.on('baselayerchange', e => { try { localStorage.setItem('rvla.base', e.name); } catch {} });
const lyr = { poi: L.layerGroup().addTo(map), traffic: L.layerGroup().addTo(map), future: L.layerGroup().addTo(map), alerts: L.layerGroup().addTo(map), haz: L.layerGroup().addTo(map), wx: L.layerGroup().addTo(map), route: L.layerGroup().addTo(map), bands: L.layerGroup().addTo(map), camps: L.layerGroup().addTo(map), me: L.layerGroup().addTo(map), notice: L.layerGroup().addTo(map) };
zcls();
// Fixed stacking order, so a redraw of one layer can never cover a more important one.
// Low to high: warning areas, hour bands, weather stretch, route, NWS on route, HERE restriction, traffic, closed road.
const PANES = { area: 402, bands: 404, haz: 406, route: 410, nws: 420, notice: 425, traffic: 430, closed: 435 };
for (const [k, z] of Object.entries(PANES)) map.createPane('p-' + k).style.zIndex = z;
// One meaning per look. Hour bands are blue and get darker further out; nothing else on the map is blue and wide.
const BAND = { color: '#0b5cad', op: [.3, .45, .6, .75] };
const TRAF = { 0: { c: '#5f6b76', w: 4, dash: '2 7', t: 'Unknown delay' }, 1: { c: '#5f6b76', w: 4, t: 'Minor delay' }, 2: { c: '#c2410c', w: 6, t: 'Moderate delay' }, 3: { c: '#7f1d1d', w: 8, t: 'Major delay' } };
const LVL = ['#5f6b76', '#8a5a00', '#b3261e'];   // weather level: fine, caution, stop and wait
const FITCOL = { fits: '#18794e', tight: '#8a5a00', unknown: '#5f6b76', short: '#b3261e', no: '#b3261e' };
const ll = c => [c[1], c[0]];

function drawRoute() {
  drawNotices();
  lyr.route.clearLayers();
  if (!route) return;
  const line = L.polyline(route.coords.map(ll), { color: '#6d28d9', weight: 5, opacity: .95, pane: 'p-route' }).addTo(lyr.route);
  L.polyline(route.coords.map(ll), { color: '#ffffff', weight: 8, opacity: .9, pane: 'p-haz', interactive: false }).addTo(lyr.route);
  L.marker(ll(route.coords[route.coords.length - 1]), { icon: L.divIcon({ className: 'dest', html: '🏁', iconSize: [28, 28], iconAnchor: [14, 14] }), zIndexOffset: 800 }).bindTooltip('Destination').addTo(lyr.route);
  map.fitBounds(line.getBounds(), { padding: [20, 20] });
}
function drawMe() {
  lyr.me.clearLayers();
  if (here) L.circleMarker(ll(here), { radius: 9, color: '#fff', weight: 3, fillColor: '#1a73e8', fillOpacity: 1 }).bindTooltip('You are here').addTo(lyr.me);
}

// ---------- Position along route ----------
function startIndex() {
  if (!route) return 0;
  if (!here) return 0;
  // Follow progress from the last known position so a route that doubles back cannot jump to the wrong pass.
  if (prog.route !== route) prog = { route, i: null };
  const n = ST.progress(route.coords, route.dist, here, prog.i, { heading: hereHeading });
  offRoute = n.off;
  if (n.off) { route._offRoute = n.meters; return 0; }
  prog.i = n.index; return n.index;
}
let prog = { route: null, i: null }, hereHeading = null, offRoute = false;

function drawBands(si) {
  lyr.bands.clearLayers();
  if (!route) return;
  const t0 = route.time[si];
  bandsNow().forEach((b, k) => {
    const a = C.indexAtTime(route.time, t0 + b.lo * 3600 / pace());
    const z = C.indexAtTime(route.time, t0 + b.hi * 3600 / pace());
    if (z > a) L.polyline(route.coords.slice(a, z + 1).map(ll), { color: BAND.color, weight: 13, opacity: BAND.op[Math.min(k, 3)], lineCap: 'butt', pane: 'p-bands' }).bindTooltip(ST.bandLabel(b.h) + ' ahead').addTo(lyr.bands);
  });
}

// HERE route notices (codes per HERE SectionNoticeCode list). Critical = HERE says the route breaks a rule or
// restriction for your rig it could not avoid. Caution = may apply (time-dependent, seasonal, no-through).
const NOTICE_PLAIN = {
  violatedVehicleRestriction: 'Road restricted for your rig (height, weight, length or width)',
  potentialVehicleRestriction: 'Road may be restricted for your rig at some times',
  violatedAvoidDirtRoad: 'Unpaved (dirt) road HERE could not avoid',
  violatedAvoidTunnel: 'Tunnel HERE could not avoid',
  violatedBlockedRoad: 'Road blocked (closure or traffic event)',
  violatedAvoidSeasonalClosure: 'Seasonal closure HERE could not avoid',
  seasonalClosure: 'Seasonal closure on route',
  noThroughRestriction: 'No-through-traffic road on route',
  violatedTurnRestriction: 'Time-restricted turn',
  violatedAvoidDifficultTurns: 'Difficult turn HERE could not avoid',
  violatedAvoidTruckRoadType: 'Restricted truck road type',
  violatedCriticalRule: 'Route breaks a critical rule (no detail given)',
};
const IGNORE_NOTICE = /^(tolls?DataUnavailable|tollsDataTemporarilyUnavailable|simplePolyline|tollTransponder)$/;
function noticeText(n) {
  const d = (n.details || [])[0] || {}, x = [];
  if (d.maxHeight) { const inch = Math.round(d.maxHeight / 2.54); x.push('posted max height ' + Math.floor(inch / 12) + "'" + (inch % 12) + '" (your rig ' + S.heightFt + ' ft)'); }
  if (d.maxWidth) x.push('max width ' + (d.maxWidth / 30.48).toFixed(1) + ' ft');
  if (d.maxLength) x.push('max length ' + (d.maxLength / 30.48).toFixed(1) + ' ft');
  if (d.maxGrossWeight) x.push('max weight ' + Math.round(d.maxGrossWeight * 2.20462).toLocaleString() + ' lb');
  return (NOTICE_PLAIN[n.code] || n.title || n.code) + (x.length ? ': ' + x.join(', ') : '') + (d.cause ? ' (' + d.cause + ')' : '');
}
const noticeList = () => (route?.notices || []).filter(n => !IGNORE_NOTICE.test(n.code || ''));
const isCrit = n => n.severity === 'critical' || /^violated/.test(n.code || '');
function noticeHtml() {
  if (routeStale()) return '';   // restriction results for the old rig size must not be shown as current
  const here = route.source && /^HERE/.test(route.source);
  if (!here) return `<div class="nb warn" style="flex-basis:100%"><b>Clearances: unknown.</b> This route came from OpenRouteService, which applies your height and weight but does not report restrictions it could not avoid. Watch posted signs.</div>`;
  const ns = noticeList();
  const hz = C.hazmatNote(route.rig ? route.rig.hazmat : S.hazmat, route.request);
  const hzHtml = hz ? `<div class="nb err" style="flex-basis:100%"><b>⚠ Propane restrictions not fully applied.</b> ${esc(hz)}</div>` : '';
  const caveat = '<span class="note"> Based on HERE map data, which can be missing or out of date. Not a guarantee: obey posted signs.</span>';
  if (!ns.length) return hzHtml + `<div class="nb ok" style="flex-basis:100%"><b>HERE reported nothing on this route it couldn't avoid</b> for ${S.heightFt} ft tall, ${S.totalFt} ft, ${Math.round(S.weightLb).toLocaleString()} lb${route.avoidDirt === false ? '' : ', unpaved roads avoided'}.${caveat}</div>`;
  const row = n => `<li><span class="tag" style="background:${isCrit(n) ? 'var(--bad)' : 'var(--warn)'}">${isCrit(n) ? 'Could not avoid' : 'Caution'}</span> ${esc(noticeText(n))}` +
    (n.at ? ` · <a href="#" data-nat="${n.at[1]},${n.at[0]}">show on map</a>${n.mi != null ? ' (mile ' + Math.round(n.mi) + ')' : ''}` : ' · <i>HERE did not say where on the route</i>') +
    ` <span class="note">[HERE ${esc(n.code || '')}]</span></li>`;
  const crit = ns.filter(isCrit).length;
  return hzHtml + `<div class="nb ${crit ? 'err' : 'warn'}" style="flex-basis:100%"><b>⚠ ${crit ? crit + ' restriction' + (crit > 1 ? 's' : '') + ' HERE could not route around' : 'Cautions from HERE'}.</b> Check these before you drive:<ul>` + ns.map(row).join('') + `</ul>${caveat}</div>`;
}
function drawNotices() {
  lyr.notice.clearLayers();
  for (const n of noticeList()) {
    if (!n.at) continue;
    const col = isCrit(n) ? '#b3261e' : '#8a5a00';
    if (n.path && n.path.length > 1) L.polyline(n.path.map(c => [c[1], c[0]]), { color: col, weight: 9, opacity: 1, dashArray: '1 13', lineCap: 'round', pane: 'p-notice' }).addTo(lyr.notice);
    if (route && n.mi == null) { const k = C.nearestIndex(route.coords, n.at, 0, route.coords.length - 1).index; n.mi = route.dist[k] / C.MI; }
    L.marker([n.at[1], n.at[0]], { icon: L.divIcon({ className: 'nt' + (isCrit(n) ? '' : ' cau'), html: '⚠', iconSize: [28, 28], iconAnchor: [14, 14] }), zIndexOffset: 1000 })
      .bindPopup(`<b>${esc(noticeText(n))}</b><br>Source: HERE notice ${esc(n.code || '')}${n.mi != null ? '<br>About mile ' + Math.round(n.mi) + ' of the route' : ''}`).addTo(lyr.notice);
  }
}
document.addEventListener('click', e => { const l = e.target.closest('a[data-nat]'); if (!l) return; e.preventDefault(); const [la, lo] = l.dataset.nat.split(',').map(Number); map.setView([la, lo], 15); goMap(); });

// ---------- Sections (one at a time) and the "what's ahead" strip ----------
const isPhone = () => matchMedia('(max-width:959px)').matches;
let view = store.get('view', 'drive');
function showView(v) {
  if (!route) return;
  if (v === 'map' && !isPhone()) v = 'camps';
  view = v; store.set('view', v);
  $('secnav').hidden = false;
  document.querySelectorAll('[data-sec]').forEach(el => el.classList.toggle('off', el.dataset.sec !== v));
  document.querySelectorAll('#secnav button').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === v));
  if (v === 'map') setTimeout(() => map.invalidateSize(), 50);
}
function goMap() { if (isPhone()) { showView('map'); window.scrollTo({ top: 0 }); } else $('mapWrap').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
$('secnav').addEventListener('click', e => { const b = e.target.closest('button[data-v]'); if (b) showView(b.dataset.v); });
let wxRows = null, trafficOut = null, tripOpen = false;
// What each check really did, for the dashboard: 'loading' | 'ok' | 'failed' | 'partial' | 'off'. Only 'ok' is ever shown as checked.
let svc = { weather: 'loading', alerts: 'loading', traffic: 'loading' };
let alertAreas = [];   // weather alerts with a map area: {event, severity, t0, t1, geoms, i0, i1 (route indexes you are inside it, or null)}
let searchState = 'idle';   // 'searching' | 'done' | 'failed' | 'stale' | 'near'
const hrsAt = (idx, si) => Math.max(0, (route.time[idx] - route.time[si]) * pace() / 3600);
const checksNow = () => ({ weather: svc.weather, 'weather alerts': svc.alerts, traffic: svc.traffic, restrictions: /^HERE/.test(route.source || '') && !routeStale() ? 'ok' : 'unknown' });
// Merge neighbouring forecast points that carry the same flag into one stretch.
function wxStretches(rows) {
  const out = [];
  for (const x of rows) {
    const key = x.level + '|' + x.notes.join(', '), last = out[out.length - 1];
    if (last && last.key === key) { last.b = x; last.n++; last.gust = Math.max(last.gust, x.w.gust); last.cross = Math.max(last.cross, x.w.crossGust); last.tmin = Math.min(last.tmin, x.w.temp); last.tmax = Math.max(last.tmax, x.w.temp); }
    else out.push({ key, level: x.level, notes: x.notes, a: x, b: x, n: 1, gust: x.w.gust, cross: x.w.crossGust, tmin: x.w.temp, tmax: x.w.temp });
  }
  return out;
}
let nowTop = null, bestTop = null;
function renderNow() {
  if (!route) { $('now').hidden = true; return; }
  const it = [];
  if (!/^HERE/.test(route.source || '')) it.push({ l: 1, hrs: -1, text: 'Clearances unknown: routed by the backup router', v: 'roads', tag: 'Unknown' });
  else { const s0 = startIndex(), c = noticeList().filter(n => isCrit(n) && (n.endIdx == null || n.endIdx >= s0)).length; if (c) it.push({ l: 2, hrs: -1, text: `${c} restriction${c > 1 ? 's' : ''} ahead that the route could not avoid`, v: 'roads', tag: 'Could not avoid' }); }
  // Times are worked out from where you are now, and anything already behind you is dropped.
  const si = startIndex();
  for (const s of wxStretches(wxRows || [])) if (s.level && s.b.p.idx >= si) { const h = hrsAt(s.a.p.idx, si); it.push({ l: s.level, hrs: h, text: `${etaText(h)}, mile ${Math.round(s.a.mi)}: ${s.notes.join(', ')}`, v: 'weather', tag: s.level === 2 ? 'Stop and wait' : 'Caution' }); }
  for (const a of alertAreas) if (a.i0 != null && a.i1 >= si) { const h = hrsAt(a.i0, si), l = /^(Extreme|Severe)$/.test(a.severity) ? 2 : 1; it.push({ l, hrs: h, text: `${etaText(h)}: ${a.event} in effect on your route`, v: 'weather', tag: 'Weather alert' }); }
  for (const a of alertAreas) if (a.unresolved && Date.now() <= a.t1) it.push({ l: /^(Extreme|Severe)$/.test(a.severity) ? 2 : 1, hrs: -0.5, text: `${a.event} near your route. Could not tell whether your route is affected. Read the warning`, v: 'weather', tag: 'Weather alert' });
  for (const o of trafficOut || []) if (o.mag >= 2 && o.idx >= si) { const h = hrsAt(o.idx, si); it.push({ l: o.mag >= 3 ? 2 : 1, hrs: h, text: `${etaText(h)}: ${o.closed ? 'ROAD CLOSED, ' : ''}${o.road || 'On route'}, ${o.desc}`, v: 'roads', tag: o.closed ? 'Road closed' : o.mag >= 3 ? 'Major delay' : 'Moderate delay' }); }
  it.sort((x, y) => y.l - x.l || x.hrs - y.hrs);
  nowTop = it[0] || null;
  const ck = ST.checkSummary(checksNow());
  $('now').hidden = false;
  $('now').innerHTML = '<h2>What\'s ahead</h2>' + (it.length
    ? it.slice(0, 3).map(x => `<button type="button" class="h l${x.l}" data-v="${x.v}"><span>${esc(x.text)}</span><i>${x.tag} ›</i></button>`).join('') + (it.length > 3 ? `<p class="note">Plus ${it.length - 3} more flagged. See Weather and Route.</p>` : '')
    : `<button type="button" class="h l0" data-v="weather"><span>${ck.all ? 'Nothing flagged.' : ck.loading.length ? 'Nothing flagged so far.' : 'Nothing flagged in what was checked.'}</span><i>Not a guarantee ›</i></button>`) +
    `<p class="note${ck.all || ck.loading.length ? '' : ' err'}">${esc(ck.text)}</p>`;
  renderDrive();
}
$('now').addEventListener('click', e => { const b = e.target.closest('button[data-v]'); if (b) { showView(b.dataset.v); $('secnav').scrollIntoView({ block: 'start', behavior: 'smooth' }); } });
$('tripEdit').addEventListener('click', () => { tripOpen = !tripOpen; $('tripForm').hidden = !tripOpen; $('tripCard').classList.toggle('done', !tripOpen); $('tripEdit').textContent = tripOpen ? 'Close' : 'Edit'; });

// The little rig on the road strip: position = trip progress, wheels turn while working or following.
function rigState() {
  const el = $('rigRoad'); if (!el) return;
  let p = 0;
  if (route) { const n = route.coords.length - 1, si = startIndex(); p = route.dist[n] ? Math.max(0.02, Math.min(1, route.dist[si] / route.dist[n])) : 0; }
  $('rigPos').style.setProperty('--p', p.toFixed(3));
  el.classList.toggle('go', !!busyMsg || $('follow').getAttribute('aria-pressed') === 'true');
}
$('follow').addEventListener('click', () => setTimeout(rigState, 50));

function summary() {
  if (!route) { $('sumCard').hidden = true; return; }
  const si = startIndex();
  const n = route.coords.length - 1;
  const leftMi = (route.dist[n] - route.dist[si]) / C.MI;
  const leftH = (route.time[n] - route.time[si]) * pace() / 3600;
  const off = !!(here && route._offRoute && si === 0);
  $('sum').innerHTML =
    `<div>Left to drive<b>${Math.round(leftMi)} mi</b></div>` +
    `<div>At your pace<b>${C.fmtHrs(leftH)}</b></div>` +
    `<div>To<b style="font-size:16px;white-space:normal">${esc(route.to || 'Destination')}</b></div>` +
    `<div class="note" style="flex-basis:100%">Routed by ${esc(route.source || 'OpenRouteService')} for ${(route.rig || rig()).heightFt} ft tall, ${(route.rig || rig()).totalFt} ft, ${Math.round((route.rig || rig()).weightLb).toLocaleString()} lb${route.timeApprox ? ' · arrival times estimated from average speed' : ''}</div>` +
    (routeStale() ? '<div class="nb err" style="flex-basis:100%"><b>Your rig settings changed after this route was planned.</b> This route was checked for the old size. Tap Plan route again before you rely on it.</div>' : '') +
    noticeHtml() +
    (off ? `<div class="err" style="flex-basis:100%">You are ${Math.round(route._offRoute / C.MI)} mi off this route, so times count from the route start.</div>` : '');
  $('sumCard').hidden = false;
  route._offRoute = 0;
  $('tripTxt').textContent = `To ${route.to || 'destination'} · ${Math.round(leftMi)} mi · ${C.fmtHrs(leftH)}`;
  $('tripLine').hidden = false; $('tripForm').hidden = !tripOpen; $('tripCard').classList.toggle('done', !tripOpen); $('tripEdit').textContent = tripOpen ? 'Close' : 'Edit';
  showView(view); renderNow(); rigState();
}

// ---------- Network ----------
async function geocode(text) {
  const viaHelper = helperOn() && P.helper.caps.ors;
  if (!S.key && !viaHelper) throw new Error('Add your OpenRouteService key in Settings first.');
  const u = new URL(viaHelper ? P.helper.url.replace(/\/+$/, '') + '/ors/geocode' : ORS + '/pelias/v1/search');
  u.searchParams.set('text', text);
  u.searchParams.set('size', '5');
  if (here) { u.searchParams.set('focus.point.lon', here[0]); u.searchParams.set('focus.point.lat', here[1]); }
  const r = await fetch(u, { headers: viaHelper ? { 'X-App-Token': S.appToken || '' } : { Authorization: S.key } });
  if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error('Address search failed (' + r.status + '): ' + t.slice(0, 160) + (r.status === 401 || r.status === 403 ? ' Check the key in Settings (no spaces).' : '')); }
  const j = await r.json();
  return (j.features || []).map(f => ({ label: f.properties.label, pt: f.geometry.coordinates }));
}

async function getRoute(a, b) {
  if (helperOn() && P.helper.caps.here) {
    try {
      const j = await P.helper.call('/here/route', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(C.orsBody(a, b, rig(), S.hazmat)) });
      return Object.assign(C.parseOrs(j), { source: 'HERE truck routing', notices: j.notices || [], avoidDirt: j.request ? j.request.avoidDirt : null, request: j.request || null });
    } catch (e) {
      if (/no truck-legal route/i.test(e.message)) throw e;
      const r = await getRouteOrs(a, b);
      return Object.assign(r, { source: 'OpenRouteService (HERE failed: ' + e.message.slice(0, 120) + ')' });
    }
  }
  return Object.assign(await getRouteOrs(a, b), { source: 'OpenRouteService' });
}
async function getRouteOrs(a, b) {
  const viaHelper = helperOn() && P.helper.caps.ors;
  const r = await fetch(viaHelper ? P.helper.url.replace(/\/+$/, '') + '/ors/route' : ORS + '/openrouteservice/v2/directions/driving-hgv/geojson', {
    method: 'POST', headers: viaHelper ? { 'X-App-Token': S.appToken || '', 'Content-Type': 'application/json' } : { 'Authorization': S.key, 'Content-Type': 'application/json' },
    body: JSON.stringify(C.orsBody(a, b, rig(), S.hazmat)),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Routing failed: ' + (j.error?.message || j.error || r.status) + (r.status === 401 || r.status === 403 ? '. Check the API key.' : ''));
  return C.parseOrs(j);
}

// Overpass allows only a couple of requests at once per user, so run them one at a time.
let ovChain = Promise.resolve();
function overpass(q, onStep) {
  const run = ovChain.then(() => overpassNow(q, onStep));
  ovChain = run.catch(() => {});
  return run;
}
async function overpassNow(q, onStep = () => {}) {
  let last, n = 0;
  const total = OVERPASS.length * 2;
  for (const ep of OVERPASS) {
    const host = new URL(ep).host;
    for (let attempt = 0; attempt < 2; attempt++) {
      n++;
      onStep(n === 1 ? `asking map server ${host}` : `map server busy, try ${n} of ${total} on ${host}`);
      try {
        const r = await fetch(ep, { method: 'POST', body: new URLSearchParams({ data: q }) });
        if (r.ok) { onStep('reading results'); return (await r.json()).elements || []; }
        last = new Error('Map data server busy (' + r.status + ')');
        if (![429, 502, 503, 504].includes(r.status)) break;
      } catch (e) { last = e; }
      await new Promise(res => setTimeout(res, 2500));
    }
  }
  throw new Error((last && last.message || 'Map data search failed') + '. The free map servers are overloaded. Tap Refresh in a minute.');
}

// ---------- Search along route ----------
async function searchCamps() {
  if (!route) return;
  invalidateStops();
  const version = searchVersion;
  searchState = 'searching';
  renderList();
  if (routeStale()) { searchState = 'stale'; summary(); busy(''); renderDrive(); return; }
  const si = startIndex();
  const bands = bandsNow();
  const win = C.windowIndices(route.time, si, bands, pace());
  drawBands(si); summary();
  if (win.b <= win.a) { status(sooner ? 'You are almost at the destination. Nothing further to look ahead at.' : 'You are within ' + hoursList()[0] + ' hours of the destination. Nothing further to look ahead at.'); results = []; searchState = 'near'; renderList(); return; }
  const pts = C.sample(route.coords, win.a, win.b, 3000);
  const miles = Math.round((route.dist[win.b] - route.dist[win.a]) / C.MI);
  status('Looking for campgrounds along ' + miles + ' miles of route...');
  const steps = helperOn() && P.helper.caps.campflare ? 2 : 1;
  busy(`Step 1 of ${steps}: finding campgrounds along ${miles} miles of route`);
  $('list').innerHTML = '<p class="note">Searching...</p>';
  $('refresh').disabled = true;
  let liveErr = '';
  try {
    const els = await overpass(C.overpassQuery(pts, +S.radiusMi * C.MI), m => version === searchVersion && busy(`Step 1 of ${steps}: campgrounds along ${miles} mi, ${m}`));
    if (version !== searchVersion) return;
    let found = C.placeResults(els, route.coords, route.time, win, si, bands, pace(), rig()).filter(r => r.offMi <= +S.radiusMi);
    if (helperOn() && P.helper.caps.campflare) {
      status('Checking live availability for ' + stayLabel() + '...');
      busy(`Step 2 of 2: found ${found.length} campgrounds, checking which have an open site ${stayLabel()} that fits your rig`);
      try { found = mergeLive(found, await liveSearch(si, bands, win, version)); }
      catch (e) { liveErr = e.message; }
    }
    if (version !== searchVersion) return;
    results = found;
    lastSearchT = route.time[si];
    const at = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const live = results.filter(r => r.live).length;
    if (liveErr) status(`Found ${results.length} places. Live availability check FAILED (${liveErr}), so open sites are unknown, not sold out. Updated ${at}.`, true);
    else status(`Found ${results.length} places` + (helperOn() && P.helper.caps.campflare ? `, ${live} reporting an open site that fits ${stayLabel()}` : '') + `. Updated ${at}.`);
    if (!curBand || !bands.some(b => b.h === curBand)) curBand = bands[0].h;
    searchState = 'done';
    renderList();
  } catch (e) { if (version !== searchVersion) return; searchState = 'failed'; renderDrive(); status(e.message, true); $('list').innerHTML = `<p class="note err">${esc(e.message)}</p>`; }
  finally { if (version === searchVersion) { $('refresh').disabled = false; busy(''); } }
}

function stayLabel() {
  const n = stay.nights === 1 ? '1 night' : stay.nights + ' nights';
  return (stay.start === today() ? 'tonight' : new Date(stay.start + 'T12:00:00').toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })) + ', ' + n;
}

const AGENCY = a => /state/i.test(a) ? 'State park' : /forest service|park service|land management|corps|reclamation|fish and wildlife|national/i.test(a) ? 'Federal' : /county|city|municipal|regional/i.test(a) ? 'County / city' : /koa/i.test(a) ? 'KOA' : 'Campground';

async function liveSearch(si, bands, win, version) {
  const out = [];
  const pad = +S.radiusMi * C.MI;
  for (const b of bands) {
    const t0 = route.time[si];
    const a = C.indexAtTime(route.time, t0 + b.lo * 3600 / pace()), z = C.indexAtTime(route.time, t0 + b.hi * 3600 / pace());
    if (z <= a) continue;
    const got = await P.cfSearch(C.bboxOf(C.sample(route.coords, a, z, 5000), pad), stay, rig());
    if (version !== searchVersion) return [];
    out.push(...got);
  }
  const seen = new Set();
  return out.filter(c => c.location && !seen.has(c.id) && seen.add(c.id)).map(c => {
    const at = C.placePoint(route.coords, route.time, win, si, bands, pace(), c.location.latitude, c.location.longitude);
    if (!at || at.offMi > +S.radiusMi * 1.25) return null;
    const am = c.amenities || {};
    const agency = (c.management && c.management.agency_name) || '';
    return Object.assign(at, {
      id: 'cf/' + c.id, lat: c.location.latitude, lon: c.location.longitude, name: c.name, cf: c, live: true,
      tags: { website: c.reservation_url || (c.links && c.links[0] && c.links[0].url), phone: c.contact && c.contact.primary_phone },
      kind: /koa/i.test(c.name) ? 'KOA' : AGENCY(agency + ' ' + c.name),
      fit: { state: 'fits', note: 'Open site fits ' + rig().trailerFt + ' ft, ' + stayLabel() },
      amen: [am.electric_hookups && 'Power', am.water_hookups && 'Water', am.sewer_hookups && 'Sewer', am.dump_station && 'Dump', c.has_pull_through_sites && 'Pull-through', c.big_rig_friendly && 'Big rig friendly',
        c.price && c.price.minimum != null && ('$' + c.price.minimum + (c.price.maximum > c.price.minimum ? '-' + c.price.maximum : '')),
        c.cell_service && c.cell_service.att != null && ('AT&T ' + Math.round(c.cell_service.att * 100) + '%')].filter(Boolean),
    });
  }).filter(Boolean);
}

const mergeLive = ST.mergeLive;

function etaText(hrs) {
  const d = new Date(Date.now() + hrs * 3600e3);
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

// What we know now about fit and an open site. A detailed site check overrules the first search result.
const evidence = r => C.stopEvidence(r, reports[r.id]);
function renderList() {
  $('resCard').hidden = !route;
  if (!route) return;
  if (curBand == null || !hoursList().includes(curBand)) curBand = hoursList()[0];
  const hide = S.hide;
  const shown = results.filter(r => !(hide && (r.fit.state === 'no' || r.fit.state === 'short')));
  shown.forEach((r, k) => { r.num = k + 1; });   // one number per place, same in the list and on the map
  const bands = hoursList();
  $('tabs').innerHTML = bands.map(h => {
    const n = shown.filter(r => r.band === h).length;
    return `<button type="button" data-h="${h}" aria-pressed="${h === curBand}">${ST.bandLabel(h)}<small>${n} found, ~${etaText(h)}</small></button>`;
  }).join('');
  const list = shown.filter(r => r.band === curBand);
  lastShown = shown; renderBest();
  $('list').innerHTML = list.length ? list.map(r => {
    const t = r.tags;
    const site = t.website || t['contact:website'] || t.url;
    r.site = site;
    const mapQ = encodeURIComponent(r.name + ' campground map');
    const phone = t.phone || t['contact:phone'];
    const links = [
      `<a href="https://www.google.com/maps/search/?api=1&query=${r.lat},${r.lon}" target="_blank" rel="noopener">Map</a>`,
      site && /^https?:\/\//i.test(site) ? `<a href="${esc(site)}" target="_blank" rel="noopener">Website</a>` : '',
      phone ? `<a href="tel:${esc(phone.replace(/[^\d+]/g, ''))}">${esc(phone)}</a>` : '',
      `<a href="https://www.google.com/search?q=${mapQ}&tbm=isch" target="_blank" rel="noopener">Park map</a>`,
      r.kind === 'Federal' ? `<a href="https://www.recreation.gov/search?q=${encodeURIComponent(r.name)}" target="_blank" rel="noopener">Recreation.gov</a>` : '',
      r.kind === 'KOA' ? `<a href="https://koa.com/search/?txtLocation=${encodeURIComponent(r.name)}" target="_blank" rel="noopener">KOA.com</a>` : '',
    ].filter(Boolean).join('');
    return `<article class="camp" data-id="${esc(r.id)}">
      <h3 data-id="${esc(r.id)}"><span class="num" style="background:${FITCOL[evidence(r).fit.state]}">#${r.num}</span> ${esc(r.name)}</h3>
      <div class="meta"><span class="badge b-${evidence(r).fit.state}">${esc(evidence(r).fit.note)}</span><span>${esc(r.kind)}</span>
        <span>${C.fmtHrs(r.hrs)} ahead, ${arriveText(r)}</span><span>${r.offMi < 0.3 ? 'on route' : r.offMi.toFixed(1) + ' mi off route'}</span>${sunHtml(r)}</div>
      ${r.amen.length ? `<div class="meta">${r.amen.map(a => `<span>${esc(a)}</span>`).join('')}</div>` : ''}
      <div class="links">${links}</div>
      <div class="din" id="din-${esc(r.id.replace(/\W/g, '_'))}">${dinHtml(r)}</div>
      ${helperOn() && P.adapters.some(x => x.can(r)) ? `<div><button type="button" class="chk-sites" data-id="${esc(r.id)}">${reports[r.id] && !reports[r.id].loading ? 'Recheck sites' : 'Check open sites'}</button></div>` : ''}
      <div class="rep" id="rep-${esc(r.id.replace(/\W/g, '_'))}">${reports[r.id] ? reportHtml(r, reports[r.id]) : ''}</div></article>`;
  }).join('') : `<p class="note">No mapped campgrounds in this stretch within ${esc(S.radiusMi)} miles. Try the links below or widen the search in Settings.</p>`;

  // Places with no public data: hand off to their own apps near the band's midpoint.
  const si = startIndex();
  const mid = route.coords[C.indexAtTime(route.time, route.time[si] + curBand * 3600 / pace())];
  const at = `${mid[1].toFixed(4)},${mid[0].toFixed(4)}`;
  $('more').innerHTML = `<b>Also check near the ${esc(ST.bandLabel(curBand))} mark</b><div class="links" style="margin-top:4px">
    <a href="https://www.google.com/maps/search/rv+park/@${at},10z" target="_blank" rel="noopener">RV parks (Google)</a>
    <a href="https://www.google.com/maps/search/KOA/@${at},9z" target="_blank" rel="noopener">KOA (Google)</a>
    <a href="https://www.google.com/maps/search/state+park+campground/@${at},9z" target="_blank" rel="noopener">State parks (Google)</a>
    <a href="https://www.harvesthosts.com/" target="_blank" rel="noopener">Harvest Hosts app</a>
    <a href="https://www.campendium.com/" target="_blank" rel="noopener">Campendium</a></div>
    <p class="note" style="margin:6px 0 0">Harvest Hosts has no public data, so search their app around ${esc(at)}.</p>`;

  lyr.camps.clearLayers();
  for (const r of shown) {
    const on = r.band === curBand;
    L.marker([r.lat, r.lon], { zIndexOffset: on ? 1000 : 0, opacity: on ? 1 : .55,
      icon: L.divIcon({ className: 'pin', html: `<span style="background:${FITCOL[evidence(r).fit.state]}">${r.num}</span>`, iconSize: [28, 28], iconAnchor: [14, 14] }) })
      .bindPopup(`<b>#${r.num} ${esc(r.name)}</b><br>${esc(r.kind)}, ${esc(evidence(r).fit.note)}<br>${C.fmtHrs(r.hrs)} ahead`)
      .on('click', () => { curBand = r.band; showView('camps'); renderList(); const el = document.querySelector(`.camp[data-id="${CSS.escape(r.id)}"]`); el && el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); })
      .addTo(lyr.camps)._rid = r.id;
  }
}

$('tabs').addEventListener('click', e => { const b = e.target.closest('button[data-h]'); if (b) { curBand = +b.dataset.h; renderList(); } });
$('list').addEventListener('click', e => {
  const h = e.target.closest('h3[data-id]'); if (!h) return;
  const r = results.find(x => x.id === h.dataset.id); if (!r) return;
  map.setView([r.lat, r.lon], 12);
  lyr.camps.eachLayer(m => { if (m._rid === r.id) m.openPopup(); });
  goMap();
});
$('refresh').addEventListener('click', () => { searchCamps(); routeWeather(); renderRoads(); routeTraffic(); routePois(); });

function reportHtml(r, d) {
  if (d.loading) return '<p class="note">Checking sites...</p>';
  if (d.error) return `<p class="note err">${esc(d.error)}</p>`;
  if (d.none) return `<p class="note">${esc(d.note)} Call or use the website and park map links above.</p>`;
  const c = d.counts, len = rig().trailerFt;
  const head = c.openFit ? `<b class="big ok">${c.openFit} open site${c.openFit > 1 ? 's' : ''} fit ${len} ft</b>`
    : c.open ? `<b class="big warn">${c.open} open, ${c.openUnknownFit} with length not listed</b>`
    : d.offline || !c.sites || c.unknown === c.sites ? `<b class="big unk">Availability unconfirmed for the full stay</b>`
    : c.unknown ? `<b class="big warn">No confirmed open sites. ${c.unknown} of ${c.sites} could not be checked</b>`
    : `<b class="big bad">No open sites ${esc(stayLabel())}</b>`;
  const rows = d.sites.filter(s => s.open).slice(0, 12).map(s => `<tr><td>${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name)}</a>` : esc(s.name)}</td><td>${esc(s.loop || '')}</td>
    <td class="n">${s.maxFt ? esc(Math.round(s.maxFt)) + ' ft' : 'n/a'}</td><td>${s.fits === true ? 'Fits' : s.fits === false ? (s.towable === false ? 'No trailers listed' : 'Too short') : 'Ask'}${s.pullThrough ? ', pull-through' : ''}${s.hookups && s.hookups.length ? ', ' + esc(s.hookups.join(' ')) : ''}</td></tr>`).join('');
  const maps = (d.maps || []).slice(0, 3).map(m => /^https:/i.test(m.url) ? `<a href="${esc(m.url)}" target="_blank" rel="noopener"><img src="${esc(m.url)}" alt="${esc(m.title || 'Park map')}" loading="lazy"></a>` : '').join('');
  return `<div class="repbox">${head}<span class="note"> of ${c.sites} sites, ${esc(stayLabel())}. Source: ${esc(d.source)}.</span>
    ${d.note ? `<p class="note">${esc(d.note)}</p>` : ''}
    ${rows ? `<div class="scroll"><table class="stack"><thead><tr><th>Site</th><th>Loop</th><th>Max</th><th>Notes</th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}
    ${maps ? `<div class="maps">${maps}</div>` : ''}
    ${d.url && /^https:/i.test(d.url) ? `<a class="btnlink" href="${esc(d.url)}" target="_blank" rel="noopener">${d.source === 'Recreation.gov' ? 'Reserve on Recreation.gov' : 'Open booking page'}</a>` : ''}</div>`;
}

$('list').addEventListener('click', async e => {
  const b = e.target.closest('button.chk-sites'); if (!b) return;
  const r = results.find(x => x.id === b.dataset.id); if (!r) return;
  const cache = reports;               // if a new search starts meanwhile, this answer stays in the retired object
  if (cache[r.id]?.loading) return;
  cache[r.id] = { loading: true };
  renderList();
  try { cache[r.id] = await P.report(r, { ...stay }, rig()); }
  catch (err) { cache[r.id] = { error: err.message }; }
  if (cache === reports) renderList();   // card, map pin and the pick all follow the check
});

$('stayDate').value = stay.start;
$('stayDate').min = today();
$('stayDate').addEventListener('change', () => { stay.start = $('stayDate').value || today(); if (route) searchCamps(); });
$('stayN').addEventListener('change', () => { stay.nights = +$('stayN').value || 1; if (route) searchCamps(); });

// ---------- Weather ----------
// Sources (checked 2026-12-07): open-meteo.com/en/docs, weather.gov/documentation/services-web-alerts,
// rainviewer.com/api/weather-maps-api.html
const OM = 'https://api.open-meteo.com/v1/forecast';
const NWS = 'https://api.weather.gov/alerts/active?point=';
let radar = null, wxBusy = false;
const compass = d => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(d / 45) % 8];

// WMO weather codes (Open-Meteo docs) -> icon + words
function wmo(c) {
  if (c == null) return ['', ''];
  if (c === 0) return ['☀️', 'Clear']; if (c <= 2) return ['🌤️', 'Partly cloudy']; if (c === 3) return ['☁️', 'Cloudy'];
  if (c <= 48) return ['🌫️', 'Fog']; if (c <= 55) return ['🌦️', 'Drizzle']; if (c <= 57) return ['🧊', 'Freezing drizzle'];
  if (c <= 65) return ['🌧️', 'Rain']; if (c <= 67) return ['🧊', 'Freezing rain']; if (c <= 77) return ['🌨️', 'Snow'];
  if (c <= 82) return ['🌧️', 'Showers']; if (c <= 86) return ['🌨️', 'Snow showers']; return ['⛈️', 'Thunderstorm'];
}
// Wind arrow points the way the wind is blowing (dir is where it comes FROM). Ring color = crosswind risk.
function windSvg(dir, gust, color, size = 34) {
  const r = size / 2, len = Math.min(r - 3, 6 + (gust || 0) / 3);
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><circle cx="${r}" cy="${r}" r="${r - 2}" fill="#fff" stroke="${color}" stroke-width="3"/>` +
    `<g transform="rotate(${(dir || 0) + 180} ${r} ${r})"><line x1="${r}" y1="${r + len}" x2="${r}" y2="${r - len + 4}" stroke="#263238" stroke-width="2.5" stroke-linecap="round"/>` +
    `<path d="M${r - 5} ${r - len + 6} L${r} ${r - len - 1} L${r + 5} ${r - len + 6} Z" fill="#263238"/></g></svg>`;
}
function wxIcon(x, color) {
  const html = `<div class="wxi">${windSvg(x.w.dir, x.w.gust, color)}<div class="wxt"><span>${wmo(x.w.code)[0]}</span> <b>${Math.round(x.w.temp)}°</b><br><small style="color:${LVL[x.level] || LVL[0]}">G${Math.round(x.w.gust)}</small></div></div>`;
  return L.divIcon({ className: 'wxm l' + (x.level || 0), html, iconSize: [92, 36], iconAnchor: [17, 18] });
}

async function routeWeather() {
  if (!route || wxBusy) return;
  const forecastRoute = route;
  wxBusy = true; $('wxCard').hidden = false;
  $('wxBody').innerHTML = '<p class="note">Loading forecast along the route...</p>';
  try {
    const si = startIndex();
    const pts = C.weatherPoints(route.coords, route.time, si, pace(), 0.75, 24);
    const lat = pts.map(p => route.coords[p.idx][1].toFixed(3)).join(','), lon = pts.map(p => route.coords[p.idx][0].toFixed(3)).join(',');
    const u = `${OM}?latitude=${lat}&longitude=${lon}&hourly=temperature_2m,wind_speed_10m,wind_gusts_10m,wind_direction_10m,precipitation,snowfall,weather_code,visibility&wind_speed_unit=mph&temperature_unit=fahrenheit&timeformat=unixtime&forecast_days=3`;
    const r = await fetch(u);
    if (!r.ok) throw new Error('Forecast failed (' + r.status + '): ' + (await r.text()).slice(0, 120));
    let j = await r.json(); if (!Array.isArray(j)) j = [j];
    const now = Date.now() / 1000;
    if (forecastRoute !== route) return;   // a forecast for the old route must not be shown on the new one
    const rows = pts.map((p, n) => {
      const h = j[n] && j[n].hourly; if (!h) return null;
      const eta = now + p.hrs * 3600;
      let k = 0; while (k < h.time.length - 1 && h.time[k + 1] <= eta + 1800) k++;
      const w = { temp: h.temperature_2m[k], wind: h.wind_speed_10m[k], gust: h.wind_gusts_10m[k], dir: h.wind_direction_10m[k], code: h.weather_code ? h.weather_code[k] : null,
        precip: (h.precipitation[k] || 0) / 25.4, snow: (h.snowfall[k] || 0) / 2.54, vis: h.visibility ? h.visibility[k] : null };
      w.crossGust = C.crosswind(w.gust || 0, w.dir || 0, p.heading);
      return Object.assign({ p, w, mi: (route.dist[p.idx] - route.dist[si]) / C.MI }, C.rateWeather(w));
    }).filter(Boolean);
    lyr.wx.clearLayers();
    rows.forEach(x => L.marker(ll(route.coords[x.p.idx]), { icon: wxIcon(x, LVL[x.level]), zIndexOffset: 500 })
      .bindTooltip(`${wmo(x.w.code)[1]} · ` + `${etaText(x.p.hrs)}: ${Math.round(x.w.temp)}°F, gusts ${Math.round(x.w.gust)} mph` + (x.notes.length ? ' · ' + x.notes.join(', ') : '')).addTo(lyr.wx));
    const worst = rows.reduce((a, b) => b.level > a.level ? b : a, rows[0] || { level: 0, notes: [] });
    const head = worst.level === 2 ? `<p class="big bad">Stop-and-wait weather around ${etaText(worst.p.hrs)}: ${esc(worst.notes.join(', '))}</p>`
      : worst.level === 1 ? `<p class="big warn">Use caution around ${etaText(worst.p.hrs)}: ${esc(worst.notes.join(', '))}</p>` : '<p class="big ok">No wind, snow or ice flags on this route.</p>';
    wxRows = rows; svc.weather = 'ok'; renderNow(); renderList();
    const flagged = wxStretches(rows).filter(s => s.level);
    const span = s => s.n > 1 ? `${etaText(s.a.p.hrs)} to ${etaText(s.b.p.hrs)}` : etaText(s.a.p.hrs);
    $('wxBody').innerHTML = head + (flagged.length ? '<div class="rows">' + flagged.map(s => `<div class="r"><div class="t">${etaText(s.a.p.hrs)}<small>mile ${Math.round(s.a.mi)}${s.n > 1 ? ' to ' + Math.round(s.b.mi) : ''}</small></div>
      <div class="m"><b>${esc(s.notes.join(', '))}</b><small>${s.n > 1 ? span(s) + ' · ' : ''}${Math.round(s.tmin)}${s.tmax - s.tmin >= 1 ? ' to ' + Math.round(s.tmax) : ''}°F · gusts to ${Math.round(s.gust)} mph · crosswind to ${Math.round(s.cross)} mph</small></div>
      <span class="badge ${s.level === 2 ? 'b-bad' : 'b-warn'}">${s.level === 2 ? 'Stop and wait' : 'Caution'}</span></div>`).join('') + '</div>' : '') +
      `<details><summary>All ${rows.length} forecast points</summary><div class="scroll"><table class="stack wx"><thead><tr><th>When</th><th>Mile</th><th>Sky</th><th>Temp</th><th>Wind</th><th>Crosswind</th><th>Flag</th></tr></thead><tbody>` +
      rows.map(x => `<tr><td class="nw">${etaText(x.p.hrs)}</td><td class="n">${Math.round(x.mi)}</td><td class="nw">${wmo(x.w.code)[0]} ${wmo(x.w.code)[1]}</td><td class="n">${Math.round(x.w.temp)}°F</td>
        <td class="nw"><span class="arr" style="transform:rotate(${(x.w.dir || 0) + 180}deg)">↑</span> ${compass(x.w.dir)} ${Math.round(x.w.wind)}, gusts ${Math.round(x.w.gust)}</td><td class="n">${Math.round(x.w.crossGust)} mph</td>
        <td class="lv lv${x.level}">${x.notes.length ? esc(x.notes.join(', ')) : 'OK'}</td></tr>`).join('') + '</tbody></table></div></details>';
    drawHazards(rows);
    futureWx(pts).catch(e => { $('futNote').textContent = 'Forecast map failed: ' + e.message; });
    await routeAlerts(pts, rows);
  } catch (e) { if (forecastRoute === route) { svc.weather = 'failed'; if (svc.alerts === 'loading') svc.alerts = 'failed'; renderNow(); $('wxBody').innerHTML = `<p class="note err">${esc(e.message)}</p>`; } }
  finally { wxBusy = false; if (forecastRoute !== route) routeWeather(); }
}

// Forecast hazards: color the route between check points, labelled with when you get there.
function drawHazards(rows) {
  lyr.haz.clearLayers();
  const col = ['', '#8a5a00', '#b3261e'];
  let lastKey = '';
  rows.forEach((x, n) => {
    const nx = rows[n + 1];
    if (!x.level || !nx) { lastKey = ''; return; }
    const seg = route.coords.slice(x.p.idx, nx.p.idx + 1).map(ll);
    const key = x.level + x.notes.join();
    const line = L.polyline(seg, { color: col[x.level], weight: 16, opacity: x.level === 2 ? .8 : .5, lineCap: 'butt', dashArray: x.level === 2 ? '5 5' : null, pane: 'p-haz' })
      .bindPopup(`<b>${esc(x.notes.join(', '))}</b><br>You arrive about ${etaText(x.p.hrs)}<br>${Math.round(x.w.temp)}°F, gusts ${Math.round(x.w.gust)} mph, crosswind ${Math.round(x.w.crossGust)} mph`).addTo(lyr.haz);
    if (key !== lastKey) line.bindTooltip(`${etaText(x.p.hrs)} · ${esc(x.notes[0])}`, { permanent: true, direction: 'top', className: 'hz' });
    lastKey = key;
  });
}

// NWS alerts: draw each area (its own polygon, or its forecast zones when it has none),
// then flag the route where you will be inside it while it is in effect.
const zoneCache = new Map();
async function zoneGeom(url) {
  if (zoneCache.has(url)) return zoneCache.get(url);
  // undefined = the lookup failed (not cached, so the next refresh tries again); null = weather.gov has no area for it.
  try { const r = await fetch(url, { headers: { Accept: 'application/geo+json' } }); if (!r.ok) return undefined; const g = (await r.json()).geometry || null; zoneCache.set(url, g); return g; }
  catch { return undefined; }
}

async function routeAlerts(pts, rows) {
  const alertRoute = route;
  lyr.alerts.clearLayers();
  let asked = 0, failed = 0;
  const step = Math.max(1, Math.ceil(pts.length / 8));   // NWS asks for gentle use
  const seen = new Map();
  for (let n = 0; n < pts.length; n += step) {
    const c = route.coords[pts[n].idx];
    asked++;
    try {
      const r = await fetch(NWS + c[1].toFixed(4) + ',' + c[0].toFixed(4), { headers: { Accept: 'application/geo+json' } });
      if (!r.ok) { failed++; continue; }
      for (const f of (await r.json()).features || []) if (!seen.has(f.properties.id)) seen.set(f.properties.id, f);
    } catch { failed++; /* one failed point should not hide the rest, but it is counted */ }
  }
  const sevCol = { Extreme: '#b3261e', Severe: '#b3261e', Moderate: '#8a5a00', Minor: '#c9a400' };
  const EDGE = '#1f2937';   // NWS areas always have a dark dashed edge; only the fill shows severity
  if (alertRoute !== route) return;   // alerts for the old route must not be shown on the new one
  const now = Date.now();
  const out = [], areas = [];
  let zoneFetches = 0, anyLost = false;
  for (const f of seen.values()) {
    const a = f.properties;
    let geoms = f.geometry ? [f.geometry] : [];
    let lost = 0;   // areas this alert covers that could not be looked up, so the app cannot say whether your route is inside
    if (!geoms.length) { const zs = a.affectedZones || []; lost += Math.max(0, zs.length - 6); for (const z of zs.slice(0, 6)) { if (zoneFetches++ > 24) { lost++; continue; } const g = await zoneGeom(z); if (g) geoms.push(g); else if (g === undefined) lost++; } }
    const unresolved = lost > 0;
    const t0 = Date.parse(a.onset || a.effective) || now, t1 = Date.parse(a.ends || a.expires) || now + 864e5;
    const hits = rows.filter(x => { const eta = now + x.p.hrs * 3600e3; return eta >= t0 && eta <= t1 && geoms.some(g => C.inGeom(route.coords[x.p.idx], g)); });
    const color = sevCol[a.severity] || '#5f6b76';
    const win = `${new Date(t0).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })} to ${new Date(t1).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;
    const pop = `<b>${esc(a.event)}</b><br>${esc(a.headline || '')}<br>In effect ${esc(win)}<br>` +
      (hits.length ? `<b>You are inside it about ${etaText(hits[0].p.hrs)}</b>` : 'Not active where you will be when you pass') +
      (a.instruction ? `<br><span style="font-size:12px">${esc(a.instruction.slice(0, 300))}</span>` : '');
    geoms.forEach(g => L.geoJSON(g, { pane: 'p-area', style: { color: EDGE, weight: 2, dashArray: '10 8', fillColor: color, fillOpacity: a.severity === 'Extreme' ? .3 : .15 } }).bindPopup(pop).addTo(lyr.alerts));
    if (hits.length) {
      const i0 = hits[0].p.idx, i1 = hits[hits.length - 1].p.idx;
      const seg = route.coords.slice(Math.max(0, i0 - 20), Math.min(route.coords.length, i1 + 21)).map(ll);
      L.polyline(seg, { color: EDGE, weight: 5, dashArray: '10 8', opacity: 1, pane: 'p-nws' }).bindPopup(pop)
        .bindTooltip(`${etaText(hits[0].p.hrs)} · ${esc(a.event)}`, { permanent: true, direction: 'bottom', className: 'hz' }).addTo(lyr.alerts);
    }
    if (unresolved) anyLost = true;
    out.push({ a, hits, win, color, hasArea: geoms.length > 0, unresolved });
    areas.push({ event: a.event, severity: a.severity, t0, t1, geoms, unresolved: unresolved && !hits.length, i0: hits.length ? hits[0].p.idx : null, i1: hits.length ? hits[hits.length - 1].p.idx : null });
  }
  if (alertRoute !== route) return;
  alertAreas = areas; svc.alerts = !asked || failed === asked ? 'failed' : failed || anyLost ? 'partial' : 'ok';
  out.sort((x, y) => (y.hits.length > 0) - (x.hits.length > 0) || (y.unresolved === true) - (x.unresolved === true));
  $('wxAlerts').innerHTML = out.map(o => `<div class="alert" style="border-color:${o.color}"><b>${esc(o.a.event)}</b>${esc(o.a.headline || '')}<br>
    <span class="note">${o.hits.length ? `<b>You drive through it about ${etaText(o.hits[0].p.hrs)}.</b> ` : o.unresolved ? '<b class="err">⚠ Its area could not be loaded, so the app cannot tell whether your route is affected. Read the warning before you go.</b> ' : 'Near your route, not active where you will be. '}In effect ${esc(o.win)}. ${o.hasArea || o.unresolved ? '' : 'No map area published. '}${esc(o.a.areaDesc || '')}</span></div>`).join('') +
    (svc.alerts === 'ok' ? '' : `<p class="note err">Weather alerts ${svc.alerts === 'partial' ? 'could only be partly checked' : 'could not be checked'} (weather.gov did not answer). No alert shown here does not mean no alert.</p>`);
  renderNow(); renderList();
}

// Radar loop: RainViewer's past frames (10 min apart, last 2 h). The free API allows
// 100 requests a minute per device and zoom 7 at most, so the loop uses the last 6 frames.
let radarFrames = [], radarTimer = null, radarI = 0;
function stopRadar() {
  clearInterval(radarTimer); radarTimer = null;
  radarFrames.forEach(f => map.removeLayer(f.layer)); radarFrames = [];
  $('radarBtn').setAttribute('aria-pressed', 'false'); $('radarBtn').textContent = 'Play radar';
}
$('radarBtn').addEventListener('click', async () => {
  if (radarTimer) return stopRadar();
  try {
    const j = await (await fetch('https://api.rainviewer.com/public/weather-maps.json')).json();
    radarFrames = j.radar.past.slice(-6).map(f => ({ time: f.time,
      layer: L.tileLayer(j.host + f.path + '/256/{z}/{x}/{y}/2/1_1.png', { opacity: 0, maxNativeZoom: 7, maxZoom: 18, attribution: 'Radar &copy; RainViewer' }).addTo(map) }));
    radarI = 0;
    const show = () => {
      radarFrames.forEach((f, k) => f.layer.setOpacity(k === radarI ? 0.65 : 0));
      const f = radarFrames[radarI];
      $('radarBtn').textContent = 'Radar ' + new Date(f.time * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + ' (tap to stop)';
      radarI = (radarI + 1) % radarFrames.length;
    };
    show(); radarTimer = setInterval(show, 800);
    $('radarBtn').setAttribute('aria-pressed', 'true');
  } catch (e) { status('Radar failed: ' + e.message, true); stopRadar(); }
});

// Forecast map: model forecast (Open-Meteo), not radar. Three points across the route at
// each check point; a slider steps through the next 12 hours and shows where you will be.
let fut = null;
async function futureWx(pts) {
  const locs = [];
  pts.forEach(p => { const c = route.coords[p.idx]; locs.push(c, C.offset(c, p.heading + 90, 40000), C.offset(c, p.heading - 90, 40000)); });
  const u = `${OM}?latitude=${locs.map(c => c[1].toFixed(3)).join(',')}&longitude=${locs.map(c => c[0].toFixed(3)).join(',')}&hourly=precipitation,snowfall,wind_gusts_10m&wind_speed_unit=mph&timeformat=unixtime&forecast_days=2`;
  const r = await fetch(u);
  if (!r.ok) throw new Error(r.status + ' ' + (await r.text()).slice(0, 100));
  let j = await r.json(); if (!Array.isArray(j)) j = [j];
  fut = { locs, data: j, pts, si: startIndex() };
  $('futWrap').hidden = false;
  drawFuture();
}
function drawFuture() {
  if (!fut) return;
  lyr.future.clearLayers();
  const h = +$('futH').value;
  const t = Date.now() / 1000 + h * 3600;
  $('futLbl').textContent = h === 0 ? 'Now' : `+${h} h · ${new Date(t * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  fut.locs.forEach((c, n) => {
    const hr = fut.data[n] && fut.data[n].hourly; if (!hr) return;
    let k = 0; while (k < hr.time.length - 1 && hr.time[k + 1] <= t) k++;
    const rain = (hr.precipitation[k] || 0) / 25.4, snow = (hr.snowfall[k] || 0) / 2.54, g = hr.wind_gusts_10m[k] || 0;
    if (rain >= 0.01 || snow > 0) L.circle(ll(c), { radius: 14000 + Math.min(rain, 0.5) * 50000, stroke: snow > 0, color: '#0e7490', weight: 2, dashArray: '3 4', pane: 'p-area', fillColor: snow > 0 ? '#67d3e0' : '#2e86de', fillOpacity: Math.min(0.75, 0.25 + rain * 2 + snow) })
      .bindTooltip(snow > 0 ? `Snow ${snow.toFixed(1)} in/h` : `Rain ${rain.toFixed(2)} in/h`).addTo(lyr.future);
    if (g >= 30) L.marker(ll(c), { icon: L.divIcon({ className: 'gust g' + (g >= 50 ? 2 : g >= 40 ? 1 : 0), html: '💨 ' + Math.round(g), iconSize: [44, 22] }) }).bindTooltip(`Gusts ${Math.round(g)} mph`).addTo(lyr.future);
  });
  // Where you will be at that time.
  const idx = C.indexAtTime(route.time, route.time[fut.si] + h * 3600 / pace());
  L.circleMarker(ll(route.coords[idx]), { radius: 10, color: '#6d28d9', weight: 4, fillColor: '#fff', fillOpacity: 1 }).bindTooltip('You, about ' + $('futLbl').textContent, { permanent: true, direction: 'right', className: 'hz' }).addTo(lyr.future);
}
$('futH').addEventListener('input', drawFuture);

// ---------- Highways and traffic ----------
// Highways come from the route's own steps. Traffic comes from TomTom through your helper
// (Orbis Traffic API: flow tiles and incident details), so the key stays off the phone.
function renderRoads() {
  if (!route || !route.steps) { $('roadCard').hidden = true; return; }
  const si = startIndex();
  const rows = C.roadSummary(route.steps, route.time, route.dist, si, pace()).filter(r => r.miles >= 1 || r.name !== 'Local road');
  $('roadCard').hidden = !rows.length;
  $('roads').innerHTML = `<div class="scroll"><table class="stack"><thead><tr><th>Road</th><th>Miles</th><th>When</th><th>Do this</th></tr></thead><tbody>` +
    rows.map(r => `<tr><td><b>${esc(r.name)}</b></td><td class="n">${Math.round(r.miles)}</td><td>${etaText(r.hStart)} to ${etaText(r.hEnd)}</td><td>${esc(r.instruction || '')}</td></tr>`).join('') + '</tbody></table></div>';
}

let flowLayer = null;
$('trafficBtn').addEventListener('click', () => {
  const b = $('trafficBtn');
  if (flowLayer) { map.removeLayer(flowLayer); flowLayer = null; b.textContent = 'Show traffic'; b.setAttribute('aria-pressed', 'false'); return; }
  if (!(helperOn() && P.helper.caps.tomtom)) { $('traffic').innerHTML = '<p class="note">Traffic needs a free TomTom key on your helper. See the steps in the thread.</p>'; return; }
  flowLayer = L.tileLayer(P.helper.url.replace(/\/+$/, '') + '/tt/flow/{z}/{x}/{y}.png?t=' + encodeURIComponent(S.appToken || ''), { opacity: .85, maxZoom: 18, attribution: 'Traffic &copy; TomTom' }).addTo(map);
  b.textContent = 'Hide traffic'; b.setAttribute('aria-pressed', 'true');
});

async function routeTraffic() {
  lyr.traffic.clearLayers();
  if (!route) return;
  const trafficRoute = route;
  if (!(helperOn() && P.helper.caps.tomtom)) { trafficOut = null; svc.traffic = 'off'; renderNow(); $('traffic').innerHTML = '<p class="note">Live traffic incidents need a free TomTom key on your helper.</p>'; return; }
  const si = startIndex();
  const end = C.indexAtTime(route.time, route.time[si] + 8 * 3600 / pace());   // next 8 hours of driving
  const boxes = C.routeBoxes(route.coords, si, end, 50000, 1500).slice(0, 24);
  $('traffic').innerHTML = '<p class="note">Checking traffic along the next 8 hours of your route...</p>';
  const seen = new Map(), tFail = [];
  for (const b of boxes) {
    try {
      const d = await P.helper.call('/tt/incidents?bbox=' + [b.min_longitude, b.min_latitude, b.max_longitude, b.max_latitude].map(x => x.toFixed(5)).join(','));
      for (const f of d.incidents || []) if (f.properties && !seen.has(f.properties.id)) seen.set(f.properties.id, f);
    } catch (e) { tFail.push(e.message); }
  }
  if (trafficRoute !== route) return;   // traffic for the old route must not be shown on the new one
  if (tFail.length === boxes.length) { trafficOut = null; svc.traffic = 'failed'; renderNow(); $('traffic').innerHTML = `<p class="note err">Traffic: ${esc(tFail[0])}</p>`; return; }
  const out = [];
  for (const f of seen.values()) {
    const g = f.geometry || {}; const pts = g.type === 'Point' ? [g.coordinates] : (g.coordinates || []);
    if (!pts.length) continue;
    // Keep only incidents on your route (within 300 m of it).
    const near = C.nearestIndex(route.coords, pts[0], si, end);
    const near2 = C.nearestIndex(route.coords, pts[pts.length - 1], si, end);
    if (Math.min(near.meters, near2.meters) > 300) continue;
    const p = f.properties, hrs = (route.time[near.index] - route.time[si]) * pace() / 3600;
    const desc = (p.events || []).map(e => e.description).filter(Boolean).join(', ') || 'Incident';
    const road = (p.roadNumbers || []).join(', ');
    const mag = Math.max(0, Math.min(4, p.magnitudeOfDelay || 0));
    // Closed road (TomTom iconCategory 8, or the wording says closed) is drawn differently from slow traffic.
    const closed = p.iconCategory === 8 || (p.events || []).some(e => e.iconCategory === 8) || (/\bclosed\b|closure/i.test(desc) && !/lane/i.test(desc));
    const m = mag === 4 ? 0 : mag, tr = TRAF[m];   // TomTom 4 means undefined, same as unknown
    const pop = `<b>${esc(desc)}</b><br>${esc(road)} ${esc(p.from || '')}${p.to ? ' to ' + esc(p.to) : ''}<br>${closed ? 'Road closed' : tr.t}${!closed && p.delayInSeconds ? ', about ' + Math.round(p.delayInSeconds / 60) + ' min' : ''}<br>You reach it about ${etaText(hrs)}`;
    if (closed) {
      if (pts.length > 1) { L.polyline(pts.map(ll), { color: '#111111', weight: 9, opacity: 1, pane: 'p-closed' }).bindPopup(pop).addTo(lyr.traffic); L.polyline(pts.map(ll), { color: '#ffffff', weight: 3, opacity: 1, dashArray: '6 8', pane: 'p-closed', interactive: false }).addTo(lyr.traffic); }
      L.marker(ll(pts[0]), { icon: L.divIcon({ className: 'closed', html: '⛔', iconSize: [26, 26], iconAnchor: [13, 13] }), zIndexOffset: 900 }).bindPopup(pop).addTo(lyr.traffic);
    } else if (pts.length > 1) { L.polyline(pts.map(ll), { color: '#ffffff', weight: tr.w + 4, opacity: 1, pane: 'p-traffic', interactive: false }).addTo(lyr.traffic); L.polyline(pts.map(ll), { color: tr.c, weight: tr.w, opacity: 1, dashArray: tr.dash || null, pane: 'p-traffic' }).bindPopup(pop).addTo(lyr.traffic); }
    else L.circleMarker(ll(pts[0]), { radius: 4 + tr.w / 2, color: '#fff', weight: 2, fillColor: tr.c, fillOpacity: 1, pane: 'p-traffic' }).bindPopup(pop).addTo(lyr.traffic);
    out.push({ hrs, idx: near.index, desc, road, mag: closed ? 4 : m, closed, p });
  }
  out.sort((a, b) => a.hrs - b.hrs);
  trafficOut = out; svc.traffic = tFail.length ? 'partial' : 'ok'; renderNow();
  const legend = '<p class="note tleg"><span><i style="background:#111;outline:2px dashed #fff;outline-offset:-4px"></i>Road closed</span><span><i style="background:#7f1d1d;height:8px"></i>Major delay</span><span><i style="background:#c2410c;height:6px"></i>Moderate</span><span><i style="background:#5f6b76;height:4px"></i>Minor</span><span><i class="dot"></i>Unknown delay</span></p>';
  $('traffic').innerHTML = out.length ? legend + out.map(o => `<div class="alert${o.closed ? ' closedrow' : ''}" style="border-color:${o.closed ? 'var(--ink)' : TRAF[o.mag].c}"><b>${o.closed ? '⛔ ROAD CLOSED · ' : ''}${etaText(o.hrs)} · ${esc(o.road || 'On route')} · ${esc(o.desc)}</b>${o.closed ? 'Closed' : TRAF[o.mag].t}${!o.closed && o.p.delayInSeconds ? ', about ' + Math.round(o.p.delayInSeconds / 60) + ' min' : ''}. ${esc(o.p.from || '')}${o.p.to ? ' to ' + esc(o.p.to) : ''}</div>`).join('')
    : '<p class="big ok">No traffic incidents on the next 8 hours of your route.</p>';
  if (tFail.length) $('traffic').insertAdjacentHTML('afterbegin', `<p class="note err">Traffic could not be checked for ${tFail.length} of ${boxes.length} stretches of the route (${esc(tFail[0])}). Those stretches are unknown, not clear.</p>`);
}

// ---------- Stops along the route ----------
const PINHEX = { 'var(--c-fuel)': '#0b5cad', 'var(--c-stay)': '#00707a', 'var(--c-food)': '#9a4b00', 'var(--c-svc)': '#6b4fa0', 'var(--c-info)': '#55616d' };   // map pins sit on a light map in both themes
const POI = {
  rest: { label: 'Rest area', letter: 'R', col: 'var(--c-stay)' },
  services: { label: 'Service plaza', letter: 'S', col: 'var(--c-stay)' },
  truck: { label: 'Truck stop', letter: 'T', col: 'var(--c-fuel)' },
  fuel: { label: 'Fuel', letter: 'F', col: 'var(--c-fuel)' },
  camp: { label: 'Campground / RV park', letter: 'A', col: 'var(--c-stay)' },
  dump: { label: 'Dump station', letter: 'D', col: 'var(--c-svc)' },
  propane: { label: 'Propane', letter: 'P', col: 'var(--c-fuel)' },
  store: { label: 'Convenience store', letter: 'C', col: 'var(--c-food)' },
  food: { label: 'Fast food', letter: 'E', col: 'var(--c-food)' },
  repair: { label: 'Tire / repair', letter: 'W', col: 'var(--c-svc)' },
  weigh: { label: 'Weigh station', letter: 'X', col: 'var(--c-info)' },
};
// Map key: every line style and pin on the map, in one place.
{
  const key = L.control({ position: 'bottomleft' });
  key.onAdd = () => {
    const d = L.DomUtil.create('details', 'mapkey');
    const ln = (css, t) => `<li><i class="k" style="${css}"></i>${t}</li>`;
    d.innerHTML = '<summary>Map key</summary><ul>' +
      ln('background:#6d28d9;height:5px', 'Your route') +
      ln('background:#0b5cad;opacity:.55;height:11px', 'Hours ahead (darker is later)') +
      ln('background:#8a5a00;opacity:.5;height:12px', 'Weather: caution') +
      ln('background:repeating-linear-gradient(90deg,#b3261e 0 5px,transparent 5px 10px);height:12px', 'Weather: stop and wait') +
      ln('background:repeating-linear-gradient(90deg,#1f2937 0 8px,transparent 8px 14px);height:4px', 'NWS alert (fill shows severity)') +
      ln('background:radial-gradient(circle,#b3261e 3px,transparent 3.5px) 0 0/10px 100%;height:9px', 'Truck restriction (HERE)') +
      ln('background:#7f1d1d;height:8px', 'Traffic: major delay') +
      ln('background:#c2410c;height:6px', 'Traffic: moderate') +
      ln('background:#5f6b76;height:4px', 'Traffic: minor (dotted: unknown)') +
      ln('background:repeating-linear-gradient(90deg,#fff 0 5px,#111 5px 11px);height:8px;outline:2px solid #111', 'Road closed') +
      '</ul><ul class="pk"><li><b class="kp" style="background:#18794e;border-radius:50%">1</b>Campground: green fits, amber tight, red too short, grey unknown</li>' +
      Object.values(POI).map(p => `<li><b class="kp" style="background:${PINHEX[p.col]}">${p.letter}</b>${p.label}</li>`).join('') + '</ul>';
    L.DomEvent.disableClickPropagation(d); L.DomEvent.disableScrollPropagation(d);
    return d;
  };
  key.addTo(map);
}
let pois = [];
let poiOn = (() => { try { return JSON.parse(localStorage.getItem('rvla.poiOn3')) || null; } catch { return null; } })() || { rest: true, services: true, truck: true, fuel: true, store: true, camp: true, dump: true, propane: true, food: true, repair: false, weigh: false };

let poiScope = store.get('poiScope', 'next8');   // 'next8' or 'all' (whole remaining route)
let poiSort = store.get('poiSort', 'route');     // 'route' (order you reach them) or 'near' (closest to the route first)
let poiRun = 0, poiGaps = '';
const scopeText = () => poiScope === 'all' ? 'the rest of your route' : 'the next 8 hours of route';
async function routePois() {
  if (!route) return;
  const run = ++poiRun;
  const si = startIndex();
  const end = poiScope === 'all' ? route.coords.length - 1 : C.indexAtTime(route.time, route.time[si] + 8 * 3600 / pace());
  const boxes = C.routeBoxes(route.coords, si, end, 30000, Math.max(1, poiMi) * C.MI + 200);
  $('poiSrc').textContent = 'OpenStreetMap';
  $('poiList').innerHTML = `<p class="note">Finding stops along ${scopeText()}...</p>`;
  const seen = new Set(), found = [];
  const B = 12, batches = Math.ceil(boxes.length / B);
  let failed = 0;
  for (let n = 0; n < batches; n++) {
    if (run !== poiRun) return;
    try {
      const els = await overpass(C.poiQuery(boxes.slice(n * B, n * B + B)), m => { if (run === poiRun) $('poiSrc').textContent = `OpenStreetMap, section ${n + 1} of ${batches}: ${m}`; });
      for (const el of els) {
        const t = el.tags || {}, kind = C.classifyPoi(t);
        const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
        if (!kind || lat == null) continue;
        const near = C.nearestIndex(route.coords, [lon, lat], si, end);
        const off = near.meters / C.MI;
        if (off > Math.max(1, poiMi)) continue;   // the distance picker filters further at render
        const key = kind + Math.round(lat * 500) + ',' + Math.round(lon * 500);
        if (seen.has(key)) continue; seen.add(key);
        found.push({ kind, t, lat, lon, off, idx: near.index, hrs: (route.time[near.index] - route.time[si]) * pace() / 3600,
          mi: (route.dist[near.index] - route.dist[si]) / C.MI, name: t.name || t.brand || POI[kind].label });
      }
    } catch (e) { failed++; }
    if (run !== poiRun) return;
    pois = found.slice().sort((a, b) => a.hrs - b.hrs);
    poiGaps = failed ? `${failed} of ${batches} map sections failed to load, so this list has gaps. Tap Refresh to retry.` : '';
    renderPois();
  }
  $('poiSrc').textContent = 'OpenStreetMap' + (failed ? ` (${failed} of ${batches} sections failed)` : '');
  resolveLogos();
  if (helperOn() && P.helper.caps.tomtom) { try { await tomtomPois(si, end, run); } catch (e) { $('poiSrc').textContent = 'TomTom failed: ' + e.message; } }
}

// TomTom Along Route Search: commercial POI data (brands, phone, hours, exact detour time).
// Route is split into ~1 h pieces because each call returns at most 20 per category.
async function tomtomPois(si, end, run) {
  const t0 = route.time[si], segs = [];
  const MAXSEG = 30;   // each piece is several TomTom searches; cap so one refresh stays well inside the free daily limit
  for (let a = si; a < end;) {
    const b = Math.min(end, C.indexAtTime(route.time, route.time[a] + 3600 / pace()));
    if (b <= a) break;
    const step = Math.max(1, Math.ceil((b - a) / 150)), pts = [];
    for (let i = a; i <= b; i += step) pts.push(route.coords[i]);
    if (pts[pts.length - 1] !== route.coords[b]) pts.push(route.coords[b]);
    segs.push(pts); a = b;
  }
  const capped = segs.length > MAXSEG; if (capped) segs.length = MAXSEG;
  $('poiSrc').textContent = 'Adding TomTom data...';
  let added = 0, merged = 0, failed = 0;
  const res = await Promise.all(segs.map(pts => P.helper.call('/tt/along', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ points: pts, maxDetour: Math.min(3600, Math.max(900, poiMi * 150)) }) }).catch(() => null)));
  if (run !== undefined && run !== poiRun) return;
  for (const r of res) {
    if (!r) { failed++; continue; }
    for (const g of r.kinds || []) for (const x of g.results || []) {
      const lat = x.position?.lat, lon = x.position?.lon; if (lat == null) continue;
      const brand = (x.poi?.brands || []).map(b => b.name).join(', ');
      let kind = g.kind;
      if (kind === 'fuel' && C.classifyPoi({ amenity: 'fuel', brand, name: x.poi?.name }) === 'truck') kind = 'truck';
      const fam = k => (k === 'truck' || k === 'fuel' || k === 'services' || k === 'store') ? 'fuel' : k;
      const tt = { phone: x.poi?.phone, url: x.poi?.url, brand, detour: x.detourTime, addr: x.address?.freeformAddress, hours: x.poi?.openingHours?.timeRanges };
      const dup = pois.find(p => fam(p.kind) === fam(kind) && C.hav([p.lon, p.lat], [lon, lat]) < 250);
      if (dup) { dup.tt = tt; if (kind === 'truck') dup.kind = 'truck'; merged++; continue; }
      const near = C.nearestIndex(route.coords, [lon, lat], si, end);
      pois.push({ kind, t: {}, tt, lat, lon, off: near.meters / C.MI, idx: near.index, hrs: (route.time[near.index] - t0) * pace() / 3600,
        mi: (route.dist[near.index] - route.dist[si]) / C.MI, name: x.poi?.name || brand || POI[kind].label });
      added++;
    }
  }
  pois.sort((a, b) => a.hrs - b.hrs);
  $('poiSrc').textContent = `OpenStreetMap + TomTom (${added} added, ${merged} matched${failed ? ', ' + failed + ' pieces failed' : ''}${capped ? ', TomTom covers the first ' + MAXSEG + ' driving hours only' : ''})`;
  renderPois();
}

// Is a TomTom opening-hours list open at the arrival time? Uses the clock as shown, so treat as a guide.
function openAt(ranges, hrs) {
  if (!ranges || !ranges.length) return null;
  const d = new Date(Date.now() + hrs * 3600e3), n = v => new Date(v.date + 'T' + String(v.hour).padStart(2, '0') + ':' + String(v.minute).padStart(2, '0'));
  return ranges.some(r => d >= n(r.startTime) && d < n(r.endTime));
}

function poiExtras(p) {
  const t = p.t, x = [], tt = p.tt;
  if (p.kind === 'camp') { const f = C.fit(t, rig()); if (f && f.note) x.push(f.note); x.push(...C.amenities(t).filter(v => v !== 'Free')); if (/koa/i.test(p.name)) x.push('KOA'); }
  if (tt) {
    if (tt.brand && tt.brand !== p.name) x.push(tt.brand);
    const o = openAt(tt.hours, p.hrs); if (o !== null) x.push(o ? 'Open when you arrive' : 'CLOSED when you arrive');
    if (tt.detour != null) x.push(tt.detour <= 60 ? 'Right on route' : 'About ' + Math.round(tt.detour / 60) + ' min detour');
    if (tt.phone) x.push(tt.phone);
  }
  if (t['fuel:diesel'] === 'yes') x.push('Diesel');
  if (t['fuel:lpg'] === 'yes') x.push('Propane');
  if (t['fuel:HGV_diesel'] === 'yes') x.push('Truck diesel lanes');
  if (t['fuel:adblue'] === 'yes') x.push('DEF');
  if (t.shower === 'yes' || t.showers === 'yes') x.push('Showers');
  if (t.sanitary_dump_station === 'yes' && p.kind !== 'dump') x.push('Dump station');
  if (t.hgv === 'yes') x.push('Big rigs OK');
  if (t.toilets === 'yes' || p.kind === 'rest') x.push('Restrooms');
  if (t.opening_hours === '24/7') x.push('24 h');
  if (t.fee === 'no') x.push('Free');
  if (t.cuisine) x.push(t.cuisine.replace(/_/g, ' ').replace(/;/g, ', '));
  return x;
}

// ---------- Brand logos ----------
// Source: the brand's Wikidata item (OSM tag brand:wikidata). Logo image (P154) from Wikimedia Commons,
// else the official website's (P856) icon. Cached on the phone.
const LOGO_KEY = 'rvla.logos1';
const logos = (() => { try { return JSON.parse(localStorage.getItem(LOGO_KEY)) || { q: {}, b: {} }; } catch { return { q: {}, b: {} }; } })();
const favicon = u => { try { return 'https://icons.duckduckgo.com/ip3/' + new URL(/^https?:/.test(u) ? u : 'https://' + u).host.replace(/^www\./, '') + '.ico'; } catch { return ''; } };
const brandKey = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
function logoFor(p) {
  const q = p.t['brand:wikidata'];
  if (q && logos.q[q]) return logos.q[q];
  const b = logos.b[brandKey(p.t.brand || p.tt?.brand || p.name)];
  if (b) return b;
  const site = p.t['brand:website'] || p.tt?.url;
  return site && (p.t.brand || p.tt?.brand) ? favicon(site) : '';
}
async function resolveLogos() {
  const need = [...new Set(pois.map(p => p.t['brand:wikidata']).filter(q => /^Q\d+$/.test(q || '') && !(q in logos.q)))];
  for (let i = 0; i < need.length; i += 50) {
    try {
      const j = await (await fetch('https://www.wikidata.org/w/api.php?action=wbgetentities&props=claims|labels&languages=en&format=json&origin=*&ids=' + need.slice(i, i + 50).join('|'))).json();
      for (const [q, e] of Object.entries(j.entities || {})) {
        const v = pid => e.claims?.[pid]?.[0]?.mainsnak?.datavalue?.value;
        const img = v('P154') ? 'https://commons.wikimedia.org/wiki/Special:FilePath/' + encodeURIComponent(v('P154')) + '?width=64' : (v('P856') ? favicon(v('P856')) : '');
        logos.q[q] = img;
        if (img && e.labels?.en?.value) logos.b[brandKey(e.labels.en.value)] = img;
      }
    } catch { break; }
  }
  for (const p of pois) { const q = p.t['brand:wikidata']; if (q && logos.q[q] && p.t.brand) logos.b[brandKey(p.t.brand)] = logos.q[q]; }
  try { localStorage.setItem(LOGO_KEY, JSON.stringify(logos)); } catch {}
  if (need.length) renderPois();
}
// Must-have amenity filters (OSM tags, checked on the OSM wiki Key:fuel:* page).
// Three states: 'yes' (tagged yes), 'no' (tagged no), 'unknown' (not tagged: most stops). Unknown is NOT the same as no.
const tri = (t, yes, keys) => yes(t) ? 'yes' : keys.some(k => t[k] === 'no') ? 'no' : 'unknown';
const NEED = {
  diesel: { label: 'Diesel', st: t => tri(t, t => t['fuel:diesel'] === 'yes' || t['fuel:HGV_diesel'] === 'yes', ['fuel:diesel']) },
  hgv: { label: 'Truck diesel lanes', st: t => tri(t, t => t['fuel:HGV_diesel'] === 'yes' || t.hgv === 'yes', ['fuel:HGV_diesel', 'hgv']) },
  def: { label: 'DEF', st: t => tri(t, t => t['fuel:adblue'] === 'yes' || t['fuel:adblue:canister'] === 'yes', ['fuel:adblue']) },
  lpg: { label: 'Propane', st: t => tri(t, t => t['fuel:lpg'] === 'yes', ['fuel:lpg']) },
  shower: { label: 'Showers', st: t => tri(t, t => t.shower === 'yes' || t.showers === 'yes' || (!!t.shower && t.shower !== 'no'), ['shower', 'showers']) },
  dump: { label: 'Dump', st: t => tri(t, t => t.sanitary_dump_station === 'yes', ['sanitary_dump_station']) },
};
let poiNeed = store.get('poiNeed', {});
let poiUnknown = store.get('poiUnknown', true);   // keep stops where the amenity is simply not listed
let poiBrand = {};                                 // brand filter, this session only
let poiMi = +store.get('poiMi', 1);
const FUELISH = new Set(['fuel', 'truck', 'services', 'camp']);
const needOnKeys = () => Object.keys(poiNeed).filter(k => poiNeed[k] && NEED[k]);
const passNeed = p => !needOnKeys().length || (FUELISH.has(p.kind) && needOnKeys().every(k => { const s = NEED[k].st(p.t || {}); return s === 'yes' || (s === 'unknown' && poiUnknown); }));
const needBadges = p => FUELISH.has(p.kind) ? needOnKeys().map(k => NEED[k].st(p.t || {}) === 'yes' ? `<span class="yes">✓ ${NEED[k].label}</span>` : `<span class="unk">? ${NEED[k].label} not listed</span>`).join(' ') : '';
const brandOf = p => (p.t && p.t.brand) || (p.tt && p.tt.brand) || '';

const logoImg = (u, cls) => u ? `<img class="${cls}" src="${esc(u)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : '';

function renderPois() {
  $('poiCard').hidden = false;
  fuelPlan();
  const counts = {};
  pois.forEach(p => { counts[p.kind] = (counts[p.kind] || 0) + 1; });
  $('poiChips').innerHTML = Object.entries(POI).map(([k, v]) => `<button type="button" class="chip" data-k="${k}" aria-pressed="${!!poiOn[k]}" style="--c:${v.col}">${v.label} <small>${counts[k] || 0}</small></button>`).join('');
  const needOn = needOnKeys();
  const bc = {}; pois.forEach(p => { const b = brandOf(p); if (b && poiOn[p.kind]) bc[b] = (bc[b] || 0) + 1; });
  const brands = Object.entries(bc).sort((x, y) => y[1] - x[1]).slice(0, 10);
  for (const b of Object.keys(poiBrand)) if (!bc[b]) delete poiBrand[b];
  const brandOn = Object.keys(poiBrand).filter(b => poiBrand[b]);
  const sel = (id, cur, opts) => `<select id="${id}">${opts.map(([v, l]) => `<option value="${v}"${String(v) === String(cur) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
  $('poiNeed').innerHTML =
    `<div class="ctl"><label class="note">Search ${sel('poiScope', poiScope, [['next8', 'next 8 hours'], ['all', 'whole route']])}</label>` +
    ` <label class="note">within ${sel('poiMi', poiMi, [0.5, 1, 2, 5, 10, 15, 25].map(m => [m, m + ' mi']))} of route</label>` +
    ` <label class="note">Sort ${sel('poiSort', poiSort, [['route', 'in route order'], ['near', 'closest to route']])}</label></div>` +
    (brands.length ? '<div class="ctl"><span class="note">Brand:</span> ' + brands.map(([b, n]) => `<button type="button" class="chip" data-brand="${esc(b)}" aria-pressed="${!!poiBrand[b]}" style="--c:var(--ink)">${esc(b)} <small>${n}</small></button>`).join('') + '</div>' : '') +
    '<div class="ctl"><span class="note">Must have:</span> ' + Object.entries(NEED).map(([k, v]) => `<button type="button" class="chip" data-need="${k}" aria-pressed="${!!poiNeed[k]}" style="--c:var(--ink)">${v.label}</button>`).join('') +
    (needOn.length ? ` <label class="note"><input type="checkbox" id="poiUnknown"${poiUnknown ? ' checked' : ''}> also show stops where it is not listed</label>` : '') + '</div>' +
    (needOn.length ? '<p class="note">✓ means OpenStreetMap lists it. ? means nobody has recorded it either way, which is most stops. Not listed does not mean not available, so call ahead.</p>' : '') +
    (poiGaps ? `<p class="note err">${esc(poiGaps)}</p>` : '');
  const list = pois.filter(p => poiOn[p.kind] && p.off <= poiMi && passNeed(p) && (!brandOn.length || poiBrand[brandOf(p)]));
  if (poiSort === 'near') list.sort((x, y) => x.off - y.off);
  $('poiFiltSum').textContent = `${poiScope === 'all' ? 'whole route' : 'next 8 hours'}, within ${poiMi} mi` + (needOn.length ? ', must have ' + needOn.map(k => NEED[k].label).join(' + ') : '') + (brandOn.length ? ', ' + brandOn.join(' + ') : '');
  $('poiList').innerHTML = list.length ? '<div class="rows">' + list.slice(0, 400).map(p => { const ex = poiExtras(p).join(' · '), nb = needBadges(p); return `<div class="r" data-n="${pois.indexOf(p)}">
      <div class="t">${etaText(p.hrs)}<small>mile ${Math.round(p.mi)}</small></div>
      <div class="m">${logoImg(logoFor(p), 'plogo')}<b>${esc(p.name)}</b>
        <small><span class="kd" style="--c:${POI[p.kind].col}"></span>${POI[p.kind].label} · ${p.off < 0.1 ? 'on route' : p.off.toFixed(1) + ' mi off'}${ex ? ' · ' + esc(ex) : ''}</small>${nb ? `<small>${nb}</small>` : ''}</div>
      <div class="m"><a href="https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lon}" target="_blank" rel="noopener">Map</a>${p.tt?.url ? `<br><a href="${esc(/^https?:/.test(p.tt.url) ? p.tt.url : 'https://' + p.tt.url)}" target="_blank" rel="noopener">Site</a>` : ''}</div></div>`; }).join('') + '</div>' +
      `<p class="note">${list.length > 400 ? 'Showing the first 400 of ' + list.length + '. Narrow the filters to see the rest.' : list.length + ' stops shown. Tap a stop to see it on the map.'}</p>`
    : `<p class="note">Nothing matches within ${poiMi} mi of ${scopeText()}. Turn on more types, clear a brand or must-have, or widen the distance.</p>`;
  lyr.poi.clearLayers();
  list.forEach(p => { const lg = logoFor(p); L.marker([p.lat, p.lon], { icon: L.divIcon({ className: 'poi' + (lg ? ' logo' : ''), html: `<span style="background:${PINHEX[POI[p.kind].col]};--c:${PINHEX[POI[p.kind].col]}">${lg ? logoImg(lg, '') : POI[p.kind].letter}</span>`, iconSize: lg ? [28, 28] : [22, 22], iconAnchor: lg ? [14, 14] : [11, 11] }) })
    .bindPopup(`${logoImg(lg, 'plogo')}<b>${esc(p.name)}</b><br>${POI[p.kind].label} · ${esc(poiExtras(p).join(', '))}<br>About ${etaText(p.hrs)}, mile ${Math.round(p.mi)}`).addTo(lyr.poi); });
}
$('poiNeed').addEventListener('click', e => {
  const b = e.target.closest('button[data-need]'), br = e.target.closest('button[data-brand]');
  if (b) { poiNeed[b.dataset.need] = !poiNeed[b.dataset.need]; store.set('poiNeed', poiNeed); renderPois(); }
  if (br) { poiBrand[br.dataset.brand] = !poiBrand[br.dataset.brand]; renderPois(); }
});
$('poiNeed').addEventListener('change', e => {
  const id = e.target.id;
  if (id === 'poiMi') { const was = poiMi; poiMi = +e.target.value; store.set('poiMi', poiMi); if (poiMi > was && poiMi > 1) routePois(); else renderPois(); }
  if (id === 'poiScope') { poiScope = e.target.value; store.set('poiScope', poiScope); routePois(); }
  if (id === 'poiSort') { poiSort = e.target.value; store.set('poiSort', poiSort); renderPois(); }
  if (id === 'poiUnknown') { poiUnknown = e.target.checked; store.set('poiUnknown', poiUnknown); renderPois(); }
});
$('poiChips').addEventListener('click', e => {
  const b = e.target.closest('button[data-k]'); if (!b) return;
  poiOn[b.dataset.k] = !poiOn[b.dataset.k];
  try { localStorage.setItem('rvla.poiOn3', JSON.stringify(poiOn)); } catch {}
  renderPois();
});
$('poiList').addEventListener('click', e => {
  const tr = e.target.closest('[data-n]'); if (!tr || e.target.closest('a')) return;
  const p = pois[+tr.dataset.n]; if (p) { map.setView([p.lat, p.lon], 14); goMap(); }
});

// ---------- Fuel prices (EIA weekly regional averages) ----------
async function fuelPrices() {
  const el = $('fuel'); if (!el) return;
  const gb = `<a href="https://www.gasbuddy.com/gaspricemap" target="_blank" rel="noopener">GasBuddy station prices</a>`;
  if (!(helperOn() && P.helper.caps.eia)) { el.innerHTML = `<p class="note">Regional fuel averages need a free EIA key on your helper. Station prices: ${gb}.</p>`; return; }
  try {
    const rows = (await P.helper.call('/eia/fuel')).response?.data || [];
    const last = rows[0]?.period; if (!last) throw new Error('no data returned');
    const by = {};
    const us = rows.find(r => r.period === last && r.product === 'EPD2D' && /^U\.?S/.test(r['area-name'] || r.duoarea || '')); if (us) { dieselUS = +us.value; fuelPlan(); }
    for (const r of rows.filter(r => r.period === last)) {
      const area = r['area-name'] || r.duoarea; (by[area] = by[area] || { area })[r.product === 'EPD2D' ? 'diesel' : 'reg'] = +r.value;
    }
    const list = Object.values(by).sort((a, b) => (a.area === 'U.S.' || /^U\.?S/.test(a.area) ? -1 : 0) - (b.area === 'U.S.' || /^U\.?S/.test(b.area) ? -1 : 0));
    el.innerHTML = `<p class="note">EIA weekly averages, week of ${esc(last)}. Truck stop diesel often runs higher.</p><div class="scroll"><table class="stack"><thead><tr><th>Area</th><th>Diesel</th><th>Regular</th></tr></thead><tbody>` +
      list.map(x => `<tr><td>${esc(x.area)}</td><td class="n">${x.diesel ? '$' + x.diesel.toFixed(2) : ''}</td><td class="n">${x.reg ? '$' + x.reg.toFixed(2) : ''}</td></tr>`).join('') +
      `</tbody></table></div><p class="note">Station prices: ${gb}.</p>`;
  } catch (e) { el.innerHTML = `<p class="note err">Fuel prices: ${esc(e.message)}. Station prices: ${gb}.</p>`; }
}


// ---------- Arrive before dark, drive-in time, recommended stop ----------
// Keyed by everything the answer depends on: this route, where you leave it, the rig, the pace. A new route or rig never reuses an old answer.
const dkey = r => ST.detourKey({ id: r.id, planned: route && route.planned, routeIdx: r.routeIdx, rigKey: rigKey(Object.assign(rig(), { hazmat: !!S.hazmat })), pace: pace() });
const detours = {};   // campground id -> {loading} | {error} | {min, mi, crit, caution, source}
// The one arrival time used everywhere: drive time to the turn-off plus the drive in once it has been checked.
// For a stay on a later date the app does not know when you will leave, so it shows no clock time, sunset or weather.
const stayToday = () => stay.start === today();
const campHours = r => C.arrivalHours(r.hrs, detours[dkey(r)]?.min);
const arriveMs = r => Date.now() + campHours(r) * 3600e3;
const arriveText = r => stayToday()
  ? '~' + clock(arriveMs(r)) + (detours[dkey(r)]?.min == null ? ' at the turn-off' : ' at the campground')
  : 'arrival depends on when you leave';
function sunInfo(r) {
  if (!stayToday()) return null;
  const arrive = arriveMs(r);
  const s = C.sunTimes(r.lat, r.lon, arrive);
  return s ? { set: s.set, min: (s.set - arrive) / 60e3 } : null;
}
const clock = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function sunHtml(r) {
  const s = sunInfo(r); if (!s) return '';
  const want = +S.duskMin || 0;
  return s.min < 0 ? `<span class="sun late">🌙 Arrive ${C.fmtMin(-s.min)} after sunset (${clock(s.set)})</span>`
    : s.min < want ? `<span class="sun close">🌅 Only ${C.fmtMin(s.min)} before sunset (${clock(s.set)})</span>`
    : `<span class="sun">🌅 ${C.fmtMin(s.min)} before sunset (${clock(s.set)})</span>`;
}
function dinHtml(r) {
  const d = detours[dkey(r)], btn = t => `<button type="button" class="chk-din" data-id="${esc(r.id)}">${t}</button>`;
  if (!d) return btn('Check the drive in');
  if (d.loading) return '<span class="note">Routing the drive in for your rig...</span>';
  if (d.error) return `<span class="note err">Drive in: ${esc(d.error)}</span> ${btn('Try again')}`;
  const here = /^HERE/.test(d.source);
  return `<div class="nb ${d.crit ? 'err' : d.caution || !here ? 'warn' : 'ok'}"><b>Drive in: about ${C.fmtMin(d.min)}, ${d.mi.toFixed(1)} mi each way from your route.</b> ` +
    (d.crit ? `${d.crit} restriction${d.crit > 1 ? 's' : ''} on the way in that the router could not avoid: ${esc(d.critText)}. `
      : !here ? 'Clearances on the way in: unknown (backup router). '
      : d.caution ? `${d.caution} caution${d.caution > 1 ? 's' : ''} on the way in: ${esc(d.cauText)}. ` : 'HERE reported no restrictions on the way in. ') +
    (sooner && r.hrs * 60 + d.min > 120 ? `<b>More than 2 hours in total (${C.fmtMin(r.hrs * 60 + d.min)}), so it is not recommended for Stop sooner.</b> ` : '') +
    `<span class="note">Routed to the mapped campground point, which may not be the entrance gate. Not a guarantee: obey posted signs.</span></div>`;
}
async function checkDetour(r) {
  const k = dkey(r);   // fixed now, so an answer that arrives after you re-plan lands under the old key and is ignored
  if (detours[k] && (detours[k].loading || detours[k].min != null)) return;
  detours[k] = { loading: true };
  try {
    const leg = await getRoute(route.coords[r.routeIdx], [r.lon, r.lat]);
    const ns = (leg.notices || []).filter(n => !IGNORE_NOTICE.test(n.code || ''));
    const crit = ns.filter(isCrit), cau = ns.filter(n => !isCrit(n));
    detours[k] = { min: (leg.summary.duration || leg.time[leg.time.length - 1]) * pace() / 60, mi: (leg.summary.distance || leg.dist[leg.dist.length - 1]) / C.MI,
      crit: /^HERE/.test(leg.source || '') ? crit.length : null, critText: crit.map(noticeText).join('; '), caution: cau.length, cauText: cau.map(noticeText).join('; '), source: leg.source || '' };
  } catch (e) { detours[k] = { error: e.message }; }
}
$('resCard').addEventListener('click', async e => {
  const b = e.target.closest('button.chk-din'); if (!b) return;
  const r = results.find(x => x.id === b.dataset.id); if (!r) return;
  const p = checkDetour(r); renderList(); await p; renderList();
});
let autoDin = '';   // one automatic drive-in check per recommended place, so it cannot loop
function alertAt(r) {   // the worst weather alert in effect at this campground when you would arrive
  if (!stayToday()) return null;
  const t = arriveMs(r), hit = alertAreas.filter(a => t >= a.t0 && t <= a.t1 && a.geoms.some(g => C.inGeom([r.lon, r.lat], g)));
  return hit.find(a => a.severity === 'Extreme') || hit[0] || null;
}
const candOf = r => ST.candidate(r, { report: reports[r.id], detour: detours[dkey(r)], wxRows, sun: sunInfo(r), today: stayToday(), alert: alertAt(r) });
let lastShown = [];
function renderBest() {
  const shown = lastShown, el = $('best'); if (!el) return;
  const ranked = C.rankStops(shown.map(candOf), { duskMin: +S.duskMin || 0, maxMin: sooner ? 120 : null });
  bestTop = ranked[0] || (shown.length ? { none: true } : null); renderDrive();
  if (!ranked.length) { el.innerHTML = shown.length ? '<div class="bx"><div class="kick">No recommended stop</div><p class="note" style="margin:4px 0 0">Every place found is known to be too short, confirmed full, has a restriction on the drive in, or sits in stop-and-wait weather. Check the list below, or widen the search in Settings.</p></div>' : ''; return; }
  const top = ranked[0], r = top.r;
  if (autoDin !== dkey(r) && !detours[dkey(r)]) { autoDin = dkey(r); checkDetour(r).then(renderList); }
  const proof = top.live === true && top.fitState !== 'unknown' && top.critOnWayIn === 0;
  const alt = ranked.slice(1, 3).map((x, i) => `<button type="button" class="alt" data-id="${esc(x.r.id)}"><b>${i + 2}. #${x.r.num} ${esc(x.r.name)}</b><small>${C.fmtHrs(x.r.hrs)} ahead · ${x.live === true ? '✓ open site confirmed' : '? availability unknown'} · ${x.fitState === 'unknown' ? '? length not posted' : esc(x.fitNote || '')}${x.sunMin != null && x.sunMin < 0 ? ' · ! after dark' : ''}</small></button>`).join('');
  el.innerHTML = `<div class="bx"><div class="kick">${proof ? 'Best overnight stop' : 'Possible stop (not confirmed)'}</div>
    <h3><span class="num" style="background:${FITCOL[r.fit.state]}">#${r.num}</span> ${esc(r.name)}</h3>
    <div class="meta"><span>${ST.bandLabel(r.band)} tab</span><span>${C.fmtHrs(r.hrs)} ahead, ${arriveText(r)}</span><span>${esc(r.kind)}</span></div>
    <ul class="why">${top.why.map(w => `<li class="${w[0]}">${esc(w[1])}</li>`).join('')}</ul>
    <button type="button" class="alt go" data-id="${esc(r.id)}">Show it in the list</button>
    ${alt ? '<p style="margin:10px 0 4px"><b>Backups, in order</b></p>' + alt : ''}
    <p class="note" style="margin:8px 0 0">Picked from ${ranked.length} place${ranked.length > 1 ? 's' : ''} that passed the checks. Confirmed open sites rank above unknown ones. ✓ confirmed, ! caution, ? unknown.</p></div>`;
}
function soonerUi() {
  const b = $('sooner'); if (!b) return;
  b.setAttribute('aria-pressed', sooner); b.textContent = sooner ? 'Back to ' + userHours().join(', ') + ' hours ahead' : 'Stop sooner';
  $('soonerNote').textContent = sooner ? 'Showing places in the next 2 hours.' : '';
}
$('sooner').addEventListener('click', () => { sooner = !sooner; curBand = null; soonerUi(); if (route) { showView('camps'); searchCamps(); } });
$('best').addEventListener('click', e => {
  const b = e.target.closest('button.alt'); if (!b) return;
  const r = results.find(x => x.id === b.dataset.id); if (!r) return;
  curBand = r.band; renderList();
  const c = document.querySelector(`.camp[data-id="${CSS.escape(r.id)}"]`); c && c.scrollIntoView({ block: 'center', behavior: 'smooth' });
});

// ---------- Driving dashboard ----------
function renderDrive() {
  const el = $('drive'); if (!el || !route) return;
  const si = startIndex(), n = route.coords.length - 1;
  const leftMi = (route.dist[n] - route.dist[si]) / C.MI, leftH = (route.time[n] - route.time[si]) * pace() / 3600;
  let fuel = { setup: false };
  if (+S.tankGal > 0 && +S.mpg > 0) {
    const fn = store.get('fuelNow', null);
    if (!fn || fn.route !== route.planned) fuel = { level: false };
    else {
      const f = C.fuelRange({ tankGal: +S.tankGal, mpg: +S.mpg, pct: fn.pct, reservePct: +S.reservePct || 0, drivenMi: Math.max(0, (route.dist[si] - fn.atDist) / C.MI) });
      const lim = route.dist[si] + f.toReserveMi * C.MI; let k = si; while (k < n && route.dist[k + 1] <= lim) k++;
      fuel = { toReserveMi: f.toReserveMi, reach: f.toReserveMi >= leftMi, byText: etaText((route.time[k] - route.time[si]) * pace() / 3600) };
    }
  }
  let stop = { state: offRoute ? 'off' : ['stale', 'near', 'failed'].includes(searchState) ? searchState : searchState === 'done' ? (results.length ? 'none' : 'empty') : searchState === 'idle' ? 'idle' : 'searching' };
  if (searchState !== 'done' || offRoute) { /* only a finished search, on the route, may show a pick */ }
  else if (bestTop && !bestTop.none) { const r = bestTop.r; stop = { num: r.num, name: r.name, aheadText: C.fmtHrs(r.hrs) + ' ahead', arriveText: arriveText(r), sunMin: bestTop.sunMin, confirmed: bestTop.live === true && bestTop.fitState !== 'unknown' && bestTop.critOnWayIn === 0 }; }
  const rows = ST.dashboard({ leftH, leftMi, arriveText: '~' + etaText(leftH), fuel, concern: nowTop, checks: checksNow(), when: stayToday() ? 'Tonight' : new Date(stay.start + 'T12:00:00').toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }), stop });
  const go = { drive: 'roads', fuel: 'stops', concern: nowTop ? nowTop.v : 'weather', stop: 'camps' };
  el.innerHTML = rows.map(r => `<button type="button" class="dr t-${r.tone}" data-v="${go[r.k]}"><small>${esc(r.label)}</small><b>${esc(r.big)}</b><span>${esc(r.small)}</span></button>`).join('') +
    `<div class="dact"><button type="button" data-v="camps" class="pri">View stop</button><button type="button" data-v="stops">Find fuel</button><button type="button" id="soonerD" aria-pressed="${sooner}">${sooner ? 'Usual hours' : 'Stop sooner'}</button></div>` +
    `<div class="dshare"><button type="button" id="shareHA">Share trip summary</button><span id="shareMsg" role="status"></span></div>`;
}
// Share trip summary: copies a few lines of text (destination, arrival estimate, miles left) for
// pasting into the rig's Home Assistant Plan tab. Only on this tap. Nothing is sent by the app.
async function shareTrip() {
  const msg = t => { const el = $('shareMsg'); if (el) el.textContent = t; };
  if (!route) return msg('Plan a route first.');
  // An old fix is not a position: past a few minutes it is shared as the plan, never as "where we are now".
  const now = Date.now(), fresh = !!here && ST.fixFresh(hereAt, now), old = !!here && !fresh;
  const at = startIndex(), si = fresh && !offRoute ? at : 0, n = route.coords.length - 1;
  const sum = ST.tripSummary({ to: route.to, planned: route.planned, now, live: fresh && !offRoute,
    leftMi: (route.dist[n] - route.dist[si]) / C.MI, leftH: (route.time[n] - route.time[si]) * pace() / 3600 });
  if (!sum) return msg('Nothing to share yet: the route has no destination name or distance.');
  const text = JSON.stringify(sum);
  try { await navigator.clipboard.writeText(text); return msg('Copied. Paste it into "Trip from phone" on the Plan tab.' + (sum.basis !== 'plan' ? '' : old ? ` The last GPS fix is ${Math.round((now - hereAt) / 60e3)} min old, so the miles are the whole plan. Tap Follow me first for live miles.` : ' No GPS fix on the route, so the miles are the whole plan.')); } catch {}
  try { if (navigator.share) { await navigator.share({ text }); return msg('Shared.'); } } catch {}
  msg('Could not copy. Select this text and copy it by hand: ' + text);
}
$('drive').addEventListener('click', e => {
  if (e.target.closest('#shareHA')) { shareTrip(); return; }
  if (e.target.closest('#soonerD')) { $('sooner').click(); return; }
  const b = e.target.closest('button[data-v]'); if (!b) return;
  showView(b.dataset.v); $('secnav').scrollIntoView({ block: 'start', behavior: 'smooth' });
});

// ---------- Fuel plan ----------
let dieselUS = null;   // latest EIA U.S. average, filled by fuelPrices()
function fuelPlan() {
  renderDrive();
  const el = $('fuelPlan'); if (!el || !route) return;
  if (!(+S.tankGal > 0 && +S.mpg > 0)) { el.innerHTML = '<p class="note">Add your <b>fuel tank size</b> and <b>MPG while towing</b> in Settings to get a fill-up point, the last diesel stops before it, and a trip fuel cost.</p>'; return; }
  const si = startIndex(), end = route.coords.length - 1, leftMi = (route.dist[end] - route.dist[si]) / C.MI;
  let fn = store.get('fuelNow', null);
  if (fn && fn.route !== route.planned) fn = null;   // a level entered for another route no longer applies
  const gal = leftMi / +S.mpg;
  const cost = dieselUS ? ` About <b>$${Math.round(gal * dieselUS).toLocaleString()}</b> at the U.S. average of $${dieselUS.toFixed(2)} (truck stops often run higher).` : ' Cost: needs the fuel price feed.';
  let body = '';
  if (!fn) body = '<p class="note">Enter your tank level to see where to fill up.</p>';
  else {
    const f = C.fuelRange({ tankGal: +S.tankGal, mpg: +S.mpg, pct: fn.pct, reservePct: +S.reservePct || 0, drivenMi: Math.max(0, (route.dist[si] - fn.atDist) / C.MI) });
    const lim = route.dist[si] + f.toReserveMi * C.MI;
    let k = si; while (k < end && route.dist[k + 1] <= lim) k++;
    const hrs = (route.time[k] - route.time[si]) * pace() / 3600;
    const fs = ST.fuelStops(pois, { si, limit: lim, dist: route.dist, dieselState: p => NEED.diesel.st(p.t || {}) });
    const sure = fs.sure;
    body = f.toReserveMi >= leftMi
      ? `<b class="big ok">You can reach the destination above your ${+S.reservePct || 0}% reserve.</b><p class="note">Range to reserve about ${Math.round(f.toReserveMi)} mi, ${Math.round(leftMi)} mi to go. Based on the ${fn.pct}% you entered${fn.atDist < route.dist[si] ? ' and the miles driven since' : ''}.</p>`
      : `<b class="big ${f.toReserveMi < 50 ? 'bad' : 'warn'}">Fill up within ${Math.round(f.toReserveMi)} mi, by about ${etaText(hrs)}.</b>
        <p class="note">That is where you reach your ${+S.reservePct || 0}% reserve (empty about ${Math.round(f.toEmptyMi)} mi). Based on the ${fn.pct}% you entered, ${+S.tankGal} gal and ${+S.mpg} mpg. Wind, hills and speed change this.</p>` +
        (sure.length ? `<p><b>Diesel stops before that point.</b> <span class="note">Miles off the route are straight-line, so the real drive is longer. Check access for your rig.</span></p><div class="rows">${sure.map(x => `<div class="r" data-n="${pois.indexOf(x.p)}"><div class="t"><b>${etaText(x.p.hrs)}</b><small>mile ${Math.round(x.p.mi)}</small></div><div class="m"><b>${esc(x.p.name)}</b><small>${x.st === 'yes' ? '🟢 Diesel listed' : '🟡 Diesel likely, not listed'} · ${POI[x.p.kind].label}${x.p.off != null && x.p.off >= 0.3 ? ' · ' + x.p.off.toFixed(1) + ' mi off route' : ' · on route'}</small></div></div>`).join('')}</div>`
          : fs.any ? `<p class="note"><b>No stop with diesel listed or likely before that point.</b> ${fs.unknownCount} fuel stop${fs.unknownCount > 1 ? 's' : ''} there do not list their fuel types (unknown, not "no diesel"). Check the Stops list.</p>`
          : `<p class="note err"><b>No fuel stop found before that point in the stops loaded so far.</b> Set Stops to "Whole route" or fill up now. Missing map data is possible.</p>`);
  }
  const full = Math.round(+S.tankGal * (100 - (+S.reservePct || 0)) / 100 * +S.mpg);
  el.innerHTML = `<div class="fp">${body}
    <p><label>Tank now <input id="fuelPct" type="number" min="0" max="100" step="5" inputmode="numeric" value="${fn ? fn.pct : ''}" placeholder="%"> %</label> <button type="button" id="fuelSet">Set</button> <button type="button" id="fuelFull">I just filled up</button></p>
    <p class="note">Rest of this route: ${Math.round(leftMi)} mi, about ${Math.round(gal)} gal.${cost} A full tank covers about ${full} mi to your reserve.</p></div>`;
}
$('poiCard').addEventListener('click', e => {
  const full = e.target.closest('#fuelFull'), set = e.target.closest('#fuelSet'); if (!(full || set) || !route) return;
  const pct = full ? 100 : Math.max(0, Math.min(100, +$('fuelPct').value));
  if (!full && $('fuelPct').value === '') return;
  store.set('fuelNow', { pct, atDist: route.dist[startIndex()], route: route.planned }); fuelPlan();
});

// ---------- Location ----------
const fixTime = p => Number.isFinite(p.timestamp) && p.timestamp > 0 ? Math.min(p.timestamp, Date.now()) : Date.now();
function locate() {
  return new Promise((res, rej) => {
    if (!navigator.geolocation) return rej(new Error('This browser has no location.'));
    navigator.geolocation.getCurrentPosition(p => { here = [p.coords.longitude, p.coords.latitude]; hereAt = fixTime(p); drawMe(); res(here); },
      e => rej(new Error('Location blocked or unavailable (' + e.message + '). You can type a start instead.')), { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  });
}
$('useHere').addEventListener('click', async () => {
  try { status('Finding you...'); await locate(); fromPt = null; $('from').value = ''; $('from').placeholder = 'My location (found)'; status('Got your location.'); map.setView(ll(here), 9); }
  catch (e) { status(e.message, true); }
});

$('follow').addEventListener('click', () => {
  const b = $('follow');
  if (watchId != null) { navigator.geolocation.clearWatch(watchId); watchId = null; b.setAttribute('aria-pressed', 'false'); b.textContent = 'Follow me'; status('Stopped following.'); return; }
  if (!navigator.geolocation) return status('This browser has no location.', true);
  watchId = navigator.geolocation.watchPosition(p => {
    here = [p.coords.longitude, p.coords.latitude]; hereAt = fixTime(p); drawMe();
    hereHeading = p.coords.speed > 2 && p.coords.heading != null && !isNaN(p.coords.heading) ? p.coords.heading : null;   // heading only means something while moving
    if (!route) return;
    const si = startIndex(); drawBands(si); summary();
    if (document.activeElement !== $('fuelPct')) fuelPlan();   // do not wipe the box while you are typing in it
    if ($('refresh').disabled) return;                          // a search is already running
    // Re-search when you have driven 30+ minutes of route since the last search.
    if (lastSearchT == null || route.time[si] - lastSearchT > 1800) { searchCamps(); routeWeather(); renderRoads(); routeTraffic(); routePois(); }
    else { results = ST.ahead(results, route.time, si, pace(), bandsNow()); renderList(); renderNow(); }   // no network: hours ahead and passed places follow your position
  }, e => status('Location: ' + e.message, true), { enableHighAccuracy: true, maximumAge: 30000 });
  b.setAttribute('aria-pressed', 'true'); b.textContent = 'Following'; status('Following your location. Campgrounds refresh every 30 minutes of driving.');
});

// ---------- Address search ----------
function hitList(ul, hits, pick) {
  ul.innerHTML = hits.map((h, i) => `<li><button type="button" data-i="${i}">${esc(h.label)}</button></li>`).join('');
  ul.onclick = e => { const b = e.target.closest('button[data-i]'); if (b) { pick(hits[+b.dataset.i]); ul.innerHTML = ''; } };
}
async function find(inputId, ulId, pick) {
  const q = $(inputId).value.trim(); if (!q) return;
  try { status('Searching...'); const hits = await geocode(q); hitList($(ulId), hits, pick); status(hits.length ? 'Pick a match.' : 'No match. Try adding the state.'); }
  catch (e) { status(e.message, true); }
}
$('testKey').addEventListener('click', async () => {
  const k = $('sKey').value.trim(); const out = $('keyMsg'); out.textContent = 'Testing...';
  try {
    const r = await fetch(ORS + '/openrouteservice/v2/directions/driving-car/geojson', { method: 'POST', headers: { Authorization: k, 'Content-Type': 'application/json' }, body: JSON.stringify({ coordinates: [[-104.99, 39.74], [-104.80, 39.70]] }) });
    const t = await r.text();
    out.textContent = r.ok ? 'Key works.' : 'Key failed (' + r.status + '): ' + t.slice(0, 160);
  } catch (e) { out.textContent = 'Could not reach OpenRouteService: ' + e.message; }
});
$('findTo').addEventListener('click', () => find('to', 'toHits', h => { toPt = h.pt; $('to').value = h.label; status('Destination set. Tap Plan.'); }));
$('to').addEventListener('input', () => { toPt = null; $('toHits').innerHTML = ''; });      // edited text no longer matches the picked place
$('from').addEventListener('input', () => { fromPt = null; $('fromHits').innerHTML = ''; });
$('to').addEventListener('keydown', e => { if (e.key === 'Enter') $('findTo').click(); });
$('from').addEventListener('keydown', e => { if (e.key === 'Enter') find('from', 'fromHits', h => { fromPt = h.pt; $('from').value = h.label; }); });

$('plan').addEventListener('click', async () => {
  if (!S.key && !(helperOn() && P.helper.caps.ors)) { status('Add your free OpenRouteService key in Settings first.', true); $('openSet').click(); return; }
  try {
    if ($('to').value.trim() && !toPt) { await find('to', 'toHits', h => { toPt = h.pt; $('to').value = h.label; $('plan').click(); }); return; }
    if (!toPt) return status('Pick a destination first.', true);
    let a = fromPt;
    if (!a) { if ($('from').value.trim()) { await find('from', 'fromHits', h => { fromPt = h.pt; $('from').value = h.label; $('plan').click(); }); return; } a = here || await locate(); }
    status('Planning an RV-safe route...'); busy('Planning an RV-safe route for your rig...'); $('plan').disabled = true;
    const requestedRig = { ...rig(), hazmat: !!S.hazmat }, requestedEnd = toPt;
    const toLabel = $('to').value, fromLabel = $('from').value || 'My location';   // read with the points they belong to, before the wait
    const r = await getRoute(a, toPt);
    if (requestedEnd !== toPt || rigKey(requestedRig) !== rigKey({ ...rig(), hazmat: !!S.hazmat })) throw new Error('Destination or rig changed while routing. Tap Plan route again.');
    route = Object.assign(r, { to: toLabel, from: fromLabel, planned: Date.now(), rig: Object.assign(rig(), { hazmat: !!S.hazmat }), ends: [a, toPt] });
    store.set('route', route);
    drawRoute(); lastSearchT = null; curBand = null; tripOpen = false; wxRows = null; trafficOut = null; alertAreas = []; svc = { weather: 'loading', alerts: 'loading', traffic: 'loading' };
    const camps = searchCamps();   // starts its map-server request first so campgrounds are not stuck behind stops
    routeWeather(); renderRoads(); routeTraffic(); routePois(); fuelPrices();
    await camps;
  } catch (e) { status(e.message, true); busy(''); }
  finally { $('plan').disabled = false; }
});

// ---------- Settings ----------
const F = { sKey: 'key', sH: 'heightFt', sW: 'widthFt', sTrl: 'trailerFt', sTot: 'totalFt', sWt: 'weightLb', sPace: 'pacePct', sRad: 'radiusMi', sHrs: 'hours', sDusk: 'duskMin', sTank: 'tankGal', sMpg: 'mpg', sRes: 'reservePct', sHelper: 'helperUrl', sTok: 'appToken' };
$('openSet').addEventListener('click', () => {
  for (const [id, k] of Object.entries(F)) $(id).value = S[k];
  $('sHaz').checked = !!S.hazmat; $('sHide').checked = !!S.hide;
  $('setDlg').showModal();
});
$('setForm').addEventListener('submit', e => {
  if (e.submitter && e.submitter.value !== 'save') return;
  for (const [id, k] of Object.entries(F)) { const v = $(id).value.replace(/\s+/g, k === 'hours' ? ' ' : '').trim(); S[k] = ['key', 'hours', 'helperUrl', 'appToken'].includes(k) ? v : (v === '' ? DEF[k] : +v); }
  if (!userHours().length) S.hours = DEF.hours;
  S.hazmat = $('sHaz').checked; S.hide = $('sHide').checked;
  invalidateStops();
  if (route) renderList();
  store.set('settings', S);
  fuelPlan();
  connectHelper().then(async () => {
    if (!route) return;
    if (routeStale()) {
      // Size, weight or propane setting changed: the old route was checked for a different rig. Plan it again.
      summary();
      if ($('plan').disabled) return status('Rig settings changed while a route was still loading. Tap Plan route again: this route was checked for the old size.', true);
      if (ST.replanMode(route, $('to').value, $('from').value) === 'saved') {
        // The boxes still describe the saved route: reuse its end points, and show the labels that go with them.
        fromPt = route.ends[0]; toPt = route.ends[1]; $('to').value = route.to || ''; $('from').value = route.from && route.from !== 'My location' ? route.from : '';
        status('Rig settings changed. Planning the route again for the new size...'); $('plan').click(); return;
      }
      if (route.ends || $('to').value.trim()) {
        // The trip boxes were edited since this route was planned. Plan what they say now, never the old end points under a new name.
        if (!tripOpen) $('tripEdit').click();
        $('plan').click(); return;
      }
      status('Rig settings changed. Tap Plan route again: this route was checked for the old size.', true);
    }
    curBand = null; searchCamps();
  });
});

// ---------- Start ----------
async function connectHelper() {
  P.helper.url = S.helperUrl || ''; P.helper.token = S.appToken || '';
  if (P.helper.url) { await P.helper.health(); if (P.helper.caps.error) status('Helper not reachable: ' + P.helper.caps.error, true); }
  else P.helper.caps = {};
  rigLine();
  if (route) { renderList(); routeTraffic(); }
}
rigLine();
connectHelper();
if (route && route.coords) { drawRoute(); routeWeather(); renderRoads(); routePois(); setTimeout(fuelPrices, 1500); status('Loaded your last route to ' + (route.to || 'destination') + '. Tap Refresh or Follow me.'); summary(); renderList(); $('resCard').hidden = false; }
else if (!S.key) status('Start in Settings: paste your free OpenRouteService key. Rig size is already filled in.');

// ---------- Multi-stop trip ----------
// Multi-stop trip: drive to A, stay N nights, drive to B, ... Uses app.js globals.
(function () {
  const T = store.get('trip', null) || { start: new Date().toISOString().slice(0, 10), maxHrs: 6, stops: [] };
  const tl = L.layerGroup().addTo(map);
  const LET = 'ABCDEFGHIJ';
  const save = () => store.set('trip', T);
  const fmtD = s => new Date(s + 'T12:00:00').toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  const add = (s, n) => P.addDays(s, n);

  function draw() {
    $('tStart').value = T.start; $('tMax').value = T.maxHrs;
    $('tStops').innerHTML = T.stops.map((s, i) => `<li data-i="${i}">
      <div class="tRow"><b class="tl">${LET[i]}</b>
        <input class="tPlace" value="${esc(s.label || '')}" placeholder="City, park or address" autocomplete="off">
        <input class="tN" type="number" min="0" max="60" value="${s.nights}" aria-label="Nights"><span class="note">nights</span>
        <button type="button" class="tDel" aria-label="Remove stop">✕</button></div>
      <ul class="hits"></ul>${s.pt ? '' : '<p class="note">Type a place and press Enter, then pick a match.</p>'}</li>`).join('');
    $('tAdd').disabled = T.stops.length >= 8;
  }

  $('tStops').addEventListener('keydown', async e => {
    if (e.key !== 'Enter' || !e.target.classList.contains('tPlace')) return;
    const li = e.target.closest('li'), i = +li.dataset.i, ul = li.querySelector('.hits');
    try {
      const hits = await geocode(e.target.value.trim());
      hitList(ul, hits, h => { T.stops[i].label = h.label; T.stops[i].pt = h.pt; save(); draw(); });
    } catch (err) { $('tOut').innerHTML = `<p class="note err">${esc(err.message)}</p>`; }
  });
  $('tStops').addEventListener('change', e => {
    const li = e.target.closest('li'); if (!li) return; const i = +li.dataset.i;
    if (e.target.classList.contains('tN')) { T.stops[i].nights = Math.max(0, +e.target.value || 0); save(); }
    if (e.target.classList.contains('tPlace') && e.target.value.trim() !== T.stops[i].label) { T.stops[i].label = e.target.value.trim(); T.stops[i].pt = null; save(); }
  });
  $('tStops').addEventListener('click', e => {
    if (!e.target.classList.contains('tDel')) return;
    T.stops.splice(+e.target.closest('li').dataset.i, 1); save(); draw();
  });
  $('tAdd').addEventListener('click', () => { T.stops.push({ label: '', pt: null, nights: 7 }); save(); draw(); });
  $('tStart').addEventListener('change', e => { T.start = e.target.value; save(); });
  $('tMax').addEventListener('change', e => { T.maxHrs = Math.max(1, +e.target.value || 6); save(); });

  $('tBuild').addEventListener('click', async () => {
    const bad = T.stops.findIndex(s => !s.pt);
    if (!T.stops.length) return void ($('tOut').innerHTML = '<p class="note">Add at least one stop.</p>');
    if (bad >= 0) return void ($('tOut').innerHTML = `<p class="note err">Stop ${LET[bad]} has no place picked yet. Type it, press Enter, pick a match.</p>`);
    $('tBuild').disabled = true; tl.clearLayers();
    try {
      let from = fromPt || here || await locate(), fromLabel = $('from').value || 'Your location', day = T.start;
      const legs = []; let used = 0;
      for (let i = 0; i < T.stops.length; i++) {
        busy(`Trip plan: routing leg ${i + 1} of ${T.stops.length} to ${T.stops[i].label}`);
        const r = await getRoute(from, T.stops[i].pt);
        const hrs = (r.summary.duration || r.time[r.time.length - 1]) * pace() / 3600, mi = (r.summary.distance || r.dist[r.dist.length - 1]) / C.MI;
        // Hours already driven today carry over a 0-night stop, so two legs cannot stack past the daily limit.
        const tot = used + hrs, days = Math.max(1, Math.ceil(tot / T.maxHrs - 1e-9));
        const arrive = add(day, days - 1), leave = add(arrive, T.stops[i].nights);
        used = T.stops[i].nights > 0 ? 0 : tot - (days - 1) * T.maxHrs;
        legs.push({ i, from, fromLabel, to: T.stops[i], r, hrs, mi, days, depart: day, arrive, leave, nights: T.stops[i].nights });
        L.polyline(r.coords.map(c => [c[1], c[0]]), { color: '#0b5cad', weight: 5, opacity: .9, dashArray: i % 2 ? '14 9' : null }).addTo(tl);
        L.marker([T.stops[i].pt[1], T.stops[i].pt[0]], { icon: L.divIcon({ className: 'pin sq', html: `<span style="background:#263238">${LET[i]}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] }) })
          .bindPopup(`<b>${LET[i]}. ${esc(T.stops[i].label)}</b><br>${fmtD(arrive)} to ${fmtD(leave)}, ${T.stops[i].nights} nights`).addTo(tl);
        from = T.stops[i].pt; fromLabel = T.stops[i].label; day = leave;
      }
      map.fitBounds(L.featureGroup(tl.getLayers()).getBounds(), { padding: [20, 20] });
      render(legs);
      busy('Trip plan: checking campground availability for each stay');
      await stays(legs);
    } catch (e) { $('tOut').innerHTML = `<p class="note err">${esc(e.message)}</p>`; }
    finally { busy(''); $('tBuild').disabled = false; }
  });

  let lastLegs = [];
  function render(legs) {
    lastLegs = legs;
    const totMi = legs.reduce((a, l) => a + l.mi, 0);
    $('tOut').innerHTML = `<p class="big">${legs.length} legs, ${Math.round(totMi)} miles, trip ends ${fmtD(legs[legs.length - 1].leave)}</p>` + legs.map(l => `
      <div class="leg"><h3><span class="tl">${LET[l.i]}</span> ${esc(l.to.label)}</h3>
        <p><b>Drive ${fmtD(l.depart)}${l.days > 1 ? ' to ' + fmtD(l.arrive) : ''}</b>: ${Math.round(l.mi)} mi, about ${C.fmtHrs(l.hrs)} of driving from ${esc(l.fromLabel)}${l.days > 1 ? `, <b>${l.days} driving days</b> at ${T.maxHrs} h a day (${l.days - 1} overnight stop${l.days > 2 ? 's' : ''} on the way)` : ''}.</p>
        ${(() => { const ns = (l.r.notices || []).filter(n => !IGNORE_NOTICE.test(n.code || '')); return !/^HERE/.test(l.r.source || '') ? '<p class="note warn">Clearances unknown on this leg (OpenRouteService).</p>' : ns.length ? `<p class="err">⚠ HERE: ${esc(ns.map(noticeText).join('; '))}</p>` : '<p class="note">HERE reported nothing it could not avoid on this leg (not a guarantee).</p>'; })()}
        <p><b>Stay ${l.nights} night${l.nights === 1 ? '' : 's'}</b>: ${fmtD(l.arrive)} to ${fmtD(l.leave)}.</p>
        <div class="tStay" id="tStay${l.i}"><p class="note">Checking campgrounds...</p></div>
        <button type="button" class="tDrive" data-i="${l.i}">Drive this leg with the lookahead</button></div>`).join('');
  }

  async function stays(legs) {
    for (const l of legs) {
      const box = $('tStay' + l.i), [lon, lat] = l.to.pt, d = 0.4;
      const links = `<a href="https://www.google.com/maps/search/RV+park/@${lat},${lon},11z" target="_blank" rel="noopener">RV parks (Google)</a> · <a href="https://koa.com/search/?txtLocation=${lat},${lon}" target="_blank" rel="noopener">KOA</a> · <a href="https://www.campendium.com/search?lat=${lat}&lng=${lon}" target="_blank" rel="noopener">Campendium</a>`;
      if (!(helperOn() && P.helper.caps.campflare)) { box.innerHTML = `<p class="note">Live availability needs Campflare on your helper. ${links}</p>`; continue; }
      if (!l.nights) { box.innerHTML = '<p class="note">Pass-through stop, no stay to book.</p>'; continue; }
      try {
        const got = await P.cfSearch({ min_latitude: lat - d, max_latitude: lat + d, min_longitude: lon - d * 1.3, max_longitude: lon + d * 1.3 }, { start: l.arrive, nights: Math.min(l.nights, 14) }, rig());
        const near = got.filter(c => c.location).map(c => Object.assign(c, { mi: C.hav([lon, lat], [c.location.longitude, c.location.latitude]) / C.MI })).filter(c => c.mi <= 30).sort((a, b) => a.mi - b.mi).slice(0, 6);
        box.innerHTML = near.length ? `<p class="ok"><b>${near.length} campground${near.length > 1 ? 's' : ''} with an open site that fits</b> ${fmtD(l.arrive)}${l.nights > 14 ? ' (first 14 nights checked)' : ''}, ${l.nights} nights:</p><ul class="tCamps">` +
          near.map(c => `<li><b>${esc(c.name)}</b> · ${c.mi.toFixed(1)} mi away${c.price && c.price.minimum != null ? ' · $' + c.price.minimum + (c.price.maximum > c.price.minimum ? '-' + c.price.maximum : '') : ''}${c.reservation_url ? ` · <a href="${esc(c.reservation_url)}" target="_blank" rel="noopener">Book</a>` : ''}</li>`).join('') + `</ul><p class="note">${links}</p>`
          : `<p class="note warn">No open site that fits found within about 25 mi for these dates. Try other dates or check: ${links}</p>`;
      } catch (e) { box.innerHTML = `<p class="note err">Availability check failed: ${esc(e.message)}. ${links}</p>`; }
    }
  }

  $('tOut').addEventListener('click', e => {
    const b = e.target.closest('.tDrive'); if (!b) return;
    const l = lastLegs.find(x => x.i === +b.dataset.i); if (!l) return;
    fromPt = l.i === 0 && !fromPt ? null : l.from; $('from').value = l.i === 0 && !fromPt ? '' : l.fromLabel;
    toPt = l.to.pt; $('to').value = l.to.label;
    window.scrollTo({ top: 0, behavior: 'smooth' }); $('plan').click();
  });

  draw();
})();
}
