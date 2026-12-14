import test from 'node:test';
import assert from 'node:assert/strict';
import {applyPriceRange} from '../src/paired-prices.js';

// 「28-30」形式的價格：拆成兩個欄位，而不是無法輸入。
test('an original price range becomes a price and its upper bound',()=>{
 const n={type:'product',price:'25',originalPrice:'28',originalPriceMax:'30'};
 assert.equal(applyPriceRange(n,'originalPrice','32-35'),true);
 assert.deepEqual([n.originalPrice,n.originalPriceMax],['32','35']);
 assert.equal(applyPriceRange(n,'originalPrice','$29 – $31'),true);
 assert.deepEqual([n.originalPrice,n.originalPriceMax],['29','31']);
});

test('with two separate prices the range fills both items',()=>{
 const n={type:'product',price:'28',price2:'30',quantity:1,pictures:[{id:'a',productId:'a'},{id:'b',productId:'b'}],productId:'a'};
 assert.equal(applyPriceRange(n,'price','26-29'),true);
 assert.deepEqual([n.price,n.price2,n.price2PictureId],['26','29','b']);
 assert.equal(applyPriceRange(n,'originalPrice','32-35'),true);
 assert.deepEqual([n.originalPrice,n.originalPrice2],['32','35']);
});

test('a single product cannot take a selling-price range; plain prices are not ranges',()=>{
 const n={type:'product',price:'28',pictures:[{id:'a',productId:'a'}]};
 assert.equal(applyPriceRange(n,'price','28-30'),false);assert.equal(n.price,'28');
 assert.equal(applyPriceRange(n,'originalPrice','30'),false);
});
