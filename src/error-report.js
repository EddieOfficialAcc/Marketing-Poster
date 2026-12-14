// 頁面錯誤回報：未處理的錯誤送到伺服器記錄（管理員在 /api/client-errors 查看），不用再靠截圖查原因。
// 頁面異常結束（瀏覽器「Aw, Snap!」、記憶體不足）時無法即時回報：每 10 秒記下目前頁面及記憶體用量，
// 正常離開會清除；下次在同一分頁開啟時仍有記錄＝上次異常結束，補報當時的頁面及記憶體。
const ALIVE='poster-page-alive',MAX_REPORTS=20;
const sent=new Set();let count=0,version='';

export function reportError(kind,message,detail=''){
 const text=String(message||'').slice(0,1000);
 if(!text||text==='Script error.')return;            // 其他來源（瀏覽器擴充）的錯誤沒有內容，不記錄
 const key=`${kind}:${text}`;if(sent.has(key)||count>=MAX_REPORTS)return;
 sent.add(key);count++;
 const body=JSON.stringify({kind,message:text,detail:String(detail||'').slice(0,6000),page:location.pathname+location.hash,version});
 try{fetch('/api/client-errors',{method:'POST',headers:{'Content-Type':'application/json'},body,keepalive:true}).catch(()=>{});}catch{/* 回報失敗不影響頁面 */}
}

export function pageState(){
 const memory=performance.memory;
 return {page:location.pathname+location.hash,at:new Date().toISOString(),heapMB:memory?Math.round(memory.usedJSHeapSize/1048576):null,
  heapLimitMB:memory?Math.round(memory.jsHeapSizeLimit/1048576):null};
}

export function setReportVersion(value){version=String(value||'');}

export function installErrorReporting(webVersion=''){
 version=webVersion;
 addEventListener('error',e=>reportError('error',e.message,e.error?.stack||`${e.filename||''}:${e.lineno||''}:${e.colno||''}`));
 addEventListener('unhandledrejection',e=>reportError('rejection',e.reason?.message||String(e.reason),e.reason?.stack||''));
 let previous=null;
 try{previous=JSON.parse(sessionStorage.getItem(ALIVE)||'null');}catch{/* 無痕模式等不能讀取 */}
 if(previous)reportError('crash','上次頁面沒有正常關閉（可能崩潰或記憶體不足）',JSON.stringify(previous));
 const beat=()=>{try{sessionStorage.setItem(ALIVE,JSON.stringify(pageState()));}catch{/* 儲存空間不可用時略過 */}};
 beat();setInterval(beat,10000);
 addEventListener('pagehide',()=>{try{sessionStorage.removeItem(ALIVE);}catch{/* ignore */}});
}
