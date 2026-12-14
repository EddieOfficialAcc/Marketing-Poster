import vm from 'node:vm';
import fs from 'node:fs/promises';
import path from 'node:path';
import {webcrypto} from 'node:crypto';
const root=path.resolve('src'),listeners=new Map(),elements=new Map();
class Element {
 constructor(key=''){this.key=key;this.style={setProperty(name,value){this[name]=value;}};this.dataset={};this.value='';this.hidden=false;this.checked=false;this.disabled=false;this.width=900;this.height=1280;this.clientWidth=900;this.options=[];this.classList={add(){},remove(){},toggle(){},contains(){return false;}};}
 addEventListener(event,handler){listeners.set(`${this.key}:${event}`,handler);}
 insertAdjacentHTML(position,html){this.innerHTML=(this.innerHTML||'')+html;}
 setAttribute(){} removeAttribute(){} append(){} prepend(){} replaceChildren(){} scrollIntoView(){} focus(){}
 querySelector(s){return element(`${this.key} ${s}`);}querySelectorAll(){return [];}
 getContext(){return {measureText:t=>({width:String(t).length*10}),save(){},restore(){}};}
 closest(){return this;}
}
function element(key){if(['#export-mode','#pdf-bleed'].includes(key))throw new Error(`Removed control referenced: ${key}`);if(!elements.has(key))elements.set(key,new Element(key));return elements.get(key);}
// SMOKE_SEARCH simulates opening the editor from a link such as ?campaign=… (handled during module evaluation).
const context=vm.createContext({console,crypto:webcrypto,structuredClone,URL,URLSearchParams,AbortSignal,TextEncoder,TextDecoder,confirm:()=>true,
 location:{search:process.env.SMOKE_SEARCH||'',pathname:'/',hash:''},history:{replaceState(){}},
 document:{querySelector:element,querySelectorAll:()=>[],createElement:tag=>new Element(tag),body:new Element('body'),addEventListener(){}},
 window:{addEventListener(){},posterUser:{username:'test'}},Option:class extends Element{},
 setTimeout:()=>1,clearTimeout(){},setInterval:()=>1,clearInterval(){},requestAnimationFrame:()=>1,fetch:async()=>{throw new Error('Unexpected network during startup');},
});
const campaign=new URLSearchParams(context.location.search).get('campaign');
if(campaign){
 const version={id:'v1',versionId:'v1',hasPoster:true,revision:7,digest:'d',contentDigest:'reviewed'};
 context.fetch=async url=>{
  if(url==='/api/workflow/'+campaign)return Response.json({campaign_id:campaign,code:'QA-1',name:'測試任務',locked:true,status:'final_review',actions:[],version});
  if(url==='/api/archives?campaign_id='+campaign+'&latest_only=true')return Response.json([version]);
  if(url==='/api/archives/v1/poster')return new Response('preview',{headers:{'Content-Type':'image/png'}});
  if(url==='/api/archives/v1/project?refs=1')return Response.json({version,project:{
   schema:1,canvasSpace:2,campaign:{name:'測試任務',start:'',end:'',stores:''},template:'clean',background:null,
   products:[],icons:[],nodes:[],revision:7,status:'draft',history:[],
  }});
  return Response.json({detail:'not found'},{status:404});
 };
}
const modules=new Map();
async function moduleAt(filename){
 if(modules.has(filename))return modules.get(filename);
 let source=await fs.readFile(filename,'utf8');
 // Module identifiers use the platform separator on Windows; match on a POSIX-style key.
 const key=filename.replace(/\\/g,'/');
 if(key.endsWith('/app.js')&&process.env.STARTUP_SOURCE)source=await fs.readFile(process.env.STARTUP_SOURCE,'utf8');
 // Replace browser/network boundaries, retaining actual app, UI and rendering logic.
 if(key.endsWith('/fabric-editor.js'))source='export async function createFabricEditor(){return {update(){},stopDragging(){},setDisplayScale(){},selectedIds(){return [];}};}';
 if(key.endsWith('/products.js'))source=source.replace('export async function loadProject() {','export async function loadProject() { return null;');
 if(key.endsWith('/archive.js'))source=source.replace(' repairPairedPriceBindings(snapshot);',' if(globalThis.smokeArchive)return globalThis.smokeArchive(snapshot);\n repairPairedPriceBindings(snapshot);');
 if(key.endsWith('/catalog.js'))source=source.replace('export async function seedCatalog(project) {','export async function seedCatalog(project) { return 0;');
 if(key.endsWith('/app.js'))source+='\nexport {project as smokeProject, selected as smokeSelected, renderSteps as smokeRenderSteps,renderArchiveList as smokeArchiveList}; export function smokePreview(){generatedPoster={snapshot:structuredClone(project),revision:project.revision,blob:null};renderSteps();}';
 const module=new vm.SourceTextModule(source,{context,identifier:filename});modules.set(filename,module);return module;
}
const entry=await moduleAt(path.join(root,'app.js'));
await entry.link((specifier,parent)=>moduleAt(path.resolve(path.dirname(parent.identifier),specifier)));
await entry.evaluate();
for(const name of ['#batch-cutout:click','#open-poster-auto:click','#pdf-original:click']){
 if(!listeners.has(name))throw new Error(`Startup did not register ${name}`);
}
if(!elements.get('#engine-status')?.textContent?.includes('Fabric'))throw new Error('Editor did not finish initialization');
console.log('App startup completed; editor and late action handlers are ready.');

if(campaign){
 const opened=entry.namespace.smokeProject;
 if(opened.archiveCampaignId!==campaign||opened.revision!==7||!element('#studio-workflow-status').textContent.includes('待最終審批'))
  throw new Error('Deep link did not load the requested locked poster: '+opened.revision+' '+element('#studio-workflow-status').textContent);
 await new Promise(resolve=>setImmediate(resolve));
 if(element('#final-image').hidden||!element('#final-image').src?.startsWith('blob:'))
  throw new Error('Stored preview did not load');
 URL.revokeObjectURL(element('#final-image').src);
 console.log('Loaded requested task version and approval status, including its existing preview');
 process.exit(0);
}

// A product chosen on the output screen must open its editable properties.
const project=entry.namespace.smokeProject;
project.campaign={name:'核對活動',start:'2026-11-01',end:'2026-11-30',stores:'全線'};
project.products=[{id:'asset',name:'商品',sku:'A1',spec:'1kg'}];
const model=modules.get(path.join(root,'model.js'));
const node=model.namespace.productNode(project.products[0]);node.price='20';
project.nodes=[node];project.flowVersion=2;project.step=3;
entry.namespace.smokeRenderSteps();
listeners.get('#step-products:click')({target:{closest(selector){return selector==='[data-review-node]'?{dataset:{reviewNode:node.id}}:null;}}});
if(project.step!==2||entry.namespace.smokeSelected!==node.id)throw new Error('Product review did not navigate to selected product');
if(elements.get('.studio').hidden)throw new Error('Product editor is still hidden');
console.log('Product review opens the selected product from the output screen.');

// Outside a 採購 task there is no confirmation step: a current preview can be downloaded, a stale one cannot.
project.step=3;entry.namespace.smokePreview();
if(element('#download-poster').disabled||element('#download-pdf').disabled)throw new Error('A current preview should be downloadable without a confirmation step');
project.revision++;entry.namespace.smokeRenderSteps();
if(!element('#download-poster').disabled)throw new Error('A stale preview must not be downloadable');
console.log('Free editing downloads the current preview directly; stale previews are blocked.');

// A failed archive must leave the original project available and release the dialog.
element('#new-project-template').value='clean';
element('#new-project-name').value='New campaign';
element('#new-project-keep-assets').checked=true;
context.smokeArchive=async()=>{throw new Error('Archive unavailable');};
await listeners.get('#new-project-form:submit')({preventDefault(){}});
if(entry.namespace.smokeProject!==project)throw new Error('Failed save replaced the original project');
if(element('#create-new-project').disabled||element('#close-new-project').disabled)throw new Error('Failed new project save leaves dialog stuck');
if(!element('#new-project-status').textContent.includes('Archive unavailable'))throw new Error('New project failure is not visible');
console.log('New project failure preserves the original and releases retry/close controls.');

// Older list responses must never replace a newer refresh.
const pendingLists=[];
context.fetch=()=>new Promise(resolve=>pendingLists.push(resolve));
const oldList=entry.namespace.smokeArchiveList(true);
const newList=entry.namespace.smokeArchiveList(true);
const version={id:'test-version',name:'New list',sequence:1,revision:1,created_at:new Date().toISOString()};
pendingLists[1]({ok:true,json:async()=>[version]});await newList;
pendingLists[0]({ok:true,json:async()=>[{...version,name:'Stale list'}]});await oldList;
if(!element('#archive-list').innerHTML.includes('New list')||element('#archive-list').innerHTML.includes('Stale list'))throw new Error('Old archive request overwrote the current list');

// Repeated restore clicks must share no extra writes; failures release the button.
context.fetch=async()=>({ok:true,json:async()=>({version,project:{campaign:project.campaign}})});
await listeners.get('#archive-list:click')({target:{closest:()=>({dataset:{archive:version.id}})}});
let archiveCalls=0,rejectRestore;
context.smokeArchive=()=>{archiveCalls++;return new Promise((resolve,reject)=>{rejectRestore=reject;});};
const restoring=listeners.get('#archive-restore:click')();
await listeners.get('#archive-restore:click')();
await listeners.get('#archive-delete-version:click')();
if(archiveCalls!==1||!element('#archive-restore').disabled)throw new Error('Restore permits duplicate or conflicting actions');
rejectRestore(new Error('Archive offline'));await restoring;
if(element('#archive-restore').disabled||entry.namespace.smokeProject!==project)throw new Error('Failed restore did not retain the project and unlock the button');
console.log('Archive list ignores stale responses; restore prevents repeat clicks and allows retry after failure.');

listeners.get('#show-grid:change')({target:{checked:false}});
if(!element('#poster-grid').hidden)throw new Error('Grid cannot be hidden');
listeners.get('#show-grid:change')({target:{checked:true}});
listeners.get('#grid-density:change')({target:{value:'40'}});
if(element('#poster-grid').hidden||element('#poster-grid').style['--grid-count']!=='40')throw new Error('Grid settings do not update');
console.log('Editor grid can be toggled and density changed without touching project data.');
