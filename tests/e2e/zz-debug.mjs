import {startStack,watch,login} from './harness.mjs';
const s=await startStack();
try{
 const page=await s.browser.newPage({viewport:{width:1400,height:900}});const problems=watch(page);
 page.on('console',m=>console.log('console',m.type(),m.text().slice(0,200)));
 page.on('response',r=>{if(r.status()>=400)console.log('resp',r.status(),r.url());});
 await login(page,s.base,s.password);
 const cid=(await (await page.request.post(s.base+'/api/workflow?filename=s.csv',{data:'活動名稱,商品名稱,規格,優惠總價,優惠件數,開始日期,結束日期,適用門店\n雙十一至優價,商品A,100克,20,1,2026-11-20,2026-11-30,全線分店\n',headers:{'content-type':'text/csv'}})).json()).campaign_id;
 await page.goto(s.base+'/#edit='+cid);
 for(let i=0;i<12;i++){await page.waitForTimeout(5000);
  const st=await page.evaluate(()=>({cls:document.body.className,heap:performance.memory&&Math.round(performance.memory.usedJSHeapSize/1048576),dialog:[...document.querySelectorAll('dialog[open]')].map(d=>d.id),toast:document.querySelector('.toast')?.textContent})).catch(e=>({err:e.message}));
  console.log(i*5+5,'s',JSON.stringify(st));}
 await page.screenshot({path:'/private/tmp/claude-501/-Users-mac-PycharmProjects-bestmart-marketing-poster/1ee5706b-049c-4ab9-be62-ecb42110424f/scratchpad/editor.png'});console.log('problems',problems);
}finally{await s.stop();}
