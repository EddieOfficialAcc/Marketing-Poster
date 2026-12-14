import test from 'node:test';
import assert from 'node:assert/strict';
import {latestOnly} from '../src/latest.js';

test('only the latest request applies, and cancel voids those in flight',()=>{
 const run=latestOnly(),first=run.start(),second=run.start();
 assert.equal(first(),false);assert.equal(second(),true);
 run.cancel();assert.equal(second(),false);
 assert.equal(run.start()(),true);
});

test('the wrapped form marks responses that a later request overtook',async()=>{
 const request=latestOnly();let release;
 const slow=request(new Promise(r=>{release=r;})),fast=request(Promise.resolve('B'));
 assert.deepEqual(await fast,{stale:false,value:'B'});
 release('A');assert.deepEqual(await slow,{stale:true,value:'A'});
});
