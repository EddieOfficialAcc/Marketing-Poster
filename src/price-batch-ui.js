// 市場部選擇商品及海報：採購上傳的改價表先存成「待分配」，市場部在此把每一格商品放到海報（可改名、新增、選物料、不上海報），
// 確認後才建立海報任務。系統按推廣類別建議的分組作為初始分配。
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const when=value=>value?new Date(value).toLocaleString('zh-HK',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'';
const MAX=18;
const MAX_POSTERS=60;   // 與伺服器（price_batches.MAX_POSTERS）相同
const TEXT_LIMITS={name:100,brand:60};   // 與伺服器（price_sheet.TEXT_LIMITS）相同：超出時頁面先提示，不要等提交才被拒絕
const OUT='__out__',NEW='__new__';

// 一張海報的推廣期（格的日期不同時列出全部，確認時會被拒絕）。
export function posterPeriods(poster,slots){return [...new Set(poster.slots.map(k=>`${slots[k].start} 至 ${slots[k].end}`))];}

// 列表刷新：只採用最後發出的請求的結果（較早而較遲返回的回應不可把已移出的項目放回來）。
export {latestOnly} from './latest.js';   // 全站共用的「只採用最後一次」（原本在此另寫一份）

// 刷新失敗：保留上次成功載入的清單並註明，不可清空成「沒有待辦」的樣子。
export function batchListFailed(previous,message){
 const note=`<p class="pb-stale" role="status">待分配改價表未能更新（${esc(message||'網絡錯誤')}），以下為上次載入的內容，稍後會自動重試。</p>`;
 const kept=String(previous||'').replace(/<p class="pb-stale"[^>]*>[\s\S]*?<\/p>/,'');
 return kept?note+kept:note.replace('以下為上次載入的內容，','');
}

export function moveSlot(plan,key,target,newName='新海報'){
 for(const p of plan.posters)p.slots=p.slots.filter(k=>k!==key);
 plan.excluded=plan.excluded.filter(k=>k!==key);
 if(target===OUT){plan.excluded.push(key);return plan;}
 if(target===NEW){const id=`n${Date.now().toString(36)}${Math.random().toString(36).slice(2,5)}`;plan.posters.push({id,name:newName,material:'',slots:[key]});return plan;}
 const poster=plan.posters.find(p=>p.id===target);if(poster)poster.slots.push(key);else plan.excluded.push(key);
 return plan;
}

export function planIssues(plan,slots){
 const issues=[],names=new Set();
 for(const p of plan.posters.filter(p=>p.slots.length)){
  if(!p.name.trim())issues.push('有海報未填名稱');
  else if(names.has(p.name.trim()))issues.push(`海報名稱「${p.name}」重複`);
  names.add(p.name.trim());
  if(p.slots.length>MAX)issues.push(`「${p.name}」有 ${p.slots.length} 格，最多 ${MAX} 格`);
  if(posterPeriods(p,slots).length>1)issues.push(`「${p.name}」的商品推廣日期不同，一張海報只可有一個推廣期`);
  // 與伺服器相同：名稱／品牌超過 100 字不會截斷，須先縮短（確認按鈕會停用）
  for(const k of p.slots)if(!String(slots[k]?.record?.name||'').trim())issues.push(`第 ${slots[k]?.row} 行的商品名稱不可空白`);   // 只查放上海報的格（「不上海報」的不擋）
  for(const k of p.slots)for(const [field,title] of [['name','商品名稱'],['brand','品牌']]){const value=String(slots[k]?.record?.[field]||'');if(value.length>TEXT_LIMITS[field])issues.push(`第 ${slots[k].row} 行的${title}有 ${value.length} 字，最多 ${TEXT_LIMITS[field]} 字，請縮短`);}
 }
 const used=plan.posters.filter(p=>p.slots.length).length;
 if(used>MAX_POSTERS)issues.push(`分配了 ${used} 張海報，一份改價表最多 ${MAX_POSTERS} 張，請合併部分海報或分開上傳`);
 if(!plan.posters.some(p=>p.slots.length))issues.push('請最少把一件商品放到海報');
 return issues;
}

// 底圖版式（設計師海報）：酒→美酒薈萃、Frozen→優鮮食材、會員→會員賞、其他→A3／A2 至優價。
export const LAYOUTS=[{id:'value',name:'A3 至優價'},{id:'a2',name:'A2 至優價（18 格）'},{id:'wine',name:'美酒薈萃（2 格大圖）'},{id:'frozen',name:'優鮮食材（2 格大圖）'},{id:'member',name:'會員賞'}];
export const effective=(batch,key)=>{const slot=batch.slots[key],o=batch.plan.overrides?.[key]||{};return {...slot,record:{...slot.record,...('name' in o?{name:o.name}:{}),...('brand' in o?{brand:o.brand}:{})},hero:'hero' in o?o.hero:slot.hero};};
export function setOverride(plan,key,field,value){(plan.overrides||={})[key]={...plan.overrides[key],[field]:value};return plan;}

function slotRow(key,slot,targets,current,purchaser=false){
 const r=slot.record,price=r.price2?`$${r.price} ／ $${r.price2}`:`$${r.price}/${r.quantity}件`;
 const options=targets.map(t=>`<option value="${esc(t.id)}" ${t.id===current?'selected':''}>${esc(t.label)}</option>`).join('');
 // 採購確認：品牌、商品名稱可改（多款同一格的名稱由 AI 建議），勾選 Hero（放大在第 1、2 格）。
 const items=(slot.items||[]).length>1?`<details class="pb-items"><summary>同一格 ${slot.items.length} 款${slot.aiName?' · 名稱由 AI 建議':''}</summary><ul>${slot.items.map(i=>`<li>${esc(i.code)} ${esc(i.name)}</li>`).join('')}</ul></details>`:'';
 if(purchaser&&current!==OUT)return `<li class="pb-slot pb-edit ${slot.hero?'pb-is-hero':''}"><div class="pb-fields">
  <label class="pb-hero-check"><input type="checkbox" data-ov-hero="${esc(key)}" ${slot.hero?'checked':''}> Hero</label>
  <input data-ov-brand="${esc(key)}" value="${esc(r.brand||'')}" placeholder="品牌" aria-label="品牌" class="pb-brand" maxlength="60">
  <input data-ov-name="${esc(key)}" value="${esc(r.name)}" aria-label="商品名稱" class="pb-name" maxlength="100">
  <small>${esc(r.spec||'')} · ${esc(price)}${r.originalPrice?` · 原價 $${esc(r.originalPrice)}`:''} · ${esc(slot.promo||'')}${r.category?` · ${esc(r.category)}`:''} · 第 ${slot.row} 行</small>${items}
  ${(slot.notices||[]).map(n=>`<small class="pb-note">${esc(n)}</small>`).join('')}</div>
  <select data-move="${esc(key)}" aria-label="移到">${options}</select></li>`;
 return `<li class="pb-slot ${slot.notices?.length?'pb-warn':''}"><div><b>${slot.hero?'<span class="pb-hero">Hero</span> ':''}${esc(r.name)}</b><small>${esc(r.spec||'')} · ${esc(price)}${r.originalPrice?` · 原價 $${esc(r.originalPrice)}`:''}</small>
  <small>${esc(slot.promo||'')}${r.category?` · ${esc(r.category)}`:''} · ${esc(slot.start)} 至 ${esc(slot.end)} · 第 ${slot.row} 行${r.code?` · ${esc(r.code)}`:''}</small>${(slot.notices||[]).map(n=>`<small class="pb-note">${esc(n)}</small>`).join('')}</div>
  <select data-move="${esc(key)}" aria-label="移到">${options}</select></li>`;
}

export function renderAllocation(batch,{materials=[],editable=true,purchaser=false}={}){
 const {plan}=batch,slots=Object.fromEntries(Object.keys(batch.slots).map(k=>[k,effective(batch,k)])),issues=planIssues(plan,slots);
 const targets=[...plan.posters.map(p=>({id:p.id,label:`→ ${p.name||'（未命名）'}`})),{id:NEW,label:'→ ＋ 新海報'},{id:OUT,label:'→ 不上海報'}];
 const choices=[...LAYOUTS,...materials.filter(m=>!LAYOUTS.some(l=>l.id===m.id))];
 const materialOptions=current=>`<option value="">自動（按格數用 A3 或 A2）</option>`+choices.map(m=>`<option value="${esc(m.id)}" ${m.id===current?'selected':''}>${esc(m.name)}</option>`).join('');
 const posters=plan.posters.map(p=>{
  const periods=posterPeriods(p,slots),over=p.slots.length>MAX;
  return `<section class="pb-poster ${periods.length>1||over?'pb-bad':''}" data-poster="${esc(p.id)}"><header>
   <input data-poster-name="${esc(p.id)}" value="${esc(p.name)}" maxlength="100" aria-label="海報名稱" ${editable?'':'disabled'}>
   <select data-poster-material="${esc(p.id)}" aria-label="底圖／版式" ${editable?'':'disabled'}>${materialOptions(p.material)}</select>
   <span class="pb-count ${over?'pb-over':''}">${p.slots.length}/${MAX} 格</span><span class="pb-period">${periods.map(esc).join('、')||'（空）'}</span></header>
   <span class="pb-heroes">${p.slots.filter(k=>slots[k].hero).length?`Hero ${p.slots.filter(k=>slots[k].hero).length} 格（放大在第一行）`:''}</span>
   <ol>${p.slots.map(k=>slotRow(k,slots[k],targets,p.id,purchaser)).join('')}</ol></section>`;
 }).join('');
 const out=plan.excluded.length?`<section class="pb-poster pb-out"><header><b>不上海報（${plan.excluded.length}）</b></header><ol>${plan.excluded.map(k=>slotRow(k,slots[k],targets,OUT)).join('')}</ol></section>`:'';
 const skipped=batch.skipped?.length?`<details class="pb-skipped"><summary>改價表本身不上海報的商品（${batch.skipped.length}）</summary><ul>${batch.skipped.map(s=>`<li>第 ${s.row} 行 · ${esc(s.code)} ${esc(s.name)}<small>${esc(s.reason)}</small></li>`).join('')}</ul></details>`:'';
 const head=purchaser?`<p><b>${esc(batch.cycle||batch.filename)}</b> · 自動切分為 ${plan.posters.filter(p=>p.slots.length).length} 個活動 · ${Object.keys(slots).length} 格商品</p>
  <p class="hint">請確認每個活動的商品名稱、品牌及 Hero（勾選的放大在第 1、2 格）。同一序號的多款商品放在同一格，名稱已由 AI 整理，可直接修改。TVC 不建立海報；底圖版式按活動自動選擇，市場部製作時可更換。確認後按下方「提交」，每個活動建立一個海報任務。</p>`
  :`<p><b>${esc(batch.filename)}</b> · ${esc(batch.created_by_name)} 上傳於 ${esc(when(batch.created_at))}${batch.activity_label?` · 海報活動：${esc(batch.activity_label)}`:''} · ${Object.keys(slots).length} 格商品</p>
  <p class="hint">系統已按推廣類別建議分組。用每格右邊的選單把商品移到其他海報、新海報或「不上海報」；可改海報名稱及選底圖／版式。確認後每張海報建立一個任務（提交人仍是上傳改價表的採購）。</p>`;
 return `<div class="pb-head">${head}
  ${issues.length?`<ul class="pb-issues">${issues.map(i=>`<li>${esc(i)}</li>`).join('')}</ul>`:'<p class="pb-ok">分配沒有問題，可以建立任務。</p>'}</div>
  <div class="pb-posters">${posters}${out}</div>${skipped}
  ${editable&&!purchaser?`<div class="property-buttons pb-actions"><button type="button" data-pb-new>＋ 新增空白海報</button><button type="button" data-pb-save>保存分配</button><button type="button" class="primary" data-pb-confirm ${issues.length?'disabled':''}>確認並建立 ${plan.posters.filter(p=>p.slots.length).length} 個海報任務</button></div>`:''}`;
}

export function renderBatchList(batches,{canAllocate,user}){
 const pending=batches.filter(b=>b.status==='pending');
 if(!pending.length)return '';
 return `<h2>待分配改價表（${pending.length}）</h2><ul class="pb-list">${pending.map(b=>`<li><b>${esc(b.filename)}</b><small>${esc(b.created_by_name)} · ${esc(when(b.created_at))} · ${b.slotCount} 格商品 · 建議 ${b.posterCount} 張海報${b.activity_label?` · ${esc(b.activity_label)}`:''}</small>
  ${canAllocate?`<button type="button" class="wf-btn wf-green wf-mini" data-pb-open="${esc(b.id)}">分配商品及海報</button>`:'<span class="hint">等待市場部分配</span>'}
  ${canAllocate||b.created_by===user.username?`<button type="button" class="wf-link" data-pb-cancel="${esc(b.id)}">取消</button>`:''}</li>`).join('')}</ul>`;
}

export {OUT,NEW};
