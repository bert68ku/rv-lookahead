// Pure logic for the RV lookahead planner. No DOM, no network: testable in Node.
(function (root) {
  'use strict';
  const R = 6371008.8;
  const toRad = d => d * Math.PI / 180;
  const FT = 0.3048, LB_PER_T = 2204.62, MI = 1609.344;

  // a, b are [lon, lat]
  function hav(a, b) {
    const dLat = toRad(b[1] - a[1]), dLon = toRad(b[0] - a[0]);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  // Cumulative seconds and meters at every route coordinate.
  // steps: [{duration, distance, way_points:[i0,i1]}] from ORS segments.
  // total: whole-route seconds, used when the steps carry no usable durations (then time is spread by distance).
  function buildTimeline(coords, steps, total) {
    const n = coords.length;
    const dist = new Array(n).fill(0);
    for (let i = 1; i < n; i++) dist[i] = dist[i - 1] + hav(coords[i - 1], coords[i]);
    const time = new Array(n).fill(0);
    let tBase = 0;
    const usable = steps.length > 0 && steps.every(st => Number.isFinite(st.duration) && st.duration >= 0 && Array.isArray(st.way_points));
    for (const st of usable ? steps : []) {
      const [i0, i1] = st.way_points;
      const span = dist[i1] - dist[i0];
      for (let i = i0 + 1; i <= i1; i++) {
        const f = span > 0 ? (dist[i] - dist[i0]) / span : (i - i0) / Math.max(1, i1 - i0);
        time[i] = tBase + f * st.duration;
      }
      tBase += st.duration;
    }
    // Guard against gaps between steps: keep time non-decreasing.
    for (let i = 1; i < n; i++) if (time[i] < time[i - 1]) time[i] = time[i - 1];
    let approx = false;
    if (n > 1 && !(time[n - 1] > 0 && time.every(Number.isFinite))) {
      // No per-step times: spread the total drive time evenly by distance. Less exact, never NaN.
      if (!(Number.isFinite(total) && total > 0 && dist[n - 1] > 0)) throw new Error('The route came back without usable drive times. Tap Plan route again.');
      for (let i = 0; i < n; i++) time[i] = total * dist[i] / dist[n - 1];
      approx = true;
    }
    return { time, dist, approx };
  }

  function nearestIndex(coords, pt, from = 0, to = coords.length - 1) {
    let best = -1, bd = Infinity;
    for (let i = from; i <= to; i++) {
      const d = hav(coords[i], pt);
      if (d < bd) { bd = d; best = i; }
    }
    return { index: best, meters: bd };
  }

  function indexAtTime(time, t) {
    let lo = 0, hi = time.length - 1;
    if (t <= time[0]) return 0;
    if (t >= time[hi]) return hi;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (time[m] < t) lo = m; else hi = m; }
    return hi;
  }

  // Thin a slice of the route to points spaced at least `step` meters apart.
  function sample(coords, i0, i1, step) {
    const out = [coords[i0]];
    let last = coords[i0];
    for (let i = i0 + 1; i <= i1; i++) {
      if (hav(last, coords[i]) >= step || i === i1) { out.push(coords[i]); last = coords[i]; }
    }
    return out;
  }

  // Bands of drive time ahead of the current position, in hours.
  // pace > 1 means you drive slower than the router assumes.
  function makeBands(hours, half = 0.5) {
    return hours.map(h => ({ h, lo: h - half, hi: h + half }));
  }

  function windowIndices(time, startIdx, bands, pace) {
    const t0 = time[startIdx];
    const lo = Math.min(...bands.map(b => b.lo)), hi = Math.max(...bands.map(b => b.hi));
    const a = indexAtTime(time, t0 + lo * 3600 / pace);
    const b = indexAtTime(time, t0 + hi * 3600 / pace);
    return { a: Math.max(a, startIdx), b };
  }

  // Bounding boxes are far cheaper for Overpass than an `around` polyline, which timed out
  // (502) on long routes. Cover the route in short chunks, then filter by real distance later.
  function overpassQuery(points, radiusM) {
    const parts = [];
    for (let i = 0; i < points.length; i += 8) {
      const b = bboxOf(points.slice(i, i + 9), radiusM);
      const bb = `(${b.min_latitude.toFixed(4)},${b.min_longitude.toFixed(4)},${b.max_latitude.toFixed(4)},${b.max_longitude.toFixed(4)})`;
      parts.push(`nwr["tourism"~"^(camp_site|caravan_site)$"]${bb};`);
    }
    return `[out:json][timeout:90];(${parts.join('')});out center tags;`;
  }

  const FED = /(forest service|usfs|national park service|\bnps\b|bureau of land management|\bblm\b|corps of engineers|usace|fish and wildlife|bureau of reclamation|tennessee valley)/i;

  function classify(tags) {
    const name = tags.name || '';
    const op = [tags.operator, tags['operator:type'], tags.ownership, tags.brand, tags.network].filter(Boolean).join(' ');
    const all = name + ' ' + op;
    if (/\bKOA\b|kampgrounds of america/i.test(all)) return 'KOA';
    if (/state park|state recreation|state forest|state beach|department of (natural resources|conservation|parks)|\bdnr\b|state of /i.test(all) || /\bstate\b/i.test(tags['operator:type'] || '')) return 'State park';
    if (FED.test(all) || /national (forest|park|recreation|grassland|wildlife)/i.test(name) || tags.ownership === 'national') return 'Federal';
    if (/county|city of|municipal|regional park|parks and rec/i.test(all) || tags.ownership === 'municipal' || tags.ownership === 'county') return 'County / city';
    if (/harvest host/i.test(all)) return 'Harvest Host';
    if (tags.tourism === 'caravan_site') return 'RV park';
    return 'Campground';
  }

  // Parse OSM length values like "40", "40 ft", "12.2", "40'" into feet.
  function lenFt(v) {
    if (!v) return null;
    const s = String(v).trim().toLowerCase();
    let m = s.match(/^(\d+)\s*(?:'|ft|feet)\s*(\d+(?:\.\d+)?)\s*(?:"|in|inches)?$/);
    if (m) return +m[1] + m[2] / 12;
    m = s.match(/^(\d+(?:\.\d+)?)\s*(?:'|ft|feet)/);
    if (m) return +m[1];
    m = s.match(/^(\d+(?:\.\d+)?)\s*m$/);
    if (m) return +m[1] / FT;
    // Bare number: OSM says meters, but US mappers often type feet.
    // No campsite is over 20 m long in practice, so treat > 20 as feet.
    m = s.match(/^(\d+(?:\.\d+)?)$/);
    if (m) return +m[1] > 20 ? +m[1] : +m[1] / FT;
    return null;
  }

  // Returns {state: 'no'|'fits'|'tight'|'short'|'unknown', note}
  function fit(tags, rig) {
    if (tags.caravans === 'no') return { state: 'no', note: 'No RVs or trailers' };
    if (tags.backcountry === 'yes' || tags.camp_site === 'backcountry' || tags.camp_site === 'tent') return { state: 'no', note: 'Tent or backcountry only' };
    if (tags.group_only === 'yes') return { state: 'no', note: 'Group sites only' };
    const keys = ['maxlength:caravan', 'maxlength:trailer', 'maxlength'];
    for (const k of keys) {
      const f = lenFt(tags[k]);
      if (f) {
        if (f >= rig.trailerFt + 2) return { state: 'fits', note: `Posted max ${Math.round(f)} ft` };
        // A posted maximum is a limit: anything under your trailer length is too short, never "tight".
        const show = Math.round(f * 10) / 10;
        if (f >= rig.trailerFt) return { state: 'tight', note: `Posted max ${show} ft, tight` };
        return { state: 'short', note: `Posted max ${show} ft, under your ${rig.trailerFt} ft` };
      }
    }
    const mh = lenFt(tags['maxlength:motorhome']);
    if (mh) return { state: 'unknown', note: `Posted ${Math.round(mh * 10) / 10} ft is for motorhomes. Trailer length unknown: confirm` };
    const hint = tags.tourism === 'caravan_site' ? 'RV park, length not posted' : 'Length not posted';
    return { state: 'unknown', note: hint };
  }

  function amenities(tags) {
    const out = [];
    if (/yes|50|30/.test(tags.power_supply || '') || tags['power_supply'] === 'yes') out.push('Power');
    if (tags.drinking_water === 'yes' || tags.water_point === 'yes') out.push('Water');
    if (tags.sanitary_dump_station === 'yes' || tags.sanitary_dump_station === 'customers') out.push('Dump');
    if (tags.sewer === 'yes' || tags.waste_disposal === 'yes') out.push('Sewer');
    if (tags.fee === 'no') out.push('Free');
    if (tags.reservation === 'required') out.push('Reservation required');
    if (tags.reservation === 'no') out.push('First come');
    if (tags.seasonal && tags.seasonal !== 'no') out.push('Seasonal');
    return out;
  }

  // Attach route position, drive time and band to each Overpass element.
  function placeResults(elements, coords, time, win, startIdx, bands, pace, rig) {
    const t0 = time[startIdx];
    const seen = new Set();
    const out = [];
    for (const el of elements) {
      const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
      if (lat == null || lon == null) continue;
      const tags = el.tags || {};
      const key = (tags.name || '') + '|' + lat.toFixed(3) + '|' + lon.toFixed(3);
      if (seen.has(key)) continue;
      seen.add(key);
      const near = nearestIndex(coords, [lon, lat], win.a, win.b);
      const hrs = (time[near.index] - t0) * pace / 3600;
      const band = bands.find(b => hrs >= b.lo && hrs < b.hi);
      if (!band) continue;
      out.push({
        id: el.type + '/' + el.id, lat, lon, tags,
        name: tags.name || (tags.tourism === 'caravan_site' ? 'Unnamed RV park' : 'Unnamed campground'),
        kind: classify(tags), fit: fit(tags, rig), amen: amenities(tags),
        routeIdx: near.index, offMi: near.meters / MI, hrs, band: band.h,
      });
    }
    const rank = { fits: 0, tight: 1, unknown: 2, short: 3, no: 4 };
    out.sort((x, y) => x.band - y.band || rank[x.fit.state] - rank[y.fit.state] || x.offMi - y.offMi);
    return out;
  }

  function placePoint(coords, time, win, startIdx, bands, pace, lat, lon) {
    const near = nearestIndex(coords, [lon, lat], win.a, win.b);
    const hrs = (time[near.index] - time[startIdx]) * pace / 3600;
    const band = bands.find(b => hrs >= b.lo && hrs < b.hi);
    return band ? { routeIdx: near.index, offMi: near.meters / MI, hrs, band: band.h } : null;
  }

  function bboxOf(points, padM) {
    let a = 90, b = -90, c = 180, d = -180;
    for (const p of points) { a = Math.min(a, p[1]); b = Math.max(b, p[1]); c = Math.min(c, p[0]); d = Math.max(d, p[0]); }
    const dLat = padM / 111320, dLon = padM / (111320 * Math.cos(toRad((a + b) / 2)));
    return { min_latitude: a - dLat, max_latitude: b + dLat, min_longitude: c - dLon, max_longitude: d + dLon };
  }

  // Compass bearing in degrees from a to b ([lon,lat]).
  function bearing(a, b) {
    const y = Math.sin(toRad(b[0] - a[0])) * Math.cos(toRad(b[1]));
    const x = Math.cos(toRad(a[1])) * Math.sin(toRad(b[1])) - Math.sin(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.cos(toRad(b[0] - a[0]));
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }

  // Part of a wind blowing across the road. windFrom is the direction the wind comes FROM.
  function crosswind(speed, windFrom, heading) {
    return Math.abs(speed * Math.sin(toRad(windFrom - heading)));
  }

  // Points every stepH hours of (paced) driving from startIdx to the end of the route.
  function weatherPoints(coords, time, startIdx, pace, stepH, maxN) {
    const t0 = time[startIdx], end = time[time.length - 1];
    const out = [];
    for (let h = 0; out.length < maxN; h += stepH) {
      const t = t0 + h * 3600 / pace;
      const last = t >= end;
      const i = indexAtTime(time, Math.min(t, end));
      const j = Math.min(coords.length - 1, i + 5), k = Math.max(0, i - 5);
      out.push({ idx: i, hrs: (time[i] - t0) * pace / 3600, heading: bearing(coords[k], coords[j]) });
      if (last) break;
    }
    return out;
  }

  // Rate one hour of weather for a high-profile rig. Thresholds are common towing guidance, not an official standard.
  function rateWeather(w) {
    const notes = [];
    let level = 0;
    if (w.crossGust >= 40 || w.gust >= 50) { level = 2; notes.push('Crosswind gusts ' + Math.round(w.crossGust) + ' mph'); }
    else if (w.crossGust >= 25 || w.gust >= 40) { level = Math.max(level, 1); notes.push('Crosswind gusts ' + Math.round(w.crossGust) + ' mph'); }
    if (w.snow > 0) { level = Math.max(level, w.snow >= 1 ? 2 : 1); notes.push('Snow ' + w.snow.toFixed(1) + ' in/h'); }
    else if (w.precip > 0 && w.temp <= 34) { level = 2; notes.push('Freezing rain or ice risk'); }
    else if (w.precip >= 0.1) { level = Math.max(level, 1); notes.push('Heavy rain'); }
    if (w.vis != null && w.vis < 800) { level = Math.max(level, 1); notes.push('Low visibility'); }
    return { level, notes };
  }

  // Point-in-polygon for GeoJSON Polygon / MultiPolygon. pt is [lon,lat].
  function inRing(pt, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function inGeom(pt, g) {
    if (!g) return false;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : g.type === 'GeometryCollection' ? null : [];
    if (polys === null) return g.geometries.some(x => inGeom(pt, x));
    return polys.some(rings => inRing(pt, rings[0]) && !rings.slice(1).some(h => inRing(pt, h)));
  }

  // Point `m` meters from pt ([lon,lat]) on compass bearing brg.
  function offset(pt, brg, m) {
    const d = m / R, b = toRad(brg), la = toRad(pt[1]), lo = toRad(pt[0]);
    const la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(b));
    const lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
    return [lo2 * 180 / Math.PI, la2 * 180 / Math.PI];
  }

  // Group the route's steps into the roads you drive, from startIdx on.
  function roadSummary(steps, time, dist, startIdx, pace) {
    const out = [];
    const t0 = time[startIdx];
    for (const st of steps || []) {
      const [a, b] = st.wp || [0, 0];
      if (b <= startIdx) continue;
      const name = (st.name && st.name !== '-') ? st.name : '';
      const last = out[out.length - 1];
      if (last && (last.name === name || !name)) { last.b = b; continue; }
      out.push({ name: name || 'Local road', a: Math.max(a, startIdx), b, instruction: st.instruction, exit: st.exit });
    }
    return out.map(r => ({ ...r, miles: (dist[r.b] - dist[r.a]) / MI, hStart: (time[r.a] - t0) * pace / 3600, hEnd: (time[r.b] - t0) * pace / 3600 }))
      .filter(r => r.miles >= 0.3 || r === out[out.length - 1]);
  }

  // Chunks of route, each with a bounding box well under TomTom's 10,000 km2 limit.
  function routeBoxes(coords, i0, i1, chunkM, padM) {
    // Fill in long straight stretches so no box can be bigger than chunkM across
    // (route lines can have vertices 100+ km apart on open interstate).
    const pts = [coords[i0]];
    for (let i = i0 + 1; i <= i1; i++) {
      const a = coords[i - 1], b = coords[i], d = hav(a, b), n = Math.ceil(d / (chunkM / 4));
      for (let k = 1; k < n; k++) pts.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
      pts.push(b);
    }
    const boxes = [];
    let start = 0, acc = 0;
    for (let i = 1; i < pts.length; i++) {
      acc += hav(pts[i - 1], pts[i]);
      if (acc >= chunkM || i === pts.length - 1) { boxes.push(bboxOf(pts.slice(start, i + 1), padM)); start = i; acc = 0; }
    }
    return boxes;
  }

  // Stops along the route from OpenStreetMap. Tags checked on the OSM wiki:
  // highway=rest_area|services, amenity=fuel (+ hgv=yes, fuel:diesel, fuel:lpg),
  // amenity=fast_food, amenity=sanitary_dump_station.
  function poiQuery(boxes) {
    const parts = boxes.map(b => {
      const bb = `(${b.min_latitude.toFixed(4)},${b.min_longitude.toFixed(4)},${b.max_latitude.toFixed(4)},${b.max_longitude.toFixed(4)})`;
      return `nwr["highway"~"^(rest_area|services)$"]${bb};nwr["amenity"~"^(fuel|fast_food|sanitary_dump_station)$"]${bb};nwr["shop"~"^(gas|convenience)$"]${bb};nwr["tourism"~"^(camp_site|caravan_site)$"]${bb};`;
    });
    return `[out:json][timeout:90];(${parts.join('')});out center tags;`;
  }

  const TRUCK_BRANDS = /love'?s|pilot|flying j|travel ?centers of america|\bta\b|petro|buc-?ee|sapp bros|kwik trip|road ranger|bosselman|boss shop/i;
  function classifyPoi(t) {
    if (t.highway === 'rest_area') return 'rest';
    if (t.highway === 'services') return 'services';
    if (t.amenity === 'sanitary_dump_station' || t.sanitary_dump_station === 'yes') return 'dump';
    if (t.amenity === 'fuel') {
      if (t.hgv === 'yes' || t['fuel:HGV_diesel'] === 'yes' || TRUCK_BRANDS.test((t.brand || '') + ' ' + (t.name || ''))) return 'truck';
      return 'fuel';
    }
    if (t.shop === 'gas') return 'propane';
    if (t.shop === 'convenience') return 'store';
    if (t.tourism === 'caravan_site' || (t.tourism === 'camp_site' && t.caravans !== 'no' && t.backcountry !== 'yes')) return 'camp';
    if (t.amenity === 'fast_food') return 'food';
    return null;
  }

  // Vehicle limits go out rounded UP to the router's precision. Rounding to nearest could send a
  // rig 5 mm shorter than it is. The tiny epsilon keeps a value already on the step from bumping.
  function ceilTo(x, decimals) { const k = 10 ** decimals; return Math.ceil(x * k - 1e-6) / k; }

  // What to tell the driver when the router did not apply the propane restrictions that were asked
  // for. asked: propane avoidance was on. req: the helper's `request` ({hazmat, hazmatAsked}).
  function hazmatNote(asked, req) {
    if (!asked) return '';
    if (!req || req.hazmat === undefined) return 'Unknown: the helper did not say which propane restrictions it sent to HERE. Check tunnel rules yourself.';
    const want = req.hazmatAsked || 'flammable,gas';
    if (!req.hazmat) return 'This route was calculated without any propane restrictions, because HERE rejected them. Tunnels that ban propane were NOT avoided.';
    if (req.hazmat !== want) {
      const lost = want.split(',').filter(c => !req.hazmat.split(',').includes(c));
      return 'HERE did not accept the "' + lost.join(', ') + '" category, so only "' + req.hazmat + '" was applied. Roads that ban ' + lost.join(', ') + ' cargo may not have been avoided.';
    }
    return '';
  }

  function orsBody(start, end, rig, avoidHazmat) {
    return {
      coordinates: [start, end],
      instructions: true,
      units: 'm',
      options: {
        vehicle_type: 'hgv',
        profile_params: {
          restrictions: {
            height: ceilTo(rig.heightFt * FT, 2),
            width: ceilTo(rig.widthFt * FT, 2),
            length: ceilTo(rig.totalFt * FT, 2),
            weight: ceilTo(rig.weightLb / LB_PER_T, 1),
            hazmat: !!avoidHazmat,
          },
        },
      },
    };
  }

  function parseOrs(geo) {
    const f = geo.features && geo.features[0];
    if (!f) throw new Error('No route in response');
    const coords = f.geometry.coordinates.map(c => [c[0], c[1]]);
    const steps = [];
    for (const seg of f.properties.segments || []) for (const st of seg.steps || []) steps.push(st);
    const tl = buildTimeline(coords, steps, (f.properties.summary || {}).duration);
    return { coords, time: tl.time, dist: tl.dist, timeApprox: tl.approx, summary: f.properties.summary || {},
      steps: steps.map(st => ({ name: st.name || '', instruction: st.instruction || '', type: st.type, wp: st.way_points, exit: st.exit_number })) };
  }

  // Sunrise and sunset (ms since epoch, UTC) for the solar day nearest `ms` at a place.
  // Standard sunrise equation (NOAA / Meeus low precision), good to a few minutes. null where the sun does not set or rise.
  function sunTimes(lat, lon, ms) {
    const rad = Math.PI / 180, sin = x => Math.sin(x * rad), cos = x => Math.cos(x * rad);
    const n = Math.round(ms / 864e5 + 2440587.5 - 2451545 + lon / 360);
    const js = n - lon / 360;
    const M = ((357.5291 + 0.98560028 * js) % 360 + 360) % 360;
    const Cc = 1.9148 * sin(M) + 0.02 * sin(2 * M) + 0.0003 * sin(3 * M);
    const lam = ((M + Cc + 180 + 102.9372) % 360 + 360) % 360;
    const jt = 2451545 + js + 0.0053 * sin(M) - 0.0069 * sin(2 * lam);
    const sd = sin(lam) * sin(23.4397), cd = Math.sqrt(1 - sd * sd);
    const cw = (sin(-0.833) - sin(lat) * sd) / (cos(lat) * cd);
    if (cw < -1 || cw > 1) return null;
    const w = Math.acos(cw) / rad, toMs = j => (j - 2440587.5) * 864e5;
    return { rise: toMs(jt - w / 360), set: toMs(jt + w / 360), noon: toMs(jt) };
  }

  // Rank overnight candidates. Every reason is tagged ok / warn / unk so unknown never reads as good.
  // c: {fitState, live (true|false|null), offMi, detourMin (one way, or null), wxLevel (0|1|2|null), wxNote, hookups (0..3), pull (bool), sunMin (minutes before sunset, or null), critOnWayIn (n|null)}
  function rankStops(cands, o) {
    const dusk = o && o.duskMin != null ? o.duskMin : 60;
    const out = [];
    for (const c of cands) {
      if (c.fitState === 'no' || c.fitState === 'short') continue;          // known not to fit: never recommended
      if (c.critOnWayIn > 0) continue;                                      // a restriction on the drive in that could not be avoided
      if (c.live === false) continue;                                       // a full site check found nothing open that fits
      if (c.wxLevel === 2) continue;                                        // stop-and-wait weather where you would turn off
      if (o && o.maxMin != null && c.totalMin != null && c.totalMin > o.maxMin) continue;   // Stop sooner: the whole drive counts, the drive in included
      const why = []; let s = 0;
      if (c.fitState === 'fits') { s += 25; why.push(['ok', c.fitNote || 'Posted length fits your trailer']); }
      else if (c.fitState === 'tight') { s += 14; why.push(['warn', c.fitNote || 'Posted length is tight']); }
      else { s += 8; why.push(['unk', 'Site length not posted: call to confirm it fits']); }
      if (c.live === true) { s += 20; why.push(['ok', 'An open site that fits was reported. Recheck before you book']); }
      else if (c.live === false) { why.push(['warn', 'No open site that fits was found']); }
      else { s += 6; why.push(['unk', 'Availability unknown: no live source for this place']); }
      if (c.detourMin != null) { s += 15 * Math.max(0, 1 - c.detourMin / 30); why.push(c.critOnWayIn == null ? ['unk', `About ${Math.round(c.detourMin)} min drive in. Clearances on the way in are unknown (backup router)`] : [c.detourMin <= 15 ? 'ok' : 'warn', `About ${Math.round(c.detourMin)} min drive in from your route (truck-routed)`]); }
      else { s += 12 * Math.max(0, 1 - c.offMi / 15); why.push(['unk', c.offMi < 0.3 ? 'Right by your route (drive-in time not checked)' : `${c.offMi.toFixed(1)} mi from your route in a straight line (drive-in time not checked)`]); }
      if (c.wxLevel === 0) { s += 15; why.push(['ok', 'No weather flag where you turn off']); }
      else if (c.wxLevel === 1) { s += 6; why.push(['warn', 'Weather caution near there: ' + (c.wxNote || '')]); }
      else if (c.wxLevel === 2) { why.push(['warn', 'Stop-and-wait weather near there: ' + (c.wxNote || '')]); }
      else { s += 7; why.push(['unk', c.future ? 'Weather not checked: the stay is on a later date' : 'Weather at arrival not loaded yet']); }
      const am = Math.min(3, c.hookups || 0) / 3 * 7 + (c.pull ? 3 : 0);
      s += am; if (c.hookups || c.pull) why.push(['ok', [c.hookups ? c.hookups + ' hookup type' + (c.hookups > 1 ? 's' : '') + ' listed' : '', c.pull ? 'pull-through listed' : ''].filter(Boolean).join(', ')]);
      if (c.sunMin == null) { s += 4; why.push(['unk', c.future ? 'Sunset not checked: arrival time on that date is not known' : 'Sunset not computed']); }
      else if (c.sunMin >= dusk) { s += 10; why.push(['ok', `Parked ${fmtMin(c.sunMin)} before sunset`]); }
      else if (c.sunMin >= 0) { s += 4; why.push(['warn', `Only ${fmtMin(c.sunMin)} before sunset (you asked for ${dusk} min)`]); }
      else { why.push(['warn', `Arrive ${fmtMin(-c.sunMin)} after sunset`]); }
      out.push(Object.assign({}, c, { score: s, why, tier: c.live === true && c.fitState !== 'unknown' ? 0 : 1 }));
    }
    return out.sort((a, b) => a.tier - b.tier || b.score - a.score);   // confirmed places always rank above unconfirmed backups
  }
  function fmtMin(m) { m = Math.round(m); return m >= 60 ? Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0') + ' m' : m + ' min'; }

  // Fuel: miles left before you reach your reserve, from the tank level you entered and the miles driven since.
  function fuelRange(f) {
    if (!(f.tankGal > 0 && f.mpg > 0 && f.pct >= 0)) return null;
    const usable = f.tankGal * Math.max(0, f.pct - (f.reservePct || 0)) / 100;
    return { toReserveMi: Math.max(0, usable * f.mpg - (f.drivenMi || 0)), toEmptyMi: Math.max(0, f.tankGal * f.pct / 100 * f.mpg - (f.drivenMi || 0)), fullRangeMi: f.tankGal * (100 - (f.reservePct || 0)) / 100 * f.mpg };
  }

  // What is known about fit and an open site. A detailed site check overrules the first search result, also when that check failed.
  function stopEvidence(r, report) {
    if (['no', 'short'].includes(r.fit.state)) return { live: false, fit: r.fit };          // a posted limit always wins
    if (!report) return { live: r.live === true ? true : null, fit: r.fit };
    const c = report.counts;
    if (c && c.openFit > 0 && !report.offline) return { live: true, fit: { state: 'fits', note: 'Open site fits the trailer' } };
    const unknown = !c || report.offline || !c.sites || c.unknown > 0 || c.openUnknownFit > 0;
    const note = report.loading ? 'Checking sites' : unknown ? 'Open site that fits: not confirmed' : 'No open site that fits';
    return { live: unknown ? null : false, fit: r.live ? { state: 'unknown', note } : r.fit };
  }
  function arrivalHours(hours, minutes) { return hours + (Number.isFinite(minutes) ? minutes / 60 : 0); }

  function fmtHrs(h) {
    const m = Math.round(h * 60);
    return Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0') + ' m';
  }

  const api = { stopEvidence, arrivalHours, sunTimes, rankStops, fmtMin, fuelRange, hav, buildTimeline, nearestIndex, indexAtTime, sample, makeBands, windowIndices, overpassQuery, classify, lenFt, fit, amenities, placeResults, placePoint, bearing, crosswind, weatherPoints, rateWeather, inGeom, offset, roadSummary, routeBoxes, poiQuery, classifyPoi, bboxOf, orsBody, ceilTo, hazmatNote, parseOrs, fmtHrs, MI, FT };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.RVCore = api;
})(this);
