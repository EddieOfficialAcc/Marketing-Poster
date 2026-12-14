import test from 'node:test';
import assert from 'node:assert/strict';
import {differences,productTableHTML} from '../src/product-table.js';

// 商品表：與活動表逐格對照（名稱、規格、件數、價錢；只有一個價錢時不可用第二件售價頂替）。
test('cells that differ from the sheet are marked with the sheet value',()=>{
 const node={id:'a',type:'product',name:'大米',spec:'1kg',price:'20',quantity:1};
 assert.deepEqual(differences(node,{name:'米',spec:'1kg',price:'20',quantity:1}),{name:'米'});
 assert.deepEqual(differences({...node,name:'米',price:'20',price2:'99'},{name:'米',spec:'1kg',price:'99',quantity:1}),{price:'99',price2:'（沒有）'});
 assert.deepEqual(differences({...node,name:'米'},{name:'米',spec:'1kg',price:'20.0',quantity:'1'}),{});   // 20 與 20.0 相同
});

test('the table lists every product, flags extras and sheet rows missing from the poster',()=>{
 const project={products:[],nodes:[{id:'a',type:'product',name:'大米',spec:'1kg',price:'20',quantity:1},{id:'b',type:'product',name:'多出的',spec:'',price:'5',quantity:1},{id:'t',type:'text',text:'x'}]};
 const html=productTableHTML(project,{compare:{rows:[{row:2,name:'米',spec:'1kg',price:'20',quantity:1,nodeId:'a'},{row:3,name:'麵',spec:'',price:'8',quantity:1,nodeId:null}],extras:['b']}});
 assert.match(html,/class="pt-diff" title="活動表：米"/);
 assert.match(html,/活動表沒有此商品/);
 assert.match(html,/活動表有 1 件未放上海報/);
 assert.match(html,/第 3 行 · 麵/);
 assert.equal((html.match(/data-pt-row=/g)||[]).length,2);                      // 只列商品
 assert.ok(!productTableHTML(project,{editable:false}).includes('data-pt-prop="name" value="大米" maxlength="100">'));   // 只可查看
});

test('brand, original price and origin are compared as well',()=>{
 const node={id:'a',type:'product',name:'紅酒',spec:'750ml',price:'88',quantity:1};
 assert.deepEqual(differences(node,{name:'紅酒',spec:'750ml',price:'88',quantity:1,brand:'品牌某某',originalPrice:'120',origin:'法國'}),{brand:'品牌某某',originalPrice:'120',origin:'法國'});
 assert.deepEqual(differences({...node,brand:'品牌某某',originalPrice:'120',origin:'fr',originName:'法國'},{name:'紅酒',spec:'750ml',price:'88',quantity:1,brand:'品牌某某',originalPrice:'120',origin:'法國'}),{});
});

test('with a second-item price the shared column compares the second-item original price',()=>{
 const node={id:'a',type:'product',name:'米／麵',spec:'各款',price:'10',price2:'12',quantity:1,originalPrice:'15',originalPrice2:'30',pictures:[{},{}]};
 assert.deepEqual(differences(node,{name:'米／麵',spec:'各款',price:'10',price2:'12',quantity:1,originalPrice:'15',originalPrice2:'30'}),{});
 assert.deepEqual(differences({...node,originalPrice2:'18'},{name:'米／麵',spec:'各款',price:'10',price2:'12',quantity:1,originalPrice:'15',originalPrice2:'30'}),{originalPriceMax:'30'});
});

test('every item code, the badge and the average rounding are compared',()=>{
 const node={id:'a',type:'product',name:'紙巾',spec:'10包',price:'10',quantity:3};
 const row={name:'紙巾',spec:'10包',price:'10',quantity:3,code:'R-1',code2:'N-9',badge:'新',averageRounding:'integer'};
 assert.deepEqual(differences(node,row,['R-1','N-2']),{code:'R-1、N-9',badge:'新',averageRounding:'整元'});
 assert.deepEqual(differences({...node,badge:'新',averageRounding:'integer'},row,['N-9','R-1']),{});
});

test('a column kept in the sheet but left blank means the poster must clear it too (same rules as the server)',()=>{
 const node={name:'米',spec:'1kg',price:'20',quantity:2,brand:'金像',originalPrice:'30',originalPriceMax:'36',originalStrike:true,averageRounding:'integer',badge:'新',origin:'fr',originName:'法國'};
 const row={name:'米',price:'20',quantity:2,originalStrike:false};
 const columns=['name','price','quantity','spec','brand','originalPrice','originalPriceMax','originalStrike','averageRounding','badge','origin','sku','category'];
 assert.deepEqual(Object.keys(differences(node,row,['R-1'],columns)).sort(),
  ['averageRounding','badge','brand','code','origin','originalPrice','originalPriceMax','originalStrike','spec']);   // 8 項＋貨號
 assert.deepEqual(differences(node,row,['R-1'],[]),{});                                  // 沒有此欄：不比對
 const cleared={name:'米',spec:'',price:'20',quantity:2,brand:'',originalStrike:false};
 assert.deepEqual(differences(cleared,row,[],columns),{});
 const html=productTableHTML({nodes:[{...node,id:'n',type:'product'}]},{compare:{rows:[{...row,nodeId:'n'}],columns},codes:()=>['R-1']});
 assert.match(html,/9 格與活動表不同/);
 assert.match(html,/data-pt-prop="originalStrike"/);
});

test('a hidden sheet origin can be deleted, and category and picture layout are compared',async()=>{
 const {originOptions,setOrigin,NO_ORIGIN}=await import('../src/origin-flag.js');
 const node={name:'米',price:'20',quantity:1,originSuggested:'fr',originSuggestedName:'法國',category:'朱古力',pictures:[{},{}],pictureLayout:'stack'};
 const row={name:'米',price:'20',quantity:1,category:'急凍食品',pictureLayout:'side'};
 assert.deepEqual(differences(node,row,[],['origin','category']),{origin:'（空）',category:'急凍食品',pictureLayout:'並排'});
 assert.match(originOptions(node),/value="none">不記產地（刪除 法國）/);
 setOrigin(node,'');assert.equal(node.originSuggested,'fr');                         // 不顯示：背後的產地仍在
 setOrigin(node,NO_ORIGIN);assert.equal(node.originSuggested,undefined);
 assert.deepEqual(differences({...node,category:'急凍食品',pictureLayout:'side'},row,[],['origin','category']),{});
 assert.doesNotMatch(originOptions(node),/不記產地/);
});

test('swapped paired prices, a replaced flag and a poster with no matches are all reported',()=>{
 const node={name:'米／麵',price:'20',price2:'10',quantity:1};
 const row={name:'米／麵',price:'10',price2:'20',quantity:1,code:'A-1',code2:'B-2'};
 assert.deepEqual(Object.keys(differences(node,row,['A-1','B-2'],[],['A-1','B-2'])).sort(),['price','price2']);   // 價錢屬於另一件商品
 assert.deepEqual(differences({...node,price:'10',price2:'20'},row,['A-1','B-2'],[],['A-1','B-2']),{});
 const flagged={name:'米',price:'5',quantity:1,originSuggested:'jp',originSuggestedName:'日本',origin:'fr',originName:'法國'};
 assert.deepEqual(differences(flagged,{name:'米',price:'5',quantity:1,origin:'日本'}),{origin:'日本'});   // 選了法國國旗：背後的日本不算
 const html=productTableHTML({nodes:[{id:'a',type:'product',name:'商品A',price:'5',quantity:1}]},{compare:{rows:[{row:2,name:'商品B',price:'5',quantity:1,nodeId:null}],extras:['a']}});
 assert.doesNotMatch(html,/商品內容與活動表相同/);
 assert.match(html,/海報上沒有商品與活動表配對/);
});

// 只填 Item_ID（貨號欄留空）：圖片庫商品的貨號不算與活動表不同（與伺服器 sheet_mismatch 相同）。
test('an Item_ID-only row accepts the library item code',()=>{
 const node={id:'a',type:'product',name:'米',price:'20',quantity:1};
 assert.deepEqual(differences(node,{name:'',price:'20',quantity:1,code:'',productid:'123'},['LIB123'],['sku','productid']),{});
 assert.deepEqual(differences(node,{name:'',price:'20',quantity:1,code:''},['LIB123'],['sku']),{code:'（空）'});
});

test('a failed sheet comparison is shown as a failure, not as "no sheet"',()=>{
 const html=productTableHTML({nodes:[]},{compare:{error:'503'}});
 assert.match(html,/未能讀取活動表對照/);assert.doesNotMatch(html,/沒有活動表可對照/);
});

test('the brand input is limited to what a backup accepts',()=>{
 const html=productTableHTML({nodes:[{id:'a',type:'product',name:'米',price:'10',quantity:1}]});
 assert.match(html,/data-pt-prop="brand"[^>]*maxlength="60"/);
});

test('a library picture other than the sheet Item_ID is marked even with the right code',()=>{
 const node={type:'product',id:'n',name:'米',price:'10',quantity:1};
 assert.deepEqual(differences(node,{name:'米',price:'10',quantity:1,productid:'123',itemIdIssues:['R1：海報為 999，活動表為 123']}),{productid:'R1：海報為 999，活動表為 123'});
 assert.deepEqual(differences(node,{name:'米',price:'10',quantity:1,productid:'123',itemIdIssues:[]}),{});
});

test('independent original and offer prices follow the SKU regardless of case and picture order',()=>{
 const row={code:'a',code2:'b',price:'10',price2:'20',originalPrice:'15',originalPrice2:'30'};
 const node={price:'20',price2:'10',originalPrice:'30',originalPrice2:'15'};
 const compare=n=>differences(n,row,['B','A'],[],['B','A']);
 assert.deepEqual(compare(node),{});
 assert.ok(compare({...node,originalPrice:'15'}).originalPrice);
 assert.ok(compare({...node,price:'10',price2:'20'}).price);
});
