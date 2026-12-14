// 端到端：在真實瀏覽器走主流程（登入 → 任務列表 → 開始製作 → 完成海報交採購確認 → 打開編輯器），
// 檢查沒有頁面錯誤、崩潰或伺服器錯誤。執行：npm run e2e（需要本機 Chrome 及後端 Python 依賴）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {deflateSync,crc32} from 'node:zlib';
import {startStack,watch,login} from './harness.mjs';

const SHEET='活動名稱,商品名稱,規格,優惠總價,優惠件數,開始日期,結束日期,適用門店\n'+
 '雙十一至優價,商品A,100克,20,1,2026-11-20,2026-11-30,全線分店\n雙十一至優價,商品B,200克,36,2,2026-11-20,2026-11-30,全線分店\n';

function png(width,height,[r,g,b]=[230,60,50]){
 const chunk=(type,data)=>{const head=Buffer.alloc(8);head.writeUInt32BE(data.length);head.write(type,4);
  const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type),data])));return Buffer.concat([head,data,crc]);};
 const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(width);ihdr.writeUInt32BE(height,4);ihdr.set([8,2,0,0,0],8);
 const row=Buffer.alloc(1+width*3);for(let x=0;x<width;x++)row.set([r,g,b],1+x*3);
 const raw=Buffer.concat(Array.from({length:height},()=>row));
 return 'data:image/png;base64,'+Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]).toString('base64');
}

// 海報資料用頁面自己的程式建立（defaultProject、productNode），與編輯器存檔的格式相同。
async function savePoster(page,base,campaignId){
 const poster=png(1800,2560),image=png(64,80,[40,120,200]);
 return page.evaluate(async({campaignId,poster,image})=>{
  const {defaultProject,productNode}=await import('/src/model.js');
  const project=defaultProject();
  project.campaign={...project.campaign,name:'雙十一至優價',start:'2026-11-20',end:'2026-11-30',stores:'全線分店'};
  project.products=[{id:'a',name:'商品A',sku:'A1',spec:'100克',imageUrl:image},{id:'b',name:'商品B',sku:'B2',spec:'200克',imageUrl:image}];
  project.nodes=project.products.map((product,i)=>({...productNode(product,i),price:i?'36':'20',quantity:i?2:1}));
  const r=await fetch('/api/archives',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({campaignId,latestOnly:true,poster,project})});
  return {status:r.status,text:await r.text()};
 },{campaignId,poster,image});
}

let stack;
test.before(async()=>{stack=await startStack();});
test.after(async()=>{await stack?.stop();});

test('task list, round confirmation and the editor run in a real browser without errors',{timeout:180000},async()=>{
 const context=await stack.browser.newContext({viewport:{width:1400,height:900}});
 const page=await context.newPage(),problems=watch(page);
 await login(page,stack.base,stack.password);
 await page.waitForSelector('.wf-table');

 const created=await page.request.post(`${stack.base}/api/workflow?filename=s.csv`,{data:SHEET,headers:{'content-type':'text/csv'}});
 assert.equal(created.status(),200,await created.text());
 const {campaign_id:cid,code}=await created.json();
 await page.reload();await page.waitForSelector(`[data-open="${cid}"]`);

 // 詳情：開始製作
 await page.click(`a[data-open="${cid}"]`);
 await page.waitForSelector('#wf-drawer:not([hidden]) [data-action="claim"]');
 await page.click('[data-action="claim"]');
 await page.waitForFunction(()=>/第一輪|待市場部完成海報/.test(document.querySelector('#wf-drawer')?.textContent||''));

 // 海報預覽（市場部在編輯器生成）以 API 保存，再在詳情按「完成海報，交採購確認」
 const saved=await savePoster(page,stack.base,cid);
 assert.equal(saved.status,200,saved.text);
 await page.reload();await page.click(`a[data-open="${cid}"]`);
 await page.waitForSelector('#wf-drawer:not([hidden]) [data-action="confirm_round"]');
 await page.click('#wf-drawer [data-action="confirm_round"]');
 await page.waitForFunction(()=>/待採購組長確認/.test(document.querySelector('.wf-table')?.textContent||''),null,{timeout:20000});
 const item=await (await page.request.get(`${stack.base}/api/workflow/${cid}`)).json();
 assert.equal(item.progress.current,'leads');
 assert.ok(!item.actions.includes('submit_review'),'舊流程按鈕不可再出現');

 // 編輯器：直接開啟任務連結，頁面要能載入且不崩潰
 await page.goto(`${stack.base}/#edit=${cid}`);
 await page.reload();                                         // 只改 # 不會重新載入頁面：模擬在新分頁開啟連結
 await page.waitForFunction(()=>document.body.classList.contains('view-editor')&&!document.body.classList.contains('opening-task'),null,{timeout:60000});
 await page.waitForTimeout(3000);
 const heap=await page.evaluate(()=>performance.memory?Math.round(performance.memory.usedJSHeapSize/1048576):0);
 assert.ok(heap<1500,`編輯器記憶體用量過高：${heap} MB`);
 assert.match(await page.textContent('body'),new RegExp(code));

 assert.deepEqual(problems,[]);
 await context.close();
});

test('the page reports an earlier crash to the server on the next load',{timeout:60000},async()=>{
 const context=await stack.browser.newContext();
 const page=await context.newPage();
 await login(page,stack.base,stack.password);
 await page.waitForSelector('.wf-table');
 // 模擬上次崩潰：崩潰時不會觸發 pagehide，記錄留在分頁的 sessionStorage；下一頁開始時放入同樣的記錄。
 await page.addInitScript(()=>{if(!sessionStorage.getItem('e2e-crash')){sessionStorage.setItem('e2e-crash','1');
  sessionStorage.setItem('poster-page-alive',JSON.stringify({page:'/#edit=x',heapMB:3900}));}});
 await page.reload();
 await page.waitForSelector('.wf-table');
 await page.waitForTimeout(1000);
 const errors=await (await page.request.get(`${stack.base}/api/client-errors`)).json();
 assert.ok(errors.some(e=>e.kind==='crash'&&/3900/.test(e.detail)),JSON.stringify(errors));
 await context.close();
});

test('a full-size A2 poster with 18 large product photos opens without exhausting memory',{timeout:300000},async()=>{
 // 實際 A2（438 × 617 mm，300 dpi）及 18 張 3000 × 3000 商品圖：與正式環境的大海報相同的記憶體壓力。
 const context=await stack.browser.newContext({viewport:{width:1400,height:900}});
 const page=await context.newPage(),problems=watch(page);
 await login(page,stack.base,stack.password);
 await page.waitForSelector('.wf-table');
 const created=await page.request.post(`${stack.base}/api/workflow?filename=s.csv`,{data:SHEET,headers:{'content-type':'text/csv'}});
 const {campaign_id:cid}=await created.json();
 const poster=png(5173,7287),photos=Array.from({length:18},(_,i)=>png(3000,3000,[20+i*10,90,160]));
 const saved=await page.evaluate(async({cid,poster,photos})=>{
  const {defaultProject,productNode}=await import('/src/model.js');
  const project=defaultProject();
  project.page={width:438,height:617,unit:'mm',dpi:300};
  project.campaign={...project.campaign,name:'雙十一至優價',start:'2026-11-20',end:'2026-11-30',stores:'全線分店'};
  project.products=photos.map((imageUrl,i)=>({id:`p${i}`,name:`商品${i}`,sku:`S${i}`,spec:'1件',imageUrl}));
  project.nodes=project.products.map((product,i)=>({...productNode(product,i),price:String(10+i),quantity:1}));
  const r=await fetch('/api/archives',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({campaignId:cid,latestOnly:true,poster,project})});
  return {status:r.status,text:(await r.text()).slice(0,300)};
 },{cid,poster,photos});
 assert.equal(saved.status,200,saved.text);
 await page.goto(`${stack.base}/#edit=${cid}`);await page.reload();
 await page.waitForFunction(()=>document.body.classList.contains('view-editor')&&!document.body.classList.contains('opening-task'),null,{timeout:120000});
 await page.waitForTimeout(8000);
 const heap=await page.evaluate(()=>performance.memory?Math.round(performance.memory.usedJSHeapSize/1048576):0);
 const stats=await page.evaluate(()=>window.posterStudio?.imageStats?.());
 console.log(`A2 大海報：JS 記憶體 ${heap} MB，圖片 ${JSON.stringify(stats)}`);
 assert.ok(stats&&stats.downscaled>=18,`編輯畫面的大圖應縮小：${JSON.stringify(stats)}`);
 assert.ok(heap<1500,`編輯器記憶體用量過高：${heap} MB`);
 assert.deepEqual(problems.filter(p=>!/主控台/.test(p)),[]);
 await context.close();
});

test('the designer fonts load in Chrome instead of silently falling back',{timeout:60000},async()=>{
 const context=await stack.browser.newContext();
 const page=await context.newPage();
 await login(page,stack.base,stack.password);
 await page.waitForSelector('.wf-table');
 const loaded=await page.evaluate(async()=>{
  const result={};
  for(const family of ['MHeiHK-Bold','MHeiHK-Xbold','URW DIN Arabic Cond']){
   try{result[family]=(await document.fonts.load(`700 40px "${family}"`,'優品$28')).length>0;}catch{result[family]=false;}
  }
  return result;
 });
 assert.deepEqual(loaded,{'MHeiHK-Bold':true,'MHeiHK-Xbold':true,'URW DIN Arabic Cond':true});
 await context.close();
});
