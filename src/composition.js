import {secondPicture,pictureCode} from './paired-prices.js';
import {bestPictureLayout, imageRatio, productMetrics, imageRegion} from './auto-layout.js';
import { uid, PICTURE_MAX } from './model.js';
import {GROUP_MODES, arrangeGroup, recommendGroupLayout, measured, putSmallerInFront, contentBounds} from './group-layout.js';

export function pictures(node) {
  return node.pictures || [{ id: `${node.id}-image`, productId: node.productId, x: 0, y: 0, w: 1, h: 1 }];
}
export function ensurePictures(node) { return node.pictures ||= pictures(node); }
// 商品圖陰影：強度 0–30；模糊、位移按商品格大小，越強越深（最深約 55%），任何格大小都看得出分別。
export function shadowStyle(node){
  const s=Math.max(0,Math.min(30,Number(node.shadow)||0));if(!s)return null;
  const k=Math.max(.5,Math.min(node.w||0,node.h||0)/250);
  return {color:`rgba(28,36,27,${(.18+s/30*.37).toFixed(3)})`,blur:s*k*.9,offsetX:s*k*.15,offsetY:s*k*.35};
}
// 圖片旋轉（每次 +90°）：quarter＝旋轉後寬高是否對調；drawn＝原圖在框內按旋轉後比例放入、底部置中時的大小。
export const quarter = pic => (pic.rotate || 0) % 180 === 90;
// 旋轉 90°：圖框一併轉向（以圖片中心為軸），圖片大小不變，只改方向。
// area：圖區的寬高（圖框 x/y/w/h 以其為單位）；ratio：原圖寬 ÷ 高。缺少時只改角度（圖片按新方向重新縮放至舊框）。
export function rotatePicture(pic, area = null, ratio = null) {
  if (area && ratio > 0) {
    const bw = pic.w * area.w, bh = pic.h * area.h, [fw, fh] = quarter(pic) ? [1, ratio] : [ratio, 1];
    // 與 drawnPicture 相同：圖片在框內水平置中、貼框底；以繪出圖片的中心為軸。
    const scale = Math.min(bw / fw, bh / fh), cx = pic.x * area.w + bw / 2, cy = pic.y * area.h + bh - fh * scale / 2;
    let w = fh * scale / area.w, h = fw * scale / area.h;   // 轉向後的外框：寬高對調（以圖區為單位）
    const x0 = cx / area.w, y0 = cy / area.h;
    // 極端情況（大圖轉向後遠超出圖區）才縮小，保持在存檔允許範圍（與 model.js 校驗相同：起點不小於 -PICTURE_MAX、終點不超過 PICTURE_MAX+1、寬高不超過 PICTURE_MAX）。
    // 透明留白大的圖框本身可超出舊的 -1～2 範圍；中心點仍在允許範圍內，縮放比例必為正數。
    const c = v => Math.max(-PICTURE_MAX, Math.min(PICTURE_MAX + 1, v)), cx0 = c(x0), cy0 = c(y0);
    const fit = Math.min(1, PICTURE_MAX / w, PICTURE_MAX / h, ...[[cx0, w], [cy0, h]].map(([m, d]) => Math.min((m + PICTURE_MAX) / (d / 2), (PICTURE_MAX + 1 - m) / (d / 2))));
    if (fit < 1) { w *= fit; h *= fit; }
    Object.assign(pic, { x: cx0 - w / 2, y: cy0 - h / 2, w, h });
  }
  pic.rotate = ((pic.rotate || 0) + 90) % 360; if (!pic.rotate) delete pic.rotate;
}
export function drawnPicture(pic, box, width, height) {
  const [rw, rh] = quarter(pic) ? [height, width] : [width, height], scale = Math.min(box.w / rw, box.h / rh);
  // cx/cy：旋轉後外框的中心；w/h：未旋轉原圖的繪製大小。
  return { scale, w: width * scale, h: height * scale, cx: box.x + box.w / 2, cy: box.y + box.h - rh * scale / 2 };
}
export function layoutPictures(node, mode = 'side', assets = null) {
  const items = ensurePictures(node), count = items.length;
  if(GROUP_MODES[mode]&&assets&&count>=2){arrangeGroup(node,mode,assets);return;}
  node.pictureLayout = mode;
  if(mode==='overlap' && count>=2 && assets){
    const area=imageRegion(node);
    const bounds=items.map(p=>assets.find(a=>a.id===p.productId)?.imageBounds||{x:0,w:1});
    const heights=items.map((_,i)=>.87+.13*i/(count-1));
    const widths=items.map((p,i)=>imageRatio(assets.find(a=>a.id===p.productId))*heights[i]);
    const xs=[0];
    for(let i=1;i<count;i++){
      const previousRight=xs[i-1]+widths[i-1]*(bounds[i-1].x+bounds[i-1].w);
      const overlap=Math.min(widths[i-1]*bounds[i-1].w,widths[i]*bounds[i].w)*.18;
      xs.push(previousRight-overlap-widths[i]*bounds[i].x);
    }
    const minX=Math.min(...xs),span=Math.max(...xs.map((x,i)=>x+widths[i]))-minX;
    const scale=Math.min(area.w/span,area.h/1.08);
    const left=(area.w-span*scale)/2,top=(area.h-1.08*scale)/2;
    items.forEach((p,i)=>Object.assign(p,{
      x:(left+(xs[i]-minX)*scale)/area.w,
      y:(top+.08*i/(count-1)*scale)/area.h,
      w:widths[i]*scale/area.w,h:heights[i]*scale/area.h
    }));
    return;
  }
  items.forEach((p, i) => {
    if (count === 1) Object.assign(p, { x: 0, y: 0, w: 1, h: 1 });
    else if (mode === 'stack') Object.assign(p, { x: 0, y: i/count, w: 1, h: 1/count });
    else if (mode === 'side') Object.assign(p, { x: i/count, y: 0, w: 1/count, h: 1 });
    else Object.assign(p, { x: .32*i/(count-1), y: 0, w: .68, h: .85+.15*i/(count-1) });
  });
}
export function addPicture(node, productId) {
  if(node.price2)throw new Error('各自售價的組件只支援兩件商品；請先清除第二件售價再加圖片');
  const items = ensurePictures(node);
  if (items.length >= 6) throw new Error('每個商品組件最多 6 張圖片');
  items.push({ id: uid(), productId, x: 0, y: 0, w: 1, h: 1 });
  layoutPictures(node,node.pictureLayout==='overlap'||items.length===2?'overlap':'side');
  return items.at(-1).id;
}
export function movePicture(node, id, direction) {
  const items = ensurePictures(node), index = items.findIndex(p => p.id === id);
  if (index < 0) return;
  const next = Math.max(0, Math.min(items.length - 1, index + direction));
  const [item] = items.splice(index, 1); items.splice(next, 0, item);
}
export function mergeProducts(project, primaryId, otherId) {
  const primary=project.nodes.find(n=>n.id===primaryId), other=project.nodes.find(n=>n.id===otherId);
  if(!primary || !other || primary===other || primary.type!=='product' || other.type!=='product') throw new Error('請選擇另一個商品組件');
  if(pictures(primary).length+pictures(other).length>6) throw new Error('合併後不可超過 6 張圖片');
  // 優惠件數上限 99：超過時不合併（截斷會改變優惠含義，例如平均每件價錯誤）。
  if((Number(primary.quantity)||1)+(Number(other.quantity)||1)>99) throw new Error(`合併後優惠件數為 ${(Number(primary.quantity)||1)+(Number(other.quantity)||1)} 件，超過上限 99 件，未有合併`);
  // 合併前先把每張圖付印的貨號記在圖片上：合併後不再有原卡的貨號及組合編號可推算。
  for(const node of [primary,other])for(const p of ensurePictures(node)){
    const code=pictureCode(node,p,project.products?.find(a=>a.id===p.productId));
    if(typeof p.code==='string'||code)p.code=code;
  }
  // Keep the primary metadata, but never silently reuse a price for a new offer.
  primary.pictures=[...primary.pictures,...other.pictures.map(p=>({...p,id:uid()}))];
  delete primary.price2;delete primary.originalPrice2;delete primary.price2ProductId;delete primary.groupCodes;
  primary.quantity=(Number(primary.quantity)||1)+(Number(other.quantity)||1);primary.price='';
  project.nodes=project.nodes.filter(n=>n.id!==otherId);layoutPictures(primary);
  return primary;
}

// Picture array order is the paint order in both Canvas and Fabric renderers.
export function cycleOverlap(node) {
  const items=ensurePictures(node);
  if(items.length<2)return;
  const legacyOverlap=!node.pictureLayout&&items.some((a,i)=>items.slice(i+1).some(b=>a.x<b.x+b.w&&a.x+a.w>b.x&&a.y<b.y+b.h&&a.y+a.h>b.y));
  if(node.pictureLayout==='overlap'||legacyOverlap){
    items.push(items.shift());
    node.pictureLayout='overlap';
  }else layoutPictures(node,'overlap');
}

// 單張去底圖：按商品本身（扣除透明邊）放大到填滿商品圖區，水平置中、底部對齊；透明邊可伸出圖區（不會顯示）。
// 未量度或未去底的相片背景會露出，維持整張圖放入圖區。
export function fitSinglePicture(node, assets) {
  const items = ensurePictures(node), asset = assets?.find(a => a.id === items[0]?.productId);
  if (items.length !== 1) return false;
  Object.assign(items[0], {x: 0, y: 0, w: 1, h: 1});
  if (!(asset?.imageWidth > 0 && asset?.imageHeight > 0) || !asset.imageBounds || asset.imageBounds.opaque) return false;
  // 範圍以 160px 縮圖量度，每邊多留一格像素，避免切到商品邊緣。
  const raw = contentBounds(asset), px = 1 / 160, b = {x: Math.max(0, raw.x - px), y: Math.max(0, raw.y - px)};
  b.w = Math.min(1, raw.x + raw.w + px) - b.x; b.h = Math.min(1, raw.y + raw.h + px) - b.y;
  const area = imageRegion(node), areaW = Math.max(1, area.w), areaH = Math.max(1, area.h);
  const scale = Math.min(areaW / (asset.imageWidth * b.w), areaH / (asset.imageHeight * b.h), PICTURE_MAX * areaW / asset.imageWidth, PICTURE_MAX * areaH / asset.imageHeight);
  const fullW = asset.imageWidth * scale, fullH = asset.imageHeight * scale;
  const left = (areaW - fullW * b.w) / 2 - b.x * fullW, top = areaH - (b.y + b.h) * fullH;
  Object.assign(items[0], {x: left / areaW, y: top / areaH, w: fullW / areaW, h: fullH / areaH});
  return true;
}

export function autoLayoutPictures(node, assets) {
  if (pictures(node).length === 1) { fitSinglePicture(node, assets); return; }
  // 使用者或 Excel「擺法」指定的擺法在重新排列時保留；否則已量度尺寸的組合按商品形狀選擇擺法（見 group-layout.js）。
  if(node.pictureLayoutChosen&&GROUP_MODES[node.pictureLayout]&&pictures(node).length>=2){ensurePictures(node);arrangeGroup(node,node.pictureLayout,assets||[]);return;}
  const recommended=measured(pictures(node),assets||[])?recommendGroupLayout(pictures(node),assets,node):null;
  if(recommended){
    ensurePictures(node);
    // 有前後之分的擺法：規格較小的一件放在前面（使用者按過「前後對調」則保留其次序）。
    if(['diagonal','stack'].includes(recommended)&&!node.pictureOrderChosen)putSmallerInFront(node,assets);
    arrangeGroup(node,recommended,assets);return;
  }
  if(pictures(node).length===2||node.pictureLayout==='overlap'){layoutPictures(node,'overlap',assets);return;}
  layoutPictures(node,bestPictureLayout(node,assets));
  const items=ensurePictures(node),count=items.length;
  if(count<2)return;
  const gap=.04,span=(1-gap*(count-1))/count;
  items.forEach((p,i)=>Object.assign(p,node.pictureLayout==='stack'
    ?{x:0,y:i*(span+gap),w:1,h:span}
    :{x:i*(span+gap),y:0,w:span,h:1}));
}

export function removePicture(node,id) {
  const items=ensurePictures(node),index=items.findIndex(p=>p.id===id);
  if(index<0)return false;
  if(items.length===1)throw new Error('最後一張圖片請刪除整個商品組件');
  // 名稱「米／麵」按商品次序（第一件、第二件），不是圖片前後層次序：先按組合編號，其次按第二件售價找出此圖是第幾件。
  const removed=items[index],codes=node.groupCodes||[],second=node.price2&&items.length===2?secondPicture(node):null;
  const position=removed.code&&codes.filter(c=>c===removed.code).length===1?codes.indexOf(removed.code):second?(second.id===id?1:0):index;
  if(node.price2){
    // 按「哪一張圖是第二件」判斷（兩張圖可能共用同一素材，不能只比素材）：刪了第一件，留下的第二件用回自己的售價、原價及編號。
    const second=secondPicture(node);
    if(second&&second.id!==id){node.price=node.price2;node.originalPrice=node.originalPrice2||'';node.sku=second.code||node.groupCodes?.[1]||node.sku;}
    delete node.price2;delete node.originalPrice2;delete node.price2ProductId;delete node.price2PictureId;delete node.originalPriceMax;delete node.groupCodes;
  }
  // 組合名稱按圖片次序以「／」連接（例如「米／麵」）：刪圖後一併拿走該件的名稱，標題只描述留下的商品。
  const separator=[' / ','／','/'].find(sep=>String(node.name||'').includes(sep));
  const parts=separator?String(node.name).split(separator):[];
  if(parts.length===items.length){parts.splice(position,1);node.name=parts.join(separator).trim();}
  items.splice(index,1);node.productId=items[0].productId;
  if(items.length===1)layoutPictures(node,'side');
  return true;
}
export function pictureAt(node,point,assets) {
  if(node.type!=='product')return null;
  const box=imageRegion(node),areaH=box.h;
  for(const pic of [...pictures(node)].reverse()){
    // 旋轉 90°／270° 後佔用範圍的寬高對調（與 drawnPicture 相同：框內置中、貼框底）。
    const raw=imageRatio(assets.find(a=>a.id===pic.productId)),ratio=quarter(pic)?1/raw:raw;
    const height=Math.min(pic.h*areaH,pic.w*box.w/ratio),width=height*ratio;
    const x=node.x+box.x+pic.x*box.w+(pic.w*box.w-width)/2,y=node.y+box.y+(pic.y+pic.h)*areaH-height;
    if(point.x>=x&&point.x<=x+width&&point.y>=y&&point.y<=y+height)return pic.id;
  }
  return null;
}

// 單張去底圖在格子內的實際商品範圍（絕對座標）；未量度、未去底或多張圖的格子回傳 null。
function singleContent(node, assets) {
  const items = pictures(node), asset = items.length === 1 && assets?.find(a => a.id === items[0].productId);
  if (!asset || !(asset.imageWidth > 0 && asset.imageHeight > 0) || !asset.imageBounds || asset.imageBounds.opaque) return null;
  const area = imageRegion(node), p = items[0], b = contentBounds(asset);
  const s = Math.min(p.w * area.w / asset.imageWidth, p.h * area.h / asset.imageHeight), w = asset.imageWidth * s, h = asset.imageHeight * s;
  const x = node.x + area.x + p.x * area.w + (p.w * area.w - w) / 2, y = node.y + area.y + (p.y + p.h) * area.h - h;
  return {asset, area, b, w, h, rect: {x: x + b.x * w, y: y + b.y * h, w: b.w * w, h: b.h * h}};
}
// 每格佔用的範圍：商品圖（多張圖的組合按整個圖區）及圖區以下的文字價格區。
function occupied(node, assets) {
  const area = imageRegion(node), own = singleContent(node, assets);
  const image = own ? own.rect : {x: node.x + area.x, y: node.y + area.y, w: area.w, h: area.h};
  return [image, {x: node.x, y: node.y + area.y + area.h, w: node.w, h: Math.max(0, node.h - area.y - area.h)}];
}
const MAX_GROW = 1.25;
// 橫長商品（先碰到圖區左右邊）借用左右相鄰格子未用的空白放大，最多 125%；
// 與相鄰商品及文字至少相隔格寬 4%，不超出整版商品範圍，高度不超出本格圖區。
// targets（預設全部）先還原為圖區內大小再放大，可重複執行；其他格子只作障礙物。
export function growPictures(nodes, assets, targets = nodes) {
  const products = nodes.filter(n => n.type === 'product' && !n.imageOnly);
  if (!products.length) return;
  const left = Math.min(...products.map(n => n.x)), right = Math.max(...products.map(n => n.x + n.w));
  const grow = products.filter(n => targets.includes(n) && !n.locked && pictures(n).length === 1);
  grow.forEach(n => fitSinglePicture(n, assets));
  for (const node of grow.sort((a, b) => a.y - b.y || a.x - b.x)) {
    const own = singleContent(node, assets);
    if (!own) continue;
    const {asset, area, b, rect} = own, gap = node.w * .04;
    // 只處理寬度受限的商品（上方仍有空位）。
    if (rect.h >= area.h * .97) continue;
    const top = node.y + area.y, bottom = top + area.h;
    let minX = left, maxX = right;
    for (const other of products) {
      if (other === node) continue;
      for (const r of occupied(other, assets)) {
        if (r.w <= 0 || r.h <= 0 || r.y >= bottom || r.y + r.h <= top) continue;
        if (r.x + r.w <= rect.x) minX = Math.max(minX, r.x + r.w + gap);
        else if (r.x >= rect.x + rect.w) maxX = Math.min(maxX, r.x - gap);
      }
    }
    const base = rect.y + rect.h, k = Math.min(MAX_GROW, (maxX - minX) / rect.w, (base - top) / rect.h, PICTURE_MAX * area.w * b.w / rect.w, PICTURE_MAX * area.h * b.h / rect.h);
    if (k <= 1.01) continue;
    const w = rect.w * k, h = rect.h * k, centre = rect.x + rect.w / 2;
    const x = Math.max(minX, Math.min(maxX - w, centre - w / 2)), y = base - h;
    const fullW = w / b.w, fullH = h / b.h, imgX = x - b.x * fullW, imgY = y - b.y * fullH;
    Object.assign(pictures(node)[0], {x: (imgX - node.x - area.x) / area.w, y: (imgY - node.y - area.y) / area.h, w: fullW / area.w, h: fullH / area.h});
  }
}
