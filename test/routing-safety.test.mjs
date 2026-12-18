// Vehicle limits must never be rounded down, a weakened hazmat request must be visible to the
// driver, and no HERE notice may be lost. From the outside review of 2026-12-18.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encode as fenc } from '../worker/flexpoly.js';
import C from '../core.js';
import worker from '../worker/worker.js';

const RIG = { heightFt: 13.5, widthFt: 8.5, totalFt: 65, weightLb: 31000, trailerFt: 45.4 };
const pl = fenc({ precision: 5, thirdDim: 0, thirdDimPrecision: 0, polyline: [[39, -105], [39, -104.5], [39.2, -104]] });
const section = extra => ({ polyline: pl, summary: { length: 90000, duration: 3600 }, spans: [{ offset: 0 }], ...extra });
async function here(body, reply, rejectGas = false) {
  const urls = [];
  globalThis.fetch = async u => {
    u = decodeURIComponent(String(u)); urls.push(u);
    if (rejectGas && u.includes('flammable,gas')) return Response.json({ title: 'Malformed request' }, { status: 400 });
    return Response.json(reply);
  };
  const r = await worker.fetch(new Request('https://h.dev/here/route', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), { HERE_KEY: 'hk' }, { waitUntil() {} });
  return { status: r.status, j: await r.json(), url: urls[urls.length - 1] };
}
const num = (url, k) => +new RegExp('vehicle\\[' + k + '\\]=(\\d+)').exec(url)[1];

test('rig limits sent to the router are rounded up, never down', () => {
  const r = C.orsBody([-105, 39], [-104, 39.2], RIG, true).options.profile_params.restrictions;
  assert.equal(r.height, 4.12);     // 13.5 ft = 4.1148 m
  assert.equal(r.width, 2.6);       // 8.5 ft = 2.5908 m
  assert.equal(r.length, 19.82);    // 65 ft = 19.812 m
  assert.equal(r.weight, 14.1);     // 31,000 lb = 14.061 t
  for (const ft of [8, 10, 11.5, 12.75, 13.5, 13.51, 14]) {
    const h = C.orsBody([0, 0], [1, 1], { ...RIG, heightFt: ft }, false).options.profile_params.restrictions.height;
    assert.ok(h >= ft * 0.3048 - 1e-9, ft + ' ft went out as ' + h + ' m, which is lower');
    assert.ok(h - ft * 0.3048 < 0.01 + 1e-9, ft + ' ft went out as ' + h + ' m, more than 1 cm over');
  }
  // a value already on a whole centimeter is not bumped by float noise
  assert.equal(C.orsBody([0, 0], [1, 1], { ...RIG, heightFt: 10 }, false).options.profile_params.restrictions.height, 3.05);
  assert.equal(C.orsBody([0, 0], [1, 1], { ...RIG, heightFt: 4.11 / 0.3048 }, false).options.profile_params.restrictions.height, 4.11);
});

test('HERE gets whole centimeters and kilograms, rounded up', async () => {
  const { url } = await here(C.orsBody([-105, 39], [-104, 39.2], RIG, false), { routes: [{ sections: [section()] }] });
  assert.equal(num(url, 'height'), 412);
  assert.equal(num(url, 'width'), 260);
  assert.equal(num(url, 'length'), 1982);
  assert.equal(num(url, 'grossWeight'), 14100);
  const raw = b => ({ coordinates: [[-105, 39], [-104, 39.2]], options: { profile_params: { restrictions: b } } });
  const exact = await here(raw({ height: 4.12, width: 2.6, length: 19.82, weight: 14.1 }), { routes: [{ sections: [section()] }] });
  assert.equal(num(exact.url, 'height'), 412, '4.12 m is 412 cm, not 413');
  assert.equal(num(exact.url, 'grossWeight'), 14100);
  const over = await here(raw({ height: 4.1148, width: 2.5908, length: 19.812, weight: 14.0614 }), { routes: [{ sections: [section()] }] });
  assert.deepEqual([num(over.url, 'height'), num(over.url, 'width'), num(over.url, 'length'), num(over.url, 'grossWeight')], [412, 260, 1982, 14062]);
});

test('a hazmat request HERE would not take in full is reported, and the app warns', async () => {
  const full = await here(C.orsBody([-105, 39], [-104, 39.2], RIG, true), { routes: [{ sections: [section()] }] });
  assert.equal(full.j.request.hazmat, 'flammable,gas');
  assert.equal(full.j.request.hazmatAsked, 'flammable,gas');
  assert.equal(C.hazmatNote(true, full.j.request), '');
  const cut = await here(C.orsBody([-105, 39], [-104, 39.2], RIG, true), { routes: [{ sections: [section()] }] }, true);
  assert.equal(cut.j.request.hazmat, 'flammable');
  assert.equal(cut.j.request.hazmatAsked, 'flammable,gas');
  assert.match(C.hazmatNote(true, cut.j.request), /not.*gas|gas.*not/i);
  assert.match(C.hazmatNote(true, { hazmat: null, hazmatAsked: 'flammable,gas' }), /no propane|without/i);
  assert.equal(C.hazmatNote(false, { hazmat: null }), '', 'no warning when propane avoidance is off');
  assert.match(C.hazmatNote(true, null), /unknown|did not say/i, 'an old helper that reports nothing is not treated as fine');
});

test('route-level notices and same-title notices with different limits are all kept', async () => {
  const low = lim => ({ code: 'violatedVehicleRestriction', severity: 'critical', title: 'Violated vehicle restriction.', details: [{ type: 'restriction', maxHeight: lim }] });
  const { j } = await here(C.orsBody([-105, 39], [-104, 39.2], RIG, false), {
    notices: [{ code: 'routeCalculationWarning', severity: 'info', title: 'Global warning.' }],
    routes: [{ sections: [section({ notices: [low(390)] }), section({ notices: [low(350)] })] }] });
  const heights = j.notices.filter(n => n.code === 'violatedVehicleRestriction').map(n => n.details[0].maxHeight).sort();
  assert.deepEqual(heights, [350, 390], 'both limits survive');
  const g = j.notices.find(n => n.code === 'routeCalculationWarning');
  assert.ok(g, 'top-level notice kept'); assert.equal(g.located, false); assert.equal(g.scope, 'route');
});

test('the app carries the effective hazmat setting onto the route and shows the note', async () => {
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.match(app, /request: *j\.request/, 'getRoute keeps what the helper actually sent');
  assert.match(app, /C\.hazmatNote\(/, 'the clearance panel renders the hazmat note');
});
