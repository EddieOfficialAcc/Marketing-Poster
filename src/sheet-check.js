// 採購提交活動表前的「檢查 Excel」：列出每行的錯誤（必須修正）及提醒（可能漏填），可直接在結果中修改，
// 由伺服器寫回 Excel 後重新檢查。沒有錯誤、並確認提醒後才可提交；提交的是修改後的檔案。
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
export const FIELD_LABELS={campaign:'活動名稱',brand:'品牌',name:'商品名稱',sku:'商品編號',productid:'Item_ID',productid2:'Item_ID2',productid3:'Item_ID3',productid4:'Item_ID4',category:'品類',spec:'規格',price:'優惠總價',quantity:'優惠件數',
 originalPrice:'原價',originalPriceMax:'原價上限',start:'開始日期',end:'結束日期',stores:'適用門店',code2:'商品編號2',code3:'商品編號3',code4:'商品編號4',
 price2:'第二件售價',originalPrice2:'第二件原價',averageRounding:'平均價取整',originalStrike:'原價刪除線',badge:'促銷角標',pictureLayout:'擺法',origin:'產地',layoutRows:'每行商品數'};
const PLACEHOLDERS={start:'YYYY-MM-DD',end:'YYYY-MM-DD',price:'例如 36',quantity:'1–99',originalPrice:'例如 19.9',badge:'新／熱賣／精選',originalStrike:'是／否',averageRounding:'整元／一位小數／兩位小數'};

async function toBase64(file){
 const bytes=new Uint8Array(await file.arrayBuffer());let binary='';
 for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
 return btoa(binary);
}
function fromBase64(text,name,type){
 const binary=atob(text),bytes=new Uint8Array(binary.length);
 for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
 return new File([bytes],name,{type});
}

// 檢查結果的 HTML：每項問題一行；可修改的儲存格附輸入框（預填目前內容）。
export function renderCheck(result,{edited=false}={}){
 const issues=result.issues||[],errors=issues.filter(i=>i.level==='error'),warnings=issues.filter(i=>i.level==='warning');
 const cell=(row,field)=>result.cells?.find(c=>c.row===row)?.values?.[field]??'';
 // 位置顯示該行商品（名稱＋編號），方便對照 Excel；行號放在滑鼠提示。
 const where=row=>{
  if(!row)return '整張表';
  const name=cell(row,'name'),code=cell(row,'sku')||cell(row,'productid');
  if(!name&&!code)return `第 ${row} 行`;
  return `<span class="wf-check-item" title="Excel 第 ${row} 行">${name?`<strong>${esc(name)}</strong>`:''}${code?`<small>${esc(code)}</small>`:''}</span>`;
 };
 const s=result.summary;
 const head=errors.length?`<p class="wf-check-status wf-check-bad">有 ${errors.length} 個錯誤必須修正${warnings.length?`，另有 ${warnings.length} 個提醒`:''}</p>`
  :warnings.length?`<p class="wf-check-status wf-check-warn">沒有錯誤；有 ${warnings.length} 個提醒，請確認是否漏填</p>`:'<p class="wf-check-status wf-check-ok">檢查通過，沒有發現問題</p>';
 const summary=s?`<p class="hint">${esc(s.name)} · ${esc(s.start)} 至 ${esc(s.end)} · ${esc(s.stores)} · ${s.count} 件商品</p>`:'';
 // 採購部改價表：不能在此修改（請改原表後重新選擇），列出會建立的海報及不上海報的商品。
 const readonly=!!result.readonly,sheet=result.priceSheet;
 const posters=sheet?`<div class="wf-price-sheet"><p><b>將建立 ${sheet.posters.length} 張海報任務</b>（每個推廣類別一張；同一序號的多款商品放同一格，Hero 排最前）</p><ul>${sheet.posters.map(p=>`<li>${esc(p.name)} · ${p.count} 格 · ${esc(p.start)} 至 ${esc(p.end)}</li>`).join('')}</ul>
  ${sheet.skipped.length?`<details><summary>不上海報的商品（${sheet.skipped.length}）</summary><ul>${sheet.skipped.map(s=>`<li>第 ${s.row} 行 · ${esc(s.code)} ${esc(s.name)}${s.category?` · ${esc(s.category)}`:''}<small>${esc(s.reason)}</small></li>`).join('')}</ul></details>`:''}</div>`:'';
 const rows=issues.map(i=>{
  const editable=!readonly&&i.row&&i.field&&FIELD_LABELS[i.field];
  const input=editable?`<input data-edit-row="${i.row}" data-edit-field="${esc(i.field)}" data-original="${esc(cell(i.row,i.field))}" value="${esc(cell(i.row,i.field))}" placeholder="${esc(PLACEHOLDERS[i.field]||'')}" aria-label="第 ${i.row} 行${esc(FIELD_LABELS[i.field])}">`
   :`<small>${readonly?'請在改價表修正後重新選擇檔案':i.row?'請在 Excel 修正':'請在 Excel 修正後重新選擇檔案'}</small>`;
  return `<tr class="wf-check-${i.level}"><td>${where(i.row)}</td><td>${esc(FIELD_LABELS[i.field]||'—')}</td><td><b>${i.level==='error'?'錯誤':'提醒'}</b> ${esc(i.message)}</td><td>${input}</td></tr>`;
 }).join('');
 const table=issues.length?`<div class="wf-check-table"><table><thead><tr><th>商品</th><th>欄位</th><th>問題</th><th>修改</th></tr></thead><tbody>${rows}</tbody></table></div>`:'';
 const anyEditable=!readonly&&issues.some(i=>i.row&&i.field&&FIELD_LABELS[i.field]);
 const actions=`<div class="wf-check-actions">${anyEditable?'<button type="button" data-apply-edits>套用修改並重新檢查</button>':''}${edited?'<button type="button" data-download-fixed>下載修改後的 Excel</button>':''}</div>`;
 const confirm=!errors.length&&warnings.length?'<label class="wf-check-confirm"><input type="checkbox" data-confirm-warnings> 我已確認以上提醒，照樣提交</label>':'';
 return head+summary+posters+table+actions+confirm;
}

// 把檢查接到上傳表單：form 內須有 name="sheet" 檔案欄、[data-check] 按鈕、[data-check-result] 區域及提交按鈕。
// onResult(result)：每次得到（或清除）檢查結果時通知頁面，例如顯示改價表的活動確認。
export function installSheetCheck(form,api,{onResult=()=>{}}={}){
 const input=form.sheet,box=form.querySelector('[data-check-result]'),submit=form.querySelector('[type=submit]'),button=form.querySelector('[data-check]');
 let file=null,result=null,edited=false,pendingEdits=false,generation=0;
 const busy=new Set();   // 正在提交的檔案（可同時有幾份在途：先返回的那份不可令仍在途的另一份可再提交）  // generation：換檔或重新檢查後，較早的檢查回應一律作廢
 const ready=()=>!!(!pendingEdits&&file&&result?.ok&&(!result.issues.some(i=>i.level==='warning')||box.querySelector('[data-confirm-warnings]')?.checked));
 // 提交中：勾選／取消「已確認提醒」亦不可重新啟用提交（否則同一檔案會重複建單）；換檔或重新檢查後是另一份，可以提交。
 const update=()=>{const sending=busy.has(file);submit.disabled=sending||!ready();submit.title=sending?'提交中…':pendingEdits?'請先套用修改並重新檢查':submit.disabled?(result?'請先修正錯誤或確認提醒':'請先按「檢查 Excel」'):'';};
 const show=html=>{pendingEdits=false;box.innerHTML=html;update();};
 const changedFields=()=>[...box.querySelectorAll('[data-edit-row]')].filter(el=>el.value.trim()!==el.dataset.original);
 box.addEventListener('input',e=>{
  if(!e.target.matches('[data-edit-row]'))return;
  pendingEdits=changedFields().length>0;
  button.disabled=pendingEdits;
  update();
 });
 // 換檔時作廢進行中的檢查並恢復「檢查 Excel」（舊檢查完成時不會再改動按鈕）。
 const reset=()=>{generation++;box.inert=false;file=null;result=null;edited=false;button.disabled=false;onResult(null);show(input.files?.[0]?'<p class="hint">請按「檢查 Excel」，確認沒有錯誤或漏填後才可提交。</p>':'');};
 input.addEventListener('change',reset);
 const run=async()=>{
  // 同一個檔案已在結果中修改：重新檢查修改後的內容，不可重新讀取原檔而丟棄修改。
  const ticket=++generation,original=input.files?.[0]||null,checking=edited&&file?file:original,keepEdited=edited&&!!file;
  file=null;result=null;edited=false;   // 檢查完成前不可提交
  if(!checking){show('<p class="wf-error">請先選擇活動表</p>');return;}
  button.disabled=true;onResult(null);show(`<p class="hint">檢查中…${/\.xlsb$|\.xlsx$/i.test(checking.name)?'（改價表：自動切分活動並由 AI 整理同一格的商品名稱，約需數秒）':''}</p>`);
  try{
   const checked=await api(`/api/workflow/check?filename=${encodeURIComponent(checking.name)}`,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:checking});
   // 檢查期間換了檔案或再按檢查：這個結果不屬於目前的檔案，不採用。
   if(ticket!==generation||input.files?.[0]!==original)return;
   file=checking;result=checked;edited=keepEdited;show(renderCheck(result,{edited}));onResult(result);
  }
  catch(error){if(ticket===generation){result=null;if(keepEdited){file=checking;edited=true;}show(`<p class="wf-error">${esc(error.message)}</p>`);}}
  finally{if(ticket===generation)button.disabled=false;}
 };
 button.addEventListener('click',run);
 box.addEventListener('change',e=>{if(e.target.matches('[data-confirm-warnings]'))update();});
 box.addEventListener('click',async e=>{
  if(e.target.closest('[data-download-fixed]')&&file){const a=document.createElement('a');a.href=URL.createObjectURL(file);a.download=file.name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);return;}
  const apply=e.target.closest('[data-apply-edits]');if(!apply||!file)return;
  const edits=changedFields().map(el=>({row:Number(el.dataset.editRow),field:el.dataset.editField,value:el.value.trim()}));
  if(!edits.length){apply.insertAdjacentHTML('afterend','<small class="wf-error"> 請先在「修改」欄輸入正確內容</small>');return;}
  apply.disabled=true;button.disabled=true;box.inert=true;
  const ticket=++generation,source=file,previous=result;result=null;update();   // 修改完成前不可提交
  try{
   const fixed=await api(`/api/workflow/check/fix?filename=${encodeURIComponent(source.name)}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sheet:await toBase64(source),edits})});
   if(ticket!==generation)return;   // 期間換了檔案：不採用
   file=fromBase64(fixed.sheet,source.name,source.type);result=fixed.check;edited=true;show(renderCheck(result,{edited}));onResult(result);
  }catch(error){if(ticket!==generation)return;result=previous;update();apply.disabled=false;apply.insertAdjacentHTML('afterend',`<small class="wf-error"> ${esc(error.message)}</small>`);}
  finally{if(ticket===generation){box.inert=false;button.disabled=pendingEdits;}}
 });
 reset();
 // file()：要提交的檔案（含檢查中套用的修改）；edited()：是否已修改原檔。
 // refresh()：提交完成後按目前檢查結果重設提交按鈕（有錯誤時保持停用，不可直接啟用）。
 // submitting(true) 在提交開始時呼叫，回傳此次提交的檔案；完成時以 submitting(false, 該檔案) 結束。提交中 file() 回傳 null。
 const submitting=(sending,sent=file)=>{if(sending)busy.add(file);else busy.delete(sent);update();return sent;};
 return {file:()=>ready()&&!busy.has(file)?file:null,edited:()=>edited,reset,result:()=>ready()?result:null,refresh:update,submitting};
}
