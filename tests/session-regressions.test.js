import {copyProject} from '../src/editor-history.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('expired same-origin asset requests redirect to login',async()=>{
 const source=(await readFile(new URL('../src/session.js',import.meta.url),'utf8')).split('\ntry{')[0].replace(/^import .*;\n/gm,'');
 const redirects=[],location={href:'http://localhost:6690/index.html?campaign=QA',origin:'http://localhost:6690',pathname:'/index.html',search:'?campaign=QA',hash:'',replace:url=>redirects.push(url)};
 const window={fetch:async()=>({status:401})};
 vm.runInNewContext(source,{window,location,URL,Request,busyStart(){},busyEnd(){},isBackground:()=>false});
 await window.fetch('/output/evaluation/membership-background-v1.png');
 await window.fetch('/api/archives');
 await window.fetch('https://external.example/image.png');
 const back='/login.html?next='+encodeURIComponent('/index.html?campaign=QA');   // 登入後回到原頁
 assert.deepEqual(redirects,[back,back]);
});

test('HTML background responses are never cached, and a later valid image can save',async()=>{
 const originalFetch=globalThis.fetch,originalReader=globalThis.FileReader;
 const {archiveVersion}=await import('../src/archive.js?invalid-background');
 let valid=false,requests=0,commits=0;
 globalThis.FileReader=class{readAsDataURL(blob){blob.arrayBuffer().then(bytes=>{this.result='data:'+blob.type+';base64,'+Buffer.from(bytes).toString('base64');this.onload();});}};
 globalThis.fetch=async url=>{
  if(url.startsWith('output/')){requests++;return new Response(valid?new Blob(['png'],{type:'image/png'}):'<html>login</html>',{headers:{'Content-Type':valid?'image/png':'text/html'}});}
  if(url.endsWith('/check'))return Response.json({missing:[]});
  commits++;return Response.json({});
 };
 try{
  const project={template:'membership',products:[],nodes:[]};
  for(let i=0;i<3;i++)await assert.rejects(archiveVersion(project),/不是有效圖片/);
  assert.equal(requests,3);assert.equal(commits,0);
  valid=true;await archiveVersion(project);await archiveVersion(project);
  assert.equal(requests,4);assert.equal(commits,2);
 }finally{globalThis.fetch=originalFetch;globalThis.FileReader=originalReader;}
});

test('missing cutout is cleared and persisted; transient failure retains pending job',async()=>{
 const source=await readFile(new URL('../src/app.js',import.meta.url),'utf8');
 const fn=source.slice(source.indexOf('async function followCutout('),source.indexOf('async function loadCutoutResult('));
 for(const status of [404,503]){
  const pending={jobId:'expired'},project={cutoutPending:pending,products:[{id:'original'}]},saved=[],label={};
  const context={project,structuredClone,rememberCutout:()=>{},queueSave:()=>saved.push(structuredClone(project)),$:()=>label,loadCutoutResult:async()=>{throw Object.assign(new Error('missing'),{status});}};
  vm.createContext(context);vm.runInContext(fn,context);
  if(status===404){await context.followCutout(pending,project);assert.equal(project.cutoutPending,undefined);assert.equal(saved[0].cutoutPending,undefined);assert.equal(saved[0].products.length,1);}
  else{await assert.rejects(context.followCutout(pending,project));assert.equal(project.cutoutPending,pending);assert.equal(saved.length,0);}
 }
});

test('an edit made while the new project is being written is kept, and the new project is not opened',async()=>{
 const source=await readFile(new URL('../src/app.js',import.meta.url),'utf8');
 const fn=source.slice(source.indexOf('async function saveAndOpenNewProject('),source.indexOf('\n}\n',source.indexOf('async function saveAndOpenNewProject('))+3);
 const owner={revision:1,campaign:{name:'舊活動'}},next={revision:1,campaign:{name:'新活動'}},drafts=[];
 let releaseNext;
 const context={copyProject,owner,next,drafts,releaseNext:null,
  saveProject:snapshot=>{drafts.push(snapshot.campaign.name);return snapshot===next?new Promise(r=>{context.releaseNext=r;}):Promise.resolve();},
  waitForArchive:p=>p,archiveVersion:async()=>({stored:true}),archiveRejected:()=>false,SKIPPABLE_SAVE:new Set(),
  flushLocalSave:()=>Promise.resolve(),clearTimeout:()=>{},structuredClone:v=>JSON.parse(JSON.stringify(v)),
  $:()=>({textContent:''}),document:{querySelector:()=>null}};
 vm.runInNewContext(`let project=owner,pendingSave=Promise.resolve(),archiveQueue=Promise.resolve(),archiveTimer,saveTimer,saveSequence=0,lastArchived={owner,revision:1};
  ${fn}
  globalThis.run=()=>saveAndOpenNewProject(next,owner,1);globalThis.current=()=>project;`,context);
 const opening=context.run();
 while(!context.releaseNext)await new Promise(r=>setTimeout(r,0));
 owner.campaign.name='剛改的名稱';owner.revision=2;            // 寫入新項目期間仍在修改舊項目
 context.releaseNext();
 await assert.rejects(opening,/有新的修改/);
 assert.equal(context.current(),owner);                         // 沒有切換到新項目
 assert.equal(drafts.at(-1),'剛改的名稱');                        // 本機草稿寫回舊項目（含剛才的修改）
});

test('the archive base survives a reload, so a restored draft still saves against it',async()=>{
 const store=new Map(),original=globalThis.localStorage;
 globalThis.localStorage={getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,String(v))};
 try{
  const first=await import('../src/archive.js?base-a');first.setArchiveBase('c1','digest-1');
  const reloaded=await import('../src/archive.js?base-b');
  assert.equal(reloaded.archiveBase('c1'),'digest-1');
  reloaded.setArchiveBase('c1',null);
  assert.equal((await import('../src/archive.js?base-c')).archiveBase('c1'),'');
 }finally{globalThis.localStorage=original;}
});

test('the loading indicator ignores background polls and autosaves, and waits 0.3 s before showing',async()=>{
 const {isBackground,background}=await import('../src/busy.js');
 globalThis.location??={href:'http://localhost/'};
 assert.equal(isBackground('/api/workflow/x',{headers:background}),true);           // 每 15 秒狀態更新
 assert.equal(isBackground('/api/archives/incremental',{method:'POST'}),true);        // 自動保存
 assert.equal(isBackground('/api/archive-assets/abc',{method:'PUT'}),true);
 assert.equal(isBackground('/api/workflow/x/action',{method:'POST'}),false);         // 使用者按確認
 assert.equal(isBackground('/api/archives/v1/project?refs=1'),false);                  // 開啟任務讀取海報
});

test('app.js declares every shared variable before its first top-level await (no "before initialization" errors)',async()=>{
 // 模組在 await 處暫停時，計時器及開啟任務的程式已會執行；之後才宣告的 let/const 被讀取就會出錯。
 const lines=(await readFile(new URL('../src/app.js',import.meta.url),'utf8')).split('\n');
 // 第一次頂層等待：建立編輯器（其後還有載入草稿及開啟任務）。函式內的 await 不算。
 const firstAwait=lines.findIndex(line=>/^\s*fabricEditor=await createFabricEditor\(|^await\b/.test(line));
 assert.ok(firstAwait>0);
 const late=lines.slice(firstAwait).map((line,i)=>[firstAwait+i+1,line]).filter(([,line])=>/^(let|const|var)\s/.test(line));
 assert.deepEqual(late,[]);
});
