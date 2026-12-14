// 編輯鎖：同一時間只有一人可編輯此海報；他人編輯時此頁只可查看（確認、標記意見仍可用）。
// 由 app.js 拆出：鎖的狀態、取得／續期／交還及提示都在這裏，app.js 只經 ctx 提供目前任務及頁面狀態。
// ctx：campaign()（目前任務編號）、canEditNow()、taskMode()、request(url, options)、background（背景請求標頭）、
//      onAcquired()（取得後重繪）、onLockedByOther()（他人持有時停止自動保存）、toast(text)、$(selector)。
export const IDLE_MS=5*60*1000;   // 5 分鐘沒有操作即交給其他人

export function createEditLock(ctx){
 let lock=null;            // {campaign, mine:true} 或 {campaign, holder}
 let request=0;            // 只採用最後一次取得鎖的回應
 let lastActivityAt=Date.now();

 const lockedByOther=()=>!!lock&&!lock.mine&&lock.campaign===ctx.campaign()&&ctx.taskMode();
 function render(){
  const other=lockedByOther();document.body.classList.toggle('edit-locked',other);
  const box=ctx.$('#studio-edit-lock');if(!box)return;box.hidden=!other;
  if(other)ctx.$('#studio-edit-lock-text').textContent=`${lock.holder} 正在編輯此海報，你現在只可查看（確認及標記意見仍可用）。對方離開或 5 分鐘沒有操作後會自動交給你。`;
 }
 function unlock(id,beacon=false){
  const url=`/api/workflow/${encodeURIComponent(id)}/unlock`;
  if(beacon&&navigator.sendBeacon)navigator.sendBeacon(url,new Blob(['{}'],{type:'application/json'}));
  else fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...ctx.background},body:'{}'}).catch(()=>{});
 }
 async function acquire({force=false,quiet=false}={}){
  const id=ctx.campaign();if(!id||!ctx.canEditNow())return false;
  const mine=++request;
  try{
   await ctx.request(`/api/workflow/${encodeURIComponent(id)}/lock`,{method:'POST',headers:{'Content-Type':'application/json',...ctx.background},body:JSON.stringify({force})});
   // 回到列表、切換任務後才取得的鎖也要交還。已重新進入同一任務時保留新請求的鎖。
   if(ctx.campaign()!==id||!ctx.canEditNow()){unlock(id);return false;}
   if(mine!==request)return false;
   const was=lockedByOther();lock={campaign:id,mine:true};render();ctx.onAcquired();
   if(was&&!quiet)ctx.toast('對方已離開，你現在可以編輯');
   return true;
  }catch(error){
   if(mine!==request||ctx.campaign()!==id||!ctx.canEditNow())return false;
   if(error.code==='edit_locked'){lock={campaign:id,holder:/^(.+?) 正在編輯/.exec(error.message)?.[1]||'其他人'};render();ctx.onLockedByOther();if(!quiet)ctx.toast(error.message);}
   return false;
  }
 }
 function release(beacon=false){
  request++;
  const id=lock?.mine?lock.campaign:null;lock=null;render();
  if(id)unlock(id,beacon);
 }
 // 任務資料顯示他人正在編輯（開啟或刷新任務時）。
 function heldBy(campaign,holder){lock={campaign,holder};ctx.onLockedByOther();render();ctx.onAcquired();}

 function install(){
  for(const type of ['pointerdown','keydown','input','wheel'])document.addEventListener(type,()=>{lastActivityAt=Date.now();},true);
  // 每分鐘：持有中且 5 分鐘內有操作才續期；他人持有時檢查是否已釋放（釋放了就自動接手）。
  setInterval(()=>{
   if(document.hidden||!ctx.canEditNow())return;
   if(lock?.mine&&lock.campaign===ctx.campaign()){if(Date.now()-lastActivityAt<IDLE_MS)acquire({quiet:true});}
   else if(lockedByOther())acquire();
  },60000);
  window.addEventListener('pagehide',()=>release(true));
 }
 return {current:()=>lock,lockedByOther,render,acquire,release,unlock,heldBy,install};
}
