import test from 'node:test';
import assert from 'node:assert/strict';
import {installPosterAuto} from '../src/poster-auto-ui.js';

test('generation does not rebuild selected rows; errors stay beside retry and successful retry closes the dialog',async()=>{
 const original={document:globalThis.document,fetch:globalThis.fetch,requestAnimationFrame:globalThis.requestAnimationFrame};
 const elements=new Map();let tableWrites=0,closed=false,calls=0,rejectGeneration;
 class Element{
  constructor(){this.hidden=false;this.files=[];this.value='';this.dataset={};this.listeners={};}
  set innerHTML(value){this.html=value;if(this===elements.get('[data-auto-rows]'))tableWrites++;}
  get innerHTML(){return this.html||'';}
  querySelector(key){if(!elements.has(key))elements.set(key,new Element());return elements.get(key);}
  querySelectorAll(){return [...elements.values()].filter(el=>el!==elements.get('[data-auto-apply]'));}
  addEventListener(key,fn){this.listeners[key]=fn;}replaceChildren(){}setAttribute(){}scrollIntoView(){}close(){closed=true;}
 }
 const dialog=new Element();const $=key=>dialog.querySelector(key);
 let project={products:[]};
 const row={name:'A / B',code:'A',sku:'A',price:'56',price2:'73',quantity:1,code2:'B',libraryProducts:[{id:'a',name:'A'}],companion:{code:'B',name:'B',libraryProducts:[{id:'b',name:'B'}]}};
 const analysis={version:1,pageWidth:1000,pageHeight:1400,slots:[{id:1,box:[30,300,300,400],imageBox:[30,300,300,280],textBox:[30,590,300,100],priceBox:[195,588,120,100],region:{box:[.03,.2,.3,.3],color:'#fff7e4'}}],warnings:[]};
 try{
  globalThis.document={createElement:()=>dialog,body:{append(){}},querySelector:()=>new Element()};
  globalThis.requestAnimationFrame=fn=>fn();
  globalThis.fetch=async url=>({ok:true,json:async()=>url.includes('import-campaign')?{rows:[row]}:analysis});
  installPosterAuto({getProject:()=>project,savedPosters:{},provider:{},productOptions:()=>'',toast:()=>{},renderPoster:()=>{},createProject:async(a,plan,{onProgress})=>{
   calls++;assert.equal(plan.pairs[0].row.assetId,'a');assert.equal(plan.pairs[0].row.companion.assetId,'b');
   if(calls===1){onProgress('正在保存目前項目…');return new Promise((resolve,reject)=>{rejectGeneration=reject;});}
   project={products:[]};return [{productId:'a'}];
  }});
  $('[data-auto-source]').hidden=true;$('[data-auto-sheet]').files=[{name:'real.xlsx'}];$('[data-auto-pdf]').files=[{name:'poster.jpg',type:'image/jpeg'}];
  await $('[data-auto-run]').onclick();const writes=tableWrites;
  const pending=$('[data-auto-apply]').onclick();await $('[data-auto-apply]').onclick();
  assert.equal(calls,1);assert.equal(tableWrites,writes);assert.equal($('[data-auto-apply]').disabled,true);
  rejectGeneration(new Error('第二件獨立售價或對應商品無效'));await pending;
  assert.equal(tableWrites,writes);assert.match($('[data-auto-apply-status]').textContent,/第二件獨立售價/);assert.equal($('[data-auto-apply]').disabled,false);assert.equal(closed,false);
  await $('[data-auto-apply]').onclick();assert.equal(calls,2);assert.equal(closed,true);assert.equal($('[data-auto-preview]').hidden,true);
 }finally{for(const [key,value] of Object.entries(original)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}}
});

function autoDialog(t,options={}){
 const original={document:globalThis.document,fetch:globalThis.fetch,Option:globalThis.Option};
 t.after(()=>Object.assign(globalThis,original));
 const elements=new Map();
 const get=key=>{
  if(!elements.has(key))elements.set(key,{files:[],options:[],selectedOptions:[],value:'',dataset:{},hidden:true,
   addEventListener(){},replaceChildren(...values){this.options=values;},scrollIntoView(){}});
  return elements.get(key);
 };
 const dialog={querySelector:get,addEventListener(){},showModal(){this.shown=true;}};
 globalThis.document={createElement:()=>dialog,body:{append(){}}};
 globalThis.Option=class{constructor(text,value){this.text=text;this.value=value;this.dataset={};}};
 globalThis.fetch=async()=>Response.json({});
 const project={products:[]};
 const ui=installPosterAuto({getProject:()=>project,savedPosters:{list:async()=>[]},productOptions:()=>'',toast(){},...options});
 return {ui,get,dialog};
}

test('an earlier task sheet response cannot overwrite the later dialog',async t=>{
 let resolve,owner={};
 const {ui,get}=autoDialog(t,{getProject:()=>owner,taskSheet:()=>new Promise(done=>{resolve=done;})});
 const first=ui.open(),finishFirst=resolve;
 owner={};const second=ui.open();
 resolve({name:'new.csv'});await second;
 finishFirst({name:'old.csv'});await first;
 assert.equal(get('[data-auto-task-name]').textContent,'new.csv');
});

test('a slower PDF page count is ignored after the user picks another file',async t=>{
 const {get}=autoDialog(t);
 let resolve;
 globalThis.fetch=()=>new Promise(done=>{resolve=done;});
 const input=get('[data-auto-pdf]');
 input.files=[{name:'old.pdf'}];const pending=input.onchange({target:input});
 input.files=[{name:'new.png'}];await input.onchange({target:input});
 resolve(Response.json({pages:5}));await pending;
 assert.equal(get('[data-auto-page]').disabled,true);
 assert.equal(get('[data-auto-page]').options.length,1);
});

test('changing the source while analysis runs invalidates its preview',async t=>{
 const {get}=autoDialog(t);
 const sheet=get('[data-auto-sheet]');
 sheet.files=[{name:'old.csv'}];get('[data-auto-pdf]').files=[{name:'a.jpg'}];
 let finish;
 globalThis.fetch=async url=>url.includes('import-campaign')?new Promise(done=>{finish=done;}):Response.json({version:1,slots:[]});
 const pending=get('[data-auto-run]').onclick();
 sheet.files=[{name:'other.csv'}];sheet.onchange?.();
 finish(Response.json({rows:[{name:'sample',libraryProducts:[{id:'a'}]}]}));
 await pending;
 assert.equal(get('[data-auto-preview]').hidden,true);
 assert.match(get('[data-auto-status]').textContent,/重新分析/);
});
