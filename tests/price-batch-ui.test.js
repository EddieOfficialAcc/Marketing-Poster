import test from 'node:test';
import assert from 'node:assert/strict';
import {moveSlot,planIssues,renderAllocation,renderBatchList,latestOnly,batchListFailed,OUT,NEW} from '../src/price-batch-ui.js';
const slot=(row,end='2026-12-03',hero=false)=>({row,start:'2026-11-20',end,hero,promo:'酒',notices:[],record:{name:`商品${row}`,price:'79',quantity:'1',code:`WI-${row}`}});
const batch=()=>({id:'b',filename:'Cycle 21.xlsb',created_by_name:'陳採購',created_at:'2026-12-03T00:00:00Z',skipped:[],
 slots:{5:slot(5),6:slot(6),7:slot(7,'2026-11-21')},plan:{posters:[{id:'p1',name:'酒',material:'',slots:['5','6']},{id:'p2',name:'快完',material:'',slots:['7']}],excluded:[]}});
test('marketing moves products between posters, to a new poster or off the poster',()=>{
 const b=batch();
 moveSlot(b.plan,'6',NEW,'聖誕');assert.deepEqual(b.plan.posters.map(p=>[p.name,p.slots]),[['酒',['5']],['快完',['7']],['聖誕',['6']]]);
 moveSlot(b.plan,'5',OUT);assert.deepEqual([b.plan.posters[0].slots,b.plan.excluded],[[],['5']]);
 moveSlot(b.plan,'5','p2');assert.deepEqual([b.plan.posters[1].slots,b.plan.excluded],[['7','5'],[]]);
});
test('a poster mixing promotion periods or over 18 slots cannot be confirmed',()=>{
 const b=batch();moveSlot(b.plan,'7','p1');
 assert.match(planIssues(b.plan,b.slots).join(),/推廣日期不同/);
 const html=renderAllocation(b,{materials:[{id:'a2',name:'A2 海報'}]});
 assert.match(html,/data-pb-confirm disabled/);assert.match(html,/pb-bad/);assert.match(html,/A2 至優價/);
 b.plan.posters[0].slots=Array.from({length:19},(_,i)=>String(i));b.slots=Object.fromEntries(b.plan.posters[0].slots.map(k=>[k,slot(k)]));
 assert.match(planIssues(b.plan,b.slots).join(),/最多 18 格/);
 const ok=batch();assert.deepEqual(planIssues(ok.plan,ok.slots),[]);assert.match(renderAllocation(ok),/確認並建立 2 個海報任務/);
});
test('purchasers see their pending price sheet waiting for marketing',()=>{
 const list=[{id:'b',status:'pending',filename:'C21.xlsb',created_by:'buyer',created_by_name:'陳採購',slotCount:99,posterCount:10}];
 assert.match(renderBatchList(list,{canAllocate:false,user:{username:'buyer'}}),/等待市場部分配/);
 assert.match(renderBatchList(list,{canAllocate:true,user:{username:'mkt'}}),/data-pb-open="b"/);
 assert.equal(renderBatchList([{...list[0],status:'confirmed'}],{canAllocate:true,user:{}}),'');
});
test('purchasers edit names, brands and Hero in the confirmation and the overrides drive the preview',async()=>{
 const {setOverride}=await import('../src/price-batch-ui.js');
 const b=batch();b.slots[5].items=[{code:'WI-5',name:'紅酒A'},{code:'WI-9',name:'紅酒B'}];b.slots[5].aiName=true;
 setOverride(b.plan,'5','name','紅酒精選');setOverride(b.plan,'6','hero',true);
 const html=renderAllocation(b,{purchaser:true});
 assert.match(html,/data-ov-name="5" value="紅酒精選"/);assert.match(html,/data-ov-hero="6" checked/);
 assert.match(html,/名稱由 AI 建議/);assert.match(html,/Hero 1 格（放大在第一行）/);assert.doesNotMatch(html,/data-pb-confirm/);
});

test('more posters than the server accepts is flagged before submitting',()=>{
 const slots={},posters=[];
 for(let i=0;i<61;i++){slots[`s${i}`]={start:'2026-11-20',end:'2026-12-03',row:i+2,record:{name:`餅乾${i}`}};posters.push({id:`p${i}`,name:`海報${i}`,material:'',slots:[`s${i}`]});}
 assert.match(planIssues({posters,excluded:[]},slots).join(),/61 張海報.*最多 60 張/);
 assert.deepEqual(planIssues({posters:posters.slice(0,60),excluded:[]},slots),[]);
});

test('an over-long name or brand blocks confirming instead of being cut',()=>{
 const slots={a:{row:5,start:'2026-11-20',end:'2026-12-03',record:{name:'餅'.repeat(101),brand:''}}};
 assert.match(planIssues({posters:[{id:'p',name:'海報',slots:['a']}],excluded:[]},slots).join(),/第 5 行的商品名稱有 101 字/);
});

test('an older list response that arrives late is ignored',async()=>{
 const request=latestOnly();let finishOld;
 const old=request(new Promise(resolve=>{finishOld=resolve;}));
 const fresh=await request(Promise.resolve([]));
 finishOld([{id:'gone'}]);
 assert.equal(fresh.stale,false);assert.equal((await old).stale,true);
 assert.equal((await request(Promise.reject(new Error('請求逾時')))).error.message,'請求逾時');
});

test('a failed refresh keeps the last list and says so',()=>{
 const shown=batchListFailed('<h2>待分配改價表（1）</h2>','請求逾時');
 assert.match(shown,/未能更新（請求逾時）/);assert.match(shown,/待分配改價表（1）/);
 assert.equal((batchListFailed(shown,'再次逾時').match(/pb-stale/g)||[]).length,1);   // 不會疊加提示
 assert.doesNotMatch(batchListFailed('','逾時'),/上次載入/);
});
