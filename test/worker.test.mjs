import w from '../worker/worker.js';
import assert from 'assert';
const store=new Map();
globalThis.caches={default:{match:async k=>store.get(k.url)?.clone(),put:async(k,r)=>store.set(k.url,r)}};
const calls=[];
globalThis.fetch=async(u,o)=>{u=String(u);calls.push(u);
 if(u.includes('/facilities?'))return Response.json({RECDATA:[{FacilityID:111,FacilityName:'Other Thing',FacilityTypeDescription:'Facility',FacilityLatitude:39,FacilityLongitude:-105},{FacilityID:232447,FacilityName:'Bar Campground',FacilityTypeDescription:'Campground',FacilityLatitude:39.01,FacilityLongitude:-105.01,Reservable:true}]});
 if(u.includes('/campsites?')){return Response.json({RECDATA:[
  {CampsiteID:1,CampsiteName:'A01',Loop:'A',PERMITTEDEQUIPMENT:[{EquipmentName:'Fifth Wheel',MaxLength:50},{EquipmentName:'Tent',MaxLength:0}],ATTRIBUTES:[{AttributeName:'Driveway Entry',AttributeValue:'Pull-Through'},{AttributeName:'Electricity Hookup',AttributeValue:'50'}]},
  {CampsiteID:2,CampsiteName:'A02',Loop:'A',PERMITTEDEQUIPMENT:[{EquipmentName:'Trailer',MaxLength:30}]},
  {CampsiteID:3,CampsiteName:'B01',Loop:'B',ATTRIBUTES:[{AttributeName:'Max Vehicle Length',AttributeValue:'60'}]},
  {CampsiteID:4,CampsiteName:'B02',Loop:'B'}],METADATA:{RESULTS:{TOTAL_COUNT:4}}});}
 if(u.includes('/media'))return Response.json({RECDATA:[{Title:'Campground Map',URL:'https://cdn.recreation.gov/map.jpg'},{Title:'Lake',URL:'https://x/lake.jpg'}]});
 if(u.includes('/availability/campground/')){const a=(s)=>({'2026-12-31T00:00:00Z':s,'2027-01-01T00:00:00Z':s});
   const jan=u.includes('2027-01');return Response.json({campsites:{
   '1':{availabilities:jan?{'2027-01-01T00:00:00Z':'Available'}:{'2026-12-31T00:00:00Z':'Available'}},
   '2':{availabilities:jan?{'2027-01-01T00:00:00Z':'Available'}:{'2026-12-31T00:00:00Z':'Available'}},
   '3':{availabilities:jan?{'2027-01-01T00:00:00Z':'Reserved'}:{'2026-12-31T00:00:00Z':'Available'}},
   '4':{availabilities:jan?{'2027-01-01T00:00:00Z':'Available'}:{'2026-12-31T00:00:00Z':'Available'}}}});}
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
assert.deepEqual(d.counts,{sites:4,open:3,openFit:1,openUnknownFit:1});
assert.equal((await go('/cf/search'))[0],404);
const [s3,e]=await go('/rg/campground/1?start=bad');assert.equal(s3,400);
console.log('upstream calls',calls.length,'(second run should hit cache)');const n=calls.length;await go('/rg/campground/232447?start=2026-12-31&nights=2&len=45.4');console.log('new calls',calls.length-n);
console.log('WORKER OK');
