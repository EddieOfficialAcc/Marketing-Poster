import test from 'node:test';
import assert from 'node:assert/strict';

test('page errors are reported once each, and an unclean previous exit is reported as a crash',async t=>{
 const posted=[],listeners={},store=new Map([['poster-page-alive',JSON.stringify({page:'/#edit=x',heapMB:3900})]]);
 const mocks={location:{pathname:'/',hash:'#tasks'},performance:{},
  sessionStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},
  fetch:async(url,options)=>{posted.push([url,JSON.parse(options.body)]);return {};},
  addEventListener:(type,fn)=>{(listeners[type]||=[]).push(fn);},setInterval:()=>0};
 for(const [key,value] of Object.entries(mocks)){const original=globalThis[key];globalThis[key]=value;t.after(()=>{if(original===undefined)delete globalThis[key];else globalThis[key]=original;});}
 const {installErrorReporting,reportError,setReportVersion}=await import('../src/error-report.js');
 installErrorReporting();setReportVersion('abc123');
 assert.equal(posted[0][1].kind,'crash');assert.match(posted[0][1].detail,/3900/);
 listeners.error[0]({message:'boom',error:{stack:'at x'}});
 listeners.error[0]({message:'boom',error:{stack:'at x'}});                         // 同一錯誤只報一次
 listeners.error[0]({message:'Script error.'});                                       // 其他來源的空錯誤不報
 assert.deepEqual(posted.slice(1).map(([u,b])=>[u,b.kind,b.message,b.version]),[['/api/client-errors','error','boom','abc123']]);
 listeners.pagehide[0]();assert.equal(store.has('poster-page-alive'),false);         // 正常離開不算崩潰
});
