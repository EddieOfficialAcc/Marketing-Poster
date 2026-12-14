import test from 'node:test';
import assert from 'node:assert/strict';
import {setSecondPrice} from '../src/paired-prices.js';
import {retailErrors} from '../src/retail.js';

test('clearing the second price also clears the hidden second original price',()=>{
 const node={type:'product',price:'20',quantity:1,price2:'18',originalPrice:'25',originalPrice2:'22'};
 setSecondPrice(node,'');
 assert.equal(node.price2,'');assert.equal('originalPrice2' in node,false);
 assert.ok(!retailErrors(node).some(e=>e.includes('第二件原價')),'清空後可通過校驗');
 setSecondPrice(node,'16');assert.equal(node.price2,'16');
});
test('each imported group picture carries its own item code',async()=>{
 const {attachCampaignPictures}=await import('../src/campaign-import.js');
 const node={type:'product',productId:'pa',w:300,h:400,name:'A／B'};
 attachCampaignPictures(node,{assetId:'pa',code:'A-1',code2:'B-2',companion:{assetId:'pb'}},[{id:'pa',imageWidth:100,imageHeight:200},{id:'pb',imageWidth:100,imageHeight:200}]);
 assert.deepEqual(node.pictures.map(p=>[p.productId,p.code]),[['pa','A-1'],['pb','B-2']]);
 node.pictures.reverse();   // 調換前後次序：編號跟着圖片
 assert.deepEqual(node.pictures.map(p=>[p.productId,p.code]),[['pb','B-2'],['pa','A-1']]);
});
test('impossible dates are refused when reading a backup and when checking the poster',async()=>{
 const {realDay,parseBackup,defaultProject,validate}=await import('../src/model.js');
 assert.equal(realDay('2027-02-31'),false);assert.equal(realDay('2028-02-29'),true);assert.equal(realDay('2027-02-29'),false);
 const project={...defaultProject(),campaign:{name:'x',start:'2027-02-01',end:'2027-02-31',stores:'A'}};
 assert.throws(()=>parseBackup(JSON.stringify(project)),/日期格式錯誤/);
 assert.ok(validate(project).errors.some(e=>e.includes('日期不存在')));
});
test('uploads that run at the same time cannot pass the asset limit',async()=>{
 const {UploadProductProvider,MAX_ASSETS}=await import('../src/products.js');
 const products=Array.from({length:MAX_ASSETS-1},(_,i)=>({id:'p'+i}));
 const library=new UploadProductProvider(products),file={name:'a.png'};
 library.add(file,'data:image/png;base64,AA==');                       // 第 100 張
 assert.throws(()=>library.add({name:'b.png'},'data:image/png;base64,AA=='),/最多儲存 100 張素材/);
 assert.equal(products.length,MAX_ASSETS);
});
test('merging products past 99 pieces is refused instead of truncated',async()=>{
 const {mergeProducts}=await import('../src/composition.js');
 const product=(id,quantity)=>({id,type:'product',productId:'p'+id,quantity,price:'99',x:0,y:0,w:200,h:300,pictures:[{id:'x'+id,productId:'p'+id,x:0,y:0,w:1,h:1}]});
 const project={nodes:[product('a',99),product('b',99)],products:[]};
 assert.throws(()=>mergeProducts(project,'a','b'),/198 件，超過上限 99 件/);
 assert.equal(project.nodes.length,2);assert.equal(project.nodes[0].quantity,99);assert.equal(project.nodes[0].price,'99');
 const ok={nodes:[product('a',40),product('b',59)],products:[]};
 assert.equal(mergeProducts(ok,'a','b').quantity,99);
});
test('second prices follow the picture, even when both pictures share one image',async()=>{
 const {removePicture}=await import('../src/composition.js');
 const {setSecondPrice,replacePictureAsset}=await import('../src/paired-prices.js');
 const pair=()=>({type:'product',productId:'same',sku:'A-1',price:'99',originalPrice:'110',price2:'109',originalPrice2:'120',price2ProductId:'same',quantity:1,groupCodes:['A-1','B-2'],
  pictures:[{id:'a',productId:'same',code:'A-1',x:0,y:0,w:1,h:1},{id:'b',productId:'same',code:'B-2',x:0,y:0,w:1,h:1}],w:200,h:300});
 const removedB=pair();removePicture(removedB,'b');
 assert.deepEqual([removedB.price,removedB.originalPrice,removedB.sku,'price2' in removedB],['99','110','A-1',false]);   // 刪 B：A 保留 $99
 const removedA=pair();removePicture(removedA,'a');
 assert.deepEqual([removedA.price,removedA.originalPrice,removedA.sku],['109','120','B-2']);                           // 刪 A：B 用回 $109
 // 清空 B 的售價 → 刪 B → 加入 C → 填 C 的售價：綁定 C，不可沿用已刪除的 B
 const node=pair();node.pictures[1].productId='b-img';node.price2ProductId='b-img';
 setSecondPrice(node,'');removePicture(node,'b');node.pictures.push({id:'c',productId:'c-img',x:0,y:0,w:1,h:1});setSecondPrice(node,'88');
 assert.deepEqual([node.price2ProductId,node.price2PictureId],['c-img','c']);
 // 換成另一件商品：編號改為新商品；抠圖（同一商品）保留原編號
 const swapped=pair();replacePictureAsset(swapped,'same','other','b',{newCode:'C-3'});
 assert.deepEqual([swapped.pictures[1].code,swapped.groupCodes],['C-3',['A-1','C-3']]);
 const cut=pair();replacePictureAsset(cut,'same','cutout','a');assert.equal(cut.pictures[0].code,'A-1');
});
