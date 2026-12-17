const C=require('../core.js');const assert=require('assert');
// straight line east along lat 39, 600 points ~1km apart, 60 steps each 10 pts at 90s/km(~40mph)
const coords=[];for(let i=0;i<600;i++)coords.push([-100+i*0.01161,39]);
const steps=[];for(let s=0;s<60;s++)steps.push({duration:900,way_points:[s*10,(s+1)*10-(s==59?1:0)]});
steps[59].way_points=[590,599];
const tl=C.buildTimeline(coords,steps);
assert(Math.abs(tl.time[599]-54000)<1, tl.time[599]);
for(let i=1;i<600;i++)assert(tl.time[i]>=tl.time[i-1]);
const bands=C.makeBands([3,4,5]);
const start=C.nearestIndex(coords,[-99.5,39.001]).index; console.log('startIdx',start);
const win=C.windowIndices(tl.time,start,bands,1.0);console.log('win',win, tl.time[win.a]/3600-tl.time[start]/3600, tl.time[win.b]/3600-tl.time[start]/3600);
const rig={trailerFt:45.4,totalFt:65,heightFt:13.5,widthFt:8.5,weightLb:31000};
const ptAt=h=>coords[C.indexAtTime(tl.time,tl.time[start]+h*3600)];
const els=[
 {type:'node',id:1,lat:39.05,lon:ptAt(3)[0],tags:{tourism:'camp_site',name:'Foo State Park',maxlength:'50 ft'}},
 {type:'way',id:2,center:{lat:39.02,lon:ptAt(4.1)[0]},tags:{tourism:'caravan_site',name:'Town KOA Journey'}},
 {type:'node',id:3,lat:39.0,lon:ptAt(4.9)[0],tags:{tourism:'camp_site',name:'Bar CG',operator:'USDA Forest Service',maxlength:'32'}},
 {type:'node',id:4,lat:39.0,lon:ptAt(1)[0],tags:{tourism:'camp_site',name:'Too close'}},
 {type:'node',id:5,lat:39.0,lon:ptAt(5.2)[0],tags:{tourism:'camp_site',caravans:'no',name:'Tents'}},
];
const r=C.placeResults(els,coords,tl.time,{a:start,b:599},start,bands,1.0,rig);
console.log(r.map(x=>[x.name,x.kind,x.band,x.fit.state,x.fit.note,x.hrs.toFixed(2),x.offMi.toFixed(1)]));
assert.equal(r.length,4);assert.equal(r[0].kind,'State park');assert.equal(r[1].kind,'KOA');assert.equal(r[2].kind,'Federal');assert.equal(r[2].fit.state,'short');
assert.equal(C.lenFt("12.2").toFixed(0),'40');assert.equal(C.lenFt("40'"),40);assert.equal(C.lenFt("45 ft"),45);
const b=C.orsBody([-1,2],[3,4],rig,true);console.log(JSON.stringify(b.options));
const q=C.overpassQuery(C.sample(coords,win.a,win.b,3000),16000);console.log(q.length,q.slice(0,160));
// pace 1.2: bands shift earlier on route
const w2=C.windowIndices(tl.time,start,bands,1.2);console.log('pace win',(tl.time[w2.b]-tl.time[start])/3600);
console.log(C.fmtHrs(3.95));console.log('ALL OK');
{
const C2=require('../core.js');const assert=require('assert');
assert(Math.abs(C2.bearing([0,0],[1,0])-90)<0.5);assert(Math.abs(C2.bearing([0,0],[0,1]))<0.5);
assert(Math.abs(C2.crosswind(40,180,90)-40)<0.01);assert(C2.crosswind(40,90,90)<0.01);
const co=[];for(let i=0;i<100;i++)co.push([-100+i*0.01,39]);const ti=co.map((_,i)=>i*360);
const wp=C2.weatherPoints(co,ti,0,1,1,24);console.log('wpts',wp.map(p=>p.hrs.toFixed(1)+'@'+Math.round(p.heading)).join(' '));
assert.equal(wp.length,11);assert(Math.abs(wp[3].heading-90)<1);
assert.equal(C2.rateWeather({crossGust:42,gust:45,snow:0,precip:0,temp:50}).level,2);
assert.equal(C2.rateWeather({crossGust:10,gust:15,snow:0,precip:0.02,temp:31}).level,2);
assert.equal(C2.rateWeather({crossGust:10,gust:15,snow:0,precip:0,temp:60,vis:20000}).level,0);
console.log('WEATHER OK');
}
{
const C3=require('../core.js');const assert=require('assert');
const sq={type:'Polygon',coordinates:[[[0,0],[2,0],[2,2],[0,2],[0,0]],[[0.5,0.5],[1,0.5],[1,1],[0.5,1],[0.5,0.5]]]};
assert(C3.inGeom([1.5,1.5],sq));assert(!C3.inGeom([0.7,0.7],sq));assert(!C3.inGeom([3,1],sq));
assert(C3.inGeom([5.5,5.5],{type:'MultiPolygon',coordinates:[sq.coordinates,[[[5,5],[6,5],[6,6],[5,6],[5,5]]]]}));
console.log('POLY OK');
}
{const C4=require('../core.js');const assert=require('assert');const o=C4.offset([-100,39],90,10000);assert(Math.abs(C4.hav([-100,39],o)-10000)<5);assert(Math.abs(C4.bearing([-100,39],o)-90)<0.5);console.log('OFFSET OK');}
{const C5=require('../core.js');const assert=require('assert');
const co=[];for(let i=0;i<101;i++)co.push([-100+i*0.0116,39]);const tl=C5.buildTimeline(co,[{duration:3600,way_points:[0,10]},{duration:3600,way_points:[10,60]},{duration:3600,way_points:[60,80]},{duration:3600,way_points:[80,100]}]);
const st=[{name:'Main St',instruction:'Head east',wp:[0,10]},{name:'I 70',instruction:'Merge onto I 70',wp:[10,60]},{name:'-',instruction:'Continue',wp:[60,80]},{name:'US 40',instruction:'Take exit',wp:[80,100]}];
const rs=C5.roadSummary(st,tl.time,tl.dist,0,1);console.log('roads',rs.map(r=>r.name+':'+r.miles.toFixed(1)+'mi '+r.hStart.toFixed(1)+'-'+r.hEnd.toFixed(1)).join(' | '));
assert.deepEqual(rs.map(r=>r.name),['Main St','I 70','US 40']);assert(Math.abs(rs[1].hEnd-3)<0.01);
const bx=C5.routeBoxes(co,0,100,50000,1500);assert(bx.length>=2);bx.forEach(b=>{const w=(b.max_longitude-b.min_longitude)*86, h=(b.max_latitude-b.min_latitude)*111;assert(w*h<10000,'box too big');});
console.log('ROADS OK',bx.length,'boxes');}
{const C6=require('../core.js');const assert=require('assert');
assert.equal(C6.classifyPoi({highway:'rest_area'}),'rest');assert.equal(C6.classifyPoi({amenity:'fuel',brand:"Love's"}),'truck');assert.equal(C6.classifyPoi({amenity:'fuel',hgv:'yes'}),'truck');
assert.equal(C6.classifyPoi({amenity:'fuel',brand:'Shell'}),'fuel');assert.equal(C6.classifyPoi({amenity:'fast_food'}),'food');assert.equal(C6.classifyPoi({amenity:'sanitary_dump_station'}),'dump');
assert.equal(C6.classifyPoi({amenity:'fuel',name:'Petro Stopping Center'}),'truck');
const q=C6.poiQuery([{min_latitude:39,min_longitude:-100,max_latitude:39.1,max_longitude:-99.9}]);assert(q.includes('rest_area|services'));assert(q.includes('camp_site|caravan_site'));assert.equal(C6.classifyPoi({tourism:'caravan_site'}),'camp');assert.equal(C6.classifyPoi({tourism:'camp_site',caravans:'no'}),null);assert.equal(C6.classifyPoi({tourism:'camp_site'}),'camp');console.log('POI OK');}

// v31: outside review regressions
{const co=[[-105,39],[-104.5,39],[-104,39]];
 const bad=C.buildTimeline(co,[{way_points:[0,1]},{way_points:[1,2]}],3600);   // HERE steps without durations
 assert.ok(bad.time.every(Number.isFinite),'no NaN');assert.equal(bad.time[0],0);assert.ok(Math.abs(bad.time[1]-1800)<5);assert.equal(Math.round(bad.time[2]),3600);assert.equal(bad.approx,true);
 assert.throws(()=>C.buildTimeline(co,[{way_points:[0,2]}],undefined));
 const good=C.buildTimeline(co,[{duration:600,way_points:[0,1]},{duration:3000,way_points:[1,2]}],3600);assert.equal(good.time[1],600);assert.equal(good.time[2],3600);assert.equal(good.approx,false);
 assert.ok(Math.abs(C.lenFt("45'11\"")-45.9167)<0.01);assert.ok(Math.abs(C.lenFt("45 ft 6 in")-45.5)<0.01);assert.equal(C.lenFt("45'"),45);
 const rg={trailerFt:45.4};
 assert.equal(C.fit({maxlength:"45 ft"},rg).state,'short');assert.equal(C.fit({maxlength:"46 ft"},rg).state,'tight');assert.equal(C.fit({maxlength:"48 ft"},rg).state,'fits');assert.equal(C.fit({maxlength:"45'11\""},rg).state,'tight');
 console.log('REVIEW FIXES OK');}

// v32: sunset, ranking, fuel
{const s=C.sunTimes(39.74,-104.99,Date.UTC(2026,11,16,20));const want=Date.UTC(2026,11,16,23,36);assert.ok(Math.abs(s.set-want)<4*60e3,'Denver sunset '+new Date(s.set).toISOString());
 const h=C.sunTimes(38.88,-99.33,Date.UTC(2026,5,21,20));assert.ok(Math.abs(h.set-Date.UTC(2026,5,22,2,6))<5*60e3,'Hays June sunset '+new Date(h.set).toISOString());
 assert.equal(C.sunTimes(80,0,Date.UTC(2026,11,21,12)),null);
 const r=C.rankStops([{id:'short',fitState:'short',live:true,offMi:0},{id:'a',fitState:'fits',live:true,offMi:1,wxLevel:0,sunMin:90,hookups:3,pull:true},{id:'b',fitState:'unknown',live:null,offMi:1,wxLevel:null,sunMin:null},{id:'bad',fitState:'fits',live:true,offMi:0,critOnWayIn:1}],{duskMin:60});
 assert.deepEqual(r.map(x=>x.id),['a','b']);
 {const q=C.rankStops([{id:'full',fitState:'fits',live:false,offMi:0,wxLevel:0,sunMin:200,hookups:3,pull:true},{id:'storm',fitState:'fits',live:true,offMi:0,wxLevel:2},{id:'unk',fitState:'fits',live:null,offMi:0,wxLevel:0,sunMin:200,hookups:3,pull:true},{id:'ok',fitState:'tight',live:true,offMi:9,wxLevel:1,sunMin:10}],{duskMin:60});assert.deepEqual(q.map(x=>x.id),['ok','unk'],'sold out and storm excluded, confirmed above unknown');}
 assert.equal(C.fit({'maxlength:motorhome':'50 ft'},{trailerFt:45.4}).state,'unknown');assert.equal(C.fit({'maxlength:motorhome':'50 ft','maxlength:trailer':'40 ft'},{trailerFt:45.4}).state,'short');assert.ok(r[1].why.every(w=>w[0]!=='ok'),'unknown never shows as ok');
 const f=C.fuelRange({tankGal:48,mpg:10,pct:50,reservePct:20,drivenMi:44});assert.equal(Math.round(f.toReserveMi),100);assert.equal(C.fuelRange({tankGal:0,mpg:10,pct:50}),null);
 console.log('STOP+FUEL OK');}
