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
