// Prices refer to product identities, not the changing paint order of pictures.
// newCode：換成另一件商品時傳入新商品的編號（圖片及商品的舊編號不再適用）；抠圖等同一商品的換圖不傳，保留原編號。
// 每張圖付印的貨品編號（與 backend/deliverables.py picture_code 相同次序）：圖片記錄的編號 → 素材 SKU → 卡片／組合編號。
export function pictureCode(node,picture,asset){
 const codes=node.groupCodes||[];
 // 圖片記錄了貨號就用它；記錄為空字串＝活動表有貨號欄而留空，明確不印貨號（不改用素材 SKU）。
 if(picture&&typeof picture.code==='string')return picture.code.trim();
 if(picture?.code)return String(picture.code).trim();
 if(asset?.sku)return String(asset.sku).trim();
 const product=picture?.productId;
 if(product&&product===node.productId)return String(node.sku||codes[0]||'').trim();
 if(product&&product===node.price2ProductId&&codes.length>1)return String(codes[1]).trim();
 return '';
}
// 修改卡片貨號（屬性欄「商品編號 / SKU」）：主商品的圖片一併記下新貨號（最終 Excel 按圖片的貨號），組合編號第一件亦更新。
export function setCardCode(node,value){
 const old=node.sku;node.sku=value;
 if(!node.pictures&&!node.productId)return;   // 沒有圖片的卡片：貨號只記在卡片上
 const items=node.pictures||=[{id:`${node.id}-image`,productId:node.productId,x:0,y:0,w:1,h:1}];
 const second=node.price2&&items.length===2?secondPicture(node):null;
 for(const picture of items)if(picture.productId===node.productId&&picture!==second)picture.code=value;
 if(node.groupCodes?.length&&(!old||node.groupCodes[0]===old))node.groupCodes[0]=value;
}
// 換圖：newCode 未指定＝只換圖片，付印貨號保持原商品（按換圖前算出的編號記在圖片上，新圖的 SKU 不會取代它）；
// newCode 指定＝換成另一件商品（空字串＝清除）。assets：用來算出換圖前的編號。
export function replacePictureAsset(node,oldId,newId,pictureId=null,{newCode,assets}={}){
 let changed=false;
 // 指定換某一張圖時，卡片主商品／第二件只跟着換的是那一張（兩張圖可共用同一素材，不能只按素材判斷）。
 const items=node.pictures||[],second=node.price2&&items.length===2?secondPicture(node):null;
 const main=items.find(p=>p.productId===node.productId&&p!==second);
 const target=pictureId&&items.find(p=>p.id===pictureId);
 for(const picture of node.pictures||[]){
  if(picture.productId===oldId&&(!pictureId||picture.id===pictureId)){
   const before=newCode===undefined&&assets?pictureCode(node,picture,assets.find(a=>a.id===oldId)):'';
   picture.productId=newId;changed=true;
   // 原本沒有貨號而新圖有 SKU：記為空字串，否則付印貨號會改用新圖的 SKU。
   if(newCode===undefined&&assets&&(before||assets.find(a=>a.id===newId)?.sku))picture.code=before;
   if(newCode!==undefined){
    if(picture.code&&node.groupCodes)node.groupCodes=node.groupCodes.map(c=>c===picture.code?newCode:c);
    if(newCode)picture.code=newCode;else delete picture.code;
   }
  }
 }
 if(node.productId===oldId&&(!pictureId||changed&&(!main||target===main))){node.productId=newId;if(newCode!==undefined)node.sku=newCode;}
 if(changed&&node.price2ProductId===oldId&&(!pictureId||!second||target===second))node.price2ProductId=newId;
}

// 第二件獨立售價對應的那一張圖：優先按圖片記錄（兩張圖可能是同一素材）；舊資料按素材；
// 兩張圖素材相同又沒有記錄時，按匯入次序當第二張是第二件。
export function secondPicture(node){
 const items=node.pictures||[];
 if(node.price2PictureId){const pic=items.find(p=>p.id===node.price2PictureId);if(pic)return pic;}
 const bySource=items.filter(p=>p.productId===node.price2ProductId);
 if(bySource.length===1)return bySource[0];
 return items.length===2?items[1]:null;
}

export function repairPairedPriceBindings(project){
 const assets=new Map((project.products||[]).map(a=>[a.id,a]));
 let repaired=0;
 for(const node of project.nodes||[]){
  if(!node.price2||!Array.isArray(node.pictures)||node.pictures.length!==2)continue;
  const ids=[...new Set(node.pictures.map(p=>p.productId))];
  if(ids.length!==2||ids.some(id=>!assets.has(id))||ids.includes(node.price2ProductId))continue;
  const previous=node.price2ProductId,code=node.groupCodes?.[1];
  const candidates=ids.filter(id=>{
   const seen=new Set();let asset=assets.get(id);
   while(asset&&!seen.has(asset.id)){
    seen.add(asset.id);
    if(previous&&asset.originalAssetId===previous)return true;
    if(!previous&&code&&(asset.sku===code||asset.code===code))return true;
    asset=assets.get(asset.originalAssetId);
   }
   return false;
  });
  // Legacy two-picture cards used productId for the first product. Only use
  // that invariant when neither a previous binding nor an explicit code exists.
  if(!previous&&!code&&ids.includes(node.productId))candidates.push(...ids.filter(id=>id!==node.productId));
  if(candidates.length===1){node.price2ProductId=candidates[0];repaired++;}
 }
 return repaired;
}

// 修改第二件獨立售價：清空時一併清除第二件原價（其輸入框只在有第二件售價時顯示，否則留下無法修改的無效資料）。
export function setSecondPrice(node,value){
 node.price2=value;
 if(!value){delete node.originalPrice2;delete node.price2ProductId;delete node.price2PictureId;return node;}
 // 重新填寫：原綁定的圖片已刪除或換了時，改綁到目前的第二張圖（不可沿用已刪除的商品）。
 const items=node.pictures||[],bound=items.find(p=>p.id===node.price2PictureId)||items.find(p=>p.productId===node.price2ProductId&&p.productId!==node.productId);
 const target=bound||items.find(p=>p.productId!==node.productId)||items[1];
 if(target){node.price2ProductId=target.productId;node.price2PictureId=target.id;}
 return node;
}

// 價格範圍（例如「28-30」「$28–30」）：拆成兩個欄位，而不是寫入單一價格欄。
// 原價：28 為原價、30 為原價上限（兩件各自售價時為第二件原價）；售價：兩件商品時為第一件及第二件售價。
// 回傳 true＝已拆開；false＝不是範圍或此商品不適用（例如單一商品售價不可填範圍）。
export const PRICE_RANGE=/^\s*\$?\s*(\d+(?:\.\d{1,2})?)\s*[-–—~～至]\s*\$?\s*(\d+(?:\.\d{1,2})?)\s*$/;
export function applyPriceRange(node,key,value){
 const match=PRICE_RANGE.exec(String(value??''));if(!match)return false;
 const [,low,high]=match;
 if(key==='originalPrice'){node.originalPrice=low;if(node.price2){node.originalPrice2=high;delete node.originalPriceMax;}else node.originalPriceMax=high;return true;}
 if(key==='price'&&(node.price2||(node.pictures||[]).length===2)){node.price=low;setSecondPrice(node,high);node.quantity=1;return true;}
 return false;
}
