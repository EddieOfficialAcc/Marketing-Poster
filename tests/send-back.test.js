import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.document??={};
const {sendBackNotice}=await import('../src/send-back.js');

test('the send-back notice follows the server mail result, not the ticked count',()=>{
 assert.match(sendBackNotice({queued:2,error:null},2),/2 位/);
 assert.match(sendBackNotice({queued:0,error:'未設定電郵（SMTP），沒有發送通知'},3),/未設定電郵/);
 assert.doesNotMatch(sendBackNotice({queued:0,error:'電郵發送失敗，請另行通知買手'},3),/已安排電郵/);
 assert.match(sendBackNotice(undefined,1),/另行通知/);
 assert.match(sendBackNotice(null,0),/未選收件人/);
});

test('a reason already written in the detail is carried into the send-back dialog',async()=>{
 const {sendBackForm}=await import('../src/send-back.js');
 assert.match(sendBackForm([],'組長確認','商品A 價錢應為 $18 <b>'),/商品A 價錢應為 \$18 &lt;b&gt;<\/textarea>/);
});

test('next step notice distinguishes queue acceptance from failed and disabled mail',async()=>{
 const {nextMailNotice}=await import('../src/send-back.js');
 assert.match(nextMailNotice('queued'),/排隊/);
 assert.match(nextMailNotice('failed'),/未能/);
 assert.match(nextMailNotice('no_address'),/找不到/);
 assert.match(nextMailNotice('disabled'),/未設定/);
 assert.match(nextMailNotice('skipped'),/未發送/);
});
