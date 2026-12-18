import w from '../worker/worker.js';
import assert from 'assert';
import { encode as fenc } from '../worker/flexpoly.js';
import C from '../core.js';
const store=new Map();
globalThis.caches={default:{match:async k=>store.get(k.url)?.clone(),put:async(k,r)=>store.set(k.url,r)}};
const calls=[];
globalThis.fetch=async(u,o)=>{u=String(u);calls.push(u);
 if(u.includes('/facilities?'))return Response.json({RECDATA:[{FacilityID:111,FacilityName:'Other Thing',FacilityTypeDescription:'Facility',FacilityLatitude:39,FacilityLongitude:-105},{FacilityID:232447,FacilityName:'Bar Campground',FacilityTypeDescription:'Campground',FacilityLatitude:39.01,FacilityLongitude:-105.01,Reservable:true}]});
 if(u.includes('/campsites?')){return Response.json({RECDATA:[
  {CampsiteID:1,CampsiteName:'A01',Loop:'A',PERMITTEDEQUIPMENT:[{EquipmentName:'Fifth Wheel',MaxLength:50},{EquipmentName:'Tent',MaxLength:0}],ATTRIBUTES:[{AttributeName:'Driveway Entry',AttributeValue:'Pull-Through'},{AttributeName:'Electricity Hookup',AttributeValue:'50'}]},
  {CampsiteID:2,CampsiteName:'A02',Loop:'A',PERMITTEDEQUIPMENT:[{EquipmentName:'Trailer',MaxLength:30}]},
  {CampsiteID:3,CampsiteName:'B01',Loop:'B',ATTRIBUTES:[{AttributeName:'Max Vehicle Length',AttributeValue:'60'}]},
  {CampsiteID:4,CampsiteName:'B02',Loop:'B'},
  {CampsiteID:5,CampsiteName:'C01',PERMITTEDEQUIPMENT:[{EquipmentName:'Fifth Wheel',MaxLength:35},{EquipmentName:'RV/Motorhome',MaxLength:50}]},
  {CampsiteID:6,CampsiteName:'C02',PERMITTEDEQUIPMENT:[{EquipmentName:'RV/Motorhome',MaxLength:50},{EquipmentName:'Tent',MaxLength:0}]}],METADATA:{RESULTS:{TOTAL_COUNT:6}}});}
 if(u.includes('/media'))return Response.json({RECDATA:[{Title:'Campground Map',URL:'https://cdn.recreation.gov/map.jpg'},{Title:'Lake',URL:'https://x/lake.jpg'}]});
 if(u.includes('/availability/campground/')){const a=(s)=>({'2026-12-31T00:00:00Z':s,'2027-01-01T00:00:00Z':s});
   const jan=u.includes('2027-01');return Response.json({campsites:{
   '1':{availabilities:jan?{'2027-01-01T00:00:00Z':'Available'}:{'2026-12-31T00:00:00Z':'Available'}},
   '2':{availabilities:jan?{'2027-01-01T00:00:00Z':'Available'}:{'2026-12-31T00:00:00Z':'Available'}},
   '3':{availabilities:jan?{'2027-01-01T00:00:00Z':'Reserved'}:{'2026-12-31T00:00:00Z':'Available'}},
   '4':{availabilities:jan?{'2027-01-01T00:00:00Z':'Available'}:{'2026-12-31T00:00:00Z':'Available'}}}});}
 if(u.includes('/traffic/incidents/details')){globalThis.ttHdr=o&&o.headers;return Response.json({incidents:[{type:'Feature',geometry:{type:'LineString',coordinates:[[-105,39],[-105.01,39]]},properties:{id:'x1',magnitudeOfDelay:3,delayInSeconds:600,events:[{description:'Accident'}],roadNumbers:['I-70']}}]});}
 if(u.includes('/search/2/poiCategories.json'))return Response.json({poiCategories:[{id:7311,name:'Petrol Station',synonyms:[]},{id:7358,name:'Truck Stop',synonyms:[]},{id:7395,name:'Rest Area',synonyms:[]},{id:7315,name:'Restaurant',synonyms:[]},{id:7315015,name:'Fast Food',synonyms:[]},{id:7359,name:'Weigh Station',synonyms:['Weigh Scales']}]});
 if(u.includes('/search/2/searchAlongRoute/')){globalThis.sar=(globalThis.sar||[]);globalThis.sar.push([u,o.method,o.body]);return Response.json({results:[{poi:{name:'X'},position:{lat:39,lon:-105},detourTime:60}]});}
 if(u.includes('router.hereapi.com')){globalThis.hereU=(globalThis.hereU||[]);globalThis.hereU.push(u);
   if(u.includes('flammable%2Cgas'))return Response.json({title:'Malformed request',cause:'bad shippedHazardousGoods'},{status:400});
   const pl=fenc({precision:5,thirdDim:0,thirdDimPrecision:0,polyline:[[39,-105],[39,-104.5],[39.2,-104]]});
   return Response.json({routes:[{sections:[{polyline:pl,summary:{length:90000,duration:3600},notices:[{code:'violatedVehicleRestriction',severity:'critical',title:'Violated vehicle restriction.',details:[{type:'restriction',maxHeight:390}]},{code:'violatedAvoidDirtRoad',severity:'critical',title:'Violated avoid dirt road.'}],
     spans:[{offset:0,routeNumbers:[{value:'I-70'}],notices:[0]},{offset:1,names:[{value:'Main St'}]}]}]}]});}
 if(u.includes('/traffic/tile/flow/'))return new Response(new Uint8Array([137,80,78,71]),{headers:{'Content-Type':'image/png'}});
 return new Response('nope',{status:404});};
const env={RIDB_KEY:'k',APP_TOKEN:'tok',ALLOWED_ORIGIN:'https://bert68ku.github.io'};
const ctx={waitUntil(){}};
const go=async(path,h={})=>{const r=await w.fetch(new Request('https://h.dev'+path,{headers:{Origin:'https://bert68ku.github.io','X-App-Token':'tok',...h}}),env,ctx);return [r.status,await r.json(),r.headers.get('access-control-allow-origin')];};
console.log(await go('/health'));
assert.equal((await go('/health',{'X-App-Token':'bad'}))[0],401);
assert.equal((await go('/health',{Origin:'https://evil.com'}))[0],403);
const [s1,m]=await go('/rg/match?lat=39.01&lon=-105.01&name=Bar%20CG');console.log(m);assert.equal(m.id,'232447');
const [s2,d]=await go('/rg/campground/232447?start=2026-12-31&nights=2&len=45.4');
console.log(s2,d.counts,d.maps,d.sites.map(x=>[x.name,x.maxFt,x.open,x.fits,x.pullThrough,x.hookups.join()]));
assert.deepEqual(d.counts,{sites:6,open:3,openFit:1,openUnknownFit:1});
{const c1=d.sites.find(x=>x.name==='C01'),c2=d.sites.find(x=>x.name==='C02');assert.equal(c1.maxFt,35,'fifth wheel limit, not motorhome');assert.equal(c1.fits,false);assert.equal(c2.towable,false);assert.equal(c2.fits,false);}
assert.equal((await go('/rg/match?lat=39.03&lon=-105.03&name=Totally%20Different'))[1].id,null,'no weak match');
assert.equal((await go('/rg/match?lat=39.03&lon=-105.03&name=Oak%20Campground'))[1].id,null,'the word Campground alone is not a match');
assert.equal((await go('/cf/search'))[0],404);
const [s3,e]=await go('/rg/campground/1?start=bad');assert.equal(s3,400);
console.log('upstream calls',calls.length,'(second run should hit cache)');const n=calls.length;await go('/rg/campground/232447?start=2026-12-31&nights=2&len=45.4');console.log('new calls',calls.length-n);
env.TOMTOM_KEY='ttk';
const [ti,tj]=await go('/tt/incidents?bbox=-105.1,38.9,-104.9,39.1');assert.equal(ti,200);assert.equal(tj.incidents[0].properties.id,'x1');assert.equal(globalThis.ttHdr['TomTom-Api-Key'],'ttk');assert.ok(globalThis.ttHdr.Attributes.startsWith('incidents(type,geometry'));
assert.equal((await go('/tt/incidents?bbox=bad'))[0],400);
const tr=await w.fetch(new Request('https://h.dev/tt/flow/6/13/24.png?t=tok',{headers:{Origin:'https://bert68ku.github.io'}}),env,ctx);assert.equal(tr.status,200);assert.equal(tr.headers.get('content-type'),'image/png');
const tr2=await w.fetch(new Request('https://h.dev/tt/flow/6/13/24.png?t=nope'),env,ctx);assert.equal(tr2.status,401);
const tr3=await w.fetch(new Request('https://h.dev/health?t=tok'),env,ctx);assert.equal(tr3.status,401,'token in query only allowed for tiles');
assert.ok(calls.some(c=>c.includes('/traffic/tile/flow/6/13/24.png?apiVersion=1&style=light&tileSize=256&key=ttk')));
{const r=await w.fetch(new Request('https://h.dev/tt/along',{method:'POST',headers:{Origin:'https://bert68ku.github.io','X-App-Token':'tok','Content-Type':'application/json'},body:JSON.stringify({points:[[-105,39],[-104,39.5]],kinds:['fuel','food','weigh','repair']})}),env,ctx);const j=await r.json();
assert.equal(r.status,200);assert.deepEqual(j.kinds.map(k=>k.kind),['fuel','food','weigh']);assert.equal(j.kinds[0].results[0].poi.name,'X');
const f=globalThis.sar.find(x=>x[0].includes('categorySet=7315015'));assert.ok(f,'fast food child id');assert.equal(f[1],'POST');assert.deepEqual(JSON.parse(f[2]).route.points[0],{lat:39,lon:-105});assert.ok(f[0].includes('maxDetourTime=900'));console.log('ALONG OK');}
console.log('TOMTOM OK');
{env.HERE_KEY='hk';const body=C.orsBody([-105,39],[-104,39.2],{heightFt:13.5,widthFt:8.5,totalFt:65,weightLb:31000,trailerFt:45.4},true);
const r=await w.fetch(new Request('https://h.dev/here/route',{method:'POST',headers:{Origin:'https://bert68ku.github.io','X-App-Token':'tok','Content-Type':'application/json'},body:JSON.stringify(body)}),env,ctx);const j=await r.json();
assert.equal(r.status,200,JSON.stringify(j));const last=globalThis.hereU.pop();console.log(decodeURIComponent(last).replace(/apiKey=\w+/,''));
assert.ok(last.includes('vehicle%5Bheight%5D=412'));assert.ok(/shippedHazardousGoods\]=flammable(&|$)/.test(decodeURIComponent(last)));assert.ok(decodeURIComponent(last).includes('avoid[features]=dirtRoad'));assert.equal(j.request.avoidDirt,true);
const pr=C.parseOrs(j);assert.ok(pr.time.every(Number.isFinite),'HERE timeline has no NaN');assert.equal(Math.round(pr.time[pr.time.length-1]),3600);assert.ok(decodeURIComponent(last).includes('spans=notices,names,routeNumbers,duration'));assert.equal(pr.coords.length,3);assert.equal(pr.summary.duration,3600);assert.deepEqual(pr.steps.map(s=>s.name),['I-70','Main St']);
assert.equal(j.notices[0].details[0].maxHeight,390);assert.deepEqual(j.notices[0].at,[-105,39]);assert.equal(j.notices[0].located,true);assert.equal(j.notices[0].path.length,2);assert.equal(j.notices[1].code,'violatedAvoidDirtRoad');assert.equal(j.notices[1].located,false);
assert.equal((await go('/health'))[1].here,true);console.log('HERE OK');}
console.log('WORKER OK');
