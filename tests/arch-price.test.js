import test from 'node:test';
import assert from 'node:assert/strict';
import {retailText,shapePath} from '../src/retail.js';
const measure=(t,size)=>t.length*size*.56;
const node={cardStyle:'retail',priceShape:'arch',price:'68.9',price2:'62.9',quantity:1,w:200,h:150,fontSize:12,regions:{price:{x:0,y:0,w:1,h:1}},name:'',spec:'',originalPrice:''};
test('arch tag preserves both prices and places decimals above the dollar baseline',()=>{
 const parts=retailText(node,measure),text=parts.filter(p=>p.part==='price'&&p.type==='text');
 assert.equal(text.map(p=>p.text).join(''),'$62.9–68.9');
 assert.equal(parts.filter(p=>p.shape==='arch').length,3);
 assert.ok(text.find(p=>p.text==='.9').y<text[0].y);
 for(const p of text){assert.ok(p.x>=0);assert.ok(p.x+measure(p.text,p.size)*(p.sx||1)<=node.w);}
 assert.match(shapePath(parts.find(p=>p.shape==='arch')),/ C /);
});
test('arch tag retains promotional badge, single price and multi-buy strip',()=>{
 const single=retailText({...node,price2:'',badge:'新'},measure);
 assert.ok(single.some(p=>p.text==='新'));
 assert.equal(single.filter(p=>p.part==='price'&&p.type==='text').map(p=>p.text).join(''),'$68.9');
 const multi=retailText({...node,price2:'',quantity:2},measure);
 assert.ok(multi.some(p=>p.text==='平均'));
 assert.ok(multi.some(p=>p.text==='68.9/2'));
});
test('a manually set price size is used on the arch tag; the spec size is not',async()=>{
 const {setFontSize}=await import('../src/font-settings.js');
 const size=n=>retailText(n,measure).find(p=>p.part==='price'&&p.primary).size;
 const auto=size(node);
 const small={...node},large={...node};setFontSize(small,'price',30);setFontSize(large,'price',70);
 assert.equal(size(small),30);assert.equal(size(large),70);
 assert.equal(size({...node,priceFontSize:30,priceAutoFit:false}),auto,'標準規格自動填的字號不影響圓拱價牌');
 const huge={...node};setFontSize(huge,'price',999);assert.equal(size(huge),auto,'不超過價牌可容納的高度');
});
test('the arch outline stays inside its box and the tag stays inside the card',()=>{
 const numbers=d=>d.match(/-?\d+(\.\d+)?/g).map(Number);
 for(const p of retailText(node,measure).filter(p=>p.shape==='arch')){
  const n=numbers(shapePath(p));
  for(let i=0;i<n.length;i+=2){assert.ok(n[i]>=0&&n[i]<=p.w,`x ${n[i]} 超出 0–${p.w}`);assert.ok(n[i+1]>=0&&n[i+1]<=p.h);}
  assert.ok(p.x>=0&&p.x+p.w<=node.w&&p.y>=0&&p.y+p.h<=node.h,'價牌在商品卡內');
 }
});
