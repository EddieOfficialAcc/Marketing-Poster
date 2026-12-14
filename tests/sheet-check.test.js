import test from 'node:test';
import assert from 'node:assert/strict';
import {renderCheck,installSheetCheck} from '../src/sheet-check.js';
const cells=[{row:2,values:{price:'abc',spec:''}}];
test('errors are listed with an input holding the current cell value',()=>{
 const html=renderCheck({ok:false,cells,summary:null,issues:[{row:2,field:'price',level:'error',message:'優惠總價需大於零'},{row:null,field:null,level:'error',message:'缺少欄位：適用門店'}]});
 assert.match(html,/有 2 個錯誤必須修正/);
 assert.match(html,/data-edit-row="2" data-edit-field="price" data-original="abc" value="abc"/);
 assert.match(html,/請在 Excel 修正後重新選擇檔案/);
 assert.match(html,/data-apply-edits/);assert.doesNotMatch(html,/data-confirm-warnings/);
});
test('reminders only ask for confirmation; a clean sheet passes; values are escaped',()=>{
 const warn=renderCheck({ok:true,cells,summary:{name:'<b>活動</b>',start:'2026-12-01',end:'2026-12-07',stores:'全線',count:1},issues:[{row:2,field:'spec',level:'warning',message:'未填規格'}]},{edited:true});
 assert.match(warn,/沒有錯誤；有 1 個提醒/);assert.match(warn,/data-confirm-warnings/);assert.match(warn,/data-download-fixed/);
 assert.match(warn,/&lt;b&gt;活動/);
 assert.match(renderCheck({ok:true,cells:[],summary:null,issues:[]}),/檢查通過/);
});
test('location shows the product from the sheet instead of the row number',()=>{
 const html=renderCheck({ok:true,summary:null,cells:[{row:6,values:{name:'Buheisaku 瀨戶蝦餅',sku:'CS-206892',spec:''}},{row:7,values:{sku:'CS-1'}}],
  issues:[{row:6,field:'spec',level:'warning',message:'未填規格'},{row:7,field:'spec',level:'warning',message:'未填規格'}]});
 assert.match(html,/title="Excel 第 6 行"><strong>Buheisaku 瀨戶蝦餅<\/strong><small>CS-206892<\/small>/);
 assert.match(html,/<small>CS-1<\/small>/);assert.doesNotMatch(html,/>第 6 行</);
});
test('a purchasing price sheet lists the posters to create and cannot be edited here',()=>{
 const html=renderCheck({ok:true,readonly:true,cells:[],summary:{name:'改價表 Cycle 21',start:'2026-11-20',end:'2026-12-03',stores:'全港分店',count:12},
  issues:[{row:9,field:'spec',level:'warning',message:'酒：未填規格'}],
  priceSheet:{posters:[{name:'Cycle 21 酒',count:10,start:'2026-11-20',end:'2026-12-03'}],skipped:[{row:40,code:'WI-3',name:'威士忌',category:'酒',reason:'改價表註明不出海報'}]}});
 assert.match(html,/將建立 1 張海報任務/);assert.match(html,/Cycle 21 酒 · 10 格/);assert.match(html,/不上海報的商品（1）/);
 assert.doesNotMatch(html,/data-edit-row/);assert.match(html,/請在改價表修正後重新選擇檔案/);
});
// 最小的假表單：只實作 installSheetCheck 用到的部分。
function fakeForm(){
 const listeners=(o)=>{o.handlers={};o.addEventListener=(t,f)=>{(o.handlers[t]||=[]).push(f);};o.fire=(t,e={})=>Promise.all((o.handlers[t]||[]).map(f=>f({target:o,...e})));return o;};
 const input=listeners({files:[]}),box=listeners({innerHTML:'',querySelector:()=>null}),button=listeners({disabled:false}),submit={disabled:false,title:''};
 const form={sheet:input,querySelector:s=>({'[data-check-result]':box,'[type=submit]':submit,'[data-check]':button})[s]};
 return {form,input,box,button,submit};
}
test('a check result for a file that was replaced meanwhile is ignored and cannot enable submit',async()=>{
 const {form,input,button,submit}=fakeForm(),pending=[];
 const api=()=>new Promise(resolve=>pending.push(resolve));
 const check=installSheetCheck(form,api);
 const first={name:'old.xlsb'},second={name:'new.xlsb'};
 input.files=[first];await input.fire('change');
 const running=button.fire('click');                       // 開始檢查舊檔
 input.files=[second];await input.fire('change');          // 檢查期間換檔
 pending[0]({ok:true,issues:[],cells:[],summary:null});await running;
 assert.equal(check.file(),null);assert.equal(submit.disabled,true);
 assert.equal(button.disabled,false,'換檔後「檢查 Excel」可再按');
 const again=button.fire('click');pending[1]({ok:true,issues:[],cells:[],summary:null});await again;
 assert.equal(check.file(),second);assert.equal(submit.disabled,false);
});
test('checking again after applying fixes re-checks the fixed file, not the original',async()=>{
 const {form,input,box,button}=fakeForm(),bodies=[];
 const field={value:'250克',dataset:{original:'',editRow:'2',editField:'spec'}};
 box.querySelectorAll=()=>[field];
 const fixedSheet=Buffer.from('fixed').toString('base64');
 const api=async(url,init)=>{bodies.push(init.body);return url.includes('/fix')?{sheet:fixedSheet,check:{ok:true,issues:[],cells:[],summary:null}}:{ok:true,issues:[],cells:[],summary:null};};
 const check=installSheetCheck(form,api);
 input.files=[new File(['original'],'sale.xlsx')];await input.fire('change');
 await button.fire('click');
 await box.fire('click',{target:{closest:s=>s==='[data-apply-edits]'?{disabled:false,insertAdjacentHTML(){}}:null}});
 await button.fire('click');
 assert.equal(await bodies.at(-1).text(),'fixed');assert.equal(check.edited(),true);
 assert.equal(await check.file().text(),'fixed');
});
test('refresh after a submit keeps submit disabled when the current check has errors',async()=>{
 const {form,input,button,submit}=fakeForm();
 const check=installSheetCheck(form,async()=>({ok:false,issues:[{row:2,field:'price',level:'error',message:'價錢無效'}],cells:[],summary:null}));
 input.files=[{name:'bad.xlsx'}];await input.fire('change');await button.fire('click');
 submit.disabled=false;   // 例如上一份提交完成時的處理
 check.refresh();
 assert.equal(submit.disabled,true);
});
test('toggling the warning confirmation while submitting cannot re-enable submit',async()=>{
 const {form,input,box,button,submit}=fakeForm(),confirmBox={checked:true};
 box.querySelector=s=>s==='[data-confirm-warnings]'?confirmBox:null;
 const check=installSheetCheck(form,async()=>({ok:true,issues:[{row:2,field:'spec',level:'warning',message:'未填規格'}],cells:[],summary:null}));
 const file={name:'a.csv'};input.files=[file];await input.fire('change');await button.fire('click');
 assert.equal(check.file(),file);
 const sent=check.submitting(true);
 confirmBox.checked=false;await box.fire('change',{target:{matches:()=>true}});
 confirmBox.checked=true;await box.fire('change',{target:{matches:()=>true}});
 assert.equal(submit.disabled,true);assert.equal(check.file(),null);   // 提交中不會再送出同一檔案
 check.submitting(false,sent);
 assert.equal(submit.disabled,false);assert.equal(check.file(),file);
});
test('an earlier submit finishing does not re-enable a later one still in flight',async()=>{
 const {form,input,button,submit}=fakeForm();
 const check=installSheetCheck(form,async()=>({ok:true,issues:[],cells:[],summary:null}));
 const a={name:'a.csv'},b={name:'b.csv'};
 input.files=[a];await input.fire('change');await button.fire('click');const sentA=check.submitting(true);
 input.files=[b];await input.fire('change');await button.fire('click');const sentB=check.submitting(true);
 check.submitting(false,sentA);                          // A 先返回
 assert.equal(submit.disabled,true);assert.equal(check.file(),null);
 check.submitting(false,sentB);
 assert.equal(check.file(),b);
});

test('additional image IDs and category have labelled editable fields in preflight',()=>{
 for(const [field,label] of Object.entries({productid2:'Item_ID2',productid3:'Item_ID3',productid4:'Item_ID4',category:'品類'})){
  const html=renderCheck({cells:[{row:2,values:{[field]:'bad'}}],issues:[{row:2,field,level:'error',message:'請修正'}]});
  assert.ok(html.includes(`<td>${label}</td>`));
  assert.ok(html.includes(`data-edit-field="${field}" data-original="bad" value="bad"`));
 }
});

test('pending edits block the original file, survive a failed fix and notify the form after retry',async()=>{
 const {form,input,box,button,submit}=fakeForm(),results=[];
 const original=new File(['original'],'a.csv'),field={value:'',dataset:{original:'',editRow:'2',editField:'spec'},matches:()=>true};
 const warning={ok:true,issues:[{row:2,field:'spec',level:'warning',message:'未填規格'}]};
 let failed=true;
 box.querySelector=()=>({checked:true});
 box.querySelectorAll=()=>[field];
 const check=installSheetCheck(form,async url=>{
  if(!url.includes('/fix'))return warning;
  if(failed)throw Error('offline');
  return {sheet:btoa('corrected'),check:{ok:true,issues:[]}};
 },{onResult:value=>results.push(value)});
 input.files=[original];await input.fire('change');await button.fire('click');
 assert.equal(check.file(),original);
 field.value='250克';await box.fire('input',{target:field});
 assert.equal(check.file(),null);assert.equal(submit.disabled,true);
 const apply=()=>box.fire('click',{target:{closest:s=>s==='[data-apply-edits]'?{insertAdjacentHTML(){}}:null}});
 await apply();assert.equal(check.file(),null);assert.equal(submit.disabled,true);
 failed=false;await apply();assert.equal(await check.file().text(),'corrected');
 assert.deepEqual(results.at(-1),{ok:true,issues:[]});
});
