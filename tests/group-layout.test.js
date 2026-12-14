import test from 'node:test';
import assert from 'node:assert/strict';
import {shapeOf,recommendGroupLayout,arrangeGroup,availableGroupLayouts,swapGroup} from '../src/group-layout.js';
import {productNode} from '../src/model.js';

// width × height of the product itself (no transparent margin)
const asset=(id,w,h)=>({id,name:id,sku:id,spec:'',imageWidth:w,imageHeight:h,imageBounds:{x:0,w:1,y:0,h:1}});
function group(a,b,mode){
  const n=productNode(a);n.w=300;n.h=420;n.cardStyle='retail';
  n.pictures=[a,b].map(x=>({id:x.id+'-pic',productId:x.id,x:0,y:0,w:1,h:1}));
  arrangeGroup(n,mode??recommendGroupLayout(n.pictures,[a,b]),[a,b]);
  return n;
}
const right=p=>p.x+p.w,bottom=p=>p.y+p.h;

test('shapes follow the poster study: bottles are tall, bags and boxes upright, bars flat',()=>{
  assert.equal(shapeOf(asset('bottle',100,320)),'tall');
  assert.equal(shapeOf(asset('bag',100,130)),'upright');
  assert.equal(shapeOf(asset('bar',300,100)),'flat');
  assert.equal(shapeOf({id:'x'}),'unknown');
});

test('two bottles stand side by side, touching, bottoms aligned, both labels clear',()=>{
  const n=group(asset('a',100,320),asset('b',100,320));
  const [l,r]=n.pictures;
  assert.equal(n.pictureLayout,'side');
  assert.ok(Math.abs(bottom(l)-bottom(r))<1e-9&&Math.abs(bottom(l)-1)<1e-9);
  assert.ok(right(l)<=r.x+1e-9,'no overlap');
});

test('two bags stagger diagonally: front lower-left, back upper-right, only the corner overlaps',()=>{
  const n=group(asset('a',100,120),asset('b',100,120));
  const [back,front]=n.pictures;
  assert.equal(n.pictureLayout,'diagonal');
  assert.ok(front.x<back.x&&back.y<front.y,'back is up and to the right');
  const overlapW=right(front)-back.x;
  assert.ok(overlapW>0&&overlapW<=.3*Math.min(front.w,back.w)+1e-9,`overlap ${overlapW}`);
});

test('two long flat packs stack: bottom one in front, top one shifted right with a small overlap',()=>{
  const n=group(asset('a',300,100),asset('b',300,100));
  const [top,front]=n.pictures;
  assert.equal(n.pictureLayout,'stack');
  assert.ok(top.y<front.y&&top.x>front.x);
  const overlapH=bottom(top)-front.y;
  assert.ok(overlapH>0&&overlapH<=.2*front.h,`overlap ${overlapH}`);
});

test('a bottle with a bag stays side by side; gift box layout puts the bottle in front on the right',()=>{
  const bottle=asset('bottle',100,320),box=asset('box',160,220);
  assert.equal(group(bottle,box).pictureLayout,'side');
  assert.ok(availableGroupLayouts([{productId:'bottle'},{productId:'box'}],[bottle,box]).includes('giftbox'));
  const n=group(bottle,box,'giftbox'),[back,front]=n.pictures;
  assert.equal(front.productId,'bottle');assert.ok(front.x>back.x&&front.x<right(back));
  assert.ok(Math.abs(bottom(front)-bottom(back))<1e-9);
});

test('every layout keeps the visible products inside the picture area and swap mirrors the order',()=>{
  for(const mode of ['side','diagonal','stack','giftbox']){
    const n=group(asset('a',100,180),asset('b',130,100),mode);
    for(const p of n.pictures)assert.ok(p.x>=-1e-9&&right(p)<=1+1e-9&&p.y>=-1e-9&&bottom(p)<=1+1e-9,`${mode} out of area`);
  }
  const n=group(asset('a',100,120),asset('b',100,120)),first=n.pictures[0].productId;
  swapGroup(n,[asset('a',100,120),asset('b',100,120)]);
  assert.equal(n.pictures.at(-1).productId,first);assert.equal(n.pictureLayout,'diagonal');
});

test('three bags climb like a staircase; three bottles stay in a row',()=>{
  const bags=['a','b','c'].map(id=>asset(id,100,120)),bottles=['a','b','c'].map(id=>asset(id,100,320));
  const items=ids=>ids.map(a=>({productId:a.id}));
  assert.equal(recommendGroupLayout(items(bags),bags),'staircase');
  assert.equal(recommendGroupLayout(items(bottles),bottles),'side');
});

test('saved projects with margin-heavy cutouts reopen, and a chosen layout survives re-arranging',async()=>{
  const {defaultProject,parseBackup}=await import('../src/model.js');
  const {autoLayoutPictures}=await import('../src/composition.js');
  const cut=id=>({...asset(id,600,600),filename:id,aliases:[],imageUrl:'data:image/png;base64,aA==',imageBounds:{x:.1,w:.8,y:.1,h:.8}});
  const p=defaultProject();p.products=[cut('a'),cut('b')];
  const n=productNode(p.products[0]);n.pictures=[{id:'1',productId:'a',x:0,y:0,w:1,h:1},{id:'2',productId:'b',x:0,y:0,w:1,h:1}];p.nodes=[n];
  autoLayoutPictures(n,p.products);
  assert.equal(n.pictureLayout,'diagonal');
  assert.doesNotThrow(()=>parseBackup(JSON.stringify(p)));
  arrangeGroup(n,'stack',p.products);n.pictureLayoutChosen=true;autoLayoutPictures(n,p.products);
  assert.equal(n.pictureLayout,'stack');
  const broken={...asset('z',100,100),imageBounds:{x:0,w:0,y:0,h:0}},m=group(broken,asset('y',100,100),'diagonal');
  assert.ok(m.pictures.every(q=>['x','y','w','h'].every(k=>Number.isFinite(q[k]))));
});

// 160×160 RGBA test photos: a can (40×110 px) standing on a background colour.
function photo({bg=[255,255,255,255],noise=0,alpha=false}={}){
  const size=160,px=new Uint8ClampedArray(size*size*4);let seed=7;const rand=()=>((seed=seed*16807%2147483647)/2147483647-.5)*2*noise;
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){
    const i=(y*size+x)*4,can=x>=60&&x<100&&y>=30&&y<140;
    const c=can?[40,150,60,255]:alpha?[0,0,0,0]:[bg[0]+rand(),bg[1]+rand(),bg[2]+rand(),255];
    px.set(c,i);
  }
  return px;
}
test('the product is found on white, grey studio and transparent backgrounds alike',async()=>{
  const {contentBox}=await import('../src/group-layout.js');
  for(const [label,pixels] of [['white',photo()],['grey studio',photo({bg:[150,150,145],noise:12})],['cut-out',photo({alpha:true})]]){
    const b=contentBox(pixels,160);
    assert.ok(Math.abs(b.x-60/160)<.02&&Math.abs(b.w-40/160)<.02&&Math.abs(b.y-30/160)<.02&&Math.abs(b.h-110/160)<.02,`${label}: ${JSON.stringify(b)}`);
    assert.equal(shapeOf({imageWidth:1000,imageHeight:1000,imageBounds:b}),'tall',label);
  }
});

test('photos that still have a background are placed by their whole frame; cut-outs by the product itself',()=>{
  const opaque=id=>({...asset(id,1200,1600),imageBounds:{x:.4,w:.2,y:.2,h:.6,opaque:true}});
  assert.equal(shapeOf(opaque('a')),'tall');               // shape still comes from the product
  const n=group(opaque('a'),opaque('b'),'side');
  for(const p of n.pictures)assert.ok(p.x>=-1e-9&&p.x+p.w<=1+1e-9&&p.y>=-1e-9&&p.y+p.h<=1+1e-9,'photo frame stays inside');
  const [l,r]=n.pictures;assert.ok(l.x+l.w<=r.x+1e-9,'photos do not cover each other');
});

// Real product names from the 2026 posters.
const named=(id,w,h,name,spec='')=>({...asset(id,w,h),name,spec,sku:id});
const pair=(a,b,node={})=>{const n={...productNode(a),w:300,h:420,cardStyle:'retail',...node};n.pictures=[a,b].map(x=>({id:x.id+'-pic',productId:x.id,x:0,y:0,w:1,h:1}));return n;};

test('a bottle with its own gift box is laid out bottle-in-front; an unrelated pack stays side by side',async()=>{
  const {autoLayoutPictures}=await import('../src/composition.js');
  const bottle=named('GF','100','320','Glenfiddich 12年單一麥芽威士忌 700ml'),box=named('GFB',160,230,'Glenfiddich 12年 禮盒');
  const n=pair(bottle,box);autoLayoutPictures(n,[bottle,box]);
  assert.equal(n.pictureLayout,'giftbox');assert.equal(n.pictures.at(-1).productId,'GF','bottle is drawn in front');
  const cookie=named('CK',160,230,'丹麥藍罐曲奇 200g');
  const m=pair(named('TEA',100,320,'維他檸檬茶 500ml'),cookie);autoLayoutPictures(m,[named('TEA',100,320,'維他檸檬茶 500ml'),cookie]);
  assert.equal(m.pictureLayout,'side');
  // the group name may carry the hint instead of the item names
  const g=pair(bottle,named('X',160,230,'Glenfiddich 12年'),{name:'Glenfiddich 12年連禮盒'});
  autoLayoutPictures(g,[bottle,named('X',160,230,'Glenfiddich 12年')]);assert.equal(g.pictureLayout,'giftbox');
});

test('rigid containers named as tins, jars or cartons stand side by side; bags stay diagonal',async()=>{
  const {autoLayoutPictures}=await import('../src/composition.js');
  const tins=[named('A',120,150,'Familie 燕麥片 方罐 800g'),named('B',120,150,'Familie 奇亞籽燕麥 方罐 800g')];
  const n=pair(...tins);autoLayoutPictures(n,tins);assert.equal(n.pictureLayout,'side');
  const bags=[named('C',120,150,'一榮 帆立貝 袋裝 100g'),named('D',120,150,'一榮 帆立貝 辣味 袋裝 100g')];
  const m=pair(...bags);autoLayoutPictures(m,bags);assert.equal(m.pictureLayout,'diagonal');
  const plain=[named('E',120,150,'珍殿 豬肉脯'),named('F',120,150,'珍殿 牛肉乾')];
  const k=pair(...plain);autoLayoutPictures(k,plain);assert.equal(k.pictureLayout,'diagonal','no wording: keep the poster default');
});

test('the smaller pack goes in front when the specs can be compared',async()=>{
  const {autoLayoutPictures}=await import('../src/composition.js');
  const {packSize}=await import('../src/group-layout.js');
  assert.deepEqual(packSize('1.5L'),{kind:'v',amount:1500});assert.deepEqual(packSize('5.75oz')?.kind,'m');assert.equal(packSize('12s'),null);
  const big=named('BIG',120,150,'Pando 特級即食去核紅棗','300g'),small=named('SML',120,150,'Pando 阿膠棗','200g');
  const n=pair(big,small);autoLayoutPictures(n,[big,small]);
  assert.equal(n.pictures.at(-1).productId,'SML');
  // units that cannot be compared keep the original order
  const m=pair(named('P',120,150,'A','200g'),named('Q',120,150,'B','330ml'));autoLayoutPictures(m,[named('P',120,150,'A','200g'),named('Q',120,150,'B','330ml')]);
  assert.equal(m.pictures.at(-1).productId,'Q');
  // the user's swap is kept on the next automatic re-arrangement
  n.pictures.reverse();n.pictureOrderChosen=true;autoLayoutPictures(n,[big,small]);assert.equal(n.pictures.at(-1).productId,'BIG');
});

test('three square tins form a pyramid; long sleeves cascade',async()=>{
  const {autoLayoutPictures}=await import('../src/composition.js');
  const tins=['A','B','C'].map(id=>named(id,140,150,`MORITA 森田 方罐 ${id}`));
  const n=productNode(tins[0]);n.w=300;n.h=420;n.cardStyle='retail';n.pictures=tins.map(t=>({id:t.id,productId:t.id,x:0,y:0,w:1,h:1}));
  autoLayoutPictures(n,tins);assert.equal(n.pictureLayout,'pyramid');
  const [top,left,right]=n.pictures;
  assert.ok(top.y<left.y&&Math.abs(left.y-right.y)<1e-9&&left.x<right.x,'two in front, one behind on top');
  assert.ok(top.x>left.x&&top.x+top.w<right.x+right.w,'top tin is centred');
  for(const p of n.pictures)assert.ok(p.x>=-1e-9&&p.x+p.w<=1+1e-9&&p.y>=-1e-9&&p.y+p.h<=1+1e-9);
  const sleeves=['N1','N2','N3','N4'].map(id=>named(id,400,100,`Nespresso 咖啡膠囊 ${id}`));
  const m=productNode(sleeves[0]);m.w=300;m.h=420;m.cardStyle='retail';m.pictures=sleeves.map(t=>({id:t.id,productId:t.id,x:0,y:0,w:1,h:1}));
  autoLayoutPictures(m,sleeves);assert.equal(m.pictureLayout,'cascade');
});
