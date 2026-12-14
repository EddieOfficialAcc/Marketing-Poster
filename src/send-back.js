// 退回買手修改的對話框：寫意見，並勾選要收電郵的買手（列出所有買手及電郵，可一鍵「所有人」）。
// 未登入過系統的買手沒有電郵，列出但不能勾選。回傳 {comment, recipients} 或 null（取消）。
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);

export function sendBackForm(buyers,stageName='',comment=''){
 const withEmail=buyers.filter(b=>b.email);
 const rows=buyers.map((b,i)=>`<label class="send-back-person${b.email?'':' disabled'}"><input type="checkbox" data-recipient value="${esc(b.email)}" ${b.email?'checked':'disabled'} id="sb-${i}"> <b>${esc(b.name)}</b> <span>${b.email?esc(b.email):'（未登入過系統，沒有電郵）'}</span></label>`).join('');
 return `<form method="dialog" class="send-back-form">
  <h2>退回買手修改${stageName?`（${esc(stageName)}）`:''}</h2>
  <label>要修改的地方<textarea name="comment" rows="4" maxlength="450" required placeholder="例如：商品A 價錢應為 $18">${esc(comment)}</textarea></label>
  <fieldset><legend>電郵通知（${withEmail.length}/${buyers.length} 位買手有電郵）</legend>
   ${withEmail.length?`<label class="send-back-all"><input type="checkbox" data-recipient-all checked> 所有人</label>`:''}
   <div class="send-back-list">${rows||'<p class="hint">尚未有買手名單</p>'}</div></fieldset>
  <p class="hint">退回後本輪買手確認及逐件核對作廢，須至少一位買手按意見修改並重新確認，組長才可再確認。</p>
  <p class="send-back-error" role="alert"></p>
  <div class="property-buttons"><button type="button" value="cancel" data-cancel>取消</button><button class="danger" value="ok" data-submit>退回並發送電郵</button></div>
 </form>`;
}

export function openSendBack({buyers,stageName,comment=''}){   // comment：詳情已填寫的意見，帶入不用再寫一次
 return new Promise(resolve=>{
  const dialog=document.createElement('dialog');dialog.className='send-back-dialog';dialog.innerHTML=sendBackForm(buyers,stageName,comment);
  document.body.append(dialog);
  const boxes=()=>[...dialog.querySelectorAll('[data-recipient]:not(:disabled)')],all=dialog.querySelector('[data-recipient-all]');
  const sync=()=>{if(all){const n=boxes().filter(b=>b.checked).length;all.checked=n===boxes().length;all.indeterminate=n>0&&n<boxes().length;}};
  all?.addEventListener('change',()=>{for(const b of boxes())b.checked=all.checked;sync();});
  dialog.addEventListener('change',e=>{if(e.target.matches('[data-recipient]'))sync();});
  let result=null;
  const finish=()=>{dialog.remove();resolve(result);};
  dialog.querySelector('[data-cancel]').addEventListener('click',()=>dialog.close());
  dialog.querySelector('form').addEventListener('submit',e=>{
   const comment=dialog.querySelector('[name=comment]').value.trim();
   if(!comment){e.preventDefault();dialog.querySelector('.send-back-error').textContent='請寫下要修改的地方';return;}
   result={comment,recipients:boxes().filter(b=>b.checked).map(b=>b.value)};
  });
  dialog.addEventListener('close',finish,{once:true});
  dialog.showModal();dialog.querySelector('[name=comment]').focus();
 });
}

// 退回後的提示：按伺服器回報的電郵結果（未設定電郵、排入失敗時明確提示另行通知），不按勾選人數假定已發送。
export function sendBackNotice(mail,chosen){
 if(!chosen)return '已退回買手修改（未選收件人，沒有發送電郵）';
 if(!mail)return '已退回買手修改（未能確認電郵發送結果，請另行通知買手）';
 if(mail.error)return `已退回買手修改，但${mail.error}`;
 if(!mail.queued)return '已退回買手修改（所選收件人不在買手名單，沒有發送電郵）';
 return `已退回買手修改，已安排電郵通知 ${mail.queued} 位買手`;
}

export function chooseNextMail(label){
 return new Promise(resolve=>{
  const dialog=document.createElement('dialog');
  dialog.className='send-back-dialog';
  dialog.innerHTML=`<form method="dialog" class="send-back-form">
   <h2>${esc(label)}</h2>
   <p>確認成功後，可電郵通知下一步負責人。收件人按實際審批進度決定。</p>
   <div class="property-buttons"><button value="cancel" autofocus>取消</button><button value="skip">僅確認</button>
   <button value="send" class="primary">確認並電郵通知</button></div></form>`;
  dialog.addEventListener('close',()=>{
   const value=dialog.returnValue;dialog.remove();
   resolve(value==='send'?true:value==='skip'?false:null);
  },{once:true});
  document.body.append(dialog);dialog.showModal();
 });
}

export function nextMailNotice(state){
 const messages={queued:'通知電郵已排隊',disabled:'未設定郵件伺服器，未發送通知',no_address:'找不到下一步負責人的電郵，未發送通知',
  failed:'通知電郵未能排隊，請另行通知',skipped:'未發送電郵',already:'此步驟已通知',not_applicable:'目前沒有下一步通知'};
 return messages[state]?` · ${messages[state]}`:'';
}
