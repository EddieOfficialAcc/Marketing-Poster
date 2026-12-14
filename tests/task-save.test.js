import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source=await readFile(new URL('../src/app.js',import.meta.url),'utf8');
function studio(name,overrides={}){
  const start=source.indexOf('async function '+name+'(');
  assert.ok(start>=0);
  const project={archiveCampaignId:'A',revision:1},events=[];
  const context={project,events,chooseNextMail:async()=>true,nextMailNotice:()=>'',workflowItem:{campaign_id:'A'},lastArchived:{owner:project,revision:1},
    workflowFetch:async()=>[{id:'v1'}],getArchive:async()=>({project:{nodes:[]},version:{digest:'d',contentDigest:'c'}}),
    restoreProject:p=>p,catchUpRevision(){},archiveTimer:1,saveTimer:2,clearTimeout(){},
    setArchiveBase(){events.push('base');},setArchiveContent(id,d){events.push(d);},archiveBase:()=>'old',archiveSaving:()=>false,taskMode:()=>true,
    selected:null,images:new Map(),invalidatePreview(){},renderRemoteChange(){},refresh(){},queueSave(){},
    loadWorkflowItem(){},toast(){},console:{error(){}},waitForArchive:p=>p,flushLocalSave(){},
    canEditPosters:()=>true,activeRemoteChange:()=>false,saveBeforeLeaving:async()=>{},releaseEditLock(){events.push('unlock');},
    workflowLoadSeq:{start:()=>()=>true,cancel(){},peek:()=>()=>true},sheetNeedsImport:()=>false,confirming:null,renderStudioWorkflowBar(){},archiveQueue:Promise.resolve(),
    generatedPoster:{revision:1,snapshot:{}},structuredClone,localUnsaved:()=>true,archiveRejected:()=>false,
    archiveContent:()=>'c',adoptWorkflowItem(){},renderProperties(){},draw(){},...overrides};
  const guard=source.indexOf('function mayLeaveAfterSaveError(');
  if(guard>=0)vm.runInNewContext(source.slice(guard,source.indexOf('\n}',guard)+2),context);
  vm.runInNewContext(source.slice(start,source.indexOf('\n}',start)+2),context);
  return context;
}

test('reload keeps edits made while images download and leaves the save base intact',async()=>{
  const ctx=studio('reloadLatest'),owner=ctx.project;
  ctx.getArchive=async()=>{owner.revision++;return {project:{nodes:[]},version:{digest:'d'}};};
  await ctx.reloadLatest();
  assert.equal(ctx.project,owner);
  assert.deepEqual(ctx.events,[]);
});

test('reload records the content fingerprint from the loaded snapshot',async()=>{
  const ctx=studio('reloadLatest');
  await ctx.reloadLatest();
  assert.deepEqual(ctx.events,['base','c']);
});

for(const failure of [true,false]){
  test('task switch keeps original task and lock on '+(failure?'failed download':'concurrent edit'),async()=>{
    const ctx=studio('switchToWorkflowCampaign'),owner=ctx.project;
    ctx.workflowFetch=async url=>url.includes('archives')?[{id:'v2'}]:{campaign_id:'B'};
    ctx.getArchive=async()=>{if(failure)throw Error('offline');owner.revision++;return {project:{},version:{digest:'d'}};};
    await ctx.switchToWorkflowCampaign('B');
    assert.equal(ctx.workflowItem.campaign_id,'A');
    assert.equal(ctx.project,owner);
    assert.deepEqual(ctx.events,[]);
  });
}

test('confirmation cannot mark edits made during upload as saved or submit the older preview',async()=>{
  const ctx=studio('confirmTask');
  ctx.lastArchived=null;
  ctx.archiveVersion=async()=>{ctx.project.revision++;return {stored:true};};
  ctx.workflowFetch=async()=>ctx.events.push('confirm');
  await ctx.confirmTask('confirm_round');
  assert.deepEqual(ctx.events,[]);
  assert.equal(ctx.lastArchived,null);
});

test('opening a new task saves the outgoing project once and preserves the free editor draft',async()=>{
  const ctx=studio('switchToWorkflowCampaign',{
    workflowFetch:async url=>url.includes('archives')?[]:{campaign_id:'B',name:'new',product_count:20},
    newProject:()=>({}),saveBeforeLeaving:async()=>ctx.events.push('save'),
    openNewProjectInEditor:next=>{ctx.project=next;},templateMaterial:async()=>null,
    posterAuto:{open:()=>ctx.events.push('import')},
  });
  await ctx.switchToWorkflowCampaign('B');
  assert.equal(ctx.project.archiveCampaignId,'B');
  assert.equal(ctx.project.campaign.name,'new');
  assert.deepEqual(ctx.events,['save','unlock','import']);
});

for(const edited of [false,true]){
  test('review submission '+(edited?'stops on an edit during upload':'sends the uploaded content fingerprint'),async()=>{
    const ctx=studio('submitForReview',{
      generatedPoster:{revision:1,snapshot:{},blob:{size:100}},submittingReview:false,
      $:()=>({}),renderSteps(){},renderWorkflowReview(){},window:{dispatchEvent(){}},Event,
      archiveVersion:async()=>{
        if(edited)ctx.project.revision++;
        return {stored:true,poster_hash:'poster',contentDigest:'uploaded'};
      },
      workflowFetch:async(url,options)=>ctx.events.push(JSON.parse(options.body).seen),
      adoptWorkflowItem:()=>true,
    });
    await ctx.submitForReview();
    assert.deepEqual(ctx.events,edited?[]:['uploaded']);
    if(edited)assert.match(ctx.submitReviewError,/海報已變更/);
  });
}

test('confirmation can proceed after saving the unchanged preview',async()=>{
  const ctx=studio('confirmTask',{
    archiveVersion:async()=>({stored:true}),adoptWorkflowItem:()=>true,
    workflowFetch:async(url,options)=>ctx.events.push(JSON.parse(options.body).seen),
    window:{dispatchEvent(){}},Event,
  });
  await ctx.confirmTask('confirm_round');
  assert.deepEqual(ctx.events,['c']);
  assert.equal(ctx.lastArchived.revision,1);
});

test('confirmation stops if the loaded version has no content fingerprint',async()=>{
  const ctx=studio('confirmTask',{
    workflowItem:{campaign_id:'A',version:{hasPoster:true,revision:1}},
    archiveContent:()=>'',localUnsaved:()=>false,
    workflowFetch:async()=>ctx.events.push('confirm'),toast:message=>ctx.events.push(message),
  });
  await ctx.confirmTask('confirm_round');
  assert.equal(ctx.events.length,1);
  assert.match(ctx.events[0],/未能核對海報版本/);
});

for(const change of ['selection','project','revision','none']){
 test('product signoff stays with the reviewed task and product during save: '+change,async()=>{
  const start=source.indexOf("$('#properties').addEventListener('click',async e=>{\n  const target=e.target.closest('[data-sign]");
  assert.ok(start>=0);
  const posts=[],ctx={workflowItem:{campaign_id:'A',review:{round:1}},project:{archiveCampaignId:'A',revision:1},
   selected:'rice',archiveTimer:1,clearTimeout(){},taskMode:()=>true,activeRemoteChange:()=>false,localUnsaved:()=>true,
   archiveContent:()=>'old',reviewPost:async(path,body)=>posts.push(body),refreshReview(){},toast(){},
   $:()=>({addEventListener(type,fn){ctx.click=fn;}}),
   async saveBeforeLeaving(){
    if(change==='selection')ctx.selected='coffee';
    if(change==='project')ctx.project={archiveCampaignId:'B',revision:1};
    if(change==='revision')ctx.project.revision++;
    return {contentDigest:'saved'};
   }};
  vm.runInNewContext(source.slice(start,source.indexOf('\n});',start)+4),ctx);
  await ctx.click({target:{closest:()=>({matches:s=>s==='[data-sign]',dataset:{sign:'1'}})}});
  assert.equal(posts.length,change==='project'||change==='revision'?0:1);
  if(posts.length)assert.deepEqual({...posts[0]},{nodeId:'rice',signed:true,seen:'saved',round:1});
 });
}

test('a rejected save after another editor takes the lock cannot silently discard changes',async()=>{
 const ctx=studio('switchToWorkflowCampaign',{
  SKIPPABLE_SAVE:new Set([410,423]),STALE_MESSAGE:'stale',
  workflowFetch:async url=>url.includes('archives')?[{id:'v2'}]:{campaign_id:'B'},
  saveBeforeLeaving:async()=>{throw Object.assign(Error('locked'),{status:423,detail:{code:'edit_locked'}});},
  window:{confirm:()=>{ctx.events.push('ask');return false;}},
 });
 await ctx.switchToWorkflowCampaign('B');
 assert.deepEqual(ctx.events,['ask']);
 assert.equal(ctx.project.archiveCampaignId,'A');
});

test('a late lock grant after going back to the list is released',async t=>{
 // 編輯鎖已拆到 src/edit-lock.js：直接測試該模組（取得鎖的回應遲到、期間已返回列表 → 交還，不保留）。
 const {createEditLock}=await import('../src/edit-lock.js');
 let grant,shown=true;const calls=[];
 const originals={fetch:globalThis.fetch,document:globalThis.document};
 globalThis.fetch=async url=>{calls.push(url);return {};};
 globalThis.document={body:{classList:{toggle(){}}}};
 t.after(()=>{globalThis.fetch=originals.fetch;if(originals.document===undefined)delete globalThis.document;else globalThis.document=originals.document;});
 const lock=createEditLock({campaign:()=>'A',canEditNow:()=>shown,taskMode:()=>true,request:()=>new Promise(resolve=>{grant=resolve;}),
  background:{},onAcquired(){},onLockedByOther(){},toast(){},$:()=>null});
 const pending=lock.acquire();
 shown=false;lock.release();grant({});
 assert.equal(await pending,false);
 assert.equal(lock.current(),null);
 assert.deepEqual(calls,['/api/workflow/A/unlock']);
});

for(const replaced of [true,false]){
 test('same task auto replacement '+(replaced?'rejects an updated sheet with the same filename':'never writes the free editor draft'),async()=>{
  const ctx=studio('saveAndOpenNewProject',{
   pendingSave:Promise.resolve(),taskLocked:()=>false,lockedByOther:()=>false,
   workflowItem:{campaign_id:'A',sheet:{filename:'file.csv',uploaded_at:replaced?'second':'first'}},
   saveProject:async()=>ctx.events.push('local write'),
   openNewProjectInEditor:()=>ctx.events.push('open')
  });
  const start=source.indexOf('function verifySheetStamp(');
  vm.runInNewContext(source.slice(start,source.indexOf('\n}',start)+2),ctx);
  const pending=ctx.saveAndOpenNewProject({archiveCampaignId:'A'},ctx.project,1,()=>{},{campaign:'A',stamp:'first'});
  if(replaced)await assert.rejects(pending,/活動表已更新/);
  else await pending;
  assert.deepEqual(ctx.events,replaced?[]:['open']);
 });
}

test('review rendering waits for icons, flags and the retail header as well as product images',async()=>{
 const decoded=[];
 const ctx=studio('renderPosterBlob',{
  document:{fonts:{ready:Promise.resolve()}},loadPosterFonts:async()=>{},templatePaths:{},
  getImage:src=>({decode:async()=>decoded.push(src)}),flagSrc:code=>code+'.png',
  pictures:node=>node.pictures,cleanTemplateElements:()=>[{type:'image',src:'header.png'}],
  fabricEditor:{renderBlob:async(scene,factor)=>factor},
 });
 const scene={template:'retail',products:[{id:'p',imageUrl:'p.png'}],icons:[{id:'i',imageUrl:'i.png'}],
  nodes:[{type:'product',origin:'jp',pictures:[{productId:'p'}]},{type:'imageIcon',iconId:'i'}]};
 const result=await ctx.renderPosterBlob(scene,2);
 assert.deepEqual(decoded.sort(),['header.png','i.png','jp.png','p.png']);
 assert.equal(result,2);
});

test('failed image decoding stops review instead of sending an incomplete render',async()=>{
 const ctx=studio('renderPosterBlob',{document:{fonts:{ready:Promise.resolve()}},loadPosterFonts:async()=>{},
  getImage:()=>({decode:async()=>{throw Error('offline');}}),fabricEditor:{renderBlob:async()=>true}});
 await assert.rejects(ctx.renderPosterBlob({template:'custom',background:'missing.png',nodes:[]}),/offline/);
});

for(const mode of ['free','task','offline','edited']){
 test('startup waits for workflow status before syncing the browser draft: '+mode,async()=>{
  const ctx=studio('openFromWorkflow',{
   URLSearchParams,taskMode:()=>mode!=='free',
   loadWorkflowItem:async()=>{if(mode==='edited')ctx.project.revision++;return mode!=='offline';},
   reloadLatest:async()=>ctx.events.push('reload'),scheduleArchive:()=>ctx.events.push('save')
  });
  await ctx.openFromWorkflow();
  assert.deepEqual(ctx.events,mode==='free'?['save']:mode==='task'?['reload']:[]);
 });
}

test('review decodes a large worksheet in bounded batches before exporting',async()=>{
 let active=0,peak=0,decoded=0;
 const ctx=studio('renderPosterBlob',{
  document:{fonts:{ready:Promise.resolve()}},loadPosterFonts:async()=>{},templatePaths:{},
  getImage:()=>({async decode(){peak=Math.max(peak,++active);await Promise.resolve();active--;decoded++;}}),
  cleanTemplateElements:()=>Array.from({length:40},(_,i)=>({type:'image',src:'image'+i})),
  fabricEditor:{renderBlob:async()=>decoded},
 });
 assert.equal(await ctx.renderPosterBlob({template:'retail',nodes:[]}),40);
 assert.ok(peak>0&&peak<=3);
});

test('cancelling the mail choice leaves the confirmation and archive untouched',async()=>{
 const ctx=studio('confirmTask',{chooseNextMail:async()=>null,workflowFetch:async()=>ctx.events.push('sent'),archiveVersion:async()=>ctx.events.push('saved')});
 await ctx.confirmTask('confirm_round');
 assert.deepEqual(ctx.events,[]);
 assert.equal(ctx.confirming,null);
});
