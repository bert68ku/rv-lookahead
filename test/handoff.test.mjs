import assert from 'node:assert/strict';
import { test } from 'node:test';
import C from '../core.js';
import ST from '../stops.js';

// Hand-off tests: one feature's answer must change what the next feature shows.
const camp = (o = {}) => ({ id: 'a', name: 'Pine Campground', lat: 39, lon: -105, band: 3, offMi: 1, routeIdx: 50, tags: {}, amen: ['Power', 'Pull-through'], fit: { state: 'fits', note: 'Posted max 50 ft' }, ...o });
const rank = (list, ctxOf) => C.rankStops(list.map(r => ST.candidate(r, ctxOf(r))), { duskMin: 60 });
const base = { today: true, wxRows: [{ p: { idx: 48 }, level: 0, notes: [] }], sun: { min: 120 } };

test('site check to pick: a sold-out recheck removes a place the first search called open', () => {
  const a = camp({ live: true }), b = camp({ id: 'b', name: 'Oak RV Park' });
  assert.equal(rank([a, b], () => base)[0].id, 'a');
  const full = { counts: { sites: 30, open: 0, openFit: 0, openUnknownFit: 0, unknown: 0 } };
  assert.deepEqual(rank([a, b], r => ({ ...base, report: r.id === 'a' ? full : undefined })).map(x => x.id), ['b']);
});
test('site check to pick: an outage or a missing night leaves it as an unconfirmed backup, not removed', () => {
  const a = camp({ live: true });
  for (const report of [{ offline: true, counts: { sites: 3, openFit: 0, unknown: 3 } }, { counts: { sites: 3, openFit: 0, openUnknownFit: 0, unknown: 1 } }, { error: 'timeout' }]) {
    const r = rank([a], () => ({ ...base, report }));
    assert.equal(r.length, 1); assert.equal(r[0].live, null); assert.equal(r[0].tier, 1);
  }
});
test('drive-in to pick: a restriction on the way in removes the place; the drive-in time replaces the straight-line guess', () => {
  const a = camp({ live: true });
  assert.equal(rank([a], () => ({ ...base, detour: { min: 12, crit: 1 } })).length, 0);
  const ok = rank([a], () => ({ ...base, detour: { min: 12, crit: 0 } }))[0];
  assert.equal(ok.detourMin, 12); assert.ok(ok.why.some(w => /12 min drive in/.test(w[1])));
  assert.equal(rank([a], () => ({ ...base, detour: { loading: true } }))[0].detourMin, null);
  assert.equal(rank([a], () => ({ ...base, detour: { error: 'x' } }))[0].critOnWayIn, null, 'a failed check is unknown, never "no restrictions"');
});
test('route or rig change: the drive-in answer is asked again', () => {
  const q = { id: 'a', planned: 1, routeIdx: 50, rigKey: '13.5|8.5|45.4|65|31000|1', pace: 1.1 };
  const k = ST.detourKey(q);
  for (const change of [{ planned: 2 }, { routeIdx: 51 }, { rigKey: '13.9|8.5|45.4|65|31000|1' }, { pace: 1.2 }, { id: 'b' }]) assert.notEqual(ST.detourKey({ ...q, ...change }), k);
  assert.equal(ST.detourKey({ ...q }), k);
});
test('weather to pick: stop-and-wait at the turn-off removes it; the nearest forecast point is used', () => {
  const a = camp({ live: true });
  const wxRows = [{ p: { idx: 10 }, level: 0, notes: [] }, { p: { idx: 52 }, level: 2, notes: ['Crosswind gusts 48 mph'] }];
  assert.equal(rank([a], () => ({ ...base, wxRows })).length, 0);
  assert.equal(rank([camp({ live: true, routeIdx: 12 })], () => ({ ...base, wxRows })).length, 1);
});
test('future stay date: today\'s weather and sunset are left out of the pick', () => {
  const wxRows = [{ p: { idx: 50 }, level: 2, notes: ['Ice'] }];
  const r = rank([camp({ live: true })], () => ({ today: false, wxRows, sun: { min: -200 } }));
  assert.equal(r.length, 1); assert.equal(r[0].wxLevel, null); assert.equal(r[0].sunMin, null);
  assert.ok(r[0].why.some(w => /later date/.test(w[1])));
});
test('search merge: same name nearby merges; neighbors and look-alikes stay separate; a posted limit beats a live hit', () => {
  const live = n => ({ id: 'cf/' + n, name: n, lat: 39.001, lon: -105, band: 3, offMi: 1, live: true, tags: {}, fit: { state: 'fits', note: 'Open site fits' } });
  assert.equal(ST.mergeLive([camp()], [live('Pine CG')]).length, 1);
  assert.equal(ST.mergeLive([camp()], [live('Oak Campground')]).length, 2);
  assert.equal(ST.mergeLive([camp(), camp({ id: 'c' })], [live('Pine Campground')]).length, 3, 'two candidates: no merge');
  assert.equal(ST.mergeLive([camp({ lat: 39.02 })], [live('Pine Campground')]).length, 2, 'too far');
  const m = ST.mergeLive([camp({ fit: { state: 'short', note: 'Posted max 30 ft' } })], [live('Pine Campground')]);
  assert.equal(m.length, 1); assert.equal(m[0].fit.state, 'short'); assert.equal(m[0].live, false);
  assert.equal(C.rankStops([ST.candidate(m[0], base)]).length, 0);
});
test('stops to fuel plan: only reachable stops, off-route miles count, confidence is labelled', () => {
  const dist = Array.from({ length: 200 }, (_, i) => i * C.MI);   // one mile per index
  const p = (idx, kind, t = {}, off = 0) => ({ idx, kind, t, off, name: kind + idx });
  const dieselState = x => x.t.d || 'unknown';
  const pois = [p(10, 'truck'), p(40, 'fuel', { d: 'yes' }), p(60, 'fuel'), p(70, 'fuel', { d: 'no' }), p(95, 'truck', {}, 8), p(120, 'truck'), p(5, 'truck')];
  const f = ST.fuelStops(pois, { si: 8, limit: 100 * C.MI, dist, dieselState });
  assert.deepEqual(f.sure.map(x => [x.p.idx, x.st]), [[40, 'yes'], [10, 'likely']], 'mile 95 is 8 mi off route so it is past the limit; 120 is beyond; 5 is behind you');
  assert.equal(f.unknownCount, 1);
  assert.equal(ST.fuelStops([p(60, 'fuel')], { si: 0, limit: 100 * C.MI, dist, dieselState }).sure.length, 0);
});
test('stop sooner: bands cover the next two hours with no gap or overlap', () => {
  const b = ST.SOONER; assert.equal(b[0].lo, 0);
  assert.equal(b[b.length - 1].hi, 2, 'nothing past 2 hours');
  assert.equal(C.placePoint([[-105, 39], [-104, 39]], [0, 7800], { a: 0, b: 1 }, 0, b, 1, 39, -104), null, '2 h 10 m ahead is not a Stop sooner result');
  for (let i = 1; i < b.length; i++) assert.equal(b[i].lo, b[i - 1].hi);
  assert.deepEqual(b.map(x => ST.bandLabel(x.h)), ['30 min', '1 h', '1 h 30 m', '2 h']);
});

test('dashboard: unknown never reads as good, and each row follows its source', () => {
  const base = { leftH: 4.2, leftMi: 247, arriveText: '~4:38 PM' };
  const row = (d, k) => ST.dashboard({ ...base, ...d }).find(r => r.k === k);
  assert.equal(row({}, 'fuel').tone, 'unk'); assert.equal(row({ fuel: { level: false } }, 'fuel').tone, 'unk');
  assert.equal(row({ fuel: { toReserveMi: 40, reach: false, byText: '2:10 PM' } }, 'fuel').tone, 'bad');
  assert.equal(row({ fuel: { toReserveMi: 300, reach: true } }, 'fuel').tone, 'ok');
  const ok = { weather: 'ok', 'weather alerts': 'ok', traffic: 'ok', restrictions: 'ok' };
  assert.equal(row({ checks: { ...ok, weather: 'loading' } }, 'concern').tone, 'unk', 'still loading is not "nothing flagged"');
  assert.equal(row({ checks: ok }, 'concern').big, 'Nothing flagged');
  assert.equal(row({ concern: { text: 'I-70 closed', tag: 'Road closed', l: 2 } }, 'concern').tone, 'bad');
  assert.equal(row({}, 'stop').big, 'Searching...'); assert.equal(row({ stop: { state: 'none' } }, 'stop').tone, 'warn');
  for (const [st, big] of [['empty', 'Nothing found'], ['none', 'No pick'], ['failed', 'Search failed'], ['stale', 'Plan again'], ['near', 'Almost there'], ['idle', 'Not searched']])
    assert.equal(row({ stop: { state: st } }, 'stop').big, big, 'a finished search never reads as Searching');
  const s = { num: 1, name: 'Pine', aheadText: '3 h 00 m ahead', arriveText: '~4:30 PM at the turn-off', sunMin: 90 };
  assert.equal(row({ stop: { ...s, confirmed: false } }, 'stop').tone, 'unk'); assert.match(row({ stop: { ...s, confirmed: false } }, 'stop').label, /not confirmed/);
  assert.equal(row({ stop: { ...s, confirmed: true } }, 'stop').tone, 'ok');
  assert.match(row({ stop: { ...s, confirmed: true, sunMin: -20 } }, 'stop').small, /AFTER sunset/);
});

test('dashboard: every check is named for what it really did (third review, bug 1)', () => {
  const base = { leftH: 4, leftMi: 240, arriveText: '~4 PM' };
  const con = c => ST.dashboard({ ...base, checks: c }).find(r => r.k === 'concern');
  const ok = { weather: 'ok', 'weather alerts': 'ok', traffic: 'ok', restrictions: 'ok' };
  for (const st of ['off', 'failed', 'partial', 'unknown']) {
    const r = con({ ...ok, traffic: st });
    assert.notEqual(r.tone, 'ok', st + ' traffic is not all clear'); assert.equal(r.big, 'Partly checked');
    assert.doesNotMatch(r.small, /Checked: [^.]*traffic/, 'traffic is never listed as checked when it is ' + st);
  }
  assert.match(con({ ...ok, traffic: 'off' }).small, /Not set up, not checked: traffic/);
  assert.match(con({ ...ok, traffic: 'failed' }).small, /FAILED, not checked: traffic/);
  assert.equal(con({}).tone, 'unk', 'no checks at all is not all clear');
  const flagged = ST.dashboard({ ...base, checks: { ...ok, traffic: 'failed' }, concern: { text: 'Gusts 45 mph', tag: 'Caution', l: 1 } }).find(r => r.k === 'concern');
  assert.match(flagged.small, /FAILED, not checked: traffic/, 'a flagged concern still says what was not checked');
});
test('dashboard: a later stay date is not called Tonight (bug 3)', () => {
  const d = { leftH: 4, leftMi: 240, arriveText: '~4 PM', when: 'Sat, Dec 19', stop: { num: 1, name: 'Pine', aheadText: '3 h ahead', arriveText: 'arrival depends on when you leave', sunMin: null, confirmed: true } };
  const r = ST.dashboard(d).find(x => x.k === 'stop');
  assert.equal(r.label, 'Sat, Dec 19: best stop'); assert.doesNotMatch(r.label, /Tonight/);
  assert.match(ST.dashboard({ ...d, when: undefined }).find(x => x.k === 'stop').label, /^Tonight/);
});
test('hours ahead follow your position, and passed campgrounds drop out (bug 2)', () => {
  const time = Array.from({ length: 11 }, (_, i) => i * 1800);   // 30 minutes per index
  const rs = [{ id: 'a', routeIdx: 2, hrs: 1 }, { id: 'b', routeIdx: 6, hrs: 3 }, { id: 'c', routeIdx: 8, hrs: 4 }];
  const out = ST.ahead(rs, time, 4, 1);
  assert.deepEqual(out.map(r => [r.id, r.hrs]), [['b', 1], ['c', 2]], 'a is behind you; b and c are 2 hours closer');
  assert.deepEqual(ST.ahead(out, time, 6, 1.1).map(r => r.id), ['c'], 'a place you are passing right now is gone');
  assert.ok(Math.abs(ST.ahead(out, time, 6, 1.1)[0].hrs - 1.1) < 1e-9, 'pace still applies');
  const bands = [{ h: 3, lo: 2.5, hi: 3.5 }, { h: 4, lo: 3.5, hi: 4.5 }];
  const b = ST.ahead([{ id: 'p', routeIdx: 8, hrs: 4, band: 4 }, { id: 'q', routeIdx: 4, hrs: 2, band: 3 }], time, 2, 1, bands);
  assert.deepEqual(b.map(r => [r.id, r.band]), [['p', 3], ['q', 3]], 'p moved to the 3 h tab; q is closer than the first tab and stays listed there');
});
test('route progress does not jump to the wrong pass on an out-and-back route', () => {
  // East 40 km along one road, then back west on the same road.
  const coords = [], dist = [];
  for (let i = 0; i <= 40; i++) coords.push([-105 + i * 0.0116, 39]);
  for (let i = 39; i >= 0; i--) coords.push([-105 + i * 0.0116, 39.0001]);
  coords.forEach((c, i) => dist.push(i ? dist[i - 1] + C.hav(coords[i - 1], c) : 0));
  const here = [-105 + 10 * 0.0116, 39.0001];   // nearer the return leg (index 70), but you are outbound at index 9
  assert.equal(C.nearestIndex(coords, here).index, 70, 'plain nearest point picks the wrong pass');
  assert.equal(ST.progress(coords, dist, here, 9).index, 10);
  assert.equal(ST.progress(coords, dist, here, 69).index, 70, 'on the way back it follows the return leg');
  assert.equal(ST.progress(coords, dist, here, null).index, 70, 'with no history it can only use the nearest point');
  assert.equal(ST.progress(coords, dist, [-105 + 30 * 0.0116, 39], 9).index, 30, 'far from the last position (GPS gap): falls back to the whole route');
  assert.equal(ST.progress(coords, dist, [-105, 40], 9).off, true);
});
test('weather alert at the campground feeds the recommendation', () => {
  const r = { id: 'x', name: 'Pine', routeIdx: 5, offMi: 1, fit: { state: 'fits', note: 'ok' }, live: true, amen: [] };
  const ctx = { report: null, detour: { min: 5, crit: 0 }, wxRows: [{ p: { idx: 5 }, level: 0, notes: [] }], sun: null, today: true };
  assert.equal(C.rankStops([ST.candidate(r, ctx)]).length, 1);
  assert.equal(C.rankStops([ST.candidate(r, { ...ctx, alert: { event: 'Tornado Warning', severity: 'Extreme' } })]).length, 0, 'Extreme alert rules it out');
  const sev = C.rankStops([ST.candidate(r, { ...ctx, alert: { event: 'High Wind Warning', severity: 'Severe' } })]);
  assert.equal(sev.length, 1); assert.ok(sev[0].why.some(w => w[0] === 'warn' && /High Wind Warning/.test(w[1])));
  assert.equal(ST.candidate(r, { ...ctx, today: false, alert: { event: 'Tornado Warning', severity: 'Extreme' } }).wxLevel, null, 'a later date has no weather claim');
});

test('fourth review 1: an out-and-back on the same road never walks progress backward', () => {
  const coords = [], dist = [];
  for (let i = 0; i <= 20; i++) coords.push([-97 + i * 0.001, 33]);
  for (let i = 19; i >= 0; i--) coords.push([-97 + i * 0.001, 33]);   // identical points on the way back, about 93 m apart
  coords.forEach((c, i) => dist.push(i ? dist[i - 1] + C.hav(coords[i - 1], c) : 0));
  let last = null; const got = [];
  for (let k = 0; k <= 40; k++) { last = ST.progress(coords, dist, coords[k], last).index; got.push(last); }
  assert.deepEqual(got, coords.map((_, i) => i), 'position follows the drive out and back, index by index');
  // GPS noise near the far end must not throw you onto the return leg while a heading says you are still outbound.
  const noisy = [coords[15][0], 33.0001];
  assert.equal(ST.progress(coords, dist, noisy, 14, { heading: 90 }).index, 15);
  assert.equal(ST.progress(coords, dist, noisy, 24, { heading: 270 }).index, 25, 'heading west picks the return leg');
  // A real small step back (GPS jitter while stopped) holds position instead of running backward.
  const one = coords.slice(0, 21), od = dist.slice(0, 21);   // a one-way road
  assert.equal(ST.progress(one, od, one[9], 10).index, 9, 'clearly behind (93 m) is still allowed');
  assert.equal(ST.progress(one, od, [-97 + 9.7 * 0.001, 33], 10).index, 10, 'a 28 m wobble does not move you back');
});
test('fourth review 3: Stop sooner counts the drive in, and a backup-router drive in is not "confirmed"', () => {
  const r = { id: 'x', name: 'Pine', routeIdx: 5, offMi: 1, hrs: 119 / 60, fit: { state: 'fits', note: 'ok' }, live: true, amen: [] };
  const ctx = d => ({ report: null, detour: d, wxRows: null, sun: null, today: true });
  assert.equal(C.rankStops([ST.candidate(r, ctx({ min: 25, crit: 0 }))], { maxMin: 120 }).length, 0, '119 + 25 minutes is over 2 hours');
  assert.equal(C.rankStops([ST.candidate(r, ctx({ min: 1, crit: 0 }))], { maxMin: 120 }).length, 1);
  assert.equal(C.rankStops([ST.candidate(r, ctx(null))], { maxMin: 120 }).length, 1, 'before the drive in is known the highway time decides');
  assert.equal(C.rankStops([ST.candidate(r, ctx({ min: 25, crit: 0 }))], {}).length, 1, 'no limit outside Stop sooner');
  const backup = C.rankStops([ST.candidate(r, ctx({ min: 5, crit: null }))], {})[0];
  assert.equal(backup.critOnWayIn, null); assert.ok(backup.why.some(w => w[0] === 'unk' && /unknown/.test(w[1])));
});
test('dashboard: off route suspends the stop pick', () => {
  const row = ST.dashboard({ leftH: 4, leftMi: 240, arriveText: '~4 PM', stop: { state: 'off' } }).find(x => x.k === 'stop');
  assert.equal(row.big, 'Off route'); assert.equal(row.tone, 'warn');
});

// ---- Share trip summary (copied by hand into the rig's Home Assistant) ----
const NOW = Date.parse('2026-12-18T12:00:00Z');
const sum = (o = {}) => ST.tripSummary({ to: 'Example Park', planned: NOW - 600e3, leftMi: 171.6, leftH: 5, now: NOW + 432, live: true, ...o });
test('trip summary: the shape Home Assistant expects, UTC to the second', () => {
  assert.deepEqual(sum(), { version: 1, tripId: 'r' + (NOW - 600e3) / 1000, destination: 'Example Park', updatedAt: '2026-12-18T12:00:00Z', eta: '2026-12-18T17:00:00Z', remainingMiles: 172, basis: 'position' });
  assert.ok(JSON.stringify(sum()).length <= 255, 'fits the 255 character box on the dashboard');
  assert.ok(JSON.stringify(sum({ to: 'W'.repeat(200), leftMi: 2999.4 })).length <= 255);
});
test('trip summary: only these seven fields, so no position, track, key or link can ride along', () => {
  const s = sum({ lat: 33.1, lon: -97.2, coords: [[1, 2]], key: 'secret', url: 'https://x.example', booking: 'ABC123' });
  assert.deepEqual(Object.keys(s).sort(), ['basis', 'destination', 'eta', 'remainingMiles', 'tripId', 'updatedAt', 'version']);
  assert.ok(!/secret|example|ABC123|33\.1/.test(JSON.stringify(s)));
});
test('trip summary: a hostile destination name is reduced to plain words', () => {
  const s = sum({ to: '<img src=x onerror=alert(1)> [click](http://evil.example) {{ states("x") }}\n`rm -rf`' });
  assert.ok(!/[<>\[\]{}"`=:\n\\]/.test(s.destination), s.destination);
  assert.ok(s.destination.length <= 60);
  assert.equal(sum({ to: "  Española  State   Park & Lodge (north) " }).destination, "Española State Park & Lodge (north)");
});
test('trip summary: nothing honest to share gives null, never a made-up record', () => {
  for (const bad of [{ to: '' }, { to: '<<<>>>' }, { to: null }, { leftMi: NaN }, { leftMi: -1 }, { leftH: Infinity }, { planned: undefined }, { planned: 0 }, { now: NaN }])
    assert.equal(sum(bad), null, JSON.stringify(bad));
  assert.equal(ST.tripSummary(null), null);
});
test('trip summary: without a GPS fix on the route it says the miles are the plan, not a position', () => {
  assert.equal(sum({ live: false }).basis, 'plan');
  assert.equal(sum({ leftMi: 0, leftH: 0 }).remainingMiles, 0, 'a real zero stays zero');
});

// ---- Travel handoff: a label must stay with its end points, and an old fix is not a position ----
const saved = { to: 'Hays, KS, USA', from: 'Denver, CO, USA', ends: [[-104.99, 39.74], [-99.32, 38.88]] };
test('rig change replan: saved end points are reused only while the trip boxes still describe that route', () => {
  assert.equal(ST.replanMode(saved, 'Hays, KS, USA', 'Denver, CO, USA'), 'saved');
  assert.equal(ST.replanMode(saved, '', ''), 'saved', 'boxes are empty after a reload');
  assert.equal(ST.replanMode(saved, ' Hays, KS, USA ', ''), 'saved');
  assert.equal(ST.replanMode({ ...saved, from: 'My location' }, 'Hays, KS, USA', ''), 'saved');
});
test('rig change replan: edited destination or start text is never paired with the old end points', () => {
  assert.equal(ST.replanMode(saved, 'Salina KS', 'Denver, CO, USA'), 'form');
  assert.equal(ST.replanMode(saved, 'Hays, KS, USA', 'Limon'), 'form');
  assert.equal(ST.replanMode({ ...saved, from: 'My location' }, '', 'Limon'), 'form');
  assert.equal(ST.replanMode({ to: 'Hays', from: 'Denver' }, 'Hays', 'Denver'), 'form', 'an old saved route without end points');
  assert.equal(ST.replanMode(null, '', ''), 'form');
});
test('GPS fix age: only a fix from the last few minutes counts as a position', () => {
  assert.equal(ST.fixFresh(NOW - 30e3, NOW), true);
  assert.equal(ST.fixFresh(NOW - ST.FIX_MAX_MIN * 60e3, NOW), true);
  assert.equal(ST.fixFresh(NOW - ST.FIX_MAX_MIN * 60e3 - 1, NOW), false);
  assert.equal(ST.fixFresh(NOW - 3 * 3600e3, NOW), false, 'a three hour old fix');
  for (const bad of [0, undefined, null, NaN, NOW + 3600e3]) assert.equal(ST.fixFresh(bad, NOW), false, String(bad));
});
test('app wiring: the share and the rig-change replan go through those two checks', async () => {
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.match(app, /ST\.fixFresh\(hereAt, now\)/);
  assert.match(app, /live: fresh && !offRoute/);
  assert.match(app, /ST\.replanMode\(route, \$\('to'\)\.value, \$\('from'\)\.value\) === 'saved'/);
  assert.equal((app.match(/hereAt = fixTime\(p\)/g) || []).length, 2, 'both places that take a fix record its time');
  assert.doesNotMatch(app, /to: \$\('to'\)\.value, from:/, 'labels are read before the routing wait, with their points');
});
