import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewProductPanel,reviewSummary} from '../src/review-mode.js';
const node={id:'n1',type:'product',name:'三文魚',pictures:[{id:'p',productId:'a'}]};
const review=(mine)=>({round:1,comments:[],products:[{id:'n1',slot:1,name:'三文魚',category:'急凍食品',buyers:['另一買手'],mine,signoffs:[],otherSignoffs:[]},
 {id:'n2',slot:2,name:'朱古力',category:'朱古力',buyers:['陳採購'],mine:!mine,signoffs:[],otherSignoffs:[]}]});
test('a buyer only signs products in their own category; the category and owner are shown',()=>{
 const other=reviewProductPanel({node,review:review(false),user:{username:'buyer'},pictures:node.pictures,selectedPicture:'p',assets:[{id:'a',name:'三文魚'}]});
 assert.match(other,/品類：急凍食品 · 負責：另一買手/);assert.doesNotMatch(other,/data-sign/);assert.match(other,/不屬你負責的品類/);
 const own=reviewProductPanel({node,review:review(true),user:{username:'buyer'},pictures:node.pictures,selectedPicture:'p',assets:[{id:'a',name:'三文魚'}]});
 assert.match(own,/data-sign="1"/);
 const boss=reviewProductPanel({node,review:review(false),user:{username:'boss'},pictures:node.pictures,selectedPicture:'p',assets:[],supervisor:true});
 assert.match(boss,/data-sign="1"/);
 const summary=reviewSummary({review:review(false),user:{username:'buyer'}});
 assert.match(summary,/你負責的商品還有 1 件未核對/);assert.ok(summary.indexOf('朱古力')<summary.indexOf('三文魚'));   // 自己負責的排前
});

test('leads and supervisors in the editor still get the per-product check button',async()=>{
 const {reviewSignBlock}=await import('../src/review-mode.js');
 const review={products:[{id:'n1',slot:2,signoffs:[],otherSignoffs:[]}]};
 const html=reviewSignBlock({node:{id:'n1'},review,user:{username:'lead'}});
 assert.match(html,/第 2 格/);assert.match(html,/data-sign="1"/);
 assert.match(reviewSignBlock({node:{id:'n1'},review:{products:[{id:'n1',slot:2,signoffs:[{username:'lead',name:'組長',at:''}]}]},user:{username:'lead'}}),/撤回我的核對/);
 assert.equal(reviewSignBlock({node:{id:'x'},review,user:{}}),'');
});
