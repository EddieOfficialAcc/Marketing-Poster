// 商品格次序：商品在 project.nodes 中的先後即排位（第 1 格＝Hero）。改次序數字代替拖動，避免上下不齊整。
export const productOrder = project => project.nodes.filter(n => n.type === 'product');

// 把商品移到第 position 格（1 起）；其他元素（文字、標識）在圖層中的位置不變。
// 返回是否有改動。版式排位由呼叫者重新計算；keepSlots 時改為交換格位（沿用各格原本的位置及大小）。
// 鎖定的商品固定在原格：其他商品只在未鎖定的格之間移動；目標格或要移動的商品已鎖定時提示先解除鎖定。
export function moveProductTo(project, id, position, { keepSlots = false } = {}) {
  const goods = productOrder(project), from = goods.findIndex(n => n.id === id);
  const to = Math.max(0, Math.min(goods.length - 1, Math.round(position) - 1));
  if (from < 0 || !Number.isFinite(position) || from === to) return false;
  if (goods[from].locked) throw new Error('此商品已鎖定位置，請先解除鎖定再改排位');
  if (goods[to].locked) throw new Error(`第 ${to + 1} 格的商品已鎖定位置，請先解除鎖定或選擇其他格`);
  const slots = goods.map(n => ({ x: n.x, y: n.y, w: n.w, h: n.h }));
  const indices = project.nodes.map((n, i) => n.type === 'product' ? i : -1).filter(i => i >= 0);
  const free = goods.map((n, i) => n.locked ? -1 : i).filter(i => i >= 0);   // 未鎖定的格
  const moving = free.map(i => goods[i]), [moved] = moving.splice(free.indexOf(from), 1);
  moving.splice(free.indexOf(to), 0, moved);
  free.forEach((at, k) => { goods[at] = moving[k]; });
  indices.forEach((at, i) => { project.nodes[at] = goods[i]; });
  if (keepSlots) free.forEach(i => Object.assign(goods[i], slots[i]));
  return true;
}

// 「移至最前／最後」：商品卡的先後即格位（最終 Excel 排位），圖層操作不可改變商品之間的次序，亦不可搬動其他元素。
// 商品只在相鄰兩格商品之間移動：最前＝移到下一格商品之下（最後一格則到最上層），最後＝移到上一格商品之上（第一格則到最底層）。
// 其他元素照常移到最上／最底層。返回是否有改動。
export function moveLayer(project, id, front) {
  const nodes = project.nodes, index = nodes.findIndex(n => n.id === id);
  if (index < 0) return false;
  const node = nodes[index];
  let to = front ? nodes.length - 1 : 0;
  if (node.type === 'product') {
    const next = front ? nodes.findIndex((n, i) => i > index && n.type === 'product') : nodes.findLastIndex((n, i) => i < index && n.type === 'product');
    if (next >= 0) to = front ? next - 1 : next + 1;
  }
  if (to === index) return false;
  nodes.splice(index, 1); nodes.splice(to, 0, node);
  return true;
}

// 國旗、角標等標識是獨立元素（絕對位置）：改排位前記下各自屬於哪張商品卡（中心落在卡內；重疊多張時取重疊面積最大的），
// 排位後按該卡的新位置及尺寸放回相同的相對位置，卡片大小改變時等比縮放。
const FOLLOWERS = ['icon', 'imageIcon'];
const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
export function attachFollowers(project) {
  const cards = productOrder(project).map(n => ({ n, box: { x: n.x, y: n.y, w: n.w, h: n.h } }));
  const links = [];
  for (const f of project.nodes.filter(n => FOLLOWERS.includes(n.type) && !n.locked)) {
    const cx = f.x + f.w / 2, cy = f.y + f.h / 2, pad = Math.min(f.w, f.h) / 4;   // 貼在卡邊的國旗中心可略超出卡外
    const owner = cards.filter(({ box: b }) => cx >= b.x - pad && cx <= b.x + b.w + pad && cy >= b.y - pad && cy <= b.y + b.h + pad)
      .sort((a, b) => overlap(f, b.box) - overlap(f, a.box))[0];
    if (owner) links.push({ f, card: owner.n, from: owner.box, size: { w: f.w, h: f.h }, at: { x: (cx - owner.box.x) / owner.box.w, y: (cy - owner.box.y) / owner.box.h } });
  }
  return links;
}
export function moveFollowers(links, { width = Infinity, height = Infinity } = {}) {
  for (const { f, card, from, size, at } of links) {
    const scale = Math.min(card.w / from.w, card.h / from.h);
    f.w = size.w * scale; f.h = size.h * scale;
    f.x = Math.max(0, Math.min(width - f.w, card.x + at.x * card.w - f.w / 2));
    f.y = Math.max(0, Math.min(height - f.h, card.y + at.y * card.h - f.h / 2));
  }
}
