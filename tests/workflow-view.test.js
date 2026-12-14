import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {hkDate,hkEndOfDay,lockAtChange,statusFilter,activityDone,periodMatches} from '../src/workflow-view.js';

test('approval deadline dates are Hong Kong days in any browser timezone',()=>{
 // 在紐約時區執行：香港 2027-01-13 23:59:59 是紐約 1 月 13 日上午，舊做法會存成紐約 1-13 23:59:59＝香港 1-14 12:59:59。
 const code=`import {hkDate,lockAtChange} from './src/workflow-view.js';const lock='2027-01-13T23:59:59+08:00';
  console.log(JSON.stringify([hkDate(lock),lockAtChange(lock,hkDate(lock)),lockAtChange(lock,'2027-01-20')]));`;
 for(const TZ of ['America/New_York','Asia/Hong_Kong','UTC']){
  const run=spawnSync(process.execPath,['--input-type=module','-e',code],{env:{...process.env,TZ},encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  assert.deepEqual(JSON.parse(run.stdout),['2027-01-13',null,'2027-01-20T23:59:59+08:00'],TZ);   // undefined → null in JSON
 }
 assert.equal(hkDate('2027-01-13T15:59:59Z'),'2027-01-13');assert.equal(hkDate('2027-01-13T16:00:00Z'),'2027-01-14');
 assert.equal(new Date(hkEndOfDay('2027-01-13')).toISOString(),'2027-01-13T15:59:59.000Z');
});
test('saving approval settings without touching the date leaves the deadline alone',()=>{
 assert.equal(lockAtChange('2027-01-13T15:59:59+00:00','2027-01-13'),undefined);   // 伺服器存成 UTC 亦是同一香港日
 assert.equal(lockAtChange(null,''),undefined);
 assert.equal(lockAtChange('2027-01-13T23:59:59+08:00',''),'');                      // 清空＝清除截止
 assert.equal(lockAtChange(null,'2027-02-01'),'2027-02-01T23:59:59+08:00');
});
test('a status filter missing from the new tab resets to all statuses',()=>{
 assert.deepEqual(statusFilter([{status:'revising'}],'submitted'),{statuses:['revising'],value:''});
 assert.deepEqual(statusFilter([{status:'submitted'},{status:'in_design'},{status:'submitted'}],'submitted'),{statuses:['submitted','in_design'],value:'submitted'});
});
test('an activity with a price sheet still awaiting allocation is not all printable',()=>{
 const tasks=[{status:'approved'}];
 assert.equal(activityDone({done:true,tasks,batches:[{status:'pending'}]}),false);
 assert.equal(activityDone({done:true,tasks,batches:[{status:'draft'}]}),false);
 assert.equal(activityDone({done:true,tasks,batches:[{status:'confirmed'}]}),true);
 assert.equal(activityDone({done:false,tasks,batches:[]}),false);
});

test('a month filter finds campaigns running through that month',()=>{
 const item={start:'2027-01-25',end:'2027-03-04'};
 assert.equal(periodMatches(item,'2027-02'),true);
 assert.equal(periodMatches(item,'2027-2'),true);
 assert.equal(periodMatches(item,'2027-04'),false);
 assert.equal(periodMatches(item,'2027-03-04'),true);
 assert.equal(periodMatches(item,'2027'),true);
 assert.equal(periodMatches(item,'01-25'),true);   // 其他文字照原文比對
});

test('a price sheet is matched to the activity with the same promotion period',async()=>{
 const {suggestActivity}=await import('../src/workflow-view.js');
 const list=[{id:'s',kind:'small',start:'2027-01-22',end:'2027-01-28'},{id:'fv',kind:'fv',start:'2027-01-22',end:'2027-02-11'},
  {id:'b',kind:'big',start:'2027-01-22',end:'2027-02-11'},{id:'p',kind:'small',start:'2027-01-15',end:'2027-01-21'}];
 assert.equal(suggestActivity(list,'2027-01-22','2027-02-11','Cycle 1 (優品360優惠，不包括FV).xlsb').id,'b');   // 大周，不是 FoodVille
 assert.equal(suggestActivity(list,'2027-01-22','2027-02-11','FoodVille CNY.xlsb').id,'fv');
 assert.equal(suggestActivity(list,'2027-01-22','2027-01-28','x.xlsb').id,'s');                                 // 7 日＝小周
 assert.equal(suggestActivity(list,'2027-01-23','2027-02-11','x.xlsb'),null);                                   // 沒有完全相同的不猜
});

test('activity material choices include new uploads once and keep unrelated layouts out',async()=>{
 const {materialOptions}=await import('../src/workflow-view.js');
 const index={builtin:[{id:'a2'}],modules:[{kind:'template',id:'new',name:'新底圖'},{kind:'template',id:'old',name:'已改名'},{kind:'layout',id:'private'}]};
 const activity={materials:[{id:'value'},{id:'module:old',name:'舊名字'}]};
 const choices=materialOptions(index,activity);
 assert.deepEqual(choices.map(m=>m.id),['value','module:old','module:new']);
 assert.match(choices[1].name,/已改名/);
 assert.equal(materialOptions(index).length,4);
});
