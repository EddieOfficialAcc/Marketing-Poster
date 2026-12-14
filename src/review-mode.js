// 採購核對模式（買手）：逐件簽名核對、直接改文字／價錢、按「更新」更換商品圖片、在海報上標記意見。
// 只產生 HTML；事件由 app.js 處理（沿用 data-prop／data-origin／data-compose 等既有欄位）。
import {needsOrigin,flagByCode,originOptions} from './origin-flag.js';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const time=value=>value?new Date(value).toLocaleString('zh-HK',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'';

export function reviewProduct(review,nodeId){return review?.products?.find(p=>p.id===nodeId)||null;}

// 意見圓點：編號按意見先後。
export function commentPins(review){return (review?.comments||[]).map((c,i)=>({x:c.x,y:c.y,label:i+1,resolved:!!c.resolved_at,id:c.id}));}

// 編輯模式下的核對（採購組長／採購主管，或代任何一步確認的管理員）：只顯示核對狀態及「我已核對此商品」，其餘沿用編輯面板。
export function reviewSignBlock({node,review,user}){
 const product=reviewProduct(review,node.id);if(!product)return '';
 const signers=product.signoffs||[],mine=[...signers,...(product.otherSignoffs||[])].some(s=>s.username===user.username);
 const signed=signers.length?`<p class="review-signers">✓ 已核對：${signers.map(s=>`${esc(s.name)}（${esc(time(s.at))}）`).join('、')}</p>`:'<p class="review-signers review-pending">尚未有買手核對此商品</p>';
 return `<div class="selection-title">核對商品 · 第 ${product.slot} 格</div>${signed}<button type="button" class="${mine?'':'primary'} review-sign" data-sign="${mine?'0':'1'}">${mine?'撤回我的核對':'✓ 我已核對此商品'}</button>`;
}

export function reviewProductPanel({node,review,user,pictures,selectedPicture,assets,supervisor=false}){
 const product=reviewProduct(review,node.id),signers=product?.signoffs||[],mine=[...signers,...(product?.otherSignoffs||[])].some(s=>s.username===user.username);
 // 品類及負責買手（coi PUR- 角色）：只有負責的買手核對才算；採購主管可簽但不代替負責買手。
 const owner=product?.category?`<p class="review-category">品類：${esc(product.category)}${product.buyers?.length?` · 負責：${product.buyers.map(esc).join('、')}`:' · 未分配負責買手（任何買手可核對）'}</p>`:'';
 const canSign=!product||product.mine||supervisor||mine;
 const field=(label,key,type='text',extra='')=>`<label>${label}<input data-prop="${key}" type="${type}" value="${esc(node[key]??'')}" ${extra}></label>`;
 const signed=signers.length?`<p class="review-signers">✓ 已核對：${signers.map(s=>`${esc(s.name)}（${esc(time(s.at))}）`).join('、')}</p>`:'<p class="review-signers review-pending">尚未有買手核對此商品</p>';
 const pictureOptions=pictures.map((p,i)=>{const a=assets.find(x=>x.id===p.productId);return `<option value="${esc(p.id)}" ${p.id===selectedPicture?'selected':''}>${i+1}. ${esc(a?.name||'圖片')}</option>`;}).join('');
 const assetOptions=assets.map(a=>`<option value="${esc(a.id)}">${esc(a.name)}${a.sku?` · ${esc(a.sku)}`:''}</option>`).join('');
 return `<div class="selection-title">核對商品 · 第 ${product?.slot||'?'} 格</div>${owner}${signed}
 ${canSign?`<button type="button" class="${mine?'':'primary'} review-sign" data-sign="${mine?'0':'1'}">${mine?'撤回我的核對':'✓ 我已核對此商品'}</button>`:'<p class="hint">此商品不屬你負責的品類，由負責買手核對；如有問題可在海報上標記意見或修改文字。</p>'}
 <div class="property-grid">${field('商品名稱','name','text','maxlength="100"')}${field('品牌','brand','text','maxlength="60"')}${field('規格','spec','text','maxlength="100"')}
 ${field(node.price2?'第一件售價':'優惠總價','price','text','inputmode="decimal"')}${field('優惠件數','quantity','number','min="1" max="99"')}
 ${node.price2||pictures.length===2?field('第二件售價（選填）','price2','text','inputmode="decimal"'):''}
 ${field(node.price2?'第一件原價':'原價','originalPrice','text','inputmode="decimal" placeholder="可填 28-30"')}
 ${node.price2?field('第二件原價','originalPrice2','text','inputmode="decimal"'):field('原價上限（選填）','originalPriceMax','text','inputmode="decimal"')}</div>
 <p class="hint">價格範圍（例如原價 28-30）可直接輸入，會自動拆成兩個欄位。</p>
 <label>產地國旗${needsOrigin(node)?'（酒類／油類須標示）':''}${!node.origin&&flagByCode(node.originSuggested)?`<small>（活動表產地：${esc(flagByCode(node.originSuggested).name)}，非酒類預設不顯示）</small>`:''}<select data-origin>${originOptions(node)}</select></label>
 <details class="review-pictures"><summary>組合商品圖片（伺服器圖片庫）</summary>
  <label>選擇格內圖片<select id="picture-select">${pictureOptions}</select></label>
  ${pictures.length>1?'<div class="property-buttons"><button type="button" class="danger" data-compose="remove-picture">刪除所選圖片</button></div>':''}
  <div class="lookup-row"><input data-lib-id inputmode="numeric" maxlength="12" placeholder="product_id，例如 4837" aria-label="圖片庫 product_id"><button type="button" class="primary" data-lib-lookup>查詢圖片庫</button></div>
  <div data-lib-result></div>
  <p class="hint">按 product_id 從伺服器圖片庫找出商品圖片，可「加入組合」或「替換所選圖片」；付印貨號跟隨所選商品。版面位置及大小由市場部負責。</p></details>
 <details class="review-swap"><summary>更換商品（輸入 product_id）</summary>
  <div class="lookup-row"><input data-swap-id inputmode="numeric" maxlength="12" placeholder="例如 4837" aria-label="product_id"><button type="button" class="primary" data-swap-lookup>查詢</button></div>
  <div data-swap-result></div>
  <p class="hint">從伺服器圖片庫找出該商品：名稱及貨號自動填上，選一張圖片即可更換；規格及價錢請再核對。</p></details>
 <button type="button" class="danger" data-review-delete="${esc(node.id)}">從海報刪除此商品</button>
 <p class="hint">修改、更換及刪除商品會自動保存並記入修改記錄；改完請按上方「保存並更新海報」，再按「買手確認」（會一併核對你負責的商品，不用逐件按）。</p>`;
}

// 組合商品：圖片庫查詢結果（每張圖可加入組合或替換所選圖片）。
export function libraryResult(found,{canAdd=true}={}){
 const photos=(found.photos||[]).map(p=>`<div class="swap-photo"><img src="${esc(p.imageUrl)}" alt="${esc(p.filename)}" loading="lazy"><small>${esc(p.filename)}</small>
  <div class="property-buttons">${canAdd?`<button type="button" data-lib-add="${esc(p.imageUrl)}" data-lib-file="${esc(p.filename)}">加入組合</button>`:''}<button type="button" data-lib-replace="${esc(p.imageUrl)}" data-lib-file="${esc(p.filename)}">替換所選圖片</button></div></div>`).join('');
 return `<p class="swap-found"><b>${esc(found.name||'（POS 沒有名稱）')}</b> · 貨號 ${esc(found.code||'—')} · product_id ${esc(found.productid)}</p>
 ${photos?`<div class="swap-photos">${photos}</div>`:'<p class="hint">圖片庫沒有此商品的圖片。</p>'}`;
}

// 更換商品的查詢結果：名稱、貨號及圖片庫的圖片（點選圖片即更換）；沒有圖片時可只換名稱及貨號。
export function swapResult(found){
 const photos=(found.photos||[]).map(p=>`<button type="button" class="swap-photo" data-swap-photo="${esc(p.imageUrl)}" data-swap-file="${esc(p.filename)}" title="${esc(p.angle)}"><img src="${esc(p.imageUrl)}" alt="${esc(p.filename)}" loading="lazy"><small>${esc(p.filename)}</small></button>`).join('');
 return `<p class="swap-found"><b>${esc(found.name||'（POS 沒有名稱）')}</b> · 貨號 ${esc(found.code||'—')} · product_id ${esc(found.productid)}</p>
 ${photos?`<p class="hint">點選圖片即更換：</p><div class="swap-photos">${photos}</div>`:'<p class="hint">圖片庫沒有此商品的圖片。</p>'}
 <button type="button" data-swap-keep-image>只換名稱及貨號（保留目前圖片）</button>`;
}

export function reviewSummary({review,user,canResolve,pinning,pendingPin}){
 if(!review)return '';
 const products=review.products||[],done=products.filter(p=>p.signoffs.length).length;
 const mineLeft=products.filter(p=>p.mine&&!p.signoffs.length).length;
 const pending=products.filter(p=>!p.signoffs.length).sort((a,b)=>b.mine-a.mine).map(p=>`<li class="${p.mine?'review-mine':''}"><button type="button" class="text-button" data-review-node="${esc(p.id)}">第 ${p.slot} 格 · ${esc(p.name)}</button>${p.mine?' <b>你負責</b>':p.buyers?.length?`<small>${p.buyers.map(esc).join('、')}</small>`:''}</li>`).join('');
 const form=pendingPin?`<form class="review-comment-form" data-comment-form><label>意見（已在海報上標記位置）<textarea name="text" rows="3" maxlength="500" required></textarea></label><div class="property-buttons"><button class="primary" type="submit">加入意見</button><button type="button" data-cancel-pin>取消</button></div></form>`:'';
 const comments=(review.comments||[]).map((c,i)=>`<li class="${c.resolved_at?'resolved':''}"><b>${i+1}</b> ${esc(c.text)}<small>${esc(c.author_name)} · ${esc(time(c.at))}${c.resolved_at?` · 已處理（${esc(c.resolved_by_name)}）`:''}</small>${canResolve||c.author===user.username?`<button type="button" class="text-button" data-resolve-comment="${c.id}" data-resolved="${c.resolved_at?'0':'1'}">${c.resolved_at?'重新打開':'標為已處理'}</button>`:''}</li>`).join('');
 return `<section class="review-summary"><h3>第 ${review.round} 輪核對 · 已核對 ${done}/${products.length} 件</h3>${products.some(p=>p.mine)?`<p class="${mineLeft?'review-pending':'review-done'}">${mineLeft?`你負責的商品還有 ${mineLeft} 件未核對`:'你負責的商品已全部核對'}</p>`:''}
 ${pending?`<p class="hint">未核對：</p><ul class="review-pending-list">${pending}</ul>`:products.length?'<p class="review-done">全部商品已核對；請按上方「買手確認」。</p>':''}
 <button type="button" data-start-pin ${pinning?'aria-pressed="true"':''}>${pinning?'請點選海報上的位置…':'＋ 在海報上標記意見'}</button>${form}
 <h3>海報意見（${(review.comments||[]).length}）</h3>${comments?`<ol class="review-comments">${comments}</ol>`:'<p class="hint">暫無意見</p>'}</section>`;
}
