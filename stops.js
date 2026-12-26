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
    // A weather alert in effect at this place when you arrive: Extreme rules the place out, Severe is a caution. ctx.alert: {event, severity} | null
    if (ctx.today && ctx.alert) { const l = ctx.alert.severity === 'Extreme' ? 2 : 1; if (!wx || l >= wx.level) wx = { level: l, notes: [ctx.alert.event + ' in effect there'] }; }
    return { id: r.id, r, future: !ctx.today, fitState: ev.fit.state, fitNote: ev.fit.note, live: ev.live, offMi: r.offMi,
      detourMin: d && d.min != null ? d.min : null, totalMin: r.hrs != null ? r.hrs * 60 + (d && d.min != null ? d.min : 0) : null, critOnWayIn: d && d.min != null ? d.crit : null,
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

  // Stop sooner: look at the next two hours instead of the usual hours ahead. The last band ends at 2 h exactly: nothing past it.
  const SOONER = [{ h: 0.5, lo: 0, hi: 0.75 }, { h: 1, lo: 0.75, hi: 1.25 }, { h: 1.5, lo: 1.25, hi: 1.75 }, { h: 2, lo: 1.75, hi: 2 }];
  const bandLabel = h => h < 1 ? Math.round(h * 60) + ' min' : Number.isInteger(h) ? h + ' h' : Math.floor(h) + ' h ' + Math.round((h % 1) * 60) + ' m';

  // What was really checked. checks: {name: 'ok' | 'loading' | 'off' | 'failed' | 'partial' | 'unknown'}. Only 'ok' counts as checked.
  // "off" means the service is not set up; "partial" means some of the route could not be checked.
  function checkSummary(checks) {
    const by = st => Object.keys(checks).filter(k => checks[k] === st);
    const ok = by('ok'), loading = by('loading'), parts = [];
    if (ok.length) parts.push('Checked: ' + ok.join(', ') + '.');
    if (loading.length) parts.push('Still loading: ' + loading.join(', ') + '.');
    if (by('partial').length) parts.push('Only partly checked: ' + by('partial').join(', ') + '.');
    if (by('failed').length) parts.push('FAILED, not checked: ' + by('failed').join(', ') + '.');
    if (by('off').length) parts.push('Not set up, not checked: ' + by('off').join(', ') + '.');
    if (by('unknown').length) parts.push('Unknown: ' + by('unknown').join(', ') + '.');
    return { all: ok.length > 0 && ok.length === Object.keys(checks).length, loading, text: parts.join(' ') };
  }

  // Hours ahead are only true for where you are now. Recalculate them from the current route position and drop places already passed.
  // Each place also moves to the tab that matches its new distance. A place now closer than the first tab stays in the first tab
  // until the next search, so the stop you are heading for does not vanish as you approach it.
  function ahead(results, time, si, pace, bands) {
    return results.filter(r => r.routeIdx > si).map(r => {
      r.hrs = (time[r.routeIdx] - time[si]) * pace / 3600;
      if (bands && bands.length) { const b = bands.find(x => r.hrs >= x.lo && r.hrs < x.hi); r.band = b ? b.h : r.hrs < bands[0].lo ? bands[0].h : bands[bands.length - 1].h; }
      return r;
    });
  }

  // Where you are on the route. A plain "nearest point" can jump to the wrong pass when a route doubles back or runs beside itself,
  // so first look only near the last known position (a little behind, up to aheadM in front). Fall back to the whole route when that fails.
  // Returns {index, meters, off: true when more than 5 km from the route}
  // Rules, in order: (1) with a GPS heading, ignore route points that run the other way; (2) forward beats backward unless
  // backward is clearly closer (more than 50 m), so a tie on a road driven twice never walks you back down the first pass;
  // (3) among forward points, take the earliest one that is as close as the best (within 25 m), so you are not thrown ahead to the return leg.
  // opt: {aheadM, heading (degrees, only when moving) | null}
  function progress(coords, dist, here, last, opt) {
    const o = typeof opt === 'number' ? { aheadM: opt } : opt || {}, aheadM = o.aheadM || 15000;
    if (last != null && last >= 0 && last < coords.length) {
      let a = last, z = last;
      while (a > 0 && dist[last] - dist[a - 1] <= 500) a--;
      while (z < coords.length - 1 && dist[z + 1] - dist[last] <= aheadM) z++;
      const way = i => { const j = Math.min(i, coords.length - 2); return C.bearing(coords[j], coords[j + 1]); };
      const turn = (x, y) => Math.abs(((x - y + 540) % 360) - 180);
      let cand = [];
      for (let i = a; i <= z; i++) cand.push({ i, d: C.hav(coords[i], here) });
      if (o.heading != null && isFinite(o.heading) && coords.length > 1) { const same = cand.filter(c => turn(way(c.i), o.heading) <= 90); if (same.some(c => c.d <= 1500)) cand = same; }
      const min = xs => xs.reduce((m, c) => !m || c.d < m.d ? c : m, null);
      const fwdAll = cand.filter(c => c.i >= last), fb = min(fwdAll), back = min(cand.filter(c => c.i < last));
      const fwd = fb && fwdAll.find(c => c.d <= fb.d + 25);
      const pick = fwd && (!back || back.d >= fwd.d - 50) ? fwd : back || fwd;
      if (pick && pick.d <= 1500) return { index: pick.i, meters: pick.d, off: false };
    }
    const g = C.nearestIndex(coords, here);
    return { index: g.index, meters: g.meters, off: g.meters >= 5000 };
  }

  // The driving dashboard: four plain answers built from what the other features know.
  // d: {leftH, leftMi, arriveText, fuel: null | {setup:false} | {level:false} | {toReserveMi, reach:bool, byText}, concern: {text, tag, l}|null, loading: [..],
  //     checks: {weather, alerts, traffic, restrictions}, when: 'Tonight' or the stay date,
  //     stop: null | {state:'searching'|'empty'|'none'|'failed'|'stale'|'near'} | {num, name, aheadText, arriveText, sunMin, confirmed}}
  function dashboard(d) {
    const rows = [];
    rows.push({ k: 'drive', label: 'Left to drive', big: C.fmtHrs(d.leftH), small: Math.round(d.leftMi) + ' mi · arrive ' + d.arriveText, tone: 'ink' });
    const f = d.fuel;
    rows.push(!f || f.setup === false ? { k: 'fuel', label: 'Fuel', big: 'Not set up', small: 'Add tank size and towing MPG in Settings', tone: 'unk' }
      : f.level === false ? { k: 'fuel', label: 'Fuel', big: 'Tank level?', small: 'Tap Find fuel and enter your tank level', tone: 'unk' }
      : f.reach ? { k: 'fuel', label: 'Fuel range to reserve', big: Math.round(f.toReserveMi) + ' mi', small: 'Enough to reach the destination above your reserve', tone: 'ok' }
      : { k: 'fuel', label: 'Fuel range to reserve', big: Math.round(f.toReserveMi) + ' mi', small: 'Fill up by about ' + f.byText, tone: f.toReserveMi < 50 ? 'bad' : 'warn' });
    const c = d.concern, ck = checkSummary(d.checks || {});
    rows.push(c ? { k: 'concern', label: 'Next concern', big: c.tag, small: c.text + (ck.all ? '' : '. ' + ck.text), tone: c.l === 2 ? 'bad' : 'warn' }
      : ck.loading.length ? { k: 'concern', label: 'Next concern', big: 'Checking...', small: ck.text, tone: 'unk' }
      : ck.all ? { k: 'concern', label: 'Next concern', big: 'Nothing flagged', small: ck.text + ' Not a guarantee', tone: 'ok' }
      : { k: 'concern', label: 'Next concern', big: 'Partly checked', small: 'Nothing flagged in what was checked. ' + ck.text, tone: 'unk' });
    const s = d.stop || { state: 'searching' }, when = d.when || 'Tonight';
    const msg = { searching: ['Searching...', 'Looking for places that fit', 'unk'],
      empty: ['Nothing found', 'No campgrounds found ahead in this stretch. Tap Stop sooner, or widen the search in Settings', 'warn'],
      none: ['No pick', 'Places were found but none passed the checks. Open Camps to see why', 'warn'],
      failed: ['Search failed', 'The campground search did not finish. Open Camps and tap Refresh', 'bad'],
      idle: ['Not searched', 'Open Camps and tap Refresh to look for places', 'unk'],
      stale: ['Plan again', 'The rig or trip changed after this route was planned', 'warn'],
      off: ['Off route', 'You are more than 3 miles from this route, so stops cannot be judged. Plan the route again from here', 'warn'],
      near: ['Almost there', 'The destination is closer than the hours you look ahead', 'ink'] }[s.state];
    rows.push(msg ? { k: 'stop', label: when, big: msg[0], small: msg[1], tone: msg[2] }
      : { k: 'stop', label: when + (s.confirmed ? ': best stop' : ': possible stop (not confirmed)'), big: '#' + s.num + ' ' + s.name,
          small: s.aheadText + ' · ' + s.arriveText + (s.sunMin == null ? '' : s.sunMin >= 0 ? ' · ' + C.fmtMin(s.sunMin) + ' before sunset' : ' · ' + C.fmtMin(-s.sunMin) + ' AFTER sunset'),
          tone: !s.confirmed ? 'unk' : s.sunMin != null && s.sunMin < 0 ? 'warn' : 'ok' });
    return rows;
  }

  // Trip summary for the rig's Home Assistant dashboard. Bert copies it by hand (Share trip
  // summary), so nothing is sent anywhere by the app. Words and numbers only: no position, no
  // track, no keys, no links, no booking details. The destination is cut down to plain letters,
  // digits and a little punctuation because the other end shows it on a screen.
  //   d = {to, planned (ms, when the route was planned), leftMi, leftH, now (ms), live (true when
  //        the miles come from a GPS fix on the route, false when they are the plan from its start)}
  // Returns null when there is nothing honest to share.
  function tripSummary(d) {
    if (!d || ![d.planned, d.leftMi, d.leftH, d.now].every(Number.isFinite) || d.planned <= 0 || d.leftMi < 0 || d.leftH < 0) return null;
    const label = String(d.to == null ? '' : d.to).replace(/[^\p{L}\p{N} ,.'&()\/-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).trim();
    if (!label) return null;
    const iso = ms => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
    return { version: 1, tripId: 'r' + Math.floor(d.planned / 1000), destination: label, updatedAt: iso(d.now),
      eta: iso(d.now + d.leftH * 3600e3), remainingMiles: Math.round(d.leftMi), basis: d.live ? 'position' : 'plan' };
  }

  // A rig change plans the saved route again. Its saved end points may only be reused while the
  // trip boxes still say what that route was planned for (or are empty, as after a reload).
  // Once either box holds different text, the boxes win and the normal Plan path runs, so a new
  // label can never be stored with the old end points. Returns 'saved' or 'form'.
  function replanMode(route, toText, fromText) {
    const norm = s => String(s == null ? '' : s).trim();
    const same = (box, was) => !norm(box) || norm(box) === norm(was);
    return route && route.ends && same(toText, route.to) && same(fromText, route.from) ? 'saved' : 'form';
  }
  // A GPS fix only counts as "where the rig is now" for a few minutes. fixAt and now are ms.
  const FIX_MAX_MIN = 5;
  function fixFresh(fixAt, now) {
    return Number.isFinite(fixAt) && Number.isFinite(now) && fixAt > 0 && now - fixAt <= FIX_MAX_MIN * 60e3 && fixAt - now <= 60e3;
  }

  const api = { replanMode, fixFresh, FIX_MAX_MIN, dashboard, tripSummary, checkSummary, ahead, progress, nameKey, mergeLive, detourKey, candidate, fuelStops, SOONER, bandLabel };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.RVStops = api;
})(this);
