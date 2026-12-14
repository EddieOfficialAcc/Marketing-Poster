import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { pictures, addPicture, layoutPictures, cycleOverlap, movePicture, mergeProducts } from '../src/composition.js';
import { productNode, defaultProject, parseBackup, validate } from '../src/model.js';
const product=id=>({id,name:id,sku:'',spec:'',filename:id,aliases:[],imageUrl:'data:image/png;base64,iVBORw0KGgo='});
test('legacy single images upgrade; visual duplication never changes offer quantity or price',()=>{
 const n=productNode(product('a'));n.price='20';
 assert.equal(pictures(n).length,1);addPicture(n,'a');assert.equal(pictures(n).length,2);
 assert.equal(n.price,'20');assert.equal(n.quantity,1);
 for(const p of pictures(n)){assert.ok(p.x+p.w<=1);assert.ok(p.y+p.h<=1);}
});
test('front-back order and side-by-side layouts operate on independent image members',()=>{
 const n=productNode(product('a'));const id=addPicture(n,'b');
 movePicture(n,id,-1);assert.equal(n.pictures[0].productId,'b');
 layoutPictures(n,'side');assert.equal(n.pictures[0].w,.5);assert.equal(n.pictures[1].x,.5);
});
test('merge retains both images, combines offer counts and forces price reconfirmation',()=>{
 const p=defaultProject();p.nodes=[productNode(product('a')),productNode(product('b'))];p.nodes[0].price='10';p.nodes[1].price='25';
 const primary=p.nodes[0];mergeProducts(p,primary.id,p.nodes[1].id);
 assert.equal(p.nodes.length,1);assert.equal(primary.quantity,2);assert.equal(primary.price,'');assert.equal(pictures(primary).length,2);
 assert.ok(validate(p).errors.some(e=>e.includes('價格')));
});
test('composition and background index survive backup; broken member references are rejected',()=>{
 const p=defaultProject();p.products=[product('a'),product('b')];p.nodes=[productNode(p.products[0])];addPicture(p.nodes[0],'b');
 p.backgrounds=[{id:'bg-1',name:'自訂底圖',imageUrl:p.products[0].imageUrl}];
 const restored=parseBackup(JSON.stringify(p));assert.equal(restored.nodes[0].pictures.length,2);assert.equal(restored.backgrounds.length,1);
 p.nodes[0].pictures[1].productId='missing';assert.throws(()=>parseBackup(JSON.stringify(p)),/組內圖片/);
});
test('six-image limit does not partially mutate a merge',()=>{
 const p=defaultProject();p.nodes=[productNode(product('a')),productNode(product('b'))];
 for(let i=0;i<5;i++)addPicture(p.nodes[0],'a');
 assert.throws(()=>mergeProducts(p,p.nodes[0].id,p.nodes[1].id),/6/);assert.equal(p.nodes.length,2);
});
test('all five supplied sample images are packaged with distinct angle metadata',()=>{
 const catalog=JSON.parse(readFileSync(new URL('../assets/catalog.json',import.meta.url)));
 assert.equal(catalog.products.length,5);assert.equal(new Set(catalog.products.map(p=>p.id)).size,5);
 for(const p of catalog.products){assert.ok(existsSync(new URL('../'+p.path,import.meta.url)));assert.ok(p.angle);}
});

test('two-image default uses staggered layout and stays in bounds',()=>{
 const n=productNode(product('a'));addPicture(n,'b');
 assert.ok(n.pictures[0].x+n.pictures[0].w>n.pictures[1].x);
 layoutPictures(n,'overlap');
 assert.ok(n.pictures[0].h<n.pictures[1].h);
 assert.ok(n.pictures[0].x+n.pictures[0].w>n.pictures[1].x);
 for(const pic of n.pictures){assert.ok(pic.x+pic.w<=1);assert.ok(pic.y+pic.h<=1);}
});

test('overlap repeat swaps paint order without moving images or changing offer data',()=>{
 const n=productNode(product('a'));n.price='33';n.quantity=2;addPicture(n,'b');layoutPictures(n,'side');
 cycleOverlap(n);assert.deepEqual(n.pictures.map(p=>p.productId),['a','b']);
 const geometry=structuredClone(n.pictures);
 cycleOverlap(n);assert.deepEqual(n.pictures.map(p=>p.productId),['b','a']);
 for(const p of n.pictures)assert.deepEqual(p,geometry.find(x=>x.id===p.id));
 cycleOverlap(n);assert.deepEqual(n.pictures,geometry);assert.equal(n.price,'33');assert.equal(n.quantity,2);
 layoutPictures(n,'side');cycleOverlap(n);assert.deepEqual(n.pictures.map(p=>p.productId),['a','b']);
});
test('legacy overlap rotates through every image, including identical product copies',()=>{
 const n=productNode(product('a'));addPicture(n,'a');addPicture(n,'b');layoutPictures(n,'overlap');delete n.pictureLayout;
 const ids=n.pictures.map(p=>p.id);
 cycleOverlap(n);assert.equal(n.pictures.at(-1).id,ids[0]);
 cycleOverlap(n);assert.equal(n.pictures.at(-1).id,ids[1]);
 cycleOverlap(n);assert.deepEqual(n.pictures.map(p=>p.id),ids);
});

test('automatic rearrangement staggers two packs diagonally and deletion preserves the offer and source assets',async()=>{
 const {autoLayoutPictures,removePicture,pictureAt}=await import('../src/composition.js');
 const assets=[{...product('a'),imageWidth:100,imageHeight:100},{...product('b'),imageWidth:100,imageHeight:100}];
 const n=productNode(assets[0]);n.price='33';n.quantity=2;addPicture(n,'b');autoLayoutPictures(n,assets);
 // 兩件方形包裝：斜向錯疊，前一件（最後畫）在左下，後一件在右上，兩者只疊邊角。
 const [back,front]=n.pictures;
 assert.equal(n.pictureLayout,'diagonal');assert.ok(front.x<back.x&&front.x+front.w>back.x);assert.ok(back.y<front.y);
 const removed=n.pictures[1].id;
 assert.equal(removePicture(n,'missing'),false);assert.equal(removePicture(n,removed),true);
 assert.equal(n.pictures.length,1);assert.equal(n.pictures[0].w,1);assert.equal(n.productId,'a');
 assert.equal(n.quantity,2);assert.equal(n.price,'33');assert.equal(assets.length,2);
 assert.equal(pictureAt(n,{x:-100,y:-100},assets),null);
 assert.throws(()=>removePicture(n,n.pictures[0].id),/最後一張/);
});
test('removing a rear picture leaves remaining geometry and order unchanged in a larger group',async()=>{
 const {removePicture,autoLayoutPictures}=await import('../src/composition.js');
 const n=productNode(product('a'));addPicture(n,'b');addPicture(n,'c');layoutPictures(n,'overlap');
 autoLayoutPictures(n,[]);assert.equal(n.pictureLayout,'overlap');
 const before=structuredClone(n.pictures.slice(1));removePicture(n,n.pictures[0].id);
 assert.deepEqual(n.pictures,before);assert.equal(n.productId,'b');
});
test('picture hit testing picks the front image in overlap and the exposed rear image separately',async()=>{
 const {pictureAt}=await import('../src/composition.js');
 const {productMetrics}=await import('../src/auto-layout.js');
 const assets=[{...product('a'),imageWidth:100,imageHeight:100},{...product('b'),imageWidth:100,imageHeight:100}];
 const n=productNode(assets[0]);addPicture(n,'b');const h=productMetrics(n.h,n.fontSize).imageHeight;
 assert.equal(pictureAt(n,{x:n.x+n.w*.5,y:n.y+h*.5},assets),n.pictures[1].id);
 assert.equal(pictureAt(n,{x:n.x+n.w*.15,y:n.y+h*.5},assets),n.pictures[0].id);
 assert.equal(pictureAt(n,{x:n.x+n.w*.5,y:n.y+n.h-10},assets),null);
});

test('compact paired layout overlaps actual narrow and wide images within the image area',()=>{
 for(const ratio of [.3,1.2]){
  const n=productNode(product('a'));n.imageOnly=true;n.w=300;n.h=350;
  n.pictures=[{id:'first',productId:'a'},{id:'second',productId:'b'}];
  const assets=['a','b'].map(id=>({...product(id),imageWidth:ratio*100,imageHeight:100}));
  layoutPictures(n,'overlap',assets);
  const [back,front]=n.pictures;
  assert.ok(back.x+back.w>front.x,'actual image edges overlap');
  assert.ok(front.y>back.y,'front image sits lower');
  assert.ok(front.h>back.h,'front image is larger');
  for(const p of n.pictures){
   assert.ok(p.x>=0&&p.y>=0&&p.x+p.w<=1.000001&&p.y+p.h<=1.000001);
   assert.ok(Math.abs((p.w*n.w)/(p.h*n.h)-ratio)<1e-8);
  }
 }
});

test('transparent side margins do not separate visible products in compact groups',()=>{
 for(const count of [2,3,4]){
  const n=productNode(product('a'));n.imageOnly=true;n.w=400;n.h=350;
  const assets=Array.from({length:count},(_,i)=>({...product(String(i)),imageWidth:200,imageHeight:400,imageBounds:{x:.25,w:.5}}));
  n.pictures=assets.map(a=>({id:a.id,productId:a.id}));layoutPictures(n,'overlap',assets);
  for(let i=1;i<count;i++){
   const a=n.pictures[i-1],b=n.pictures[i];
   assert.ok(a.x+a.w*.75>b.x+b.w*.25);
  }
 }
});
test('rotating a picture turns it 90° at a time and fits it by its rotated shape',async()=>{
 const {rotatePicture,drawnPicture}=await import('../src/composition.js');
 const pic={id:'p',productId:'a',x:0,y:0,w:1,h:1};
 const box={x:0,y:0,w:200,h:100};
 const upright=drawnPicture(pic,box,100,200);            // 高瓶：按高度 100 縮放
 assert.equal(upright.scale,.5);
 rotatePicture(pic);assert.equal(pic.rotate,90);
 const turned=drawnPicture(pic,box,100,200);             // 橫放後 200×100，剛好填滿
 assert.equal(turned.scale,1);assert.deepEqual([turned.w,turned.h,turned.cx,turned.cy],[100,200,100,50]);
 rotatePicture(pic);rotatePicture(pic);rotatePicture(pic);assert.equal(pic.rotate,undefined);
});

test('rotating with the picture area keeps the drawn size and centre, only turning the frame',async()=>{
 const {rotatePicture,drawnPicture}=await import('../src/composition.js');
 const area={w:400,h:200},pic={id:'p',productId:'a',x:.25,y:0,w:.5,h:1};   // 圖框 200×200，高瓶 1:2
 const draw=()=>drawnPicture(pic,{x:pic.x*area.w,y:pic.y*area.h,w:pic.w*area.w,h:pic.h*area.h},100,200);
 const before=draw();
 rotatePicture(pic,area,.5);
 const after=draw();
 assert.equal(pic.rotate,90);
 assert.ok(Math.abs(after.scale-before.scale)<1e-9,'圖片大小不變');
 assert.ok(Math.abs(after.cx-before.cx)<1e-9&&Math.abs(after.cy-before.cy)<1e-9,'以圖片中心為軸');
 assert.deepEqual([pic.w*area.w,pic.h*area.h].map(Math.round),[200,100]);          // 外框轉為橫向
 for(let i=0;i<3;i++)rotatePicture(pic,area,.5);
 const back=draw();
 assert.equal(pic.rotate,undefined);assert.ok(Math.abs(back.scale-before.scale)<1e-9&&Math.abs(back.cy-before.cy)<1e-9);
});

test('removing a picture from a named group keeps only the remaining product in the title',async()=>{
 const {removePicture}=await import('../src/composition.js');
 const group=()=>({type:'product',name:'米／麵',productId:'rice',sku:'R-1',price:'99',price2:'109',price2ProductId:'noodle',groupCodes:['R-1','N-2'],quantity:1,w:200,h:300,
  pictures:[{id:'a',productId:'rice',code:'R-1',x:0,y:0,w:.5,h:1},{id:'b',productId:'noodle',code:'N-2',x:.5,y:0,w:.5,h:1}]});
 const first=group();removePicture(first,'a');
 assert.deepEqual([first.name,first.price,first.sku],['麵','109','N-2']);
 const second=group();removePicture(second,'b');
 assert.deepEqual([second.name,second.price,second.sku],['米','99','R-1']);
 const plain={...group(),name:'米麵組合'};removePicture(plain,'a');assert.equal(plain.name,'米麵組合');   // 不是按圖片連接的名稱：不改
});

// 名稱「米／麵」按商品次序：調換前後層後刪除米圖，留下的是麵，名稱亦須是麵。
test('removing a picture after changing paint order drops the matching name part',async()=>{
 const {removePicture}=await import('../src/composition.js');
 const n=productNode(product('rice'));n.name='米／麵';n.price='10';n.price2='20';
 n.pictures=[{id:'r',productId:'rice',x:0,y:0,w:.5,h:1,code:'R-1'},{id:'m',productId:'noodle',x:.5,y:0,w:.5,h:1,code:'N-2'}];
 n.groupCodes=['R-1','N-2'];n.price2ProductId='noodle';n.price2PictureId='m';
 n.pictures.reverse();   // 米移到前層（最後畫）
 removePicture(n,'r');
 assert.deepEqual([n.name,n.price,n.sku],['麵','20','N-2']);
});
test('merging keeps the printed code of a picture whose code came from its old card',async()=>{
 const {pictureCode}=await import('../src/paired-prices.js');
 const p=defaultProject();p.products=[{...product('rice'),sku:'RICE'},product('local')];
 const a=productNode(p.products[0]),b=productNode(p.products[1]);a.id='a';b.id='b';b.sku='NOODLE';p.nodes=[a,b];
 mergeProducts(p,'a','b');
 assert.deepEqual(a.pictures.map(pic=>pictureCode(a,pic,p.products.find(x=>x.id===pic.productId))),['RICE','NOODLE']);
});
test('a rotated tall picture is hit inside its rotated footprint',async()=>{
 const {pictureAt,rotatePicture}=await import('../src/composition.js');
 const {imageRegion}=await import('../src/auto-layout.js');
 const assets=[{...product('a'),imageWidth:100,imageHeight:400}];
 const n=productNode(assets[0]);n.imageOnly=true;n.x=0;n.y=0;n.w=400;n.h=400;n.pictures=[{id:'p',productId:'a',x:0,y:0,w:1,h:1}];
 rotatePicture(n.pictures[0]);
 const area=imageRegion(n);
 assert.equal(pictureAt(n,{x:area.x+area.w*.08,y:area.y+area.h-2},assets),'p');
});
test('a transparent image with a small product fits within the limits that a backup accepts',async()=>{
 const {fitSinglePicture}=await import('../src/composition.js');
 const asset={...product('a'),imageWidth:160,imageHeight:160,imageBounds:{x:.4,y:.4,w:.2,h:.2}};
 const n=productNode(asset);n.pictures=[{id:'p',productId:'a',x:0,y:0,w:1,h:1}];
 assert.equal(fitSinglePicture(n,[asset]),true);assert.ok(n.pictures[0].w>3);
 const p=defaultProject();p.products=[asset];p.nodes=[n];
 assert.doesNotThrow(()=>parseBackup(JSON.stringify(p)));
 const tiny={...asset,imageBounds:{x:.49,y:.49,w:.01,h:.01}};n.pictures=[{id:'p',productId:'a',x:0,y:0,w:1,h:1}];
 fitSinglePicture(n,[tiny]);assert.ok(n.pictures[0].w<=8&&n.pictures[0].h<=8);
});
test('rotating a mostly transparent picture keeps a positive frame that a backup accepts',async()=>{
 const {fitSinglePicture,rotatePicture}=await import('../src/composition.js');
 const {imageRegion}=await import('../src/auto-layout.js');
 const asset={...product('a'),imageWidth:160,imageHeight:160,imageBounds:{x:.85,y:.85,w:.15,h:.15}};
 const n=productNode(asset);n.pictures=[{id:'p',productId:'a',x:0,y:0,w:1,h:1}];
 fitSinglePicture(n,[asset]);assert.ok(n.pictures[0].w>3);
 rotatePicture(n.pictures[0],imageRegion(n),1);
 const pic=n.pictures[0];assert.ok(pic.w>0&&pic.h>0,JSON.stringify(pic));
 const p=defaultProject();p.products=[asset];p.nodes=[n];
 assert.doesNotThrow(()=>parseBackup(JSON.stringify(p)));
});
