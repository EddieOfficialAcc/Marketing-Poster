// 商品表：海報上全部商品的名稱、規格、價錢等一覽及修改（與海報、最終 Excel 同一份資料）。
// 有活動表時逐格對照：與活動表不同的格標示並提示活動表的值；活動表有而海報沒有、或海報多出的商品另外列出。
// 只產生 HTML 及比較；修改由 app.js 套用（沿用編輯欄的價格範圍、第二件售價、件數及排版檢查）。
import {findFlag,originOptions} from './origin-flag.js';
import {retailErrors} from './retail.js';
import {GROUP_MODES} from './group-layout.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const text=value=>String(value??'').replace(/\s+/g,' ').trim();
const money=value=>{const n=Number(value);return Number.isFinite(n)&&String(value).trim()!==''?n:text(value);};
const prices=(a,b)=>[a,b].filter(v=>String(v??'').trim()!=='').map(money).sort((x,y)=>String(x).localeCompare(String(y),undefined,{numeric:true}));

export const COLUMNS=[
 ['brand','品牌','text'],['name','名稱','text'],['spec','規格','text'],['price','售價','price'],['quantity','件數','number'],
 ['price2','第二件售價','price'],['originalPrice','原價','price'],['originalPriceMax','原價上限／第二件原價','price'],['origin','產地','flag'],
 ['originalStrike','原價刪除線','strike'],['badge','角標','badge'],['averageRounding','平均價取整','rounding'],['category','品類','text']];
const BADGES=['新','熱賣','精選'],ROUNDING=[['integer','整元'],['tenth','一位小數'],['cent','兩位小數']];

// 每張商品卡與活動表那一行的差異：{欄位: 活動表的值}（與伺服器 sheet_mismatch 同一套規則）。
// printed：海報上此卡每張圖付印的貨號（與最終 Excel 相同），與活動表的第一至第四件貨號比較。
// columns：活動表有哪些欄；「有此欄而留空」＝海報亦不應有此項（新表清空了規格、原價、貨號等），不可沿用舊海報的值。
// 只填 Item_ID 而貨號留空：貨號來自該圖片庫商品，不算舊表留下的貨號（與伺服器相同）。
const EMPTY='（空）';
const foldedCode=value=>text(value).toLowerCase();
const codeSet=codes=>JSON.stringify([...new Set(codes.map(foldedCode))].sort());
// owners：兩件各自售價時 [第一件售價的貨號, 第二件售價的貨號]（每個價錢屬於哪件商品，不可對調）。
export function differences(node,row,printed=[],columns=[],owners=null){
 if(!row)return {};
 const diff={},cols=new Set(columns),given=key=>cols.has(key)||!!text(row[key]),shown=v=>text(v)||EMPTY;
 if(row.name&&text(node.name)!==text(row.name))diff.name=row.name;
 if(given('spec')&&text(node.spec)!==text(row.spec))diff.spec=shown(row.spec);
 if(row.quantity&&String(node.quantity||1)!==String(row.quantity))diff.quantity=row.quantity;
 const want=prices(row.price,row.price2),have=prices(node.price,node.price2);
 if(JSON.stringify(want)!==JSON.stringify(have)){diff.price=row.price2?`${row.price}／${row.price2}`:row.price;if(row.price2||node.price2)diff.price2=row.price2||'（沒有）';}
 if(row.price2&&node.price2&&owners?.length===2){
  const sheet=[text(row.code),text(row.code2)],keys=sheet.map(foldedCode);
  if(keys[0]!==keys[1]&&codeSet(owners)===codeSet(sheet)){
   const reversed=foldedCode(owners[0])===keys[1];
   if(!diff.price&&money(reversed?node.price2:node.price)!==money(row.price)){
    diff.price=`${row.price}（${sheet[0]}）`;diff.price2=`${row.price2}（${sheet[1]}）`;
   }
   if(reversed&&row.originalPrice2)row={...row,originalPrice:row.originalPrice2,originalPrice2:row.originalPrice};
  }
 }
 // 品牌（留空而名稱以品牌開頭亦算相同）、原價及產地（印在海報及最終 Excel 上）
 if(row.brand?text(node.brand)!==text(row.brand)&&!(!text(node.brand)&&text(node.name).startsWith(text(row.brand))):cols.has('brand')&&text(node.brand))diff.brand=shown(row.brand);
 const moneyDiff=key=>given(key)&&!(text(row[key])||text(node[key])?money(row[key])===money(node[key]):true);
 if(moneyDiff('originalPrice'))diff.originalPrice=shown(row.originalPrice);
 // 「原價上限／第二件原價」同一格：兩者都要相同，標示有差異的那一個。
 const extra=['originalPriceMax','originalPrice2'].find(moneyDiff);
 if(extra)diff.originalPriceMax=shown(row[extra]);
 if(cols.has('originalStrike')&&(text(node.originalPrice)||text(row.originalPrice))&&!!node.originalStrike!==!!row.originalStrike)diff.originalStrike=row.originalStrike?'是':'否';
 const codes=[row.code,row.code2,row.code3,row.code4].map(c=>text(c)).filter(Boolean);
 const codeColumn=['sku','code2','code3','code4'].some(k=>cols.has(k));
 if(codes.length?codeSet(printed)!==codeSet(codes):codeColumn&&printed.length&&!text(row.productid))diff.code=codes.join('、')||EMPTY;
 // 活動表指定了 Item_ID：海報的圖要是該圖片庫商品（換錯圖而保留貨號亦要提醒）
 if(Array.isArray(row.itemIdIssues)&&row.itemIdIssues.length)diff.productid=row.itemIdIssues.join('；');
 if(given('badge')&&text(node.badge)!==text(row.badge))diff.badge=row.badge||'（沒有）';
 const rounding=row.averageRounding||'tenth';   // 留空＝預設一位小數
 if(given('averageRounding')&&Number(row.quantity||1)>1&&(node.averageRounding||'tenth')!==rounding)diff.averageRounding=Object.fromEntries(ROUNDING)[rounding]||rounding;
 // 產地按海報實際採用的比較（與最終 Excel 相同）：選了國旗只看國旗，背後記下的舊產地不算；否則看記下的活動表產地。
 const shownOrigin=node.origin||node.originName?[node.origin,node.originName]:[node.originSuggested,node.originSuggestedName];
 if(row.origin){const flag=findFlag(row.origin);if(flag?!shownOrigin.some(v=>findFlag(v)?.code===flag.code):text(shownOrigin[1]).toLowerCase()!==text(row.origin).toLowerCase())diff.origin=row.origin;}
 else if(cols.has('origin')&&shownOrigin.some(Boolean))diff.origin=EMPTY;
 // 品類決定負責買手；擺法只在活動表指定（非自動）且同一格有兩張或以上圖片時比較。
 if(given('category')&&text(node.category)!==text(row.category))diff.category=shown(row.category);
 if(row.pictureLayout&&(node.pictures||[]).length>=2&&node.pictureLayout!==row.pictureLayout)diff.pictureLayout=GROUP_MODES[row.pictureLayout]||row.pictureLayout;
 return diff;
}

export function productTableHTML(project,{compare=null,editable=true,codes=()=>[],owners=()=>null}={}){
 const goods=project.nodes.filter(n=>n.type==='product');
 const rowOf=new Map((compare?.rows||[]).filter(r=>r.nodeId).map(r=>[r.nodeId,r]));
 const extras=new Set(compare?.extras||[]),columns=compare?.columns||[];
 const cell=(n,[key,,type],diff)=>{
  const value=key==='originalPriceMax'&&n.price2?n.originalPrice2:n[key];
  const prop=key==='originalPriceMax'&&n.price2?'originalPrice2':key;
  const mark=diff[key]!==undefined?` class="pt-diff" title="活動表：${esc(diff[key])}"`:'';
  const disabled=editable?'':' disabled';
  if(type==='strike')return `<td${mark}><select data-pt-node="${esc(n.id)}" data-pt-prop="originalStrike"${disabled}><option value="">否</option><option value="1" ${n.originalStrike?'selected':''}>是</option></select></td>`;
  if(type==='badge')return `<td${mark}><select data-pt-node="${esc(n.id)}" data-pt-prop="badge"${disabled}><option value="">（沒有）</option>${BADGES.map(b=>`<option ${n.badge===b?'selected':''}>${b}</option>`).join('')}</select></td>`;
  if(type==='rounding')return Number(n.quantity)>1?`<td${mark}><select data-pt-node="${esc(n.id)}" data-pt-prop="averageRounding"${disabled}>${ROUNDING.map(([v,t])=>`<option value="${v}" ${(n.averageRounding||'tenth')===v?'selected':''}>${t}</option>`).join('')}</select></td>`:'<td class="pt-na" title="多件優惠才顯示平均價">—</td>';
  if(type==='flag')return `<td${mark}><select data-pt-node="${esc(n.id)}" data-pt-prop="origin"${disabled}>${originOptions(n)}</select></td>`;
  if(key==='price2'&&(n.pictures||[]).length!==2&&!n.price2)return '<td class="pt-na" title="兩件商品（兩張圖）才可填第二件售價">—</td>';
  return `<td${mark}><input data-pt-node="${esc(n.id)}" data-pt-prop="${prop}" value="${esc(value??'')}" ${type==='number'?'type="number" min="1" max="99"':type==='price'?'inputmode="decimal"':`maxlength="${key==='brand'?60:100}"`}${disabled}></td>`;
 };
 const rows=goods.map((n,i)=>{
  const printed=codes(n),row=rowOf.get(n.id),diff=differences(n,row,printed,columns,owners(n)),problems=n.imageOnly?[]:retailErrors(n);
  const note=[extras.has(n.id)?'活動表沒有此商品':'',diff.pictureLayout?`擺法：海報為「${GROUP_MODES[n.pictureLayout]||'自動'}」，活動表為「${diff.pictureLayout}」（在右側商品面板改）`:'',
   diff.productid?`商品圖片 Item_ID 不符（${diff.productid}），請換回活動表指定的圖片`:'',...problems].filter(Boolean);
  return `<tr data-pt-row="${esc(n.id)}" class="${extras.has(n.id)?'pt-extra':''}${note.length?' pt-problem':''}"><td>${i+1}${n.imageOnly?'<small>只顯示圖片</small>':''}</td>
   ${COLUMNS.map(c=>cell(n,c,diff)).join('')}<td class="pt-code${diff.code?' pt-diff-code':''}"${diff.code?` title="活動表：${esc(diff.code)}"`:''}>${esc(printed.join('、'))}</td><td class="pt-note">${note.map(esc).join('<br>')}</td></tr>`;
 }).join('');
 const missing=(compare?.rows||[]).filter(r=>!r.nodeId);
 const diffCount=goods.reduce((sum,n)=>sum+Object.keys(differences(n,rowOf.get(n.id),codes(n),columns,owners(n))).length,0);
 // 只有全部配對且沒有差異才可說「相同」；部分配對時只說已配對的商品，完全沒有配對時直接說明。
 const paired=goods.filter(n=>rowOf.has(n.id)).length,clean=!missing.length&&!extras.size;
 const verdict=diffCount?`<b class="pt-diff-text">${diffCount} 格與活動表不同</b>（滑鼠停在標示的格上可看活動表的值）`
  :!paired?'<b class="pt-diff-text">海報上沒有商品與活動表配對</b>':clean?'商品內容與活動表相同':`已配對的 ${paired} 件商品內容與活動表相同`;
 const summary=compare?.error?`<p class="pt-summary"><b class="pt-diff-text">未能讀取活動表對照：${esc(compare.error)}</b>（請按「重新對照活動表」再試）</p>`:compare?.rows?.length?`<p class="pt-summary">對照活動表：${verdict}${missing.length?`；<b class="pt-diff-text">活動表有 ${missing.length} 件未放上海報</b>`:''}${extras.size?`；海報多出 ${extras.size} 件活動表沒有的商品`:''}</p>`:'<p class="pt-summary">此項目沒有活動表可對照。</p>';
 return `${summary}<div class="pt-wrap"><table class="product-table"><thead><tr><th>格</th>${COLUMNS.map(([,label])=>`<th>${label}</th>`).join('')}<th>貨號</th><th>問題</th></tr></thead><tbody>${rows||'<tr><td colspan="16">海報上未有商品</td></tr>'}</tbody></table></div>
 ${missing.length?`<h3>活動表有、海報沒有的商品</h3><ul class="pt-missing">${missing.map(r=>`<li>第 ${esc(r.row)} 行 · ${esc(r.name||(r.productid?`Item_ID ${r.productid}`:''))}${r.code?`（${esc(r.code)}）`:''} · ${esc(r.spec||'')} · $${esc(r.price)}${r.price2?`／$${esc(r.price2)}`:''}</li>`).join('')}</ul>`:''}`;
}
