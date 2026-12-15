import {requestSignal} from './request-signal.js';
import {installWorkflow} from './workflow.js';
import {busyStart,busyEnd,isBackground} from './busy.js';
import {installErrorReporting,setReportVersion} from './error-report.js';
const originalFetch=window.fetch.bind(window);
// Expired sessions are handled consistently for archives, cutouts and imports.
window.fetch=async (...args)=>{
 // 使用者在等的請求：超過 0.3 秒顯示「載入中…」（背景更新及自動保存除外）。
 const waited=!isBackground(args[0],args[1]);if(waited)busyStart();
 let response;try{response=await originalFetch(...args);}finally{if(waited)busyEnd();}
 const input=args[0],url=new URL(input instanceof Request?input.url:String(input),location.href);
 if(response.status===401&&url.origin===location.origin)location.replace(`/login.html?next=${encodeURIComponent(location.pathname+location.search+location.hash)}`);
 if(response.status===403&&url.origin===location.origin)checkAccount();  // 可能已在另一分頁改用其他帳號
 return response;
};
// 同一瀏覽器的分頁共用登入：在另一分頁登入其他帳號後，本頁顯示的按鈕及權限已不屬於目前帳號。
// 回到本頁或操作被拒時核對，帳號不同就提示並重新載入。
let pageUser=null,switching=false;
async function checkAccount(){
 if(!pageUser||switching)return;
 try{
  const response=await originalFetch('/api/auth/me',{cache:'no-store'});if(!response.ok)return;
  const current=await response.json();if(current.username===pageUser.username)return;
  switching=true;
  const note=document.createElement('div');note.className='account-switched';note.setAttribute('role','alert');
  note.textContent=`此瀏覽器已改用「${current.name||current.username}」登入（其他分頁），正在重新載入頁面…`;
  document.body.append(note);setTimeout(()=>location.reload(),1500);
 }catch{/* offline: keep the page */}
}
try{
 installErrorReporting();   // 頁面錯誤及上次異常結束（崩潰）回報到伺服器
 const response=await fetch('/api/auth/me',{cache:'no-store',signal:requestSignal(15000)});
 if(!response.ok)throw new Error('請登入後使用工作台');
 const user=await response.json();window.posterUser=Object.freeze(user);pageUser=user;
 window.addEventListener('focus',checkAccount);
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)checkAccount();});
 const canEdit=!!user.permissions?.includes('edit');
 // 採購可開啟「待採購核對」的海報（核對模式：只改文字／價錢、逐件簽名、標記意見）。
 const canReview=!canEdit&&!!user.permissions?.includes('submit');
 const $=selector=>document.querySelector(selector);
 document.body.classList.toggle('can-edit',canEdit);
 $('#admin-name').textContent=`${user.name||user.username} · ${(user.roleNames||[]).join('、')||'未授權'}`;
 // 版本號：前端（頁面檔案）及後端；部署後核對伺服器跑的是哪一版（滑鼠停在帳號上可見）。
 Promise.all([fetch('/version.json',{cache:'no-store'}).then(r=>r.ok?r.json():{}).catch(()=>({})),
  fetch('/api/health',{cache:'no-store'}).then(r=>r.ok?r.json():{}).catch(()=>({}))])
  .then(([web,api])=>{const text=`版本：前端 ${web.web||'開發版'} · 後端 ${api.version||'未知'}`;$('#admin-name').title=text;document.body.dataset.version=text;setReportVersion(web.web);});
 $('#logout').addEventListener('click',async()=>{
  try{const response=await fetch('/api/auth/logout',{method:'POST'});if(!response.ok)throw new Error('退出失敗，請重試');location.replace('/login.html');}
  catch(e){alert(e.message);}
 });

 // 任務列表與編輯器分開兩個畫面：採購只有任務列表；市場部開啟任務才進入編輯器，「返回任務列表」回到列表。
 let studio=null,workflow=null;
 const loadStudio=()=>studio||=import('./app.js');
 function showView(view){
  document.body.classList.toggle('view-editor',view==='editor');
  document.body.classList.toggle('view-tasks',view!=='editor');
  window.scrollTo({top:0});
 }
 async function openEditor(id){
  if(!(canEdit||canReview)||!id)return;
  showView('editor');
  history.replaceState(null,'',`#edit=${encodeURIComponent(id)}`);  // 重新整理後仍停留在此任務的編輯器
  // 切換期間編輯器仍顯示上一個項目（先存檔才切換，可能需數秒）：遮住編輯區，避免看似「上一張海報又生成了」。
  document.body.classList.add('opening-task');
  try{await loadStudio();await window.posterStudio.openCampaign(id);}
  finally{
   document.body.classList.remove('opening-task');
   // 未保存修改衝突而選擇留在原任務（或開啟失敗）：網址改回實際在編輯的任務，重新整理不會打開另一張。
   const opened=window.posterStudio?.currentCampaign?.();
   if(opened&&opened!==id&&/^#edit=/.test(location.hash))history.replaceState(null,'',`#edit=${encodeURIComponent(opened)}`);
  }
 }
 async function openFreeEditor(){
  if(!canEdit)return;
  showView('editor');history.replaceState(null,'','#edit');
  await loadStudio();
 }
 function backToTasks(){
  showView('tasks');history.replaceState(null,'','#tasks');
  workflow?.load();
 }

 const deepLink=new URLSearchParams(location.search).get('campaign');  // 舊連結 ./?campaign=… 由 app.js 開啟
 showView(canEdit&&(deepLink||/^#edit/.test(location.hash))||canReview&&(deepLink||/^#edit=/.test(location.hash))?'editor':'tasks');
 workflow=await installWorkflow({user,openEditor});
 $('#back-to-tasks').addEventListener('click',backToTasks);
 $('#wf-free-edit').hidden=!canEdit;
 $('#start-editor').hidden=!canEdit;
 $('#wf-free-edit').addEventListener('click',openFreeEditor);
 window.addEventListener('poster-workflow-changed',()=>workflow.load());
 document.body.hidden=false;
 if(canEdit)await loadStudio();
 const task=/^#task=(.+)$/.exec(location.hash),edit=/^#edit=(.+)$/.exec(location.hash);
 if(task)workflow.openDetail(decodeURIComponent(task[1]));
 else if(edit&&(canEdit||canReview))await openEditor(decodeURIComponent(edit[1]));
 // 採購在新分頁打開「核對海報」連結（./?campaign=…）：與頁內點擊相同，開啟核對模式的編輯器。
 else if(deepLink&&canReview){history.replaceState(null,'',location.pathname);await openEditor(deepLink);}
}catch(e){document.body.hidden=false;document.querySelector('main').textContent=e.message;}
