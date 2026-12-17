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
  for (let i = 1; i < b.length; i++) assert.equal(b[i].lo, b[i - 1].hi);
  assert.deepEqual(b.map(x => ST.bandLabel(x.h)), ['30 min', '1 h', '1 h 30 m', '2 h']);
});

test('dashboard: unknown never reads as good, and each row follows its source', () => {
  const base = { leftH: 4.2, leftMi: 247, arriveText: '~4:38 PM' };
  const row = (d, k) => ST.dashboard({ ...base, ...d }).find(r => r.k === k);
  assert.equal(row({}, 'fuel').tone, 'unk'); assert.equal(row({ fuel: { level: false } }, 'fuel').tone, 'unk');
  assert.equal(row({ fuel: { toReserveMi: 40, reach: false, byText: '2:10 PM' } }, 'fuel').tone, 'bad');
  assert.equal(row({ fuel: { toReserveMi: 300, reach: true } }, 'fuel').tone, 'ok');
  assert.equal(row({ loading: ['weather'] }, 'concern').tone, 'unk', 'still loading is not "nothing flagged"');
  assert.equal(row({ loading: [] }, 'concern').big, 'Nothing flagged');
  assert.equal(row({ concern: { text: 'I-70 closed', tag: 'Road closed', l: 2 } }, 'concern').tone, 'bad');
  assert.equal(row({}, 'stop').big, 'Searching...'); assert.equal(row({ stop: { state: 'none' } }, 'stop').tone, 'warn');
  const s = { num: 1, name: 'Pine', aheadText: '3 h 00 m ahead', arriveText: '~4:30 PM at the turn-off', sunMin: 90 };
  assert.equal(row({ stop: { ...s, confirmed: false } }, 'stop').tone, 'unk'); assert.match(row({ stop: { ...s, confirmed: false } }, 'stop').label, /not confirmed/);
  assert.equal(row({ stop: { ...s, confirmed: true } }, 'stop').tone, 'ok');
  assert.match(row({ stop: { ...s, confirmed: true, sunMin: -20 } }, 'stop').small, /AFTER sunset/);
});
