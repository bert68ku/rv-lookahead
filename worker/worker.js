import { decode as flexDecode } from './flexpoly.js';
// RV Lookahead helper: a small Cloudflare Worker that holds API keys and fetches
// data the browser cannot reach directly (CORS). It only talks to the hosts below.
//
// Secrets (Workers > your worker > Settings > Variables and Secrets):
//   ORS_KEY        OpenRouteService key (routing + address search)          optional
//   RIDB_KEY       Recreation.gov RIDB key (campsite lengths, park maps)     optional
//   CAMPFLARE_KEY  Campflare key (availability, site lengths, many agencies)  optional
//   TOMTOM_KEY     TomTom key (traffic flow tiles + incidents)            optional
//   APP_TOKEN      Any long random string. The app must send it.            recommended
// Plain variable:
//   ALLOWED_ORIGIN e.g. https://bert68ku.github.io

const ORS = 'https://api.heigit.org';
const RIDB = 'https://ridb.recreation.gov/api/v1';
const RG = 'https://www.recreation.gov';
const CF = 'https://api.campflare.com/v2';
// Field list per TomTom Orbis Incident Details v2 docs (Attributes header is required).
const TT_ATTR = 'incidents(type,geometry(type,coordinates),properties(id,iconCategory,magnitudeOfDelay,events(description,code,iconCategory),startTime,endTime,from,to,lengthInMeters,delayInSeconds,roadNumbers,timeValidity))';
const TT = 'https://api.tomtom.com/maps/orbis/traffic';
const UA = 'RV-Lookahead/1.0 (personal trip planner)';

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin') || '';
    const allow = env.ALLOWED_ORIGIN || '*';
    const cors = {
      'Access-Control-Allow-Origin': allow === '*' ? '*' : (origin === allow ? origin : allow),
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-App-Token',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const json = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'Content-Type': 'application/json', ...extra } });
    if (allow !== '*' && origin && origin !== allow) return json({ error: 'origin not allowed' }, 403);
    const url = new URL(req.url);
    // Map tiles load as <img>, which cannot send headers, so tiles may pass the token as ?t=.
    const tok = req.headers.get('X-App-Token') || (url.pathname.startsWith('/tt/flow/') ? url.searchParams.get('t') : null);
    if (env.APP_TOKEN && tok !== env.APP_TOKEN) return json({ error: 'bad or missing app token' }, 401);

    const p = url.pathname.replace(/\/+$/, '');
    const q = url.searchParams;
    try {
      if (p === '' || p === '/health') {
        return json({ ok: true, ors: !!env.ORS_KEY, ridb: !!env.RIDB_KEY, campflare: !!env.CAMPFLARE_KEY, tomtom: !!env.TOMTOM_KEY, here: !!env.HERE_KEY, eia: !!env.EIA_KEY, recgov: true });
      }

      // ---- OpenRouteService passthrough (keeps the key off the phone) ----
      if (p === '/ors/route' && req.method === 'POST') {
        need(env.ORS_KEY, 'ORS_KEY');
        const r = await fetch(ORS + '/openrouteservice/v2/directions/driving-hgv/geojson', { method: 'POST', headers: { Authorization: env.ORS_KEY, 'Content-Type': 'application/json' }, body: await req.text() });
        return new Response(r.body, { status: r.status, headers: { ...cors, 'Content-Type': 'application/json' } });
      }
      // HERE Routing v8 truck mode. Takes the same body the app sends to ORS and answers in ORS GeoJSON shape,
      // plus `notices` (restrictions the route could not avoid, e.g. low clearance) with map positions.
      // Docs: docs.here.com/routing/docs/routing-v8-truck-routing, routing-v8-notice, routing-v8-vehicle-properties
      if (p === '/here/route' && req.method === 'POST') {
        need(env.HERE_KEY, 'HERE_KEY');
        return json(await hereRoute(await req.json(), env));
      }
      // EIA weekly retail fuel prices (API v2, route petroleum/pri/gnd). Regular (EPMR) and diesel (EPD2D), all areas, latest weeks.
      if (p === '/eia/fuel') {
        need(env.EIA_KEY, 'EIA_KEY');
        const u = 'https://api.eia.gov/v2/petroleum/pri/gnd/data/?frequency=weekly&data[0]=value&facets[product][]=EPD2D&facets[product][]=EPMR' +
          '&sort[0][column]=period&sort[0][direction]=desc&length=120&api_key=' + encodeURIComponent(env.EIA_KEY);
        const r = await cached(ctx, 'eia:gnd:' + new Date().toISOString().slice(0, 10), 21600, () => fetch(u));
        return pass(r, cors);
      }
      if (p === '/ors/geocode') {
        need(env.ORS_KEY, 'ORS_KEY');
        const u = new URL(ORS + '/pelias/v1/search');
        for (const [k, v] of q) if (k !== 'api_key') u.searchParams.set(k, v);
        const r = await fetch(u, { headers: { Authorization: env.ORS_KEY } });
        return new Response(r.body, { status: r.status, headers: { ...cors, 'Content-Type': 'application/json' } });
      }

      // ---- TomTom traffic (docs.tomtom.com, Orbis Traffic API) ----
      let t = p.match(/^\/tt\/flow\/(\d+)\/(\d+)\/(\d+)\.png$/);
      if (t) {
        need(env.TOMTOM_KEY, 'TOMTOM_KEY');
        const u = `${TT}/tile/flow/${t[1]}/${t[2]}/${t[3]}.png?apiVersion=1&style=light&tileSize=256&key=${encodeURIComponent(env.TOMTOM_KEY)}`;
        const r = await cached(ctx, 'tt:' + t.slice(1).join('/') + ':' + Math.floor(Date.now() / 120000), 120, () => fetch(u));
        return new Response(r.body, { status: r.status, headers: { ...cors, 'Content-Type': 'image/png', 'Cache-Control': 'max-age=120' } });
      }
      if (p === '/tt/incidents') {
        need(env.TOMTOM_KEY, 'TOMTOM_KEY');
        const bbox = q.get('bbox') || '';
        if (!/^-?[\d.]+,-?[\d.]+,-?[\d.]+,-?[\d.]+$/.test(bbox)) return json({ error: 'bbox must be minLon,minLat,maxLon,maxLat' }, 400);
        const u = `${TT}/incidents/details?bbox=${bbox}&apiVersion=2&timeValidity=present`;
        const r = await cached(ctx, 'tt:i2:' + bbox + ':' + Math.floor(Date.now() / 300000), 300, () => fetch(u, { headers: { 'TomTom-Api-Key': env.TOMTOM_KEY, 'Accept-Language': 'en-US', 'Attributes': TT_ATTR } }));
        return pass(r, cors);
      }

      // TomTom Along Route Search: POST {points:[[lon,lat],...], kinds:['fuel',...]}
      // Docs: docs.tomtom.com/search-api/documentation/search-service/along-route-search
      if (p === '/tt/along' && req.method === 'POST') {
        need(env.TOMTOM_KEY, 'TOMTOM_KEY');
        const b = await req.json();
        const pts = (b.points || []).filter(x => Array.isArray(x) && isFinite(x[0]) && isFinite(x[1])).slice(0, 300);
        if (pts.length < 2) return json({ error: 'need at least 2 points' }, 400);
        const ids = await ttCategoryIds(ctx, env);
        const kinds = (b.kinds || Object.keys(TT_KINDS)).filter(k => TT_KINDS[k] && ids[k]);
        const detour = Math.min(3600, Math.max(60, +b.maxDetour || 900));
        const body = JSON.stringify({ route: { points: pts.map(([lon, lat]) => ({ lat: +lat.toFixed(5), lon: +lon.toFixed(5) })) } });
        const h = await sha(body);
        const out = await Promise.all(kinds.map(async k => {
          const u = `https://api.tomtom.com/search/2/searchAlongRoute/${encodeURIComponent(TT_KINDS[k].q)}.json?key=${encodeURIComponent(env.TOMTOM_KEY)}` +
            `&categorySet=${ids[k]}&maxDetourTime=${detour}&limit=20&spreadingMode=auto&detourOffset=true&sortBy=detourOffset&openingHours=nextSevenDays&language=en-US`;
          const r = await cached(ctx, 'tt:a:' + k + ':' + detour + ':' + h, 86400, () => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }));
          if (!r.ok) return { kind: k, error: r.status };
          const d = await r.json();
          return { kind: k, results: d.results || [] };
        }));
        return json({ kinds: out });
      }

      // ---- Campflare (availability + site lengths across many agencies) ----
      if (p === '/cf/search' && req.method === 'POST') {
        need(env.CAMPFLARE_KEY, 'CAMPFLARE_KEY');
        const body = await req.text();
        const r = await cached(ctx, 'cf:s:' + await sha(body), 600, () => fetch(CF + '/campgrounds/search', { method: 'POST', headers: { Authorization: env.CAMPFLARE_KEY, 'Content-Type': 'application/json' }, body }));
        return pass(r, cors);
      }
      let m = p.match(/^\/cf\/campground\/([\w-]+)\/(campsites|availability|notices)$/);
      if (m) {
        need(env.CAMPFLARE_KEY, 'CAMPFLARE_KEY');
        const u = new URL(`${CF}/campground/${m[1]}/${m[2]}`);
        if (m[2] === 'availability') { u.searchParams.set('start_date', ymd(q.get('start_date'))); u.searchParams.set('end_date', ymd(q.get('end_date'))); }
        const r = await cached(ctx, 'cf:' + u, m[2] === 'campsites' ? 86400 : 600, () => fetch(u, { headers: { Authorization: env.CAMPFLARE_KEY } }));
        return pass(r, cors);
      }

      // ---- Recreation.gov: match a campground near a point ----
      if (p === '/rg/match') {
        need(env.RIDB_KEY, 'RIDB_KEY');
        const lat = +q.get('lat'), lon = +q.get('lon'), name = (q.get('name') || '').toLowerCase();
        const u = `${RIDB}/facilities?latitude=${lat}&longitude=${lon}&radius=3&limit=20&full=false`;
        const d = await (await cached(ctx, 'ridb:' + u, 604800, () => fetch(u, { headers: { apikey: env.RIDB_KEY, 'User-Agent': UA } }))).json();
        const list = (d.RECDATA || []).filter(f => /campground/i.test(f.FacilityTypeDescription || ''));
        // Prefer a missed match over showing another park's sites: same distinctive name, within 600 m, and only one such park.
        const key = v => String(v || '').toLowerCase().split(/[^a-z0-9]+/)
          .filter(x => x && !/^(the|cg|campground|campgrounds|camping|rv|park|resort|recreation|area|state|national|lake)$/.test(x)).join(' ');
        const wanted = key(name);
        const matches = list.filter(f => wanted && key(f.FacilityName) === wanted &&
          Math.hypot(f.FacilityLatitude - lat, (f.FacilityLongitude - lon) * Math.cos(lat * Math.PI / 180)) * 111320 <= 600);
        const f = matches.length === 1 ? matches[0] : null;
        return json(f ? { id: String(f.FacilityID), name: f.FacilityName, reservable: !!f.Reservable, url: `${RG}/camping/campgrounds/${f.FacilityID}` } : { id: null });
      }

      // ---- Recreation.gov: sites that fit and are open for the stay ----
      m = p.match(/^\/rg\/campground\/(\d+)$/);
      if (m) {
        need(env.RIDB_KEY, 'RIDB_KEY');
        const id = m[1];
        const start = ymd(q.get('start')), nights = Math.min(14, Math.max(1, +q.get('nights') || 1)), len = +q.get('len') || 0;
        const [sites, media, avail] = await Promise.all([ridbSites(ctx, env, id), ridbMedia(ctx, env, id), rgAvailability(ctx, id, start, nights)]);
        const dates = []; for (let i = 0; i < nights; i++) dates.push(addDays(start, i));
        const out = sites.map(s => {
          const a = avail.sites[s.id];
          const st = a ? dates.map(d => a[d + 'T00:00:00Z'] || 'Unknown') : null;
          // Full only when a night is reserved or closed. Missing nights, walk-up and unrecognised words stay unknown.
          const open = !st || !avail.ok ? null
            : st.some(x => /^(reserved|closed|not available|unavailable)$/i.test(x)) ? false
            : st.every(x => /^(available|open)$/i.test(x)) ? true : null;
          const fcfs = st ? st.some(x => /walk|first/i.test(x)) : false;
          return { ...s, open, fcfs, status: st ? st[0] : 'Unknown', fits: s.towable === false ? false : s.maxFt == null ? null : s.maxFt >= len };
        });
        const maps = media.filter(x => /map/i.test((x.Title || '') + ' ' + (x.Description || ''))).map(x => ({ title: x.Title, url: x.URL }));
        return json({
          id, source: 'recreation.gov', start, nights, len,
          url: `${RG}/camping/campgrounds/${id}`,
          availabilityOk: avail.ok, availabilityNote: avail.note,
          counts: {
            sites: out.length,
            open: out.filter(s => s.open).length,
            openFit: out.filter(s => s.open && s.fits).length,
            openUnknownFit: out.filter(s => s.open && s.fits == null).length,
          },
          maps, sites: out.sort((a, b) => (b.open === true) - (a.open === true) || (b.fits === true) - (a.fits === true) || (b.maxFt || 0) - (a.maxFt || 0)).slice(0, 80),
        }, 200, { 'Cache-Control': 'max-age=300' });
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, e.status || 502);
    }
  },
};

// Category names as TomTom lists them (Supported Category Codes page). IDs are looked up live.
const TT_KINDS = {
  fuel: { q: 'petrol station', names: ['petrol station'] },
  truck: { q: 'truck stop', names: ['truck stop'] },
  rest: { q: 'rest area', names: ['rest area'] },
  food: { q: 'fast food', names: ['fast food', 'restaurant'] },
  repair: { q: 'repair', names: ['tyre services', 'repair facility', 'repair shops'] },
  weigh: { q: 'weigh station', names: ['weigh station', 'weigh scales'] },
};
async function ttCategoryIds(ctx, env) {
  const r = await cached(ctx, 'tt:cats:v1', 7 * 86400, () => fetch(`https://api.tomtom.com/search/2/poiCategories.json?key=${encodeURIComponent(env.TOMTOM_KEY)}&language=en-US`));
  if (!r.ok) { const e = new Error('TomTom categories failed (' + r.status + ')'); e.status = 502; throw e; }
  const cats = (await r.json()).poiCategories || [];
  const by = {}; for (const c of cats) { const n = (c.name || '').toLowerCase(); if (!(n in by)) by[n] = c.id; for (const s of c.synonyms || []) { const m = s.toLowerCase(); if (!(m in by)) by[m] = c.id; } }
  const ids = {};
  for (const [k, v] of Object.entries(TT_KINDS)) { const n = v.names.find(x => x in by); if (n) ids[k] = by[n]; }
  return ids;
}

async function hereRoute(b, env) {
  const c = b.coordinates || [], R = b.options?.profile_params?.restrictions || {};
  if (c.length < 2) { const e = new Error('need 2 coordinates'); e.status = 400; throw e; }
  const u = new URL('https://router.hereapi.com/v8/routes');
  const sp = u.searchParams;
  sp.set('transportMode', 'truck');
  sp.set('origin', c[0][1] + ',' + c[0][0]);
  sp.set('destination', c[c.length - 1][1] + ',' + c[c.length - 1][0]);
  for (const v of c.slice(1, -1)) sp.append('via', v[1] + ',' + v[0]);
  sp.set('return', 'polyline,summary,actions,instructions');
  // Units: height/width/length in centimeters, weights in kilograms (HERE examples: height=270 is 2.7 m; weights in kg).
  // Rounded UP to HERE's whole cm / kg: never tell the router the rig is smaller than it is.
  const up = x => Math.ceil(x - 1e-6);
  if (R.height) sp.set('vehicle[height]', up(R.height * 100));
  if (R.width) sp.set('vehicle[width]', up(R.width * 100));
  if (R.length) sp.set('vehicle[length]', up(R.length * 100));
  if (R.weight) { sp.set('vehicle[grossWeight]', up(R.weight * 1000)); sp.set('vehicle[currentWeight]', up(R.weight * 1000)); }
  sp.set('vehicle[trailerCount]', '1');
  sp.set('apiKey', env.HERE_KEY);
  // Avoid dirt roads (avoid[features]=dirtRoad, HERE truck routing docs). If HERE still uses one it sends violatedAvoidDirtRoad.
  // Fall back step by step if HERE rejects an option (400), simplest last.
  const hz = R.hazmat ? ['flammable,gas', 'flammable'] : [null];
  const tries = [];
  for (const dirt of [true, false]) for (const h of hz) for (const s of ['notices,names,routeNumbers,duration', 'notices,names,routeNumbers', 'notices']) tries.push([dirt, h, s]);
  let r, j, used = {};
  for (const [dirt, h, sv] of tries) {
    sp.set('spans', sv);
    if (h) sp.set('vehicle[shippedHazardousGoods]', h); else sp.delete('vehicle[shippedHazardousGoods]');
    if (dirt) sp.set('avoid[features]', 'dirtRoad'); else sp.delete('avoid[features]');
    used = { avoidDirt: dirt, hazmat: h, hazmatAsked: hz[0], spans: sv };   // the app warns when hazmat is weaker than asked
    r = await fetch(u);
    j = await r.json().catch(() => ({}));
    if (r.ok) break;
    if (r.status !== 400) break;
  }
  if (!r.ok) { const e = new Error('HERE routing failed (' + r.status + '): ' + (j.title || j.cause || j.error_description || JSON.stringify(j).slice(0, 200))); e.status = 502; throw e; }
  const route = j.routes?.[0];
  if (!route) { const e = new Error('HERE found no truck-legal route' + (j.notices?.length ? ': ' + j.notices.map(n => n.title).join('; ') : '')); e.status = 422; throw e; }
  const coords = [], steps = [], notices = [];
  let dist = 0, dur = 0;
  for (const s of route.sections || []) {
    const base = coords.length ? coords.length - 1 : 0;
    const pts = flexDecode(s.polyline).polyline.map(p => [p[1], p[0]]);
    coords.push(...(coords.length ? pts.slice(1) : pts));
    dist += s.summary?.length || 0; dur += s.summary?.duration || 0;
    const spans = s.spans || [];
    for (let i = 0; i < spans.length; i++) {
      const a = spans[i].offset, z = i + 1 < spans.length ? spans[i + 1].offset : pts.length - 1;
      const name = spans[i].routeNumbers?.[0]?.value || spans[i].names?.[0]?.value || '';
      if (z > a) steps.push({ name, instruction: '', type: 6, duration: spans[i].duration, way_points: [base + a, base + z] });   // span duration in seconds; the app spreads the total by distance if it is missing
      for (const ni of spans[i].notices || []) {
        const n = (s.notices || [])[ni]; if (!n) continue;
        const prev = notices.find(x => x.code === n.code && x.title === n.title && x.endIdx === base + a - 0 && x.path);
        const path = pts.slice(a, Math.min(z + 1, a + 400));
        if (prev) { prev.path.push(...path.slice(1)); prev.endIdx = base + z; continue; }
        notices.push({ code: n.code, severity: n.severity, title: n.title, details: n.details, at: pts[a], path, endIdx: base + z });
      }
    }
    // Same code and title with different details (two bridges, two limits) are different notices.
    for (const n of s.notices || []) if (!notices.some(x => x.title === n.title && x.code === n.code && JSON.stringify(x.details || null) === JSON.stringify(n.details || null))) notices.push({ code: n.code, severity: n.severity, title: n.title, details: n.details, at: null, located: false });
    if (!spans.length) for (const ac of s.actions || []) steps.push({ name: '', instruction: ac.instruction || '', type: 6, way_points: [base + (ac.offset || 0), base + (ac.offset || 0)] });
  }
  for (const n of notices) { if (n.located === undefined) n.located = true; delete n.endIdx; }
  // Notices HERE attaches to the whole response rather than to a section.
  for (const n of j.notices || []) notices.push({ code: n.code, severity: n.severity, title: n.title, details: n.details, at: null, located: false, scope: 'route' });
  return { type: 'FeatureCollection', source: 'here', notices, request: used,
    features: [{ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { summary: { distance: dist, duration: dur }, segments: [{ steps }] } }] };
}

function need(v, name) { if (!v) { const e = new Error(name + ' is not set on the helper'); e.status = 501; throw e; } }
function ymd(s) { if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) { const e = new Error('date must be YYYY-MM-DD'); e.status = 400; throw e; } return s; }
function addDays(s, n) { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function pass(r, cors) { return new Response(r.body, { status: r.status, headers: { ...cors, 'Content-Type': 'application/json' } }); }
async function sha(s) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''); }

// Edge cache so repeated lookups do not hammer the sources.
async function cached(ctx, key, ttl, make) {
  const cache = caches.default;
  const k = new Request('https://cache.rv-lookahead/' + encodeURIComponent(key));
  const hit = await cache.match(k);
  if (hit) return hit;
  const r = await make();
  if (r.ok) {
    const body = await r.arrayBuffer();
    const keep = new Response(body, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + ttl } });
    ctx.waitUntil(cache.put(k, keep.clone()));
    return keep;
  }
  return r;
}

async function ridbSites(ctx, env, id) {
  const out = [];
  for (let off = 0; off < 1000; off += 50) {
    const u = `${RIDB}/facilities/${id}/campsites?limit=50&offset=${off}`;
    const d = await (await cached(ctx, 'ridb:' + u, 604800, () => fetch(u, { headers: { apikey: env.RIDB_KEY, 'User-Agent': UA } }))).json();
    const rows = d.RECDATA || [];
    for (const s of rows) {
      const eq = (s.PERMITTEDEQUIPMENT || []).map(e => ({ name: e.EquipmentName, ft: +e.MaxLength || 0 }));
      const attr = Object.fromEntries((s.ATTRIBUTES || []).map(a => [a.AttributeName, a.AttributeValue]));
      const vl = parseFloat(attr['Max Vehicle Length']);
      // Use the limit for a fifth wheel; if the site does not list one, the trailer limit. Never a motorhome's longer limit.
      const fw = eq.filter(e => /fifth/i.test(e.name)), tr = eq.filter(e => /trailer/i.test(e.name));
      const mine = fw.length ? fw : tr;
      const top = l => { const f = l.filter(e => e.ft > 0).map(e => e.ft); return f.length ? Math.max(...f) : null; };
      let maxFt, towable;
      if (mine.length) { towable = true; maxFt = top(mine) ?? (vl > 0 ? vl : null); }
      else if (eq.length) { towable = false; maxFt = top(eq.filter(e => /rv|motorhome/i.test(e.name))) ?? (vl > 0 ? vl : null); }   // equipment listed, no trailer or fifth wheel among it
      else { towable = null; maxFt = vl > 0 ? vl : null; }
      out.push({
        id: String(s.CampsiteID), name: s.CampsiteName, loop: s.Loop, type: s.CampsiteType, maxFt, towable,
        fifthWheel: fw.length > 0,
        pullThrough: /pull/i.test(attr['Driveway Entry'] || ''), hookups: [attr['Electricity Hookup'] && 'Power ' + attr['Electricity Hookup'], /yes/i.test(attr['Water Hookup'] || '') && 'Water', /yes/i.test(attr['Sewer Hookup'] || '') && 'Sewer'].filter(Boolean),
        url: `${RG}/camping/campsites/${s.CampsiteID}`,
      });
    }
    const total = d.METADATA?.RESULTS?.TOTAL_COUNT ?? rows.length;
    if (off + 50 >= total || !rows.length) break;
  }
  return out;
}

async function ridbMedia(ctx, env, id) {
  const u = `${RIDB}/facilities/${id}/media?limit=50`;
  try { const d = await (await cached(ctx, 'ridb:' + u, 604800, () => fetch(u, { headers: { apikey: env.RIDB_KEY, 'User-Agent': UA } }))).json(); return d.RECDATA || []; }
  catch { return []; }
}

// Recreation.gov's own availability feed (what its website uses). Not an official API:
// if it refuses us, the app falls back to a link.
async function rgAvailability(ctx, id, start, nights) {
  const months = new Set();
  for (let i = 0; i < nights; i++) months.add(addDays(start, i).slice(0, 7));
  const sites = {};
  try {
    for (const mo of months) {
      const u = `${RG}/api/camps/availability/campground/${id}/month?start_date=${mo}-01T00%3A00%3A00.000Z`;
      const r = await cached(ctx, 'rg:' + u, 600, () => fetch(u, { headers: { 'User-Agent': UA, Accept: 'application/json' } }));
      if (!r.ok) return { ok: false, note: 'Recreation.gov did not answer (' + r.status + ')', sites };
      const d = await r.json();
      for (const [sid, s] of Object.entries(d.campsites || {})) sites[sid] = Object.assign(sites[sid] || {}, s.availabilities || {});
    }
    return { ok: true, sites };
  } catch (e) { return { ok: false, note: String(e.message || e), sites }; }
}
