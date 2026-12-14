import {requestSignal} from './request-signal.js';
// 登入後回到哪裏：未登入時伺服器在原網址（例如 / 、/#task=…、/index.html?campaign=…）直接顯示登入頁，
// 重新載入原網址（保留 ?campaign=、#task=／#edit=）即回到原本要開的頁面；session 過期跳到 /login.html 時按 ?next= 回去。
export function afterLogin({pathname,search,hash}){
 if(pathname!=='/login.html')return pathname==='/'&&!search&&!hash?'/#tasks':pathname+search+hash;
 const next=new URLSearchParams(search).get('next')||'';
 return /^\/(?![\/\\])/.test(next)&&!next.startsWith('/login.html')?next:'/#tasks';   // 只接受本站路徑
}
// 登入頁只可載入本檔及 request-signal.js（nginx 未登入白名單），afterLogin 放在此檔；測試匯入時沒有 document。
const form=globalThis.document?.querySelector('#login-form'),button=globalThis.document?.querySelector('#login-submit'),error=globalThis.document?.querySelector('#login-error');
form?.addEventListener('submit',async event=>{
 event.preventDefault();button.disabled=true;error.textContent='';
 try{
  const response=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:form.username.value.trim(),password:form.password.value}),signal:requestSignal(15000)});
  const data=await response.json();if(!response.ok)throw new Error(data.detail||'登入失敗');
  form.password.value='';
  // 目標與目前網址只差 # 時改網址不會重新載入（伺服器在原網址顯示的登入頁），須強制重新載入。
  const target=afterLogin(location),url=new URL(target,location.href);
  if(url.pathname===location.pathname&&url.search===location.search){history.replaceState(null,'',target);location.reload();}
  else location.replace(target);
 }catch(e){error.textContent=e.message||'無法連線，請稍後重試';}finally{button.disabled=false;}
});
