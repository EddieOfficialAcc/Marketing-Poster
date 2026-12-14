import test from 'node:test';
import assert from 'node:assert/strict';
import {autoLayoutPictures} from '../src/composition.js';
import {imageRegion} from '../src/auto-layout.js';
// 渲染器的放置方法（fabric-editor.js）：圖片等比放入圖片框，水平置中、底部對齊。
const drawn=(node,asset)=>{const box=imageRegion(node),p=node.pictures[0],s=Math.min(p.w*box.w/asset.imageWidth,p.h*box.h/asset.imageHeight);
 const w=asset.imageWidth*s,h=asset.imageHeight*s,x=p.x*box.w+(p.w*box.w-w)/2,y=p.y*box.h+p.h*box.h-h,b=asset.imageBounds;
 return {x:x+b.x*w,y:y+b.y*h,w:b.w*w,h:b.h*h,box};};
const node=asset=>({id:'n',type:'product',cardStyle:'retail',x:0,y:0,w:400,h:500,productId:asset.id});
test('single cut-out product fills the image area instead of its transparent padding',()=>{
 // 方形圖，中間是一個橫長紙盒（佔寬 70%、高 30%）。
 const asset={id:'box',imageWidth:1000,imageHeight:1000,imageBounds:{x:.15,y:.35,w:.7,h:.3,opaque:false}};
 const n=node(asset);autoLayoutPictures(n,[asset]);
 const c=drawn(n,asset);
 assert.ok(c.w>=c.box.w*.97&&c.w<=c.box.w+1e-6,'product spans the image area width');
 assert.ok(Math.abs(c.x+c.w/2-c.box.w/2)<1,'centred');assert.ok(Math.abs(c.y+c.h-c.box.h)<c.box.h*.02,'bottom aligned');
});
test('uncut photos and unmeasured images keep the whole image inside the area',()=>{
 for(const asset of [{id:'p',imageWidth:1000,imageHeight:800,imageBounds:{x:.2,y:.2,w:.6,h:.6,opaque:true}},{id:'u'}]){
  const n=node(asset);autoLayoutPictures(n,[asset]);assert.deepEqual(n.pictures.map(({x,y,w,h})=>({x,y,w,h})),[{x:0,y:0,w:1,h:1}]);
 }
});
import {growPictures} from '../src/composition.js';
test('a wide box borrows the empty side space of a narrow neighbour, never touching it',()=>{
 const box={id:'box',imageWidth:1000,imageHeight:1000,imageBounds:{x:.15,y:.35,w:.7,h:.3,opaque:false}};
 const bag={id:'bag',imageWidth:600,imageHeight:1000,imageBounds:{x:0,y:0,w:1,h:1,opaque:false}};
 const cell=(id,asset,x)=>({id,type:'product',cardStyle:'retail',x,y:0,w:400,h:500,productId:asset.id});
 const a=cell('a',box,0),c=cell('c',bag,430),assets=[box,bag];
 for(const n of [a,c])autoLayoutPictures(n,assets);
 const before=drawn(a,box);growPictures([a,c],assets);const after=drawn(a,box),neighbour=drawn(c,bag);
 assert.ok(after.w>before.w*1.15,'box grows');assert.ok(after.w<=before.w*1.25+1e-6,'at most 125%');
 assert.ok(after.x>=-1e-6,'stays inside the poster product area');
 assert.ok(after.x+after.w<=430+neighbour.x-400*.04+1e-6,'keeps a gap to the bag');
 assert.ok(after.y>=-1e-6&&Math.abs(after.y+after.h-before.y-before.h)<1,'bottom aligned within its own image area');
 // 袋（高度受限）不變。
 const bagBefore=JSON.stringify(c.pictures);growPictures([a,c],assets);assert.equal(JSON.stringify(c.pictures),bagBefore);
 // 重複執行結果相同（不會越放越大）。
 assert.ok(Math.abs(drawn(a,box).w-after.w)<1e-6,'repeatable');
});
