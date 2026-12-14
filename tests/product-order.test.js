import test from 'node:test';
import assert from 'node:assert/strict';
import {moveProductTo,moveLayer,productOrder,attachFollowers,moveFollowers} from '../src/product-order.js';
const node=(id,type='product',x=0)=>({id,type,x,y:0,w:10,h:10});
test('moving a product to a slot number keeps other elements in place',()=>{
 const project={nodes:[node('a'),node('t','text'),node('b'),node('c')]};
 assert.equal(moveProductTo(project,'c',1),true);
 assert.deepEqual(project.nodes.map(n=>n.id),['c','t','a','b']);
 assert.deepEqual(productOrder(project).map(n=>n.id),['c','a','b']);
 assert.equal(moveProductTo(project,'c',1),false);
 moveProductTo(project,'c',99);assert.deepEqual(productOrder(project).map(n=>n.id),['a','b','c']);
});
test('keepSlots moves products into the existing slot positions',()=>{
 const project={nodes:[node('a','product',0),node('b','product',100),node('c','product',200)]};
 moveProductTo(project,'a',3,{keepSlots:true});
 assert.deepEqual(project.nodes.map(n=>[n.id,n.x]),[['b',0],['c',100],['a',200]]);
});

test('flags and badges on a card follow it to its new slot; loose and locked ones stay',()=>{
 const card=(id,x,w=100)=>({id,type:'product',x,y:0,w,h:100});
 const flag={id:'f',type:'imageIcon',x:80,y:0,w:20,h:20};            // 第 1 格右上角
 const edge={id:'e',type:'icon',x:192,y:-5,w:16,h:16};               // 貼在第 2 格右邊，中心略超出卡外
 const loose={id:'l',type:'imageIcon',x:500,y:500,w:20,h:20},pinned={id:'p',type:'icon',x:10,y:10,w:10,h:10,locked:true};
 const project={nodes:[card('a',0),card('b',100),card('c',200,200),flag,edge,loose,pinned]};
 const links=attachFollowers(project);
 assert.deepEqual(links.map(l=>[l.f.id,l.card.id]),[['f','a'],['e','b']]);
 moveProductTo(project,'a',3,{keepSlots:true});moveFollowers(links,{width:1000,height:1000});
 // a 移到第 3 格（x 200、寬 200）：國旗按比例放回右上角並放大一倍（高度不變時取較小比例＝1）
 assert.deepEqual([flag.x,flag.y,flag.w,flag.h],[370,0,20,20]);
 assert.deepEqual([edge.x,edge.y],[92,0]);                          // b 移到第 1 格；不超出畫布上邊
 assert.deepEqual([loose.x,loose.y,pinned.x,pinned.y],[500,500,10,10]);
});
test('locked products keep their slot; others move around them and never onto them',()=>{
 const project={nodes:[node('a','product',0),{...node('b','product',100),locked:true},node('c','product',200),node('d','product',300)]};
 moveProductTo(project,'a',4,{keepSlots:true});
 assert.deepEqual(project.nodes.map(n=>[n.id,n.x]),[['c',0],['b',100],['d',200],['a',300]]);   // b 留在第 2 格
 assert.throws(()=>moveProductTo(project,'c',2,{keepSlots:true}),/第 2 格的商品已鎖定/);
 assert.throws(()=>moveProductTo(project,'b',1,{keepSlots:true}),/已鎖定位置/);
 assert.equal(new Set(project.nodes.map(n=>n.x)).size,4,'沒有兩件商品佔同一格');
});

// 「移至最前／最後」只改圖層：商品之間的先後（格位、最終 Excel 排位）不變，其他商品及其標注的層級亦不變。
test('bringing a product to the front keeps slot order and other cards with their labels',()=>{
 const p={nodes:[{id:'a',type:'product'},{id:'b',type:'product'},{id:'bl',type:'text'}]};
 assert.equal(moveLayer(p,'a',true),false);assert.deepEqual(p.nodes.map(n=>n.id),['a','b','bl']);
 const q={nodes:[{id:'a',type:'product'},{id:'t',type:'text'},{id:'b',type:'product'},{id:'bl',type:'text'}]};
 moveLayer(q,'b',true);assert.deepEqual(q.nodes.map(n=>n.id),['a','t','bl','b']);   // 最後一格到最上層
 moveLayer(q,'b',false);assert.deepEqual(q.nodes.map(n=>n.id),['a','b','t','bl']);  // 只到上一格商品之上
 moveLayer(q,'t',true);assert.equal(q.nodes.at(-1).id,'t');
 assert.deepEqual(productOrder(q).map(n=>n.id),['a','b']);
});
