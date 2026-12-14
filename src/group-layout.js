// 組內多張商品圖的擺法：按市場部過往海報（Cycle 13–22，約 300 組）歸納的規律自動選擇，
// 使用者可再用按鈕切換。圖片陣列次序＝繪製次序，最後一張在最前。
import {imageRatio, imageRegion} from './auto-layout.js';

export const GROUP_MODES = {
  side: '並排',
  diagonal: '斜向錯疊',
  stack: '上下錯開',
  giftbox: '瓶配禮盒',
  staircase: '階梯',
  pyramid: '金字塔',
  cascade: '層疊',
};
// 只適用於三件或以上的擺法；pyramid 剛好三件。
const MULTI_MODES = ['side', 'staircase', 'pyramid', 'cascade'];

// ---- 商品文字（名稱、規格、檔名）：圖片分不出的資訊，例如禮盒、硬身容器、實際大小 ----
const GIFT_BOX = /禮盒|礼盒|禮品盒|礼品盒|禮品裝|礼品装|連盒|连盒|附盒|盒裝|盒装|gift\s*(box|pack|set)/i;
const RIGID = /罐|樽|瓶|盒|\b(jar|can|tin|bottle|box|carton)s?\b/i;
const SOFT = /袋|包裝|包装|\b(bag|pouch|pack)s?\b/i;
// 每張圖的文字：素材本身的名稱／規格／檔名；沒有時用組合名稱、規格按 code 次序拆開的那一段。
function itemText(node, picture, assets) {
  const a = assets.find(x => x.id === picture.productId) || {};
  const own = [a.name, a.spec, a.filename].filter(Boolean).join(' ');
  const index = (node?.groupCodes || []).indexOf(a.sku);
  const part = value => index >= 0 ? String(value || '').split(/[／/]/)[index] || '' : '';
  return `${own} ${part(node?.name)} ${part(node?.spec)}`;
}
// 規格中的大小（克或毫升）：200g、1.5L、330ml、5.75oz；無法比較時為 null。
const UNITS = {g: ['m', 1], 克: ['m', 1], kg: ['m', 1000], 公斤: ['m', 1000], 千克: ['m', 1000], lb: ['m', 453.6], 磅: ['m', 453.6],
               oz: ['m', 28.35], ml: ['v', 1], 毫升: ['v', 1], l: ['v', 1000], 升: ['v', 1000]};
export function packSize(text) {
  const match = /(\d+(?:\.\d+)?)\s*(kg|公斤|千克|ml|毫升|lb|磅|oz|g|克|l|升)(?![a-z])/i.exec(String(text || ''));
  if (!match) return null;
  const [kind, factor] = UNITS[match[2].toLowerCase()] || UNITS[match[2]];
  return {kind, amount: Number(match[1]) * factor};
}
// 兩件的大小能比較時，回傳較小一件的索引。
function smallerIndex(node, items, assets) {
  const sizes = items.map(p => packSize(itemText(node, p, assets)));
  if (sizes.some(s => !s) || sizes[0].kind !== sizes[1].kind) return null;
  const [a, b] = sizes.map(s => s.amount);
  return Math.abs(a - b) / Math.max(a, b) < .1 ? null : a < b ? 0 : 1;
}
// 較小的一件放在前面（陣列最後＝畫在最前）：海報中大小不同的兩件，小的在前左下。
export function putSmallerInFront(node, assets) {
  const items = node.pictures;
  if (!items || items.length !== 2) return false;
  const smaller = smallerIndex(node, items, assets);
  if (smaller === 0) { items.reverse(); return true; }
  return false;
}
// 瓶配禮盒：一件細長、一件不細長，且文字提到禮盒／連盒等。
function looksLikeGiftBox(node, items, assets, shapes) {
  if (items.length !== 2 || !shapes.includes('tall') || shapes.every(s => s === 'tall')) return false;
  return items.some(p => GIFT_BOX.test(itemText(node, p, assets))) || GIFT_BOX.test(`${node?.name || ''} ${node?.spec || ''}`);
}
// 硬身容器（玻璃樽、罐、紙盒）：每件文字都有容器字眼、沒有袋裝字眼。圖片輪廓分不出軟硬，只按文字判斷。
function looksRigid(node, items, assets) {
  return items.every(p => {const text = itemText(node, p, assets);return RIGID.test(text) && !SOFT.test(text);});
}

// 圖片中實際商品（去掉透明或白色邊）的範圍；舊資料只有水平範圍。
export function contentBounds(asset) {
  const b = asset?.imageBounds || {}, num = (v, d) => Number.isFinite(v) ? v : d;
  // 範圍過小（壞資料）會令圖片框無限大，至少取 5%。
  const w = Math.min(1, Math.max(.05, num(b.w, 1))), h = Math.min(1, Math.max(.05, num(b.h, 1)));
  return {x: Math.min(1 - w, Math.max(0, num(b.x, 0))), w, y: Math.min(1 - h, Math.max(0, num(b.y, 0))), h};
}
// 商品在圖中的實際範圍（比例 0–1）：透明底按透明度；白底相片按非白色像素，用來判斷商品形狀及排位。
export function contentBox(rgba,size){
  const at=(x,y)=>(y*size+x)*4;
  const transparent=[[0,0],[size-1,0],[0,size-1],[size-1,size-1]].some(([x,y])=>rgba[at(x,y)+3]<250);
  // 不透明相片：以四邊像素的平均色作背景（白底、灰色影棚背景都適用），與背景色差異明顯的才算商品。
  const edge=[];for(let i=0;i<size;i++)edge.push(at(i,0),at(i,size-1),at(0,i),at(size-1,i));
  const bg=[0,1,2].map(c=>edge.reduce((sum,i)=>sum+rgba[i+c],0)/edge.length);
  const spread=Math.sqrt(edge.reduce((sum,i)=>sum+[0,1,2].reduce((s,c)=>s+(rgba[i+c]-bg[c])**2,0),0)/edge.length);
  const uniform=spread<38;  // 邊緣顏色大致一致才當作背景；否則沿用「接近白色」的判斷
  const solid=i=>{
    if(transparent)return rgba[i+3]>16;
    if(rgba[i+3]<=16)return false;
    if(uniform)return Math.hypot(rgba[i]-bg[0],rgba[i+1]-bg[1],rgba[i+2]-bg[2])>Math.max(42,spread*2.2);
    return Math.min(rgba[i],rgba[i+1],rgba[i+2])<235;
  };
  let left=size,right=-1,top=size,bottom=-1;
  for(let y=0;y<size;y++)for(let x=0;x<size;x++)if(solid(at(x,y))){left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);}
  // opaque：未去底的相片。其背景會顯示，排位時須用整張相片；商品範圍只用於判斷形狀。
  return right>=left?{x:left/size,w:(right-left+1)/size,y:top/size,h:(bottom-top+1)/size,opaque:!transparent}:{x:0,w:1,y:0,h:1,opaque:!transparent};
}
// 排位用的範圍：去底圖片按商品本身對齊；未去底的相片背景會露出，按整張相片排位以免互相遮蓋。
function placementBounds(asset) {
  return asset?.imageBounds?.opaque ? {x: 0, w: 1, y: 0, h: 1} : contentBounds(asset);
}
function placementAspect(asset) {
  if (!asset?.imageBounds?.opaque) return contentAspect(asset) ?? 1 / imageRatio(asset);
  return Math.min(1 / .15, Math.max(1 / 6, asset.imageHeight / asset.imageWidth));
}
// 商品本身的高寬比（高÷寬）；未量度的圖片回傳 null。
export function contentAspect(asset) {
  if (!(asset?.imageWidth > 0 && asset?.imageHeight > 0)) return null;
  const b = contentBounds(asset);
  // 與 imageRatio 相同的範圍（寬高比 0.15–6），極端圖片不會縮成一點。
  return Math.min(1 / .15, Math.max(1 / 6, (asset.imageHeight * b.h) / (asset.imageWidth * b.w)));
}
// tall：直立細長（瓶、罐）；upright：正面寬亦有高度（袋、盒、托盤）；flat：橫長扁平（條裝、長盒）。
export function shapeOf(asset) {
  const aspect = contentAspect(asset);
  if (aspect === null) return 'unknown';
  return aspect >= 1.8 ? 'tall' : aspect >= .75 ? 'upright' : 'flat';
}

// 建議擺法（node 提供名稱、規格等文字，可省略）：
//  兩件細長瓶罐 → 並排、底部對齊；兩件袋／盒／托盤 → 斜向錯疊（前左下、後右上），名稱顯示是硬身容器則並排；
//  兩件橫長扁平 → 上下錯開（下面一件在前）；瓶配它的禮盒 → 瓶配禮盒；其他一瓶一袋／盒或形狀不明 → 不重疊的並排；
//  三件以上：瓶罐並排一行；三件方形罐盒 → 金字塔；袋／盒（最多四件）階梯；橫長扁平 → 層疊。
export function recommendGroupLayout(items, assets, node = null) {
  const shapes = items.map(p => shapeOf(assets.find(a => a.id === p.productId)));
  if (items.length < 2) return 'side';
  if (shapes.includes('unknown')) return 'side';
  if (items.length >= 3) {
    if (shapes.every(s => s === 'tall')) return 'side';
    if (shapes.every(s => s === 'flat')) return 'cascade';
    const square = items.every(p => {const a = contentAspect(assets.find(x => x.id === p.productId));return a >= .75 && a <= 1.3;});
    if (items.length === 3 && square && looksRigid(node, items, assets)) return 'pyramid';
    // 其他沿用不重疊的並排／上下排（回傳 null）。
    return items.length <= 4 && shapes.every(s => s === 'upright') ? 'staircase' : null;
  }
  if (shapes.every(s => s === 'tall')) return 'side';
  if (looksLikeGiftBox(node, items, assets, shapes)) return 'giftbox';
  if (shapes.every(s => s === 'upright')) return looksRigid(node, items, assets) ? 'side' : 'diagonal';
  if (shapes.every(s => s === 'flat')) return 'stack';
  return 'side';
}
// 自動擺法的說明（屬性欄提示用）。
export function layoutReason(items, assets, node = null) {
  const shapes = items.map(p => shapeOf(assets.find(a => a.id === p.productId))), mode = recommendGroupLayout(items, assets, node);
  if (mode === 'pyramid') return '三件方形罐／盒：金字塔（兩件在前、一件在後）';
  if (mode === 'cascade') return '橫長扁平包裝：層疊，每件露出上部';
  if (mode === 'staircase') return '袋／盒：階梯，由左下向右上';
  if (items.length === 2 && looksLikeGiftBox(node, items, assets, shapes)) return '名稱提到禮盒：瓶在前、盒在後';
  if (items.length >= 2 && shapes.every(s => s === 'upright') && looksRigid(node, items, assets)) return '名稱顯示是罐／樽／盒等硬身容器：並排';
  if (items.length === 2 && smallerIndex(node, items, assets) !== null) return '按規格大小，較小的一件放在前面';
  return '';
}
// 兩件以上而且每張圖都已量度尺寸，才按形狀自動擺放。
export const measured = (items, assets) => items.length >= 2 && items.every(p => assets.find(a => a.id === p.productId)?.imageWidth > 0);
// 對調前後（或左右）：反轉繪製次序後按同一擺法重排。
export function swapGroup(node, assets) {
  if (!node.pictures || node.pictures.length < 2) return false;
  node.pictures.reverse();
  return GROUP_MODES[node.pictureLayout] ? arrangeGroup(node, node.pictureLayout, assets) : true;
}
// 可供選擇的擺法（按鈕）。
export function availableGroupLayouts(items, assets) {
  if (items.length < 2) return [];
  if (items.length >= 3) return items.length === 3 ? ['side', 'staircase', 'pyramid', 'cascade'] : ['side', 'staircase', 'cascade'];
  const shapes = items.map(p => shapeOf(assets.find(a => a.id === p.productId)));
  const modes = ['side', 'diagonal', 'stack'];
  if (shapes.includes('tall') && shapes.some(s => s !== 'tall')) modes.push('giftbox');
  return modes;
}

// 各擺法的相對位置：每件以高度 1 為單位，y 向下、底線為 0；回傳每件可見範圍 {x, top, w, h}。
function recipe(mode, aspects, tweak = {}) {
  const widths = aspects.map(a => 1 / a), n = aspects.length;
  const rects = [];
  if (mode === 'diagonal') {
    // 陣列最後一件在前（左下），前一件在後（右上）：後一件升高約兩成、只被蓋住左邊約 15%，頂部品牌保持可見。
    const [back, front] = [0, 1], overlap = tweak.overlap ?? .15, raise = tweak.raise ?? .18;
    rects[front] = {x: 0, top: -1, w: widths[front], h: 1};
    rects[back] = {x: widths[front] - overlap * Math.min(widths[0], widths[1]), top: -1 - raise, w: widths[back], h: 1};
  } else if (mode === 'stack') {
    // 下面一件在前；上面一件向右錯開，被前一件蓋住少許底邊。
    const [back, front] = [0, 1], shift = tweak.shift ?? .15, overlap = tweak.overlap ?? .1;
    rects[front] = {x: 0, top: -1, w: widths[front], h: 1};
    rects[back] = {x: shift * widths[front], top: -2 + overlap, w: widths[back], h: 1};
  } else if (mode === 'giftbox') {
    // 禮盒（較矮寬的一件）在後，瓶在前偏右蓋住盒約三成，底部對齊。
    const bottle = 1, box = 0, bottleH = .92;
    rects[box] = {x: 0, top: -1, w: widths[box], h: 1};
    rects[bottle] = {x: widths[box] * .7, top: -bottleH, w: widths[bottle] * bottleH, h: bottleH};
  } else if (mode === 'pyramid') {
    // 三件：下排兩件在前、並排（陣列後兩件），上面一件在後居中，抬高至露出約七成，名稱不被前排遮住。
    const gap = .04 * Math.min(widths[1], widths[2]);
    rects[1] = {x: 0, top: -1, w: widths[1], h: 1};
    rects[2] = {x: widths[1] + gap, top: -1, w: widths[2], h: 1};
    const centre = (widths[1] + gap + widths[2]) / 2;
    rects[0] = {x: centre - widths[0] / 2, top: -1.7, w: widths[0], h: 1};
  } else if (mode === 'cascade') {
    // 層疊：最後一件在最前（左下），其餘依次向右上疊在後面，每件露出約六成（中間的名稱不被切斷）。
    for (let i = n - 1, k = 0; i >= 0; i--, k++) rects[i] = {x: .12 * k * Math.min(...widths), top: -1 - .6 * k, w: widths[i], h: 1};
  } else if (mode === 'staircase') {
    // 由左下（最前）向右上逐件升高，每件疊住前一件約四分之一。
    for (let i = n - 1, x = 0, k = 0; i >= 0; i--, k++) {
      rects[i] = {x, top: -1 - .12 * k, w: widths[i], h: 1};
      x += widths[i] * .75;
    }
  } else {
    // 並排：底部對齊；瓶罐緊貼，其他留少許空隙。
    const tall = aspects.every(a => a >= 1.8), gap = tall ? 0 : .06;
    for (let i = 0, x = 0; i < n; i++) {
      rects[i] = {x, top: -1, w: widths[i], h: 1};
      x += widths[i] + gap * Math.min(...widths);
    }
  }
  return rects;
}

// 把可見範圍放進商品圖區：最多佔寬度 94%、高度 100%，水平置中、底部對齊。
function place(rects, areaW, areaH) {
  const left = Math.min(...rects.map(r => r.x)), right = Math.max(...rects.map(r => r.x + r.w));
  const top = Math.min(...rects.map(r => r.top)), bottom = Math.max(...rects.map(r => r.top + r.h));
  const scale = Math.min(areaW * .94 / (right - left), areaH / (bottom - top));
  const offsetX = (areaW - (right - left) * scale) / 2 - left * scale, offsetY = areaH - bottom * scale;
  return {scale, boxes: rects.map(r => ({x: offsetX + r.x * scale, y: offsetY + r.top * scale, w: r.w * scale, h: r.h * scale}))};
}

export function arrangeGroup(node, mode, assets) {
  const items = node.pictures;
  if (!items || items.length < 2) return false;
  if (items.length !== 2 && !MULTI_MODES.includes(mode)) mode = 'side';
  if (mode === 'pyramid' && items.length !== 3) mode = items.length > 3 ? 'staircase' : 'diagonal';
  const aspectOf = p => {const a = assets.find(x => x.id === p.productId);return contentAspect(a) ?? 1 / imageRatio(a);};  // 判斷哪件是瓶
  // 瓶配禮盒：瓶（較細長的一件）須在陣列最後，才會畫在盒前面。
  if (mode === 'giftbox' && aspectOf(items[0]) > aspectOf(items[1])) items.reverse();
  const found = items.map(p => assets.find(a => a.id === p.productId));
  const area = imageRegion(node), areaW = Math.max(1, area.w), areaH = Math.max(1, area.h);
  const aspects = found.map(placementAspect);
  // 斜向錯疊在窄格中把後一件升高（30–50%），讓商品更大。
  const tweaks = mode === 'diagonal' ? [{raise: .18}, {raise: .3}, {raise: .45, overlap: .12}] : [{}];
  const best = tweaks.map(t => place(recipe(mode, aspects, t), areaW, areaH)).reduce((a, b) => b.scale > a.scale * 1.08 ? b : a);
  items.forEach((p, i) => {
    const b = placementBounds(found[i]), visible = best.boxes[i];
    const fullW = visible.w / b.w, fullH = visible.h / b.h;
    Object.assign(p, {x: (visible.x - b.x * fullW) / areaW, y: (visible.y - b.y * fullH) / areaH, w: fullW / areaW, h: fullH / areaH});
  });
  node.pictureLayout = mode;
  return true;
}
