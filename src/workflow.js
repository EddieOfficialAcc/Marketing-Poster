// 海報製作流程：採購提交活動表 → 市場部製作 → 採購審核（可多輪修改）→ 到期鎖定 → 最終審批 → 可印刷。權限由伺服器按內聯網角色判斷，
// 頁面只按 actions 顯示可用操作；每個操作伺服器都會再檢查一次。由 session.js 在工作台頁面安裝。
import {requestSignal} from './request-signal.js';
import {background} from './busy.js';
import {openSendBack,sendBackNotice,chooseNextMail,nextMailNotice} from './send-back.js';
import {installSheetCheck} from './sheet-check.js';
import {renderAllocation,renderBatchList,moveSlot,setOverride,latestOnly,batchListFailed,LAYOUTS} from './price-batch-ui.js';
import {hkDate,hkEndOfDay,lockAtChange,statusFilter,activityDone,periodMatches,suggestActivity,materialOptions} from './workflow-view.js';

const $=selector=>document.querySelector(selector);
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const ACTIONS={confirm_round:'確認',confirm_buyer:'買手確認',claim:'開始製作',assign:'指派負責人',submit_review:'提交採購審核',approve:'採購主管提交',request_changes:'要求修改',final_approve:'最終確認（可印刷）',send_back:'退回買手修改',final_reject:'要求修改',set_final:'更新審批設定',return:'退回採購',resubmit:'重新提交活動表',cancel:'取消申請',reopen:'重新開啟'};
const NEEDS_REASON=new Set(['return','request_changes','final_reject','cancel','reopen','send_back']);
// 舊流程（提交採購審核／採購主管提交／要求修改）：伺服器仍接受，介面改用每輪確認，不再顯示。
const OLD_FLOW=new Set(['submit_review','approve','request_changes']);
// 「市場部完成海報」按鈕寫成動作（完成並交採購），其餘各步寫明確認哪一步。
const stageButton=(st,item)=>st?.key==='design'?(item?.derived_from?'完成排版，交最終確認':'完成海報，交採購確認'):st?`確認（${st.name}）`:'確認';
const confirmLabel=item=>stageButton(item.progress?.stages?.find(s=>s.key===item.progress.current),item);
const STATUS_COLOR={submitted:'grey',in_design:'blue',revising:'red',pur_review:'amber',final_review:'amber',approved:'green',returned:'red',cancelled:'muted'};
let newCheck=null,sheetCheck=null,user=null,tab='round1',data={items:[],counts:{},statusNames:{}},current=null,filters={},refreshTimer,openEditor=()=>{};

async function api(url,options={}){
 const response=await fetch(url,{...options,signal:options.signal||requestSignal(60000)});
 if(response.status===401){location.replace(`/login.html?next=${encodeURIComponent(location.pathname+location.search+location.hash)}`);throw new Error('請先登入');}
 const body=await response.json().catch(()=>null);
 if(!response.ok){const error=new Error(typeof body?.detail==='string'?body.detail:body?.detail?.message||`操作失敗（${response.status}）`);error.status=response.status;error.code=body?.detail?.code;error.detail=body?.detail;throw error;}
 return body;
}
function toast(message){const el=$('#wf-toast');el.textContent=message;el.hidden=false;clearTimeout(toast.timer);toast.timer=setTimeout(()=>{el.hidden=true;},4000);}
const can=permission=>user?.permissions?.includes(permission);
const day=value=>value?String(value).slice(0,10):'';
function when(value){if(!value)return '';const d=new Date(value);return Number.isNaN(d.getTime())?value:d.toLocaleString('zh-HK',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});}
// 以本地日期比較（香港凌晨時 UTC 仍是前一天）。
const today=()=>{const d=new Date(),pad=n=>String(n).padStart(2,'0');return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;};
function overdue(item){return item.due_date&&!['approved','cancelled'].includes(item.status)&&item.due_date<today();}
function editorUrl(item){return `./?campaign=${encodeURIComponent(item.campaign_id)}`;}
const editLink=(item,cls,title,inner)=>`<a class="${cls}" href="${esc(editorUrl(item))}" data-edit-campaign="${esc(item.campaign_id)}" title="${title}">${inner}</a>`;
// 已鎖定（待最終審批／已批核）或已取消的海報只能查看。
const canEditItem=item=>can('edit')&&!['cancelled','final_review','approved'].includes(item.status);
// 買手核對：開啟同一編輯頁的核對模式。
const canReviewItem=item=>!can('edit')&&!!item.actions?.includes('review');
// 版本號放進網址，海報更新後縮圖不會沿用瀏覽器快取。
const posterUrl=(item,width)=>`/api/workflow/${encodeURIComponent(item.campaign_id)}/poster?width=${width||0}&v=${item.version?.sequence||0}`;

// 已批核海報的印刷檔（原尺寸 PDF／PNG）；每次下載伺服器都會記錄。
const printLink=(item,cls)=>{const url=`/api/workflow/${encodeURIComponent(item.campaign_id)}/print`;return `<a class="${cls}" href="${url}?format=pdf" download>下載 PDF</a><a class="${cls}" href="${url}?format=pdf&quality=lossless" download title="無損壓縮，與 PNG 同樣清晰；檔案較大，交印刷商用">印刷級 PDF</a><a class="${cls}" href="${url}?format=pdf&paper=a4" download>下載 A4 PDF</a><a class="${cls}" href="${url}" download>下載 PNG</a>`;};
function steps(item,large=false){
 if(item.status==='cancelled')return large?'<ol class="wf-steps-large" id="d-steps"><li class="back"><span>–</span>已取消</li></ol>':'<span class="wf-cancelled">已取消</span>';
 const labels=item.steps||['採購提交','市場部製作','採購審核','最終審批','可印刷'];
 const tag=large?'ol':'span',cls=large?'wf-steps-large':'wf-steps';
 return `<${tag} class="${cls}"${large?' id="d-steps"':''} title="${esc(item.statusName)}">${labels.map((label,i)=>{
  const state=item.status==='returned'&&i===0?'back':i<item.step?'done':i===item.step?'now':'todo';
  return large?`<li class="${state}"><span>${i+1}</span>${esc(label)}</li>`:`<i class="${state}" title="${esc(label)}"></i>`;}).join('')}</${tag}>`;
}
function posterCell(item){
 // 市場部：點海報直接進入編輯；採購：只能預覽已生成的海報。
 if(!item.version?.hasPoster){
  return canEditItem(item)
   ?editLink(item,'wf-no-poster wf-start','開始製作','開始製作')
   :'<span class="wf-no-poster">未生成</span>';
 }
 const img=`<img loading="lazy" src="${esc(posterUrl(item,160))}" alt="${esc(item.name)} 海報">`;
 if(canEditItem(item))return `<div class="wf-poster-cell">${editLink(item,'wf-thumb','進入編輯',img)}</div>`;
 return `<div class="wf-poster-cell"><button class="wf-thumb" data-preview="${esc(item.campaign_id)}" title="查看目前海報">${img}</button></div>`;
}

// 「待我處理」：市場部看待接手／製作／修改的；採購看待審核及被退回的；最終審批人看待最終審批的。只影響顯示，權限仍由伺服器判斷。
// 列表已按輪次分頁，行內狀態不再重複「第一輪／第二輪」。
const ROW_STATUS={in_design:'確認中',revising:'確認中'};
// 確認中的申請：狀態顯示目前一步（例如「待採購組長確認」），比輪次更有用。
function rowStatus(item){const p=item.progress,st=p?.stages?.find(s=>s.key===p.current);return st?`待${st.name}`:ROW_STATUS[item.status]||item.statusName;}
const MINE_LABEL={submitted:'待開始製作',in_design:'待處理',revising:'待處理',pur_review:'待審核',final_review:'待最終審批',returned:'待修正活動表',approved:'可印刷'};
function needsMe(item){
 const me=user?.username,acts=item.actions||[];
 if(can('edit')&&['submitted','in_design','revising'].includes(item.status))return !item.assignee||item.assignee===me;
 if(acts.includes('confirm_round')||acts.includes('confirm_buyer')||acts.includes('final_approve'))return true;
 if(can('submit')&&item.status==='returned')return item.created_by===me||can('admin');
 return false;
}

// 確認進度：每輪 買手確認（記錄，可展開看誰已確認）→ 組長 → 採購主管 → 市場部（→ 市場部主管）。
function progressCell(item){
 const p=item.progress;if(!p)return steps(item);
 const mark=done=>done?'<b class="wf-ok-text">✓</b>':'<span class="wf-pending">○</span>';
 return `<div class="wf-progress">${p.stages.map(st=>{
  if(st.record){const done=st.people.filter(x=>x.done).length;
   // 已確認的買手直接列出（與其他步驟一樣）；展開可看全部買手及確認時間。
   const who=st.people.filter(x=>x.done).map(x=>esc(x.name)).join('、');
   return `<details class="wf-buyers ${st.key===p.current?'wf-stage-now':''}"><summary>${mark(done>0)} ${esc(st.name)} ${done}/${st.people.length}<small>${who||'未有買手確認'}</small></summary><ul>${st.people.map(x=>`<li>${mark(x.done)} ${esc(x.name)}${x.version?` <small>V${esc(x.version)}</small>`:''}${x.at?` <small>${esc(when(x.at))}</small>`:''}</li>`).join('')||'<li>（尚未有買手名單）</li>'}</ul></details>`;}
  // 已確認：名稱＋所確認的海報版本（V5）；內容改了之後的步驟須重新確認。
  const who=st.done?st.people.map(x=>esc(x.name)+(x.version?` · V${esc(x.version)}`:'')).join('、'):st.people.map(x=>esc(x.name)).join(' / ');
  return `<div class="wf-stage ${st.key===p.current?'wf-stage-now':''}">${mark(st.done)} ${esc(st.name)}<small>${who}</small></div>`;}).join('')}</div>`;
}
function rows(){
 const items=data.items.filter(item=>Object.entries(filters).every(([key,value])=>{
  if(!value)return true;
  if(key==='mine')return needsMe(item);
  if(key==='status')return item.status===value;
  if(key==='period')return periodMatches(item,value);
  if(key==='code')return [item.code,item.pop_code].some(v=>String(v||'').toLowerCase().includes(value.toLowerCase()));
  return String(item[key]||'').toLowerCase().includes(value.toLowerCase());
 }));
 if(!items.length)return `<tr><td colspan="11" class="wf-empty">${!data.items.length?'這裡暫時沒有海報申請':filters.mine?'目前沒有待你處理的申請':'沒有符合篩選的申請'}</td></tr>`;
 // data-label 供窄螢幕卡片版顯示欄名。
 return items.map(item=>`<tr data-id="${esc(item.campaign_id)}" class="${overdue(item)?'wf-overdue':''}${needsMe(item)?' wf-needs-me':''}">
  <td data-label="編號">${can('admin')?`<input type="checkbox" class="wf-purge-pick" data-purge-pick="${esc(item.campaign_id)}" aria-label="選取 ${esc(item.code)}">`:''}<span class="wf-priority wf-${esc(item.priority)}" title="重要性：${esc(item.priorityName)}"></span><a href="#" data-open="${esc(item.campaign_id)}">${esc(item.code)}</a>${item.pop_code?`<small>${esc(item.pop_code)}</small>`:''}${item.legacy?'<small class="wf-legacy">舊存檔</small>':''}</td>
  <td data-label="海報">${posterCell(item)}</td>
  <td data-label="活動">${canEditItem(item)?editLink(item,'wf-name','點擊進入編輯',esc(item.name)):`<a class="wf-name" href="#" data-open="${esc(item.campaign_id)}">${esc(item.name)}</a>`}<small>${esc(item.stores||'')}${item.product_count?` · ${item.product_count} 件商品`:''}</small>${item.activity_label?`<small class="wf-activity">${esc(item.activity_label)}</small>`:''}${item.derived_from?'<small class="wf-activity">由 A2 選出 · 內容已核對</small>':''}</td>
  <td data-label="活動時間">${esc(day(item.start))}<br><small>至 ${esc(day(item.end))}</small>${item.due_date?`<small class="${overdue(item)?'wf-late':''}">期限 ${esc(item.due_date)}${overdue(item)?'（已逾期）':''}</small>`:''}</td>
  <td data-label="狀態"><span class="wf-status wf-${STATUS_COLOR[item.status]}">${esc(rowStatus(item))}</span>${needsMe(item)?`<small class="wf-mine-chip">${esc(MINE_LABEL[item.status])}</small>`:''}</td>
  <td data-label="確認進度" class="wf-col-steps">${progressCell(item)}${['confirm_round','confirm_buyer'].filter(a=>item.actions?.includes(a)).map(a=>`<button class="wf-confirm wf-mini" data-row-confirm="${a}" data-id="${esc(item.campaign_id)}" data-round="${esc(item.progress?.round||'')}" data-stage="${a==='confirm_round'?esc(item.progress?.current||''):''}" data-seen="${esc(item.version?.contentDigest||'')}">${a==='confirm_round'?esc(confirmLabel(item)):'買手確認'}</button>`).join('')}</td>
  <td data-label="提交人" class="wf-col-minor">${esc(item.created_by_name||'')}</td>
  <td data-label="負責人">${esc(item.assignee_name||'—')}</td>
  <td data-label="確認人" class="wf-col-minor">${esc(item.confirmed_by_name||'—')}${item.confirmed_at?`<small>${esc(when(item.confirmed_at))}</small>`:''}</td>
  <td data-label="最後更新" class="wf-col-minor">${esc(when(item.updated_at))}</td>
  <td class="wf-col-actions"><div class="wf-row-actions">${can('edit')
   ?`${canEditItem(item)?editLink(item,'wf-btn wf-green wf-mini','進入編輯',item.version?.hasPoster?'編輯':'開始製作'):''}${item.actions?.some(a=>a==='approve'||a==='final_approve')?`<button class="wf-confirm wf-mini" data-open="${esc(item.campaign_id)}">審核</button>`:''}${item.actions?.includes('export')?printLink(item,'wf-btn wf-green wf-mini'):''}<button class="wf-link" data-open="${esc(item.campaign_id)}">記錄</button>`
   :`${canReviewItem(item)?editLink(item,'wf-btn wf-green wf-mini','逐件核對海報','核對海報'):''}${item.actions?.includes('export')?printLink(item,'wf-btn wf-green wf-mini'):''}<button class="wf-link" data-open="${esc(item.campaign_id)}">${item.status==='returned'&&can('submit')?'修正並重新提交':item.actions?.some(a=>a==='approve'||a==='final_approve')?'審核':'查看進度'}</button>`}</div></td>
 </tr>`).join('');
}

let loadSeq=0,detailSeq=0,detailVisit=0,detailTarget=null;
// 抽屜裡正在填寫原因或已選指派人時，自動刷新不重繪操作區，避免清空輸入。
// 詳情正在輸入（任何輸入框有焦點，或 POP Code 已改未保存）：定時刷新不可重建詳情，否則輸入會被伺服器舊值蓋掉。
const drawerBusy=()=>!$('#wf-drawer').hidden&&($('#d-act').contains(document.activeElement)||!!$('[data-comment]')?.value.trim()||!!$('[data-assignee]')?.value
 ||$('#wf-drawer').contains(document.activeElement)&&document.activeElement.matches('input,textarea,select')
 ||!!$('[data-pop]')&&$('[data-pop]').value!==(current?.pop_code||''));
// 管理員刪除任務（清理測試資料）：連同活動表、處理記錄及存檔版本一併刪除，不能復原。
function syncPurge(){
 const box=$('#wf-purge');if(!box)return;box.hidden=!can('admin');
 const picks=[...document.querySelectorAll('[data-purge-pick]')],chosen=picks.filter(p=>p.checked).length,all=$('[data-purge-all]');
 $('[data-purge]').disabled=!chosen;$('[data-purge]').textContent=chosen?`刪除所選任務（${chosen}）`:'刪除所選任務';
 all.checked=!!picks.length&&chosen===picks.length;all.indeterminate=chosen>0&&chosen<picks.length;
}
function installPurge(){
 if(!$('#wf-purge'))return;
 document.addEventListener('change',e=>{
  if(e.target.matches('[data-purge-all]'))for(const p of document.querySelectorAll('[data-purge-pick]'))p.checked=e.target.checked;
  if(e.target.matches('[data-purge-all],[data-purge-pick]'))syncPurge();
 });
 $('[data-purge]').addEventListener('click',async e=>{
  const ids=[...document.querySelectorAll('[data-purge-pick]:checked')].map(p=>p.dataset.purgePick);if(!ids.length)return;
  if(!confirm(`刪除所選 ${ids.length} 個任務？\n會一併刪除活動表、處理及核對記錄和海報存檔版本，不能復原。`))return;
  e.target.disabled=true;
  try{const r=await api('/api/workflow/purge',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids})});
   toast(`已刪除 ${r.deleted} 個任務`);if(current&&ids.includes(current.campaign_id))closeDetail();$('[data-purge-all]').checked=false;await load();}
  catch(error){toast(error.message);syncPurge();}
 });
}
// quiet：每 15 秒自動更新、切回分頁時的更新（不顯示「載入中…」）。
async function load(quiet=false,refreshDetail=true){
 const seq=++loadSeq;let next;
 loadBatches(quiet);loadDue(quiet);
 try{next=await api(`/api/workflow?tab=${tab}`,quiet?{headers:background}:{});}
 catch(error){if(seq!==loadSeq)return;$('#wf-rows').innerHTML=`<tr><td colspan="11" class="wf-empty">${esc(error.message)}</td></tr>`;return;}
 if(seq!==loadSeq)return;  // 較新的請求（例如已切換分頁）優先
 data=next;
 for(const [name,count] of Object.entries(data.counts)){const el=$(`[data-count="${name}"]`);if(el)el.textContent=count?`(${count})`:'';}   // 「processing」只供舊連結，沒有對應分頁
 const select=$('[data-filter="status"]'),{statuses,value}=statusFilter(data.items,select.value);
 const mine=data.items.filter(needsMe).length;$('#wf-mine-count').textContent=mine?`(${mine})`:'';
 select.innerHTML='<option value="">所有狀態</option>'+statuses.map(s=>`<option value="${s}">${esc(ROW_STATUS[s]||data.statusNames[s])}</option>`).join('');select.value=value;filters.status=value;   // 切換分頁後已沒有的狀態：下拉回到「所有狀態」，篩選亦須同步
 $('#wf-rows').innerHTML=rows();syncPurge();
 if(refreshDetail&&current&&current.campaign_id===detailTarget&&!drawerBusy())openDetail(current.campaign_id,false);
}

function facts(item){
 const rows=[['狀態',`<span class="wf-status wf-${STATUS_COLOR[item.status]}">${esc(item.statusName)}</span>`],['活動時間',`${esc(day(item.start))} 至 ${esc(day(item.end))}`],['適用門店',esc(item.stores||'—')],
  ['海報編號（POP Code）',canEditItem(item)?`<span class="wf-pop"><input data-pop value="${esc(item.pop_code||'')}" placeholder="POP-4515_A3" maxlength="24" title="例如 POP-4515 或 POP-4515_A3；未填後綴時海報按版式加上尺寸" aria-label="POP Code"><button type="button" data-save-pop>保存</button></span>`:esc(item.pop_code||'—')],['商品數',item.product_count||'—'],['重要性',esc(item.priorityName)],['希望完成',item.due_date?`<span class="${overdue(item)?'wf-late':''}">${esc(item.due_date)}${overdue(item)?'（已逾期）':''}</span>`:'—'],
  ['提交人（採購）',`${esc(item.created_by_name)} · ${esc(when(item.created_at))}`],['市場部負責人',esc(item.assignee_name||'未指派')],
  ['提交審核',item.submitted_by_name?`${esc(item.submitted_by_name)}${item.review_round?` · 第 ${item.review_round} 輪`:''}`:'—'],
  ['最終審批人',esc(item.final_approver_name||(item.legacy?'—':'未指定（由市場部主管最終批核）'))],['審批截止',item.lock_at?esc(localInput(item.lock_at)):'未設定'],
  ['批核人',item.confirmed_by_name?`${esc(item.confirmed_by_name)} · ${esc(when(item.confirmed_at))}`:'—'],
  ['最新版本',item.version?`#${item.version.sequence} · ${esc(when(item.version.savedAt))}${item.version.savedBy?` · ${esc(item.version.savedBy)}`:''}`:'尚未保存'],['備註',esc(item.note||'—')]];
 return rows.map(([k,v])=>`<dt>${k}</dt><dd>${v}</dd>`).join('');
}

// 核對記錄（逐件：買手及時間）、海報意見及修改記錄。
function reviewRecords(item){
 const r=item.review;if(!r)return '';
 const names=new Map((r.products||[]).map(p=>[p.id,`第 ${p.slot} 格 · ${p.name}`]));
 const categories=new Map((r.products||[]).map(p=>[p.id,p.category]));
 const signs=(r.signoffs||[]).slice().reverse().map(s=>`<tr><td>第 ${s.round} 輪</td><td>${esc(names.get(s.node_id)||'（已移除的商品）')}</td><td>${esc(categories.get(s.node_id)||'—')}</td><td>${esc(s.name)}</td><td>${esc(when(s.at))}</td></tr>`).join('');
 const comments=(r.comments||[]).map((c,i)=>`<li class="${c.resolved_at?'resolved':''}"><b>${i+1}</b> ${esc(c.text)}<small>${esc(c.author_name)} · ${esc(when(c.at))}${c.resolved_at?` · 已處理（${esc(c.resolved_by_name)}）`:''}</small></li>`).join('');
 const changes=(r.changes||[]).map(c=>`<tr><td>${esc(when(c.at))}</td><td>${esc(c.actor_name)}</td><td>${esc(c.product)}</td><td>${esc(c.field)}</td><td><s>${esc(c.before||'—')}</s> → ${esc(c.after||'—')}</td></tr>`).join('');
 const progress=r.products?.length&&item.status==='pur_review'?`<p class="hint">第 ${r.round} 輪：已核對 ${r.products.filter(p=>p.signoffs.length).length}/${r.products.length} 件${r.allSigned?'，可由採購主管提交':''}</p>`:'';
 if(!signs&&!comments&&!changes&&!progress)return '';
 return `<h3>核對記錄</h3>${progress}${signs?`<div class="wf-check-table"><table><thead><tr><th>輪次</th><th>商品</th><th>品類</th><th>核對買手</th><th>時間</th></tr></thead><tbody>${signs}</tbody></table></div>`:''}
 ${comments?`<h3>海報意見</h3><ol class="review-comments">${comments}</ol>`:''}
 ${changes?`<h3>修改記錄</h3><div class="wf-check-table"><table><thead><tr><th>時間</th><th>修改人</th><th>商品</th><th>欄位</th><th>修改</th></tr></thead><tbody>${changes}</tbody></table></div>`:''}`;
}

function actionPanel(item){
 const actions=(item.actions||[]).filter(a=>a!=='edit'&&a!=='set_final'&&ACTIONS[a]);
 const edit=item.actions?.includes('edit')?editLink(item,'button primary','進入編輯',item.version?'進入編輯':'開始製作（匯入活動表）')
  :canReviewItem(item)?editLink(item,'button primary','逐件核對、改文字價錢、標記意見','開始核對海報'):'';
 const print=item.actions?.includes('export')?printLink(item,'button primary'):'';
 // 完成版面後的交付檔：版面內所有商品圖片（ZIP）及最終確認版 Excel（圖片檔名、貨品編號、條碼、POP Code、產地國旗）。
 const base=`/api/workflow/${encodeURIComponent(item.campaign_id)}`;
 const files=item.version&&(can('edit')||can('print'))?`<div class="wf-act-row wf-files"><a class="button" href="${base}/images.zip" download>下載商品圖片（ZIP）</a><a class="button" href="${base}/final.xlsx" download>下載最終確認版 Excel</a>${item.status==='approved'?'':'<small class="hint">海報尚未最終批核，下載內容以目前保存版本為準</small>'}</div>`:'';
 // A2 完成採購兩輪核對後：直接選商品製作 A3，不用重複核對。
 const derive=item.mayDerive&&(can('submit')||can('edit'))&&item.review?.products?.length   // 伺服器判斷可否選出（到期自動鎖定、A3 任務不顯示）
  ?`<details class="wf-derive"><summary>選出 A3 商品（不用重複核對）</summary><div class="wf-derive-list">${item.review.products.map(p=>`<label><input type="checkbox" data-derive-node value="${esc(p.id)}"> 第 ${p.slot} 格 · ${esc(p.name)}</label>`).join('')}</div>
   <label>A3 版式<select data-derive-theme><option value="value">A3 至優價（最多 10 件）</option><option value="member">A3 會員（最多 8 件）</option><option value="frozen">A3 急凍（最多 10 件）</option><option value="wine">A3 美酒（最多 10 件）</option></select></label>
   <button type="button" class="primary" data-derive>建立 A3 任務</button></details>`:'';
 const feedback=item.feedback?`<p class="wf-feedback"><b>${esc(item.feedback.actor_name)} 的修改意見：</b>${esc(item.feedback.comment)}</p>`:'';
 const mismatch=(item.sheetMismatch||[]).length&&!item.sheet_pending?`<details class="wf-mismatch" open><summary>與活動表不同（${item.sheetMismatch.length} 項）${(item.campaignMismatch||[]).length?'：活動日期／門店須改正才可確認':'：最終確認時須核對'}</summary><ul>${item.sheetMismatch.slice(0,30).map(d=>`<li>${esc(d)}</li>`).join('')}</ul></details>`:'';
 const hint=['in_design','revising'].includes(item.status)&&item.sheet_pending?`<p class="hint">活動表已更換，海報須按新活動表修改後才可確認${(item.sheetMismatch||[]).length?`：${(item.sheetMismatch||[]).slice(0,5).map(esc).join('；')}`:''}。本輪已有的確認已作廢。</p>`:
  ['in_design','revising'].includes(item.status)&&item.progress?.current==='buyers'?'<p class="hint">已由採購組長／主管退回買手修改：須至少一位買手按意見修改並重新按「買手確認」，組長才可再確認。</p>':
  ['in_design','revising'].includes(item.status)&&item.unchanged_since_review?`<p class="hint">活動表已更換（或有修改意見），海報仍是舊內容：${can('edit')?'請進入編輯，按新活動表／意見修改並重新生成預覽後':'市場部按新活動表／意見修改海報後'}才可再確認。本輪已有的確認已作廢。</p>`:
  (['in_design','revising'].includes(item.status)||item.status==='pur_review'&&item.progress)?`<p class="hint">第 ${item.progress?.round||1} 輪：${item.status==='revising'?'第一輪市場部確認後直接進入第二輪（不用再按完成海報）；':'市場部生成預覽後按「完成海報，交採購確認」；之後'}買手可進入編輯修改文字／價錢並按「買手確認」（作記錄），採購組長確認後交採購主管，再由市場部確認${item.status==='revising'?'，之後交市場部主管最終確認':'，之後進入第二輪'}。內容修改後，組長、採購主管及市場部須重新確認（市場部完成海報及買手確認的記錄保留）。</p>`:
  ['submitted','returned'].includes(item.status)&&can('submit')&&!can('edit')?'<p class="hint">市場部接手後會在這裡更新進度；海報生成後可點左上圖片查看大圖。</p>':
  item.actions?.includes('approve')?'<p class="hint">請逐項核對海報上的名稱、規格、價格、活動日期及門店：買手全部簽名後按「採購主管提交」；需要修改請填寫意見後按「要求修改」。</p>':
  item.status==='pur_review'&&item.actions?.includes('review')?`<p class="hint">請按「開始核對海報」逐件核對及簽名（已核對 ${item.review?.products?.filter(p=>p.signoffs.length).length||0}/${item.review?.products?.length||0} 件）。全部核對後由採購主管（${esc((item.purchaseSupervisors||[]).join('、')||'未設定')}）按「採購主管提交」或「要求修改」；你的帳號沒有提交權限。</p>`:
  item.actions?.includes('final_approve')?'<p class="hint">海報已鎖定。最終批核後市場部及倉務可下載印刷；需要修改請填寫意見後按「要求修改」（會解除鎖定）。</p>':
  item.status==='approved'?'<p class="hint">已最終批核。市場部可下載印刷檔交印刷商；倉務可按 POP 種類下載印刷。需要再修改請填原因後「重新開啟」。</p>':'';
 const settings=item.actions?.includes('set_final')?`<details class="wf-final"><summary>審批設定：最終審批人 ${esc(item.final_approver_name||'未指定')} · 截止 ${item.lock_at?esc(localInput(item.lock_at)):'未設定'}</summary>
  <div class="property-grid"><label>最終審批人<select data-final-approver><option value="">不指定（由市場部主管最終批核）</option></select></label>
  <label>審批截止日期<input type="date" data-lock-at min="${esc(localInput(new Date().toISOString()))}" value="${esc(localInput(item.lock_at))}"></label></div><button data-action="set_final">保存審批設定</button></details>`:'';
 if(!actions.length&&!edit&&!print&&!settings)return `<h3>操作</h3>${feedback}${files}${derive}<p class="hint">${can('edit')||can('submit')?'目前狀態沒有可執行的操作。':'你的帳號只有查看權限。'}</p>`;
 // 製作或審核期間由採購上傳新活動表＝「更換活動表」（海報交回市場部按新表修改）。
 const label=a=>a==='resubmit'&&!['returned','submitted'].includes(item.status)?'更換活動表':a==='confirm_round'?confirmLabel(item):ACTIONS[a];
 return `<h3>操作</h3>${feedback}${hint}${mismatch}${files}${derive}${item.progress?`<div class="wf-detail-progress">${progressCell(item)}</div>`:''}<div class="wf-act-row">${edit}${print}${actions.filter(a=>a!=='export'&&!OLD_FLOW.has(a)).map(a=>`<button data-action="${a}" class="${['approve','final_approve','confirm_round','confirm_buyer'].includes(a)?'wf-confirm':['return','request_changes','final_reject','cancel','send_back'].includes(a)?'danger':''}">${label(a)}</button>`).join('')}</div>
  ${actions.includes('assign')?`<label class="wf-assign">指派給<select data-assignee><option value="">請選擇市場部同事</option></select></label>`:''}
  ${actions.some(a=>NEEDS_REASON.has(a)||a==='approve'||a==='final_approve'||a==='submit_review')?'<label>意見／原因（要求修改、退回、取消、重新開啟必填）<textarea data-comment rows="2" maxlength="500"></textarea></label>':''}${settings}`;
}
// 審批截止按日計：輸入及顯示香港日期 YYYY-MM-DD；存為該日結束（香港 23:59:59）。不可用瀏覽器時區，否則外地開啟會移動截止時間。
const localInput=hkDate,isoMoment=hkEndOfDay;
async function approverOptions(select,current,currentName){
 const people=(await api('/api/auth/users').catch(()=>[])).filter(p=>p.roles.some(r=>['marketing','purchaser','admin'].includes(r)));
 // 名單讀取失敗或目前審批人已不在名單時，仍保留目前的選擇，避免保存時被清空。
 if(current&&!people.some(p=>p.username===current))people.unshift({username:current,name:currentName||current});
 select.innerHTML=select.options[0].outerHTML+people.map(p=>`<option value="${esc(p.username)}" ${p.username===current?'selected':''}>${esc(p.name)}</option>`).join('');
}

async function openDetail(id,show=true){
 if(show){detailVisit++;detailTarget=id;}
 else if(id!==detailTarget)return;
 const seq=++detailSeq;
 try{
  const item=await api(`/api/workflow/${encodeURIComponent(id)}`);
  if(seq!==detailSeq)return;  // 已點開另一項，忽略較慢的舊回應
  current=item;
  $('#d-code').textContent=`${item.code}${item.legacy?' · 流程啟用前的存檔':''}`;$('#d-name').textContent=item.name;
  $('#d-poster').innerHTML=item.version?.hasPoster?`<img src="${esc(posterUrl(item,640))}" alt="目前海報">`:'<span>尚未生成海報預覽</span>';
  $('#d-poster').disabled=!item.version?.hasPoster;
  // 海報意見的位置標在縮圖上（編號與下方意見列表相同）。
  if(item.version?.hasPoster)$('#d-poster').insertAdjacentHTML('beforeend',(item.review?.comments||[]).map((c,i)=>`<span class="wf-pin ${c.resolved_at?'resolved':''}" style="left:${c.x*100}%;top:${c.y*100}%" title="${esc(c.text)}">${i+1}</span>`).join(''));
  const review=$('#d-review');review.innerHTML=reviewRecords(item);review.hidden=!review.innerHTML;
  $('#d-facts').innerHTML=facts(item);$('#d-steps').outerHTML=steps(item,true);
  $('#d-act').innerHTML=actionPanel(item);
  $('#d-sheet').innerHTML=item.sheet?`<a href="/api/workflow/${encodeURIComponent(item.campaign_id)}/sheet">${esc(item.sheet.filename)}</a> · ${esc(item.sheet.uploaded_by)} · ${esc(when(item.sheet.uploaded_at))}`:'沒有附上活動表（流程啟用前的存檔）';
  $('#d-events').innerHTML=item.events.length?item.events.map(e=>`<li><b>${esc(e.actionName)}</b>${e.fromName||e.toName?` <span class="wf-flow">${esc(e.fromName||'—')} → ${esc(e.toName)}</span>`:''}<small>${esc(e.actor_name)} · ${esc(when(e.at))}${e.version?` · 版本 #${e.version}`:''}</small>${e.comment?`<p>${esc(e.comment)}</p>`:''}</li>`).join(''):'<li class="hint">沒有記錄</li>';
  if(item.actions?.includes('assign')){
   const people=await api('/api/auth/users').catch(()=>[]);
   if(seq!==detailSeq)return;
   const select=$('[data-assignee]');select.innerHTML+=people.filter(p=>p.roles.some(r=>['marketing','admin'].includes(r))).map(p=>`<option value="${esc(p.username)}">${esc(p.name)}</option>`).join('');
  }
  if(item.actions?.includes('set_final')){await approverOptions($('[data-final-approver]'),item.final_approver,item.final_approver_name);if(seq!==detailSeq)return;}
  if(show){$('#wf-drawer').hidden=false;history.replaceState(null,'',`#task=${encodeURIComponent(item.campaign_id)}`);}
 }catch(error){if(seq===detailSeq)toast(error.message);}
}

let acting=false;   // 詳情操作進行中：不接受重複按
// 確認（列表）：退回買手後內容未修改時，請買手寫明不需修改的原因再確認（與編輯頁相同）。
async function confirmWithReason(id,body){
 const send=()=>api(`/api/workflow/${encodeURIComponent(id)}/action`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 try{return await send();}
 catch(error){
  if(error.code!=='unchanged_after_send_back')throw error;
  const reason=(window.prompt(`${error.message}\n\n不需修改的原因（會記入任務記錄）：`)||'').trim();if(!reason)throw new Error('未有確認：請按退回意見修改，或寫明不需修改的原因');
  body.comment=reason;return await send();
 }
}
async function act(action){
 if(acting)return;
 const item=current;   // 載入收件人或填寫意見期間切換了任務：不可把此任務的操作送到另一張任務
 let comment=$('[data-comment]')?.value.trim()||'';
 if(action==='resubmit'){
  const replacing=!['returned','submitted'].includes(current.status);
  sheetSession++;   // 新開的換表窗口：之前（其他任務）未返回的提交不可再關閉或改動它
  $('#wf-sheet-form').reset();$('#wf-sheet-dialog .wf-error').textContent='';sheetCheck?.reset();
  $('#wf-sheet-dialog h2').textContent=replacing?'更換活動表':'重新提交活動表';
  $('#wf-sheet-dialog .wf-sheet-hint')?.remove();   // 先清走上次的提示，再按目前情況加上
  if(!replacing&&current.version?.hasPoster)$('#wf-sheet-form label').insertAdjacentHTML('beforebegin','<p class="hint wf-sheet-hint">此申請已有海報：重新提交後海報保留，由第一輪重新開始，之前的確認全部作廢；市場部須按新活動表修改海報（名稱、品牌、規格、價錢、件數、原價、產地及活動資料須與新表一致）才可再確認。</p>');
  if(replacing)$('#wf-sheet-form label').insertAdjacentHTML('beforebegin','<p class="hint wf-sheet-hint">市場部尚未有海報：上傳後市場部按新活動表製作。</p>');
  $('#wf-sheet-dialog').showModal();return;
 }
 // 退回買手修改：在對話框寫意見並選擇收電郵的買手。
 let recipients;
 if(action==='send_back'){
  const stage=current.progress?.stages?.find(s=>s.key===current.progress.current);
  try{const {buyers}=await api(`/api/workflow/${encodeURIComponent(item.campaign_id)}/send-back-recipients`);const choice=await openSendBack({buyers,stageName:stage?.name,comment});if(!choice)return;comment=choice.comment;recipients=choice.recipients;}
  catch(error){toast(error.message);return;}
  // 按任務編號判斷（同一任務的定時刷新會換成新的資料物件，不算切換）。
  if(current?.campaign_id!==item.campaign_id){toast(`已切換到另一張任務，未退回「${item.name}」；請重新打開該任務再退回`);return;}
 }
 if(NEEDS_REASON.has(action)&&!comment){toast('請先填寫原因，方便對方跟進');$('[data-comment]')?.focus();return;}
 const body={action,comment,...(recipients?{recipients}:{})};
 if(['confirm_round','confirm_buyer','send_back'].includes(action)){body.round=String(current.progress?.round||'');body.stage=action==='confirm_buyer'?'':current.progress?.current||'';}
 if(['confirm_round','confirm_buyer','submit_review','approve','final_approve'].includes(action))body.seen=current.version?.contentDigest||'';   // 核對的是詳情載入時的海報
 if(action==='assign'){body.assignee=$('[data-assignee]').value;if(!body.assignee)return toast('請選擇市場部同事');}
 if(action==='set_final'){body.finalApprover=$('[data-final-approver]').value;const lockAt=lockAtChange(current.lock_at,$('[data-lock-at]').value);if(lockAt!==undefined)body.lockAt=lockAt;}  // '' 清除；日期未改不送（保留原時間）
 if(action==='approve'&&!confirm(`提交「${current.name}」第 ${current.review_round||1} 輪核對結果？${(current.review_round||1)>=(current.review?.maxRounds||2)?'提交後海報鎖定，交市場部主管最終確認。':'海報會交回市場部核對，之後再交採購第二輪核對。'}`))return;
 if(['confirm_round','confirm_buyer','final_approve'].includes(action)){
  const label=action==='final_approve'?'最終批核（批核後可印刷）':action==='confirm_round'?confirmLabel(item):ACTIONS[action];
  body.notifyNext=await chooseNextMail(`${label} · ${item.name}`);
  if(body.notifyNext===null||item.campaign_id!==current?.campaign_id)return;
 }
 acting=true;document.querySelectorAll('#d-act [data-action]').forEach(x=>x.disabled=true);
 const id=current.campaign_id;
 const send=()=>api(`/api/workflow/${encodeURIComponent(id)}/action`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 try{
  let result;
  try{result=await send();}
  catch(error){
   // 最終確認：海報與活動表有差異（例如買手改了價錢）時列出，審批人核對後確認才批核（記入任務記錄）。
   if(error.code==='sheet_differences'&&window.confirm(`海報與活動表有以下差異：\n\n${(error.detail.differences||[]).map(d=>'・'+d).join('\n')}\n\n已核對這些差異，確定最終批核？`)){body.acknowledge=true;result=await send();}
   else if(error.code==='unchanged_after_send_back'){const reason=(window.prompt(`${error.message}\n\n不需修改的原因：`)||'').trim();if(!reason)return;body.comment=reason;result=await send();}
   else if(error.code==='content_changed'){toast('海報剛被更新，已重新載入，請核對後再確認');return;}
   else throw error;
  }
  toast(action==='send_back'?sendBackNotice(result?.mail,recipients.length):`已${ACTIONS[action]}${nextMailNotice(result?.nextMail)}`);
 }
 catch(error){toast(error.message);}
 finally{acting=false;await load();if(current?.campaign_id===id)await openDetail(id,false);document.querySelectorAll('#d-act [data-action]').forEach(x=>x.disabled=false);}
}

function preview(item){
 const box=$('#wf-lightbox'),edit=box.querySelector('[data-edit]');
 box.querySelector('img').src=posterUrl(item,0);
 const allow=canEditItem(item);
 edit.hidden=!allow;edit.href=allow?editorUrl(item):'#';
 if(allow)edit.dataset.editCampaign=item.campaign_id;else delete edit.dataset.editCampaign;
 box.showModal();
}
function closeDetail(){++detailSeq;detailVisit++;detailTarget=null;$('#wf-drawer').hidden=true;current=null;history.replaceState(null,'',location.pathname);}   // 仍在載入的詳情作廢，不會在關閉後重新打開

const ROLE_LABEL={admin:'管理員',marketing:'市場部（製作及印刷）',purchaser:'採購（提交活動表及審批）',warehouse:'倉務（下載印刷檔）',viewer:'只讀'};
// 流程角色（採購組長、採購主管、市場部主管）：管理員在此設定，不用改 .env。
const roleRequest=latestOnly();
async function loadRoles(){
 const form=$('#wf-roles-form');if(!form)return;
 const save=$('#wf-roles-save');save.disabled=true;
 const {stale,value:roles}=await roleRequest(api('/api/workflow/roles'));
 if(stale)return;
 if(!roles||!Object.keys(roles).length){form.innerHTML='<p class="hint">未能讀取流程角色</p>';return;}
 form.innerHTML=Object.entries(roles).map(([key,r])=>`<label>${esc(r.label)}${r.custom?'':'（預設）'}<textarea name="${esc(key)}" rows="3" placeholder="${esc(r.default.join('\n'))}">${esc(r.custom?r.people.join('\n'):'')}</textarea><small>目前：${esc(r.people.join('、'))}</small></label>`).join('');
 save.disabled=false;
}
async function saveRoles(){
 const form=$('#wf-roles-form'),save=$('#wf-roles-save'),body={};
 if(save.disabled)return;
 for(const area of form.querySelectorAll('textarea'))body[area.name]=area.value.split('\n').map(v=>v.trim()).filter(Boolean);
 if(!Object.keys(body).length)return;
 save.disabled=true;
 try{await api('/api/workflow/roles',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});toast('流程角色已保存，即時生效');await loadRoles();}
 catch(error){save.disabled=false;toast(error.message);}
}
async function loadAccess(){
 loadRoles();
 const body=await api('/api/auth/role-grants');
 const grants=body.grants.map(g=>`<li>${esc(ROLE_LABEL[g.role]||g.role)} ← <code>${esc(g.code)}</code> <button type="button" data-revoke="${esc(g.code)}" data-role="${esc(g.role)}">移除</button></li>`).join('')||'<li>尚未額外對應。預設代碼已可用。</li>';
 const people=body.users.map(u=>`<li><b>${esc(u.name)}</b> <small>${esc(u.username)}</small> · ${u.roles.length?esc(u.roles.map(r=>ROLE_LABEL[r]||r).join('、')):'<span class="wf-late">未配對角色</span>'}<small>內聯網代碼：${esc((u.codes||[]).join('、')||'（無）')}</small></li>`).join('')||'<li>還沒有人用內聯網帳號登入</li>';
 $('#wf-access-body').innerHTML=`<h3>目前會認的代碼</h3><ul class="wf-codes">${Object.entries(body.defaults).map(([role,codes])=>`<li>${esc(ROLE_LABEL[role]||role)}：${esc(codes.join('、')||'（無）')}</li>`).join('')}</ul><h3>額外對應</h3><ul class="wf-codes">${grants}</ul><h3>已見過的帳號</h3><ul class="wf-people">${people}</ul>`;
 renderBuyers(await api('/api/buyers').catch(error=>({failed:error})));
 $('#wf-access-dialog').showModal();
}
function renderBuyers(index){
 const box=$('#wf-buyers-list');if(!box)return;
 // 讀取失敗不可當作沒有名單（已上傳的品類分工仍然生效）。
 if(index?.failed){box.innerHTML=`<p class="wf-late">買手名單讀取失敗（${esc(index.failed.message||'網絡錯誤')}），請重新打開此頁；已上傳的品類分工仍然生效。</p>`;return;}
 if(!index?.buyers?.length){box.innerHTML='<p class="hint">尚未上傳：任何買手都可核對任何商品。</p>';return;}
 const label=code=>(index.roles[code]||code).replace(/^PUR\s*/,'');
 box.innerHTML=`<p class="hint">${index.buyers.length} 位買手 · 更新於 ${esc(when(index.buyers[0].updated_at))}</p><ul class="wf-people">${index.buyers.map(b=>`<li><b>${esc(b.name)}</b> <small>${esc(b.username)}</small><small>${esc(b.codes.filter(c=>!/TeamHead/i.test(c)).map(label).join('、'))}</small></li>`).join('')}</ul>`;
}

async function summary(){
 const all=(await Promise.all(['processing','done'].map(t=>api(`/api/workflow?tab=${t}`)))).flatMap(r=>r.items);
 const by=key=>all.reduce((map,i)=>{const k=i[key]||'未指派';map[k]=(map[k]||0)+1;return map;},{});
 const statusCount=by('statusName'),people=by('assignee_name'),late=all.filter(overdue);
 $('#wf-summary-body').innerHTML=`<div class="wf-summary-grid">${Object.entries(statusCount).map(([k,v])=>`<div><b>${v}</b><span>${esc(k)}</span></div>`).join('')}<div class="wf-late-box"><b>${late.length}</b><span>已逾期</span></div></div>
  <h3>市場部負責人工作量（未完成）</h3><ul>${Object.entries(all.filter(i=>!['approved','cancelled'].includes(i.status)).reduce((m,i)=>{const k=i.assignee_name||'未指派';m[k]=(m[k]||0)+1;return m;},{})).map(([k,v])=>`<li>${esc(k)}：${v} 件</li>`).join('')||'<li>沒有未完成的申請</li>'}</ul>
  ${late.length?`<h3>已逾期</h3><ul>${late.map(i=>`<li>${esc(i.code)} ${esc(i.name)}（期限 ${esc(i.due_date)}，${esc(i.statusName)}）</li>`).join('')}</ul>`:''}`;
 void people;$('#wf-summary-dialog').showModal();
}

// ── 活動與物料：市場部先建立活動及需要的物料，採購按活動提交 Excel ─────────────────
let activities=[];
let materialIndex={builtin:[],modules:[]};
// isCurrent：窗口已重新打開（例如先從活動 A、再從活動 B 打開）時，較早而遲到的回應不可改寫目前的選項。
// 回傳 {ok, error}：活動清單載入失敗時不可當作「尚未匯入推廣日曆」。
async function fillActivityPick(form,isCurrent=()=>true){
 let failed=null;
 const [list,index]=await Promise.all([api('/api/activities').catch(error=>{failed=error;return [];}),api('/api/materials').catch(error=>{toast('未能載入底圖：'+error.message);return {builtin:[],modules:[]};})]);
 if(!isCurrent())return {ok:false};
 activities=list;
 materialIndex=index;
 // 未提交且有交表日期的活動排最前（最近截止的先），其餘按原次序。
 const today=new Date().toISOString().slice(0,10),pending=a=>!a.submitted&&a.deadline&&a.end>=today;
 const ordered=[...list.filter(pending).sort((a,b)=>a.deadline.localeCompare(b.deadline)),...list.filter(a=>!pending(a))];
 form.activity.innerHTML=`<option value="">${list.length||failed?'不屬於任何海報活動':'不屬於任何海報活動（尚未匯入推廣日曆）'}</option>`+ordered.map(a=>`<option value="${esc(a.id)}">${esc(a.name)}（${esc(a.start)} 至 ${esc(a.end)}${pending(a)?`，${esc(a.deadline)} 前交表`:''}）</option>`).join('');
 fillMaterialPick(form);syncDraftActivities();
 return {ok:!failed,error:failed};
}
// 選了活動：列該活動需要的物料及所有上傳底圖；沒有活動：可選任何內置版式或物料模組，預設「自動」（按商品數用 A3 或 A2）。
// 改價表檢查後：推廣期與改價表完全不重疊的海報活動不可選（伺服器亦會拒絕），避免把 1/22 的改價表掛到 1/15 的活動。
function syncDraftActivities(){
 const form=$('#wf-new-form');if(!form?.activity)return;
 const slots=Object.values(draft?.slots||{}),lo=slots.map(s=>s.start).filter(Boolean).sort()[0],hi=slots.map(s=>s.end).filter(Boolean).sort().at(-1);
 for(const o of form.activity.options){
  if(!o.value)continue;
  const a=activities.find(x=>x.id===o.value),off=!!(lo&&hi&&a&&(a.end<lo||a.start>hi));
  o.disabled=off;o.textContent=o.textContent.replace(/（推廣期不符）$/,'')+(off?'（推廣期不符）':'');
 }
 if(form.activity.selectedOptions[0]?.disabled){form.activity.value='';fillMaterialPick(form);}
 // 尚未選活動：按推廣期自動選（每份草稿只自動選一次，採購改選或選「不屬於任何活動」後不再改動）。
 if(draft&&!form.activity.value&&form.dataset.autoPicked!==draft.id){
  form.dataset.autoPicked=draft.id;
  const usable=activities.filter(a=>[...form.activity.options].some(o=>o.value===a.id&&!o.disabled));
  const pick=suggestActivity(usable,lo,hi,draft.filename);
  if(pick){form.activity.value=pick.id;fillMaterialPick(form);
   const hint=form.querySelector('[data-date-hint]');if(hint)hint.textContent=`已按改價表推廣期（${lo} 至 ${hi}）自動選擇「${pick.name}」，如不正確請改選。${hint.textContent}`;}
 }
}
function fillMaterialPick(form){
 const activity=activities.find(a=>a.id===form.activity.value);
 form.material.disabled=false;
 const auto='<option value="">自動（10 件或以下用 A3，11–18 件用 A2）</option>';
 form.material.innerHTML=auto+materialOptions(materialIndex,activity).map(m=>`<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
 // 按活動提交：希望完成及審批截止日期跟活動日期（推廣開始前 7 日截止），伺服器亦按活動計算，不用選擇。
 for(const [field,value] of [['due',activity?.dueDate],['lock_at',activity?.lockDate]]){
  const input=form[field];input.readOnly=!!activity;input.classList.toggle('wf-derived',!!activity);
  if(activity)input.value=value||'';else if(input.dataset.derived)input.value='';
  input.dataset.derived=activity?'1':'';
 }
 if(form.id==='wf-new-form')redrawDraft();   // 改價表草稿逐張海報的底圖選項跟物料選擇相同（含上傳底圖）
 const hint=form.querySelector('[data-date-hint]');
 if(hint)hint.textContent=activity?`日期跟海報活動「${activity.name}」：推廣 ${activity.start} 開始，審批截止為開始前 7 日，希望完成為截止前 3 日。`:'';
}
// ── 上傳底圖：市場部上傳新底圖（舊海報或空白底，PDF／圖片）。採購的改價表選用底圖後，市場部開啟任務即按底圖自動換商品。
let materialState={modules:[]};
async function renderMaterials(){
 const {modules}=await api('/api/materials');
 materialState={modules};
 // 上傳的底圖可改名、換檔；舊式物料模組（例如棟位紙）只可刪除，仍可在改價表及編輯器選用。
 $('#wf-module-list').innerHTML=modules.length?`<ul class="wf-plain-list">${modules.map(m=>`<li><b>${esc(m.name)}</b> ${m.kind==='template'
   ?`<a href="/api/materials/${encodeURIComponent(m.id)}/file" target="_blank" rel="noopener">${esc(m.file_name||'檔案')}</a>`
   :`舊式物料模組 · ${m.width_mm} × ${m.height_mm} mm · 每行 ${m.rows.join('/')} 格`}
  ${m.kind==='template'?`<button type="button" class="text-button" data-edit-module="${esc(m.id)}">修改</button>`:''}<button type="button" class="text-button danger" data-delete-module="${esc(m.id)}">刪除</button></li>`).join('')}</ul>`:'<p class="hint">尚未上傳底圖；內置版式（A3 至優價、A2 等）可直接使用。</p>';
}
const KIND_LABEL={big:'大周',fv:'FoodVille',small:'小周'};
function renderCalendarPreview(r){
 const rows=r.activities.map(a=>`<tr><td>${a.exists?'更新':'<b>新建</b>'}</td><td>${esc(KIND_LABEL[a.kind]||'')}</td><td>${esc(a.name)}</td><td>${esc(a.start)} 至 ${esc(a.end)}</td><td>${esc(a.deadline)}</td></tr>`).join('');
 const skipped=r.skipped.length?`<details><summary>略過 ${r.skipped.length} 行</summary><ul>${r.skipped.map(s=>`<li>第 ${s.row} 行 ${esc(s.name)}：${esc(s.reason)}</li>`).join('')}</ul></details>`:'';
 return (rows?`<div class="wf-table-wrap"><table class="wf-mini-table"><thead><tr><th></th><th>種類</th><th>海報活動</th><th>推廣期</th><th>採購交表</th></tr></thead><tbody>${rows}</tbody></table></div>`:'')+skipped;
}
// ── 待採購提交：推廣週期日曆的活動，交表日期兩星期內（或已逾期）仍未有改價表 ─────────
// 推廣日曆的活動：「待提交改價表」及「處理中」（已交改價表／已建立任務，顯示各任務進度，不會交表後就消失）。
let dueTab='due',dueData={due:[],processing:[],failed:''};
const dueRequest=latestOnly();
async function loadDue(quiet=false){
 const box=$('#wf-due');if(!box||!(can('submit')||can('edit')))return;
 const opts=quiet?{headers:background}:{};
 // 只採用最後一次刷新的結果；某個清單刷新失敗時保留上次載入的內容並註明，不可當作「沒有活動」而隱藏。
 const settle=promise=>promise.then(value=>({value}),error=>({error}));
 const {stale,value:[due,processing]}=await dueRequest(Promise.all([settle(api('/api/activities/due',opts)),settle(api('/api/activities/processing',opts))]));
 if(stale)return;
 const failed=[due,processing].find(r=>r.error)?.error;
 dueData={due:due.error?dueData.due:due.value,processing:processing.error?dueData.processing:processing.value,
  failed:failed?`活動清單未能更新（${failed.message||'網絡錯誤'}），${due.error&&processing.error?'':'部分'}內容為上次載入的結果，稍後會自動重試。`:''};
 if(dueTab==='due'&&!dueData.due.length&&dueData.processing.length)dueTab='processing';
 if(dueTab==='processing'&&!dueData.processing.length)dueTab='due';
 drawDue();
}
function drawDue(){
 const box=$('#wf-due'),{due,processing}=dueData;
 box.hidden=!due.length&&!processing.length&&!dueData.failed;if(box.hidden)return;
 const when=d=>d<0?`<b class="wf-late">已逾期 ${-d} 日</b>`:d===0?'<b class="wf-late">今日截止</b>':d<=3?`<b class="wf-soon">尚餘 ${d} 日</b>`:`尚餘 ${d} 日`;
 const tabs=`<div class="wf-due-tabs" role="tablist"><button type="button" role="tab" data-due-tab="due" aria-selected="${dueTab==='due'}">待提交改價表（${due.length}）</button><button type="button" role="tab" data-due-tab="processing" aria-selected="${dueTab==='processing'}">處理中（${processing.length}）</button></div>`;
 const dueList=due.length?`<div class="wf-due-head"><button type="button" class="text-button danger" data-due-delete-all>全部刪除</button></div><ul class="pb-list">${due.map(a=>`<li><b>${esc(a.name)}</b> ${when(a.daysLeft)}
  <small>交表日期 ${esc(a.deadline)} · 推廣期 ${esc(a.start)} 至 ${esc(a.end)} · 物料：${a.materials.map(m=>esc(m.name)).join('、')}</small>
  ${can('submit')?`<button type="button" class="wf-btn wf-blue" data-submit-activity="${esc(a.id)}">提交改價表</button>`:''}<button type="button" class="text-button danger" data-due-delete="${esc(a.id)}">刪除</button></li>`).join('')}</ul>`:'<p class="hint">沒有待提交改價表的活動。</p>';
 const task=t=>`<li><a href="#" data-open="${esc(t.campaign_id)}">${esc(t.code)}</a> ${esc(t.name)} <span class="wf-status">${esc(t.statusName)}</span>${t.step?` <small>第 ${t.round} 輪 · 待${esc(t.step)}</small>`:''}</li>`;
 const batch=b=>`<li>改價表「${esc(b.filename)}」<span class="wf-status">${esc(b.statusName)}</span> <small>${esc(b.created_by_name)} 於 ${esc(String(b.created_at).slice(0,16).replace('T',' '))} 提交</small></li>`;
 const processingList=processing.length?`<ul class="pb-list wf-processing">${processing.map(a=>`<li><b>${esc(a.name)}</b>${activityDone(a)?' <b class="wf-ok-text">全部可印刷</b>':''}
  <small>交表日期 ${esc(a.deadline||'—')} · 推廣期 ${esc(a.start)} 至 ${esc(a.end)}</small>
  <ul class="wf-processing-items">${a.batches.filter(b=>b.status!=='confirmed').map(batch).join('')}${a.tasks.map(task).join('')}</ul></li>`).join('')}</ul>`:'<p class="hint">暫時沒有處理中的活動。</p>';
 box.innerHTML=(dueData.failed?`<p class="pb-stale" role="status">${esc(dueData.failed)}</p>`:'')+tabs+(dueTab==='due'?dueList:processingList);
}
// 每次打開窗口算一個新的操作：較早提交而遲到的回應只提示結果，不可關閉、清空或改動之後打開的窗口。
// newDialog 只在打開窗口時加一（活動選項只跟最後一次打開）；newSession 另在換檔重新檢查時加一（提交回應只作用於同一份檔案）。
let newSession=0,sheetSession=0,newDialog=0;
async function openNewDialog(activityId=''){
 newSession++;const opened=++newDialog;
 const form=$('#wf-new-form');form.reset();$('#wf-new-dialog .wf-error').textContent='';newCheck?.reset();form.lock_at.min=localInput(new Date().toISOString());
 $('#wf-new-dialog').showModal();approverOptions(form.final_approver,'');
 const submit=form.querySelector('[type=submit]');
 form.dataset.activityPending=activityId;   // 指定的活動未選定前不可提交（否則請求會漏了活動）
 const {ok,error}=await fillActivityPick(form,()=>opened===newDialog);
 if(opened!==newDialog)return;
 if(!ok){
  // 從活動打開而清單載入失敗：不可讓提交漏了活動（截止日期亦跟活動），停用提交並請重試。
  form.querySelector('.wf-error').textContent=`海報活動清單未能載入（${error?.message||'網絡錯誤'}）${activityId?'，未能選定此活動；請關閉窗口後再按「提交改價表」':'；如屬某個海報活動，請關閉窗口後重試'}`;
  if(activityId){submit.disabled=true;return;}
 }
 if(activityId){
  if(![...form.activity.options].some(o=>o.value===activityId)){form.querySelector('.wf-error').textContent='找不到此海報活動（可能已刪除或結束），請重新整理後再試';submit.disabled=true;return;}
  form.activity.value=activityId;fillMaterialPick(form);
 }
 form.dataset.activityPending='';
}
// 已建立的活動：市場部或採購可刪除（已有改價表／任務的改為已結束）。
async function deleteActivities(ids){
 const r=await api('/api/activities/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids})});
 loadDue();return `已刪除 ${r.deleted} 個海報活動${r.closed?`，${r.closed} 個已有改價表的改為已結束`:''}`;
}
async function renderActivityManager(){
 const box=$('#wf-activity-manage-list');if(!box)return;
 const list=(await api('/api/activities')).sort((a,b)=>a.start.localeCompare(b.start)||a.name.localeCompare(b.name));
 box.innerHTML=list.length?`<ul class="wf-plain-list wf-activity-rows">${list.map(a=>`<li><label class="inline-check"><input type="checkbox" data-activity-pick value="${esc(a.id)}">
  <span><b>${esc(a.name)}</b> ${esc(a.start)} 至 ${esc(a.end)}${a.deadline?` · 交表 ${esc(a.deadline)}`:''}${a.submitted?' · <span class="wf-ok-text">已提交</span>':''}</span></label></li>`).join('')}</ul>`:'<p class="hint">尚未建立活動。</p>';
 syncActivityPicks();
}
function syncActivityPicks(){
 const picks=[...document.querySelectorAll('[data-activity-pick]')],chosen=picks.filter(p=>p.checked).length,all=$('[data-activity-all]');
 $('[data-activity-delete]').disabled=!chosen;$('[data-activity-delete]').textContent=chosen?`刪除所選（${chosen}）`:'刪除所選';
 all.checked=!!picks.length&&chosen===picks.length;all.indeterminate=chosen>0&&chosen<picks.length;
}
// 推廣週期日曆：市場部或採購上傳；先預覽將建立／更新的活動，確認後才匯入。
function installCalendar(){
 const dialog=$('#wf-calendar-dialog');if(!dialog)return;
 $('#wf-calendar').hidden=!(can('edit')||can('submit'));
 const status=(form,message,ok=false)=>{const s=form.querySelector('.wf-form-status');s.textContent=message||'';s.classList.toggle('ok',ok);};
 // 重新打開：上一次仍在進行的預覽作廢（不會在新窗口顯示舊檔案的預覽及「確認匯入」）。
 $('#wf-calendar').onclick=()=>{calendarRun.cancel();previewed=null;const f=$('#wf-calendar-form');f.reset();status(f,'');$('#wf-calendar-preview').innerHTML='';f.querySelector('[data-calendar-import]').hidden=true;$('[data-activity-status]').textContent='';dialog.showModal();renderActivityManager().catch(e=>toast(e.message));};
 const manageStatus=(message,ok=false)=>{const s=$('[data-activity-status]');s.textContent=message;s.classList.toggle('ok',ok);};
 dialog.addEventListener('change',e=>{
  if(e.target.matches('[data-activity-all]')){for(const p of document.querySelectorAll('[data-activity-pick]'))p.checked=e.target.checked;}
  if(e.target.matches('[data-activity-all],[data-activity-pick]'))syncActivityPicks();
 });
 $('[data-activity-delete]').addEventListener('click',async e=>{
  const ids=[...document.querySelectorAll('[data-activity-pick]:checked')].map(p=>p.value);if(!ids.length)return;
  if(!confirm(`刪除所選 ${ids.length} 個海報活動？已有改價表的會改為已結束。`))return;
  e.target.disabled=true;
  try{manageStatus(await deleteActivities(ids),true);await renderActivityManager();}catch(e2){manageStatus(e2.message);syncActivityPicks();}
 });
 const calendar=$('#wf-calendar-form'),confirmButton=calendar.querySelector('[data-calendar-import]');
 // 預覽與確認用同一份檔案及工作表：連續選檔時只顯示最後一次預覽，確認匯入的是預覽中的檔案（不是之後才選的檔案）。
 const calendarRun=latestOnly();let previewed=null;
 const sendCalendar=(dryRun,file,sheet)=>{const query=new URLSearchParams({dry_run:dryRun});if(sheet)query.set('sheet',sheet);
  return api(`/api/activities/calendar?${query}`,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file});};
 calendar.addEventListener('submit',async e=>{
  e.preventDefault();const current=calendarRun.start();previewed=null;status(calendar,'');confirmButton.hidden=true;$('#wf-calendar-preview').innerHTML='';
  const file=calendar.calendar.files[0],picked=calendar.sheet.value;
  if(!file)return status(calendar,'請選擇推廣週期日曆 Excel');
  try{const r=await sendCalendar(true,file,picked);if(!current())return;   // 已選了另一份檔案或工作表：舊預覽作廢
   calendar.sheet.innerHTML='<option value="">最新年份</option>'+r.sheets.map(n=>`<option ${n===picked?'selected':''}>${esc(n)}</option>`).join('');
   previewed={file,sheet:picked};
   $('#wf-calendar-preview').innerHTML=renderCalendarPreview(r);confirmButton.hidden=!r.activities.length;
   status(calendar,r.activities.length?`工作表 ${r.sheet}：將建立 ${r.activities.filter(a=>!a.exists).length} 個、更新 ${r.activities.filter(a=>a.exists).length} 個海報活動`:`工作表 ${r.sheet} 沒有可匯入的海報活動`,!!r.activities.length);}
  catch(e2){if(current())status(calendar,e2.message);}
 });
 calendar.sheet.addEventListener('change',()=>{if(calendar.calendar.files[0])calendar.requestSubmit();});
 calendar.calendar.addEventListener('change',()=>{calendarRun.cancel();previewed=null;status(calendar,'');confirmButton.hidden=true;$('#wf-calendar-preview').innerHTML='';calendar.sheet.innerHTML='<option value="">最新年份</option>';if(calendar.calendar.files[0])calendar.requestSubmit();});
 confirmButton.addEventListener('click',async()=>{
  if(!previewed||previewed.file!==calendar.calendar.files[0])return status(calendar,'請先預覽目前選擇的日曆再匯入');
  confirmButton.disabled=true;const current=calendarRun.start();
  try{const r=await sendCalendar(false,previewed.file,previewed.sheet),message=`已匯入：新建 ${r.created} 個、更新 ${r.updated} 個海報活動；採購會在任務列表看到交表提醒`;
   // 匯入期間已選了下一份日曆並預覽：保留該預覽，只提示上一份已匯入。
   if(current()){previewed=null;calendar.reset();confirmButton.hidden=true;$('#wf-calendar-preview').innerHTML='';status(calendar,message,true);}
   if($('#wf-materials-dialog').open)await renderMaterials();loadDue();await renderActivityManager();toast(current()?'推廣週期日曆已匯入':message);}
  catch(e2){if(current())status(calendar,e2.message);else toast(e2.message);}finally{confirmButton.disabled=false;}
 });
}
function installMaterials(){
 const dialog=$('#wf-materials-dialog');if(!dialog)return;
 $('#wf-materials').hidden=!can('edit');
 const error=message=>{dialog.querySelector('.wf-error').textContent=message||'';};
 $('#wf-materials').onclick=async()=>{error();try{await renderMaterials();dialog.showModal();}catch(e){toast(e.message);}};
 dialog.querySelector('[data-close]').onclick=()=>dialog.close();
 const status=(form,message,ok=false)=>{const s=form.querySelector('.wf-form-status');s.textContent=message||'';s.classList.toggle('ok',ok);if(message)s.scrollIntoView({block:'nearest'});};
 // 保存中不可再送出（連按兩次不會建立兩份相同底圖）；保存期間已開始填寫下一張底圖時，成功後不清空表格。
 let savingModule=false,moduleEdits=0;
 for(const type of ['input','change'])$('#wf-module-form').addEventListener(type,()=>moduleEdits++);
 $('#wf-module-form').addEventListener('submit',async e=>{
  e.preventDefault();const f=e.target;if(savingModule)return;error();status(f,'');
  const id=f.elements.id.value,file=f.template.files[0],name=f.elements.name.value.trim();
  if(!name)return status(f,'請填寫底圖名稱');
  if(!id&&!file)return status(f,'請選擇底圖檔案（PDF 或圖片）');
  if(file&&file.size>40*1024*1024)return status(f,'底圖不可超過 40 MB');
  const button=f.querySelector('[type=submit]'),edits=moduleEdits;savingModule=true;button.disabled=true;
  try{
   const query=new URLSearchParams({name});if(id)query.set('id',id);if(file)query.set('filename',file.name);
   await api(`/api/materials/template?${query}`,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file||new Blob([])});
   const untouched=moduleEdits===edits;if(untouched){f.reset();f.elements.id.value='';}
   await renderMaterials();if(!f.elements.id.value||f.elements.id.value===id)status(f,`已保存底圖「${name}」${untouched?'':'；你正在填寫的內容尚未保存'}`,true);toast('底圖已保存');
  }catch(e2){status(f,e2.message);}
  finally{savingModule=false;button.disabled=false;}
 });
 dialog.addEventListener('click',async e=>{
  const edit=e.target.closest('[data-edit-module]'),del=e.target.closest('[data-delete-module]');
  try{
   if(edit){moduleEdits++;const m=materialState.modules.find(x=>x.id===edit.dataset.editModule),f=$('#wf-module-form');
    f.elements.id.value=m.id;f.elements.name.value=m.name;f.template.value='';f.elements.name.focus();status(f,`修改「${m.name}」：不選檔案即沿用 ${m.file_name||'原檔'}`);}
   if(del&&confirm('刪除此底圖？已建立的海報不受影響。')){await api(`/api/materials/${encodeURIComponent(del.dataset.deleteModule)}`,{method:'DELETE'});await renderMaterials();}
  }catch(e2){error(e2.message);}
 });
}

// ── 待分配改價表 ─────────────────────────────────────────────
let batch=null,batchMaterials=[];
const batchRequest=latestOnly();
async function loadBatches(quiet=false){
 const box=$('#wf-batches');if(!box)return;
 const {stale,value,error}=await batchRequest(api('/api/price-batches?status=pending',quiet?{headers:background}:{}));
 if(stale)return;                                   // 之後已有較新的刷新：不用這個較舊的結果
 if(error){box.innerHTML=batchListFailed(box.hidden?'':box.innerHTML,error.message);box.hidden=false;return;}
 box.innerHTML=renderBatchList(value,{canAllocate:can('edit'),user});box.hidden=!box.innerHTML;
}
const batchOpen=latestOnly();
async function openBatch(id){
 // 連續點開兩份：只採用最後點的那份（較慢返回的舊回應不可把目前批次換掉，否則保存／確認會用錯批次 ID）。
 const current=batchOpen.start();
 const loaded=await api(`/api/price-batches/${encodeURIComponent(id)}`);
 const [index,list]=await Promise.all([api('/api/materials').catch(error=>{toast('未能載入底圖：'+error.message);return {builtin:[],modules:[]};}),loaded.activity_id?api('/api/activities').catch(()=>[]):[]]);
 if(!current())return;
 const activity=list.find(a=>a.id===loaded.activity_id);
 batch=loaded;$('#wf-batch-body').inert=false;
 batchMaterials=materialOptions(index,activity);
 drawBatch();$('#wf-batch-dialog .wf-error').textContent='';$('#wf-batch-dialog').showModal();
}
function drawBatch(){const scroll=$('#wf-batch-body').scrollTop;$('#wf-batch-body').innerHTML=renderAllocation(batch,{materials:batchMaterials,editable:can('edit')});$('#wf-batch-body').scrollTop=scroll;}
function installBatches(){
 const dialog=$('#wf-batch-dialog');if(!dialog)return;
 dialog.querySelector('[data-close]').onclick=()=>dialog.close();
 $('#wf-batches').addEventListener('click',async e=>{
  const open=e.target.closest('[data-pb-open]'),cancel=e.target.closest('[data-pb-cancel]');
  try{
   if(open)await openBatch(open.dataset.pbOpen);
   if(cancel&&confirm('取消這份改價表？取消後不會建立任何海報任務。')){await api(`/api/price-batches/${encodeURIComponent(cancel.dataset.pbCancel)}/cancel`,{method:'POST'});toast('已取消');await loadBatches();}
  }catch(error){toast(error.message);}
 });
 const body=$('#wf-batch-body'),error=message=>{dialog.querySelector('.wf-error').textContent=message||'';};
 body.addEventListener('change',e=>{
  if(!batch||body.inert)return;
  const move=e.target.closest('[data-move]'),name=e.target.closest('[data-poster-name]'),material=e.target.closest('[data-poster-material]');
  if(move){moveSlot(batch.plan,move.dataset.move,move.value,`新海報 ${batch.plan.posters.length+1}`);drawBatch();}
  if(name){batch.plan.posters.find(p=>p.id===name.dataset.posterName).name=name.value.trim();drawBatch();}
  if(material)batch.plan.posters.find(p=>p.id===material.dataset.posterMaterial).material=material.value;
 });
 body.addEventListener('click',async e=>{
  if(!batch)return;
  const mine=batch;   // 回應返回時畫面可能已換成另一份改價表：結果只作用於發出請求的那份
  try{
   if(e.target.closest('[data-pb-new]')){batch.plan.posters.push({id:`n${Date.now().toString(36)}`,name:`新海報 ${batch.plan.posters.length+1}`,material:'',slots:[]});drawBatch();return;}
   if(e.target.closest('[data-pb-save]')){
    // 保存期間仍可繼續修改：回應只更新伺服器資料，期間的新修改保留在畫面上，提示再保存一次。
    const button=e.target.closest('[data-pb-save]'),current=batch,sent=JSON.stringify(current.plan);button.disabled=true;
    try{const saved=await api(`/api/price-batches/${encodeURIComponent(current.id)}/plan`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({plan:JSON.parse(sent),base:current.updated_at})});
     if(batch!==current)return;
     const changed=JSON.stringify(batch.plan)!==sent;batch={...saved,plan:changed?batch.plan:saved.plan};drawBatch();toast(changed?'分配已保存；保存期間的新修改尚未保存，請再按「保存」':'分配已保存');error();}
    finally{button.disabled=false;}
    return;}
   const go=e.target.closest('[data-pb-confirm]');if(!go)return;
   // 確認期間鎖定分配（不可再改名、移動商品）：送出的就是畫面上的方案，成功後關閉窗口不會丟掉未送出的修改。
   go.disabled=true;body.inert=true;
   const done=await api(`/api/price-batches/${encodeURIComponent(mine.id)}/confirm`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({plan:mine.plan,base:mine.updated_at})});
   // 等待期間已關閉並打開了另一份：只提示結果，不可關閉或清空正在編輯的那份
   if(batch?.id===mine.id){dialog.close();batch=null;body.inert=false;}
   toast(`已建立 ${done.created.length} 個海報任務：${done.created.map(c=>c.code).join('、')}`);await loadBatches();await load();
  }catch(e2){
   if(batch?.id!==mine.id){toast(`「${mine.filename}」：${e2.message}`);return;}   // 不可把舊一份的錯誤顯示在新打開的那份上
   body.inert=false;error(e2.message);const go=body.querySelector('[data-pb-confirm]');if(go)go.disabled=false;}
 });
}

// ── 採購確認改價表（與檢查同一頁）：自動切分的活動、商品名稱、Hero ─────────────────
let draft=null;
function showDraft(result){
 // 同一窗口換檔案或重新檢查：之前提交的回應只提示結果，不可關閉窗口（新檔案尚未提交）。
 newSession++;newCheck?.refresh();   // 提交按鈕按新檔案的檢查結果（有錯誤時保持停用）
 draft=result?.batch||null;const box=$('#wf-draft');if(!box)return;
 box.inert=false;   // 新草稿可編輯（上一份仍在提交時亦然；那份的回應不會再改動此草稿的鎖定）
 box.hidden=!draft;box.innerHTML='';if(draft)redrawDraft();
 syncDraftActivities();
 $('#wf-new-form [name=material]')?.closest('label')?.toggleAttribute('hidden',!!draft);   // 改價表的底圖按每個活動選
}
// 草稿的逐張海報底圖選項＝提交表單的物料選項（已按所選活動篩選，含上傳底圖及物料模組）。
const draftMaterials=()=>[...($('#wf-new-form')?.material?.options||[])].filter(o=>o.value).map(o=>({id:o.value,name:o.textContent}));
function redrawDraft(){
 const box=$('#wf-draft');if(!draft||!box)return;
 // 換了活動後不再提供的底圖（例如活動 A 的自訂底圖）改回「自動」：送出的須是畫面上看得到的選擇。
 const offered=new Set([...LAYOUTS,...draftMaterials()].map(m=>m.id));
 for(const p of draft.plan.posters)if(p.material&&!offered.has(p.material))p.material='';
 // 重畫後把焦點放回同一欄（改完名稱按 Tab 到下一欄時不會失去焦點）
 const active=box.contains(document.activeElement)?document.activeElement:null;
 const attr=active&&[...active.attributes].find(a=>/^data-(ov|poster|move)/.test(a.name));
 const top=box.scrollTop;box.innerHTML=renderAllocation(draft,{purchaser:true,materials:draftMaterials()});box.scrollTop=top;
 if(attr)box.querySelector(`[${attr.name}="${CSS.escape(attr.value)}"]`)?.focus();
}
function installDraft(){
 const box=$('#wf-draft');if(!box)return;
 box.addEventListener('change',e=>{
  if(!draft)return;const t=e.target;
  if(t.matches('[data-move]')){moveSlot(draft.plan,t.dataset.move,t.value,`新活動 ${draft.plan.posters.length+1}`);redrawDraft();}
  else if(t.matches('[data-ov-hero]')){setOverride(draft.plan,t.dataset.ovHero,'hero',t.checked);redrawDraft();}
  // 改名／品牌後重畫：問題清單（例如名稱超長）要按新值重新計算
  else if(t.matches('[data-ov-name]')){setOverride(draft.plan,t.dataset.ovName,'name',t.value.trim());redrawDraft();}
  else if(t.matches('[data-ov-brand]')){setOverride(draft.plan,t.dataset.ovBrand,'brand',t.value.trim());redrawDraft();}
  else if(t.matches('[data-poster-name]')){draft.plan.posters.find(p=>p.id===t.dataset.posterName).name=t.value.trim();redrawDraft();}
  else if(t.matches('[data-poster-material]'))draft.plan.posters.find(p=>p.id===t.dataset.posterMaterial).material=t.value;
 });
}
async function confirmDraft(form){
 const mine=draft;
 const options={priority:form.priority.value,due:form.due.value,note:form.note.value,final_approver:form.final_approver.value,lock_at:form.lock_at.value?isoMoment(form.lock_at.value):''};
 const box=$('#wf-draft');if(box)box.inert=true;   // 提交期間鎖定草稿：送出的就是畫面上的分配，期間的修改不會靜默丟失
 try{
  const done=await api(`/api/price-batches/${encodeURIComponent(draft.id)}/confirm`,{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({plan:mine.plan,base:mine.updated_at,options,activity:form.activity.value})});
  if(draft===mine){draft=null;$('#wf-draft').hidden=true;if(box)box.inert=false;}   // 期間已打開另一份草稿：不可清空它
  return done;
 }finally{if(box&&draft===mine)box.inert=false;}   // 期間已打開並提交另一份草稿：不可解鎖那份
}

// 每份檢查過的檔案一個提交識別：已建單而回應遺失時，重試同一檔案帶同一識別，伺服器返回已建立的任務，不重複建單。
const submitKeys=new WeakMap();
const submitKey=file=>{if(!submitKeys.has(file))submitKeys.set(file,globalThis.crypto?.randomUUID?.()||`${Date.now().toString(36)}-${Math.random().toString(36).slice(2,12)}`);return submitKeys.get(file);};
async function upload(url,form,file){
 const query=new URLSearchParams({filename:file.name});
 for(const key of ['priority','due','note','final_approver','activity','material'])if(form[key]?.value)query.set(key,form[key].value);
 if(form.lock_at?.value)query.set('lock_at',isoMoment(form.lock_at.value));
 const put=url.endsWith('/sheet');
 return api(`${url}${url.includes('?')?'&':'?'}${query}`,{method:put?'PUT':'POST',headers:{'Content-Type':'application/octet-stream',...(put?{}:{'Idempotency-Key':submitKey(file)})},body:file});
}

function editInPage(id){closeDetail();Promise.resolve().then(()=>openEditor(id)).catch(error=>toast(error.message));}

function wire(){
 document.querySelectorAll('[data-wf-tab]').forEach(b=>b.onclick=()=>{tab=b.dataset.wfTab;document.querySelectorAll('[data-wf-tab]').forEach(x=>x.setAttribute('aria-selected',String(x===b)));load();});
 document.querySelectorAll('[data-filter]').forEach(el=>el.addEventListener('input',()=>{filters[el.dataset.filter]=el.value.trim();$('#wf-rows').innerHTML=rows();}));
 $('[data-filter-mine]').addEventListener('change',e=>{filters.mine=e.target.checked;$('#wf-rows').innerHTML=rows();});
 $('#wf-rows').addEventListener('click',async e=>{
  if(e.target.closest('[data-edit-campaign]'))return;
  if(e.target.closest('a[download]'))return;
  const open=e.target.closest('[data-open]'),shot=e.target.closest('[data-preview]');
  if(shot){e.preventDefault();const item=data.items.find(i=>i.campaign_id===shot.dataset.preview)||(current?.campaign_id===shot.dataset.preview?current:null);if(item)preview(item);return;}
  if(open){e.preventDefault();openDetail(open.dataset.open);return;}
  const row=e.target.closest('tr[data-id]');
  // 展開買手確認名單（details）不是進入編輯。
  if(!row||e.target.closest('a,button,input,select,textarea,details'))return;
  // 市場部點整列＝直接編輯；採購點整列＝只看進度／已生成海報。
  if(can('edit')){const item=data.items.find(i=>i.campaign_id===row.dataset.id);if(item&&canEditItem(item)){editInPage(item.campaign_id);return;}}
  openDetail(row.dataset.id);
 });
 // 縮圖、活動名稱、「編輯」按鈕及大圖裡的進入編輯：同一頁切到編輯區。
 document.addEventListener('click',e=>{
  const link=e.target.closest('a[data-edit-campaign]');
  if(!link||e.metaKey||e.ctrlKey||e.shiftKey||e.button!==0)return;
  e.preventDefault();
  $('#wf-lightbox').open&&$('#wf-lightbox').close();
  editInPage(link.dataset.editCampaign);
 });
 $('#d-facts').addEventListener('click',async e=>{
  if(!e.target.closest('[data-save-pop]')||!current)return;
  const id=current.campaign_id;
  try{const r=await api(`/api/workflow/${encodeURIComponent(id)}/pop`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({popCode:$('[data-pop]').value})});
   toast(`POP Code 已改為 ${r.pop_code}；下次進入編輯時海報上的編號會同步更新`);await load();if(current?.campaign_id===id)openDetail(id,false);}
  catch(error){toast(error.message);}
 });
 $('#d-close').onclick=closeDetail;
 $('#d-poster').onclick=()=>current&&preview(current);
 $('#d-act').addEventListener('click',e=>{const b=e.target.closest('[data-action]');if(b)act(b.dataset.action);});
 // 列表上的確認按鈕：直接確認（買手確認只作記錄；組長／採購主管／市場部依次確認）。
 $('#wf-rows').addEventListener('click',async e=>{
  const b=e.target.closest('[data-row-confirm]');if(!b||b.disabled)return;
  // 同一行的確認按鈕全部停用直至列表更新：連按兩下不會代確認下一步（伺服器亦按 stage 拒絕）。
  const row=b.closest('tr'),buttons=[...row.querySelectorAll('[data-row-confirm]')];buttons.forEach(x=>x.disabled=true);b.textContent='正在確認…';
  // 帶上列表載入時的內容指紋：之後有人改過海報即拒絕，請重新核對（不可確認未看過的內容）。
  const body={action:b.dataset.rowConfirm,comment:'',round:b.dataset.round,stage:b.dataset.stage,seen:b.dataset.seen};
  try{
   body.notifyNext=await chooseNextMail(`${ACTIONS[body.action]} · ${data.items.find(i=>i.campaign_id===b.dataset.id)?.name||''}`);
   if(body.notifyNext!==null){
    const result=await confirmWithReason(b.dataset.id,body);
    toast((body.action==='confirm_buyer'?'已記錄你的買手確認':'已確認')+nextMailNotice(result.nextMail));
   }
  }
  catch(error){toast(error.code==='content_changed'?'海報剛被更新，列表已重新載入，請核對後再確認':error.message);}
  await load();
 });
 $('#d-act').addEventListener('click',async e=>{
  const button=e.target.closest('[data-derive]');if(!button||!current||button.disabled)return;
  const nodeIds=[...document.querySelectorAll('[data-derive-node]:checked')].map(i=>i.value);
  if(!nodeIds.length)return toast('請勾選要放上 A3 的商品');
  button.disabled=true;button.textContent='正在建立…';   // 請求期間不可重複點擊，以免多派一張 A3 任務
  const source=current.campaign_id,visit=detailVisit;
  try{const r=await api(`/api/workflow/${encodeURIComponent(source)}/derive`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({nodeIds,theme:$('[data-derive-theme]').value})});
   toast(r.existing?`相同商品及版式的 A3 任務 ${r.code} 已經建立`:`已建立 A3 任務 ${r.code}，交市場部排版`);
   await load(false,false);
   if(detailVisit===visit&&detailTarget===source&&current?.campaign_id===source)openDetail(r.campaign_id);}
  catch(error){toast(error.message);button.disabled=false;button.textContent='建立 A3 任務';}
 });
 document.querySelectorAll('dialog [data-close]').forEach(b=>b.onclick=()=>b.closest('dialog').close());
 $('#wf-summary').onclick=()=>summary().catch(error=>toast(error.message));
 $('#wf-new').onclick=()=>openNewDialog();
 $('#start-tasks').onclick=()=>{$('#task-list-title').scrollIntoView({behavior:'smooth',block:'start'});$('#task-list-title').focus({preventScroll:true});};
 $('#wf-due').addEventListener('click',async e=>{
  const tabButton=e.target.closest('[data-due-tab]');if(tabButton){dueTab=tabButton.dataset.dueTab;drawDue();return;}
  const open=e.target.closest('[data-open]');if(open){e.preventDefault();openDetail(open.dataset.open);return;}
  const b=e.target.closest('[data-submit-activity]');if(b)return openNewDialog(b.dataset.submitActivity);
  // 刪除推廣日曆匯入的海報活動（已有改價表的改為已結束）；全部刪除＝刪除列表上的全部。
  const one=e.target.closest('[data-due-delete]'),all=e.target.closest('[data-due-delete-all]');if(!one&&!all)return;
  const ids=one?[one.dataset.dueDelete]:[...document.querySelectorAll('#wf-due [data-due-delete]')].map(x=>x.dataset.dueDelete);
  const name=one?one.closest('li').querySelector('b').textContent:'';
  if(!confirm(one?`刪除海報活動「${name}」？`:`刪除列表上全部 ${ids.length} 個海報活動？`))return;
  try{toast(await deleteActivities(ids));}catch(error){toast(error.message);}
 });
 installMaterials();installCalendar();installPurge();
 installBatches();loadBatches();
 $('#wf-new-form').activity.addEventListener('change',e=>fillMaterialPick(e.target.form));
 newCheck=installSheetCheck($('#wf-new-form'),api,{onResult:showDraft});
 installDraft();// 換表窗口換檔或重新檢查：之前提交的回應只提示結果，不可關閉窗口（新檔案尚未提交）。
 sheetCheck=installSheetCheck($('#wf-sheet-form'),api,{onResult:()=>{sheetSession++;}});
 $('#wf-new-form').addEventListener('submit',async e=>{
  e.preventDefault();const form=e.target,file=newCheck.file(),button=form.querySelector('[type=submit]');
  if(form.dataset.activityPending){form.querySelector('.wf-error').textContent||='海報活動清單載入中，請稍候再提交';return;}
  if(!file){form.querySelector('.wf-error').textContent='請先按「檢查 Excel」，修正錯誤並確認提醒後再提交';return;}
  button.disabled=true;form.querySelector('.wf-error').textContent='';const sent=newCheck.submitting(true);
  const session=newSession;
  try{const created=draft?await confirmDraft(form):await upload('/api/workflow',form,file);
   const same=session===newSession;if(same)$('#wf-new-dialog').close();
   if(created.batch){toast(`已提交改價表（${created.slots} 格商品），等待市場部選擇商品及海報後建立任務`);await loadBatches();loadDue();return;}
   if(created.created){toast(`已建立 ${created.created.length} 個海報任務：${created.created.map(c=>c.code).join('、')}`);await load();return;}
   toast(created.existing?`${created.code} 已經建立（上次提交已成功），沒有重複建單`:`已提交 ${created.code}，市場部會盡快處理`);if(!same){await load();return;}   // 正在操作另一份：不切換頁面
   tab='round1';document.querySelector('[data-wf-tab=round1]').click();openDetail(created.campaign_id);}
  catch(error){if(session===newSession)form.querySelector('.wf-error').textContent=error.message;else toast(`上一份提交未成功：${error.message}`);}
  finally{newCheck.submitting(false,sent);}
 });
 $('#wf-sheet-form').addEventListener('submit',async e=>{
  e.preventDefault();const form=e.target,file=sheetCheck.file(),button=form.querySelector('[type=submit]');if(!current)return;
  if(!file){form.querySelector('.wf-error').textContent='請先按「檢查 Excel」，修正錯誤並確認提醒後再提交';return;}
  button.disabled=true;form.querySelector('.wf-error').textContent='';const sent=sheetCheck.submitting(true);
  const session=sheetSession,target=current;
  try{const item=await upload(`/api/workflow/${encodeURIComponent(target.campaign_id)}/sheet`,form,file);
   if(session===sheetSession)$('#wf-sheet-dialog').close();   // 期間已打開另一任務的換表窗口：不可關閉它
   toast(`${session===sheetSession?'':`${target.code}：`}${item.status==='revising'?'已更換活動表，任務已交回市場部按新活動表修改':'已重新提交活動表'}`);await load();}
  catch(error){if(session===sheetSession)form.querySelector('.wf-error').textContent=error.message;else toast(`${target.code} 更換活動表未成功：${error.message}`);}
  finally{sheetCheck.submitting(false,sent);}
 });
 $('#wf-access').onclick=()=>loadAccess().catch(error=>toast(error.message));
 $('#wf-buyers-file')?.addEventListener('change',async e=>{
  const file=e.target.files[0];e.target.value='';if(!file)return;
  try{renderBuyers(await api('/api/buyers',{method:'PUT',headers:{'Content-Type':'text/csv'},body:file}));toast('已更新買手負責品類');}
  catch(error){toast(error.message);}
 });
 $('#wf-grant-form')?.addEventListener('submit',async e=>{
  e.preventDefault();const form=e.target;
  try{await api('/api/auth/role-grants',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({role:form.role.value,code:form.code.value.trim()})});form.code.value='';toast('已加入對應。已登入的同事重新整理即可；尚未登入成功的同事請再登入一次');await loadAccess();}
  catch(error){toast(error.message);}
 });
 $('#wf-roles-save')?.addEventListener('click',saveRoles);
 $('#wf-access-body')?.addEventListener('click',async e=>{
  const b=e.target.closest('[data-revoke]');if(!b)return;
  try{await api(`/api/auth/role-grants?role=${encodeURIComponent(b.dataset.role)}&code=${encodeURIComponent(b.dataset.revoke)}`,{method:'DELETE'});await loadAccess();}
  catch(error){toast(error.message);}
 });
 const visible=()=>!document.hidden&&$('#tasks-view').offsetParent!==null;
 document.addEventListener('visibilitychange',()=>{if(visible())load(true);});
 // 自動刷新：每 15 秒更新任務狀態及確認進度（其他人的確認、修改即時反映）；切回此分頁時立即更新。
 refreshTimer=setInterval(()=>{if(visible()&&!document.querySelector('dialog[open]'))load(true);},15000);
}

export async function installWorkflow(options){
 user=options.user;openEditor=options.openEditor||openEditor;
 $('#wf-new').hidden=!can('submit');
 $('#start-upload').hidden=!can('submit');
 $('#role-hint').textContent=can('admin')?'管理員：可處理所有申請，並在「權限對應」把內聯網權限代碼配到採購、市場部、倉務或只讀。':can('edit')?'市場部：點任務進入編輯，採購提交的 Excel 會自動帶入；第一輪生成預覽後按「完成海報，交採購確認」，採購確認後再按「確認（市場部確認）」（本輪沒有修改則不用），之後進入第二輪（第一輪沒有修改亦須走第二輪）。第二輪完成後交市場部主管最終確認，批核後可下載印刷檔。':can('submit')?'採購：按「上傳商品 Excel」建立海報任務；市場部完成海報後，買手核對（可修改、刪除或更換商品，全部記入修改記錄）並按「買手確認」，再由採購組長、採購主管依次確認（「待我處理」標示輪到你的任務）。':can('print')?'倉務：「已完成」分頁裡已批核的海報可按「下載 PDF」或「下載 PNG」。':'只可查看海報及進度。';
 $('#wf-access').hidden=!can('admin');
 // 採購只負責建任務／上傳 Excel，隱藏總結等市場部工具。
 if(can('submit')&&!can('edit')&&!can('admin')){$('#wf-summary').hidden=true;$('#wf-export').hidden=true;}
 wire();await load();
 return {load,openDetail,closeDetail};
}
void refreshTimer;
