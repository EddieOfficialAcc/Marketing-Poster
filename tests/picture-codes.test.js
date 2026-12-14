import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
if(!globalThis.crypto)globalThis.crypto=webcrypto;
import {pictureCode,replacePictureAsset} from '../src/paired-prices.js';
import {replacePosterProduct} from '../src/poster-reuse.js';
import {defaultProject} from '../src/model.js';

// DEF-05：只換圖片時，付印貨號（最終 Excel 的 Item Code）保持這張卡片原來的商品。
const img='data:image/png;base64,YQ==';
function card(){
 const p=defaultProject();
 p.products=[{id:'old',name:'舊商品',sku:'OLD-SKU',imageUrl:img},{id:'new',name:'新商品',sku:'NEW-SKU',imageUrl:img},{id:'plain',name:'本機圖',sku:'',imageUrl:img}];
 p.nodes=[{id:'n',type:'product',productId:'old',sku:'OLD-SKU',name:'舊商品',price:'20',quantity:1,x:0,y:0,w:200,h:300,pictures:[{id:'p1',productId:'old',x:0,y:0,w:1,h:1}]}];
 return p;
}
const codeOf=(p,n)=>n.pictures.map(pic=>pictureCode(n,pic,p.products.find(a=>a.id===pic.productId)));

test('template "image only" keeps the card item code although the new picture has another SKU',()=>{
 const p=card();p.posterReuse={width:100,height:100,masks:[{id:'m',x:0,y:0,w:1,h:1,color:'#ffffff',nodeId:'n'}]};
 const n=replacePosterProduct(p,'m','new','image');
 assert.deepEqual([n.name,n.price,n.productId],['舊商品','20','new']);
 assert.deepEqual(codeOf(p,n),['OLD-SKU']);
});

test('replacing only the picture (no new code) keeps the code; a picture without SKU never clears it',()=>{
 for(const id of ['new','plain']){
  const p=card(),n=p.nodes[0];
  replacePictureAsset(n,'old',id,'p1',{assets:p.products});
  assert.deepEqual(codeOf(p,n),['OLD-SKU'],id);
 }
});

test('switching to another product changes the code together',()=>{
 const p=card(),n=p.nodes[0];
 replacePictureAsset(n,'old','new','p1',{newCode:'NEW-SKU'});
 assert.deepEqual(codeOf(p,n),['NEW-SKU']);assert.equal(n.sku,'NEW-SKU');
});

test('"image only" on a card without a code does not pick up the new picture SKU',()=>{
 const p=card(),n=p.nodes[0];
 p.products[0].sku='';n.sku='';
 replacePictureAsset(n,'old','new','p1',{assets:p.products});
 assert.deepEqual(codeOf(p,n),['']);
});

test('editing the card SKU changes the printed code of its picture',async()=>{
 const {setCardCode}=await import('../src/paired-prices.js');
 const p=card(),n=p.nodes[0];delete n.pictures;
 setCardCode(n,'NEW');
 assert.deepEqual(codeOf(p,n),['NEW']);assert.equal(n.sku,'NEW');
});

test('replacing the second of two pictures sharing one asset keeps the main product binding',async()=>{
 const {setCardCode}=await import('../src/paired-prices.js');
 const p=card(),n=p.nodes[0];p.products[0].sku='A';n.sku='A';
 n.pictures=[{id:'p1',productId:'old',x:0,y:0,w:.5,h:1},{id:'p2',productId:'old',x:.5,y:0,w:.5,h:1}];
 n.price='10';n.price2='20';n.price2ProductId='old';n.price2PictureId='p2';
 p.products[1].sku='B';
 replacePictureAsset(n,'old','new','p2',{newCode:'B'});
 assert.deepEqual([n.productId,n.price2ProductId],['old','new']);
 setCardCode(n,'A-NEW');
 assert.deepEqual(codeOf(p,n),['A-NEW','B']);
});
