// Decisions about overnight stops and fuel stops. No DOM, no network: testable in Node.
// These are the hand-offs between features: search result -> site check -> recommended stop, route -> drive-in answer, stops -> fuel plan.
(function (root) {
  'use strict';
  const C = root.RVCore || (typeof require !== 'undefined' ? require('./core.js') : null);

  // Merge a live-availability result into a map result only when it is clearly the same place:
  // same distinctive name, within 600 m, and no second candidate. A missed merge shows a duplicate.
  // A wrong merge would hide a campground, so we prefer the duplicate.
  const nameKey = n => String(n || '').toLowerCase().split(/[^a-z0-9]+/)
    .filter(w => w && !/^(the|cg|campground|campgrounds|camping|rv|park|resort|recreation|area|state|national|lake|unnamed)$/.test(w)).join(' ');
  function mergeLive(osm, live) {
    const near = (a, b) => nameKey(a.name) && nameKey(a.name) === nameKey(b.name) && C.hav([a.lon, a.lat], [b.lon, b.lat]) <= 600;
    const merged = new Set();
    for (const l of live) {
      const matches = osm.filter(o => near(l, o));
      if (matches.length !== 1 || live.filter(x => near(x, matches[0])).length !== 1) continue;
      const o = matches[0];
      if (['no', 'short'].includes(o.fit.state)) { l.fit = o.fit; l.live = false; }   // a posted limit on the map still wins
      merged.add(o); l.osm = o;
      if (!l.tags.website) l.tags.website = o.tags.website;
    }
    const rest = osm.filter(o => !merged.has(o));
    const rank = { fits: 0, tight: 1, unknown: 2, short: 3, no: 4 };
    return [...live, ...rest].sort((x, y) => x.band - y.band || (y.live === true) - (x.live === true) || rank[x.fit.state] - rank[y.fit.state] || x.offMi - y.offMi);
  }

  // A drive-in answer is only valid for the exact question asked: this place, this route, this turn-off, this rig, this pace.
  const detourKey = q => [q.id, q.planned, q.routeIdx, q.rigKey, q.pace].join('~');

  // Everything the ranking needs for one place, built from what the other features know right now.
  // ctx: {report, detour, wxRows, sun: {min}|null, today: bool}
  function candidate(r, ctx) {
    const ev = C.stopEvidence(r, ctx.report), d = ctx.detour, am = r.amen || [];
    let wx = null;
    if (ctx.today && ctx.wxRows && ctx.wxRows.length) wx = ctx.wxRows.reduce((m, x) => Math.abs(x.p.idx - r.routeIdx) < Math.abs(m.p.idx - r.routeIdx) ? x : m);
    return { id: r.id, r, future: !ctx.today, fitState: ev.fit.state, fitNote: ev.fit.note, live: ev.live, offMi: r.offMi,
      detourMin: d && d.min != null ? d.min : null, critOnWayIn: d && d.min != null ? d.crit : null,
      wxLevel: wx ? wx.level : null, wxNote: wx ? wx.notes.join(', ') : '',
      hookups: ['Power', 'Water', 'Sewer'].filter(x => am.includes(x)).length, pull: am.includes('Pull-through'),
      sunMin: ctx.today && ctx.sun ? ctx.sun.min : null };
  }

  // Diesel stops you can reach before your reserve. dieselState(p) -> 'yes' | 'no' | 'unknown' from map data.
  // Returns {sure: listed or likely, newest first, max 4; unknownCount; any}
  function fuelStops(pois, o) {
    const rows = pois.filter(p => (p.kind === 'truck' || p.kind === 'fuel') && p.idx >= o.si).map(p => {
      const s = o.dieselState(p);
      return { p, st: s === 'yes' ? 'yes' : s === 'no' ? 'no' : p.kind === 'truck' ? 'likely' : 'unknown' };   // likely = truck stop that does not list its fuels
    });
    // Reachable: route miles to its exit plus the straight-line miles off the route still fit inside the range to reserve.
    const before = rows.filter(x => x.st !== 'no' && o.dist[x.p.idx] + (x.p.off || 0) * C.MI <= o.limit).sort((x, y) => y.p.idx - x.p.idx);
    const sure = before.filter(x => x.st !== 'unknown');
    return { sure: sure.slice(0, 4), unknownCount: before.length - sure.length, any: before.length > 0 };
  }

  // Stop sooner: look at the next two hours instead of the usual hours ahead.
  const SOONER = [{ h: 0.5, lo: 0, hi: 0.75 }, { h: 1, lo: 0.75, hi: 1.25 }, { h: 1.5, lo: 1.25, hi: 1.75 }, { h: 2, lo: 1.75, hi: 2.25 }];
  const bandLabel = h => h < 1 ? Math.round(h * 60) + ' min' : Number.isInteger(h) ? h + ' h' : Math.floor(h) + ' h ' + Math.round((h % 1) * 60) + ' m';

  // The driving dashboard: four plain answers built from what the other features know.
  // d: {leftH, leftMi, arriveText, fuel: null | {setup:false} | {level:false} | {toReserveMi, reach:bool, byText}, concern: {text, tag, l}|null, loading: [..],
  //     stop: null | {state:'searching'|'none'} | {num, name, aheadText, arriveText, sunMin, confirmed}}
  function dashboard(d) {
    const rows = [];
    rows.push({ k: 'drive', label: 'Left to drive', big: C.fmtHrs(d.leftH), small: Math.round(d.leftMi) + ' mi · arrive ' + d.arriveText, tone: 'ink' });
    const f = d.fuel;
    rows.push(!f || f.setup === false ? { k: 'fuel', label: 'Fuel', big: 'Not set up', small: 'Add tank size and towing MPG in Settings', tone: 'unk' }
      : f.level === false ? { k: 'fuel', label: 'Fuel', big: 'Tank level?', small: 'Tap Find fuel and enter your tank level', tone: 'unk' }
      : f.reach ? { k: 'fuel', label: 'Fuel range to reserve', big: Math.round(f.toReserveMi) + ' mi', small: 'Enough to reach the destination above your reserve', tone: 'ok' }
      : { k: 'fuel', label: 'Fuel range to reserve', big: Math.round(f.toReserveMi) + ' mi', small: 'Fill up by about ' + f.byText, tone: f.toReserveMi < 50 ? 'bad' : 'warn' });
    const c = d.concern;
    rows.push(c ? { k: 'concern', label: 'Next concern', big: c.tag, small: c.text, tone: c.l === 2 ? 'bad' : 'warn' }
      : d.loading && d.loading.length ? { k: 'concern', label: 'Next concern', big: 'Checking...', small: 'Still loading: ' + d.loading.join(', '), tone: 'unk' }
      : { k: 'concern', label: 'Next concern', big: 'Nothing flagged', small: 'Weather, traffic and restrictions checked. Not a guarantee', tone: 'ok' });
    const s = d.stop;
    rows.push(!s || s.state === 'searching' ? { k: 'stop', label: 'Tonight', big: 'Searching...', small: 'Looking for places that fit', tone: 'unk' }
      : s.state === 'none' ? { k: 'stop', label: 'Tonight', big: 'No pick yet', small: 'Nothing passed the checks. Open Camps or tap Stop sooner', tone: 'warn' }
      : { k: 'stop', label: s.confirmed ? 'Tonight: best stop' : 'Tonight: possible stop (not confirmed)', big: '#' + s.num + ' ' + s.name,
          small: s.aheadText + ' · ' + s.arriveText + (s.sunMin == null ? '' : s.sunMin >= 0 ? ' · ' + C.fmtMin(s.sunMin) + ' before sunset' : ' · ' + C.fmtMin(-s.sunMin) + ' AFTER sunset'),
          tone: !s.confirmed ? 'unk' : s.sunMin != null && s.sunMin < 0 ? 'warn' : 'ok' });
    return rows;
  }

  const api = { dashboard, nameKey, mergeLive, detourKey, candidate, fuelStops, SOONER, bandLabel };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.RVStops = api;
})(this);
