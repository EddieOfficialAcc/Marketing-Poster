import test from 'node:test';
import assert from 'node:assert/strict';
import {findFlag,needsOrigin,isOil} from '../src/origin-flag.js';
test('origin text from the price sheet maps to a built-in flag, unknown text is not guessed',()=>{
 assert.equal(findFlag('日本').code,'jp');assert.equal(findFlag('FR').code,'fr');assert.equal(findFlag('Spain').code,'es');assert.equal(findFlag('意大利').code,'it');
 assert.equal(findFlag('火星'),null);assert.equal(findFlag(''),null);
});
test('alcohol and cooking oil need an origin flag; soy sauce and butter do not',()=>{
 const p=name=>({type:'product',name,spec:''});
 assert.ok(needsOrigin(p('Borges 特級初榨橄欖油 500ml')));assert.ok(needsOrigin(p('獅球嘜 花生油')));assert.ok(needsOrigin(p('菊正宗 清酒')));
 assert.ok(!isOil(p('李錦記 醬油')));assert.ok(!needsOrigin(p('安佳 牛油 227g')));assert.ok(!needsOrigin(p('Pringles 薯片')));
});
