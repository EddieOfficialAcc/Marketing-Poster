import test from 'node:test';
import assert from 'node:assert/strict';
import {attachFabricCanvas} from '../src/fabric-editor.js';
import {defaultProject,restoreProject,parseBackup} from '../src/model.js';
import {copyProject} from '../src/editor-history.js';

test('decoded archives keep backup validation and isolate mutable snapshot data',()=>{
 const p=defaultProject();
 p.products=[{id:'a',sku:'001',name:'a',aliases:['rice'],spec:'',imageUrl:'data:image/png;base64,YQ=='}];
 assert.deepEqual(restoreProject(copyProject(p),{fromServer:true}),parseBackup(JSON.stringify(p),{fromServer:true}));
 const copy=copyProject(p);
 copy.products[0].aliases.push('new');copy.campaign.name='edited';
 assert.deepEqual(p.products[0].aliases,['rice']);
 assert.notEqual(p.campaign.name,'edited');
 p.products[0].imageUrl='invalid';
 assert.throws(()=>restoreProject(p,{fromServer:true}),/素材格式/);
});

test('slow image decode coalesces redraws, skips stale work and releases old task images',async t=>{
 const pending=[],errors=[],frames=[],retina=[];
 const surface={addEventListener(){},closest:()=>null};
 const mocks={
  document:{...surface,createElement:()=>({getContext:()=>({})})},window:{...surface,devicePixelRatio:2},ResizeObserver:class{observe(){}},
  Image:class {width=100;height=100;set src(value){this.source=value;pending.push(this);}}
 };
 for(const [key,value] of Object.entries(mocks)){
  const original=globalThis[key];globalThis[key]=value;
  t.after(()=>{if(original===undefined)delete globalThis[key];else globalThis[key]=original;});
 }
 class Canvas {
  upperCanvasEl=surface;
  on(){} setDimensions(size){Object.assign(this,size);retina.push(this.enableRetinaScaling);} discardActiveObject(){} getObjects(){return [];} remove(){} requestRenderAll(){}
  add(...objects){frames.push(objects.find(o=>o.backgroundNode).source);}
 }
 class FabricImage {constructor(img){this.source=img.source;}set(){}setControlsVisibility(){}}
 const editor=attachFabricCanvas(surface,{error:e=>errors.push(e.message)},{Canvas,FabricImage,Rect:class{}});
 const p={...defaultProject(),template:'custom',background:'initial'};
 // Optional large-project stress run with node --max-old-space-size=128 --expose-gc.
 if(process.env.POSTER_STRESS){
  p.products=Array.from({length:40},(_,id)=>({id:String(id),name:'sample',sku:'',spec:'',
   imageUrl:'data:image/png;base64,'+Buffer.alloc(1536*1024,id).toString('base64')}));
  restoreProject({...p,background:p.products[0].imageUrl},{fromServer:true});
  global.gc?.();
  console.log('Before redraws',process.memoryUsage());
 }
 const first=editor.update(p,null);
 for(let i=1;i<=500;i++){p.background='image'+i;editor.update(p,null);}
 assert.equal(pending.length,1);
 pending.shift().onload();
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(pending.map(img=>img.source),['image500']);
 pending.shift().onload();await first;assert.deepEqual(errors,[]);
 assert.deepEqual(frames,['image500']);
 assert.equal(editor.loadedImage('initial'),undefined);
 await editor.update(p,null);assert.equal(pending.length,0);
 const failure=editor.update({...p,background:'broken'});
 pending.shift().onerror();await failure;
 assert.equal(errors.length,1);
 assert.equal(editor.loadedImage('image500'),undefined);
 const recovery=editor.update({...p,background:'new'},null);
 pending.shift().onload();await recovery;
 assert.deepEqual(frames,['image500','image500','new']);
 assert.deepEqual(retina,[true]);
 const large={...p,background:'new',page:{width:8000,height:10000,dpi:300,unit:'px'}};
 await editor.update(large,null);
 await editor.update(large,null);
 await editor.update({...p,background:'new'},null);
 assert.deepEqual(retina,[true,false,true]);
 assert.equal(large.page.width,8000);
 assert.equal(editor.build,'20261213.2');
 if(process.env.POSTER_STRESS){
  for(let i=0;i<500;i++)await editor.update({...p,background:'new'},null);
  global.gc?.();
  console.log('After redraws',process.memoryUsage());
  assert.equal(frames.length,506);
 }
});
