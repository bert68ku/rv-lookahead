import assert from 'node:assert/strict';
import { test } from 'node:test';
import C from '../core.js';
import adapters from '../providers.js';
import worker from '../worker/worker.js';

const camp = { id: 'x', live: true, fit: { state: 'fits', note: 'Original opening' } };
const report = { counts: { sites: 30, openFit: 0, openUnknownFit: 0, unknown: 0 } };
test('detailed results overrule a search hit and a hard limit still wins', () => {
  assert.equal(C.stopEvidence(camp, report).live, false);
  assert.equal(C.stopEvidence(camp, { ...report, offline:true }).live, null);
  assert.equal(C.stopEvidence(camp, { counts: { sites:0 } }).live, null);
  assert.equal(C.stopEvidence(camp, { counts: { sites:1, openUnknownFit:1 } }).live, null);
  const yes = { counts: { sites:1, openFit:1 } };
  assert.equal(C.stopEvidence({ ...camp, live:null }, yes).live, true);
  assert.equal(C.stopEvidence({ ...camp, fit:{state:'short'} }, yes).live, false);
});
test('sold out and stop-and-wait candidates are ineligible', () => {
  const c = {fitState:'fits',offMi:0};
  assert.equal(C.rankStops([{...c,live:false},{...c,wxLevel:2}]).length,0);
});
test('motorhome length and prohibition do not decide trailer fit', () => {
  assert.equal(C.fit({'maxlength:motorhome':'50 ft'},{trailerFt:45.4}).state,'unknown');
  assert.equal(C.fit({motorhome:'no','maxlength:trailer':'50 ft'},{trailerFt:45.4}).state,'fits');
});
test('Campflare missing night and generic RV limit remain uncertain', async () => {
  const P = adapters.RVProviders;
  P.helper.caps = {campflare:true};
  P.helper.call = async path => path.includes('/availability')
    ? [{campsite_id:1,availability:{'2026-12-31':'available'}}]
    : [{id:1,max_rv_length:55}];
  const result = await P.report({cf:{id:1}}, {start:'2026-12-31',nights:2}, {trailerFt:45.4});
  assert.equal(result.counts.unknown,1);
  assert.equal(result.sites[0].fits,null);
});
test('Recreation.gov rejects ambiguous names and handles incomplete cross-month inventory', async () => {
  globalThis.caches = {default:{match:async()=>null,put:async()=>{}}};
  const park = {FacilityName:'Pine Campground',FacilityID:1,FacilityTypeDescription:'Campground',FacilityLatitude:39,FacilityLongitude:-105};
  const parks = [park];
  globalThis.fetch = async url => Response.json(String(url).includes('/facilities?') ? {RECDATA:parks}
    : String(url).includes('/availability/') ? {campsites:{1:{availabilities:{'2026-12-31T00:00:00Z':'Available'}}}}
    : {RECDATA:[{CampsiteID:1}]});
  const get = async path => (await worker.fetch(new Request('https://mock.invalid'+path),{RIDB_KEY:'mock'}, {waitUntil(){}})).json();
  const match = '/rg/match?lat=39&lon=-105&name=';
  assert.equal((await get(match+'Oak%20Campground')).id,null);
  assert.equal((await get(match+'Pine')).id,'1');
  parks.push({...park,FacilityID:2});
  assert.equal((await get(match+'Pine')).id,null);
  const data = await get('/rg/campground/1?start=2026-12-31&nights=2&len=45.4');
  assert.equal(data.sites[0].open,null);
});
test('Campflare: walk-up and not-yet-released stay unknown, a reserved night means full', async () => {
  const P = adapters.RVProviders;
  P.helper.caps = {campflare:true};
  const run = async av => { P.helper.call = async path => path.includes('/availability') ? [{campsite_id:1,availability:av}] : [{id:1,max_trailer_length:55}];
    return (await P.report({cf:{id:1}}, {start:'2026-12-31',nights:2}, {trailerFt:45.4})).sites[0].open; };
  assert.equal(await run({'2026-12-31':'available','2027-01-01':'available'}), true);
  assert.equal(await run({'2026-12-31':'available','2027-01-01':'first-come-first-serve'}), null);
  assert.equal(await run({'2026-12-31':'available','2027-01-01':'not-yet-released'}), null);
  assert.equal(await run({'2026-12-31':'available','2027-01-01':'reserved'}), false);
  assert.equal(await run({'2026-12-31':'closed'}), false);
});
test('arrival includes the drive in: 4 h plus 25 min is 265 min', () => {
  assert.equal(Math.round(C.arrivalHours(4, 25) * 60), 265);
  assert.equal(C.arrivalHours(4, undefined), 4);
});
test('confirmed places rank above unconfirmed ones, whatever the score', () => {
  const r = C.rankStops([{id:'u',fitState:'fits',live:null,offMi:0,wxLevel:0,sunMin:300,hookups:3,pull:true},{id:'c',fitState:'tight',live:true,offMi:12,wxLevel:1,sunMin:5}]);
  assert.deepEqual(r.map(x=>x.id),['c','u']);
});
