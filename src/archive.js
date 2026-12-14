import {copyProject} from './editor-history.js';
import {repairPairedPriceBindings} from './paired-prices.js';
import {requestSignal} from './request-signal.js';
import {hashBlob} from './content-hash.js';
const templatePaths={membership:'output/evaluation/membership-background-v1.png',promotion:'output/evaluation/promotion-background-v1.png'};
const templates=new Map(),hashes=new Map(),blobHashes=new WeakMap(),uploads=new Map();
// 多人編輯：每個活動記住本頁讀到／上次存到的伺服器版本（digest），存檔時一併送出；伺服器有他人較新的內容時拒絕覆蓋。
// 同一活動的存檔按次序進行，每次帶最新的基準，本頁的自動保存與提交不會互相誤判為衝突。
// 基準亦記在此瀏覽器（localStorage）：重新開啟頁面恢復本機草稿時，第一次自動保存仍帶上次同步的基準。
const BASES_KEY='poster-archive-bases',queues=new Map();
const bases=new Map((()=>{try{const v=JSON.parse(globalThis.localStorage?.getItem(BASES_KEY)||'[]');return Array.isArray(v)?v.slice(-200):[];}catch{return [];}})());
function rememberBase(campaignId,digest){
 if(campaignId&&digest){bases.delete(campaignId);bases.set(campaignId,digest);}else bases.delete(campaignId);
 try{globalThis.localStorage?.setItem(BASES_KEY,JSON.stringify([...bases].slice(-200)));}catch{}
}
// 開啟任務／活動存檔／匯入備份時，以伺服器上此活動最新版本為基準（之後有人保存即衝突，不會互相覆蓋）。
export function setArchiveBase(campaignId,digest){rememberBase(campaignId,digest);}
export function archiveBase(campaignId){return bases.get(campaignId)||'';}
// 與伺服器一致時的內容指紋（只重新生成預覽、內容不變時不同於 digest）：確認時送回，表示核對的是這份內容。
const contents=new Map();
export function setArchiveContent(campaignId,content){if(campaignId&&content)contents.set(campaignId,content);}
export function archiveContent(campaignId){return contents.get(campaignId)||'';}
export function blobData(blob){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(new Error('無法讀取圖片資料'));reader.readAsDataURL(blob);});}
async function request(url,options){
 const response=await fetch(url,{...options,signal:requestSignal(120000)});
 if(!response.ok){const data=await response.json().catch(()=>null),detail=data?.detail;const error=new Error(typeof detail==='string'?detail:detail?.message||`伺服器存檔失敗 (${response.status})`);error.status=response.status;error.detail=detail;throw error;}
 return response.json();
}
function imageBlob(source){
 if(source instanceof Blob)return source;
 const match=/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/.exec(source);
 if(!match)throw new Error('存檔圖片格式不正確');
 const raw=atob(match[2]),bytes=new Uint8Array(raw.length);for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
 return new Blob([bytes],{type:match[1]});
}
async function sourceHash(source){
 const cache=source instanceof Blob?blobHashes:hashes;
 if(!cache.has(source))cache.set(source,hashBlob(imageBlob(source)).catch(error=>{cache.delete(source);throw error;}));
 return cache.get(source);
}
async function syncImages(resources,onProgress){
 const {missing}=await request('/api/archive-assets/check',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({hashes:[...resources.keys()]})});
 let next=0,done=0;onProgress?.({phase:'upload',done,total:missing.length});
 // Bound memory/network usage for large libraries; do not decode all images at once.
 await Promise.all(Array.from({length:Math.min(2,missing.length)},async()=>{
  while(next<missing.length){
   const digest=missing[next++],source=resources.get(digest);
   if(source===undefined)throw new Error('伺服器回傳未知的圖片校驗碼');
   if(!uploads.has(digest)){
    const blob=imageBlob(source);
    uploads.set(digest,request(`/api/archive-assets/${digest}`,{method:'PUT',headers:{'Content-Type':blob.type},body:blob}).then(result=>{if(result.assetHash!==digest)throw new Error('圖片上傳校驗失敗');}).finally(()=>uploads.delete(digest)));
   }
   await uploads.get(digest);onProgress?.({phase:'upload',done:++done,total:missing.length});
  }
 }));
}
const saving=new Map();   // 各活動進行中的存檔數：期間伺服器版本與基準不同是本頁自己的保存，不是其他人的修改
export function archiveSaving(campaignId){return (saving.get(campaignId)||0)>0;}
export function archiveVersion(project,options={}){
 const copy=copyProject(project),id=copy.archiveCampaignId||'';   // 呼叫時的內容（排隊期間的修改由下一次存檔處理）
 saving.set(id,(saving.get(id)||0)+1);
 const run=(queues.get(id)||Promise.resolve()).catch(()=>{}).then(()=>saveVersion(copy,options))
  .finally(()=>{const left=(saving.get(id)||1)-1;if(left)saving.set(id,left);else saving.delete(id);});
 queues.set(id,run);return run;
}
async function saveVersion(snapshot,{poster=null,confirmedBy='',onProgress}={}){
 repairPairedPriceBindings(snapshot);
 delete snapshot.step;delete snapshot.archiveReceipt;
 const path=templatePaths[snapshot.template];
 if(path){
  if(!templates.has(path)){
   const response=await fetch(path);
   if(response.status===401)throw new Error('登入已過期，請重新登入');
   if(!response.ok)throw new Error('底圖無法載入，尚未存檔');
   const blob=await response.blob();
   if(!/^image\/(png|jpeg|webp)$/.test(blob.type)||!blob.size)throw new Error('底圖回應不是有效圖片，請重新登入或稍後重試');
   templates.set(path,await blobData(blob));
  }
  snapshot.templateImage=templates.get(path);
 }else delete snapshot.templateImage;
 // 頂部橫幅及 Logo 按版式從 assets 載入；只有上傳的自訂頂部設計才存入項目。
 if(!snapshot.retailHeaderCustom)delete snapshot.retailHeader;
 delete snapshot.retailLogo;
 const resources=new Map(),sources=new Set();onProgress?.({phase:'check'});
 async function reference(source){const digest=await sourceHash(source);resources.set(digest,source);sources.add(source);return {assetHash:digest};}
 for(const collection of ['products','icons','backgrounds'])for(const asset of snapshot[collection]||[])asset.imageUrl=await reference(asset.imageUrl);
 for(const key of ['background','templateImage','retailHeader','retailLogo','retailBackground'])if(snapshot[key])snapshot[key]=await reference(snapshot[key]);
 const posterRef=poster?await reference(poster):null;
 for(const key of hashes.keys())if(!sources.has(key))hashes.delete(key);
 const id=snapshot.archiveCampaignId,body=JSON.stringify({latestOnly:true,campaignId:id,project:snapshot,poster:posterRef,confirmed:!!confirmedBy,confirmedBy,...(bases.get(id)?{baseDigest:bases.get(id)}:{})});
 if(new TextEncoder().encode(body).length>2*1024*1024)throw new Error('活動資料超過 2 MB，請減少過長的文字或非圖片資料');
 for(let attempt=0;attempt<2;attempt++){
  await syncImages(resources,onProgress);onProgress?.({phase:'save'});
  try{
   const receipt=await request('/api/archives/incremental',{method:'POST',headers:{'Content-Type':'application/json'},body});
   if(id&&receipt?.digest&&receipt.reason!=='stale'){rememberBase(id,receipt.digest);setArchiveContent(id,receipt.contentDigest);}   // 過期而未保存的不更新基準
   return receipt;
  }
  catch(error){if(attempt||error.status!==409||error.detail?.code!=='missing_assets')throw error;}
 }
}
export const listArchives=(offset=0)=>request(`/api/archives?latest_only=true&offset=${offset}`);
// 項目只帶圖片校驗碼；圖片分開並行下載（瀏覽器長期快取），再還原為 data URL，其餘程式不用改。
export async function getArchive(id){
 const full=await request(`/api/archives/${encodeURIComponent(id)}/project?refs=1`),project=full.project,slots=[];
 for(const collection of ['products','icons','backgrounds'])for(const asset of project[collection]||[])if(asset.imageUrl?.assetHash)slots.push([asset,'imageUrl']);
 for(const key of ['background','templateImage','retailHeader','retailLogo','retailBackground'])if(project[key]?.assetHash)slots.push([project,key]);
 const digests=[...new Set(slots.map(([owner,key])=>owner[key].assetHash))],images=new Map();let next=0;
 await Promise.all(Array.from({length:Math.min(6,digests.length)},async()=>{
  while(next<digests.length){
   const digest=digests[next++],response=await fetch(`/api/archive-assets/${digest}`,{signal:requestSignal(120000)});
   if(response.status===401)throw new Error('登入已過期，請重新登入');
   if(!response.ok)throw new Error(`存檔圖片無法載入 (${response.status})`);
   const data=await blobData(await response.blob());images.set(digest,data);  // 之後存檔不用重算校驗碼
  }
 }));
 // Only retain the latest archive's image strings. A failed load must not pin partial downloads.
 hashes.clear();
 for(const [digest,data] of images)hashes.set(data,Promise.resolve(digest));
 for(const [owner,key] of slots)owner[key]=images.get(owner[key].assetHash);
 return full;
}

export const deleteCampaign=id=>request(`/api/campaigns/${encodeURIComponent(id)}`,{method:'DELETE'});

export const getArchiveDetails=id=>request(`/api/archives/${encodeURIComponent(id)}`);
export const deleteArchiveVersion=id=>request(`/api/archives/${encodeURIComponent(id)}`,{method:'DELETE'});

export function waitForArchive(promise,{timeoutMs=180000,onTick=()=>{}}={}){
 return new Promise((resolve,reject)=>{
  const started=Date.now();
  const interval=setInterval(()=>onTick(Math.floor((Date.now()-started)/1000)),1000);
  const timeout=setTimeout(()=>{cleanup();reject(new Error('伺服器存檔等待逾時，本次操作尚未完成；原項目保留，可稍後重試或先匯出備份'));},timeoutMs);
  function cleanup(){clearInterval(interval);clearTimeout(timeout);}
  Promise.resolve(promise).then(value=>{cleanup();resolve(value);},error=>{cleanup();reject(error);});
 });
}
