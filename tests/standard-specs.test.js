import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultProject,productNode,arrange} from '../src/model.js';
import {retailText} from '../src/retail.js';
import {applyStandardSpec,specUnit,STANDARD_SPECS} from '../src/standard-specs.js';
import {newProject} from '../src/new-project.js';
const measure=(text,size)=>[...text].reduce((w,c)=>w+(c.charCodeAt(0)>255?1:.6)*size,0);
function poster(theme,count,page){
 const p=newProject(defaultProject(),{template:'retail',theme,keepAssets:false});if(page)p.page=page;
 for(let i=0;i<count;i++){const product={id:`p${i}`,name:`商品${i}`,imageUrl:'data:image/png;base64,eA=='};p.products.push(product);p.nodes.push({...productNode(product,i),name:'木糖醇咖啡糖',spec:'32克',price:'17.5'});}
 arrange(p);return p;
}
test('A3 standard sets designer sizes from the 438 mm artboard',()=>{
 const p=poster('value',10),unit=specUnit(p),n=p.nodes[0];
 assert.deepEqual(p.page,STANDARD_SPECS.value.page);
 assert.ok(Math.abs(n.textStyles.name.size-17.4*unit)<.01&&n.textStyles.name.autoFit===false);
 assert.ok(Math.abs(n.priceFontSize-83.3*unit)<.01&&n.priceAutoFit===false&&n.textScaleX===.9);
 // 83.3 pt on the artboard prints at about 14.3 mm on A3 (digit height 0.716 em).
 assert.ok(Math.abs(83.3*297/437.9983*.716*25.4/72-14.3)<.1);
});
test('A4 keeps the A3 proportions: every size scales with the page width',()=>{
 const a3=poster('value',10),a4=poster('value',10,{width:210,height:297,unit:'mm',dpi:300});
 const k=a4.nodes[0].priceFontSize/a3.nodes[0].priceFontSize;
 assert.ok(Math.abs(k*specUnit(a3)/specUnit(a4)-1)<1e-3);
 assert.ok(Math.abs(a4.nodes[0].textStyles.name.size/a3.nodes[0].textStyles.name.size-k)<1e-3);
});
test('A2 standard uses larger hero sizes on the first row only',()=>{
 const p=poster('a2',18),unit=specUnit(p),hero=p.nodes[0],small=p.nodes[3];
 assert.ok(Math.abs(hero.priceFontSize-114.38*unit)<.01&&Math.abs(small.priceFontSize-73.46*unit)<.01);
 assert.ok(Math.abs(hero.textStyles.name.size-20.24*unit)<.01&&Math.abs(small.textStyles.name.size-17.02*unit)<.01);
 assert.match(small.priceStandard.family,/DIN Condensed/);
});
test('long text and wide prices are squeezed horizontally, never shrunk in height',()=>{
 const p=poster('value',10),n=p.nodes[0];n.name='Chateau LE TERTRE DE CAUSSAN Chateau LE TERTRE';n.price='99-109';
 const items=retailText(n,measure),name=items.filter(t=>t.part==='name'),price=items.filter(t=>t.part==='price'&&t.type==='text');
 assert.ok(name.every(t=>t.size===n.textStyles.name.size&&t.sx<=.9&&t.sx>=.5));
 const integer=price.find(t=>t.primary);assert.equal(integer.size,n.priceFontSize);
 assert.ok(price.every(t=>!t.sx||(t.sx>=.55&&t.sx<=1)));
});
test('standard can be switched off and other themes are untouched',()=>{
 const p=poster('member',8);assert.equal(applyStandardSpec(p),false);assert.equal(p.nodes[0].textScaleX,undefined);
 const q=poster('value',10);q.standardSpec=false;assert.equal(applyStandardSpec(q),false);
});
import {splitBrand} from '../src/retail.js';
test('brand and name split automatically like the designer posters',()=>{
 const cases=[
  [{name:'DOUTOR 極無糖咖啡 260g\n／DOUTOR 極牛奶咖啡 260g',spec:'260g（各款）'},'DOUTOR','極無糖咖啡/ 極牛奶咖啡'],
  [{name:'Meiji 鋼琴黑朱古力 26s／Meiji 鋼琴牛奶朱古力 26s',spec:'26s（各款）'},'Meiji','鋼琴黑朱古力/ 鋼琴牛奶朱古力'],
  [{name:'Ritter Sport 迷你雜錦朱古力 150g',spec:'150g'},'Ritter Sport','迷你雜錦朱古力'],
  [{name:'LAYS 原味薯片 5.75oz\n／LAYS 芝士味薯片 5.5oz',spec:'5.75oz／5.5oz'},'LAYS','原味薯片/ 芝士味薯片'],
  [{name:'Buheisaku 瀨戶蝦餅',spec:''},'Buheisaku','瀨戶蝦餅'],
  [{name:'Chateau LE TERTRE DE CAUSSAN 波爾多梅多克AOC紅酒',spec:'750毫升'},'Chateau LE TERTRE DE CAUSSAN','波爾多梅多克AOC紅酒'],
  [{name:'星巴克 Nespresso咖啡膠囊',spec:'10件裝 (各款)'},'星巴克','Nespresso咖啡膠囊'],
  [{name:'瑞士蓮朱古力',spec:'200克 (各款)'},'瑞士蓮','朱古力'],
  [{name:'金安記 黑胡椒牛肉/ 蜜汁豬肉/ 五香牛肉乾',spec:'120-150克 (各款)'},'金安記','黑胡椒牛肉/ 蜜汁豬肉/ 五香牛肉乾'],
  [{name:'MILK LAND Hokkaido 北海道特選3.6牛乳',spec:'1000毫升'},'MILK LAND Hokkaido','北海道特選3.6牛乳'],
  [{name:'MORITA TOWN\n木糖醇咖啡糖',spec:'32克'},'MORITA TOWN','木糖醇咖啡糖'],
  [{name:'有機甘栗 50克',spec:'50克'},'','有機甘栗'],
  [{name:'木糖醇咖啡糖',spec:''},'','木糖醇咖啡糖'],
  [{brand:'金安記',name:'黑胡椒牛肉',spec:''},'金安記','黑胡椒牛肉'],
 ];
 for(const [node,brand,title] of cases)assert.deepEqual(splitBrand(node),{brand,title},node.name);
});
test('standard lines: brand, name (max 2 lines), spec, original — later lines move up',()=>{
 const p=poster('value',10),n=p.nodes[0];
 const rows=n=>retailText(n,measure).filter(t=>t.type==='text'&&t.part!=='price').map(t=>t.text);
 Object.assign(n,{brand:'MORITA TOWN',name:'木糖醇咖啡糖',spec:'32克 (各款)',originalPrice:'25'});
 assert.deepEqual(rows(n),['MORITA TOWN','木糖醇咖啡糖','32克 (各款)','$25']);
 n.name='黑胡椒牛肉/ 蜜汁豬肉/ 五香牛肉乾 黑胡椒牛肉/ 蜜汁豬肉/ 五香牛肉乾 特級裝';
 const r=rows(n);assert.equal(r.length,5);assert.equal(r[0],'MORITA TOWN');assert.equal(r[3],'32克 (各款)');assert.equal(r[4],'$25');
 const items=retailText(n,measure).filter(t=>t.type==='text'&&t.part!=='price');
 assert.ok(items.every(t=>t.size===n.textStyles.name.size));
 // Lines stack at one fixed pitch.
 const pitch=items[1].y-items[0].y;assert.ok(items.every((t,i)=>!i||Math.abs(t.y-items[i-1].y-pitch)<1e-6));
});
test('a wide price range stays inside the card: the name moves to two lines instead',()=>{
 for(const theme of ['value','a2'])for(const index of [0,9]){
  const p=poster(theme,theme==='a2'?18:10),n=p.nodes[Math.min(index,p.nodes.length-1)];
  Object.assign(n,{brand:'Pando',name:'阿膠棗 200g／Pando 特級即食去核紅棗 300g',spec:'200g / 300g',originalPrice:'16',originalPriceMax:'25',price:'13.9',price2:'22',quantity:1});
  const items=retailText(n,measure).filter(t=>t.type==='text');
  for(const t of items)assert.ok(t.x+measure(t.text,t.size)*(t.sx||1)<=n.w+.5,`${theme} ${t.text} overflows`);
  const price=items.filter(t=>t.part==='price'),text=items.filter(t=>t.part!=='price');
  const textRight=Math.max(...text.map(t=>t.x+measure(t.text,t.size)*(t.sx||1)));
  assert.ok(Math.min(...price.map(t=>t.x))>=textRight-.5,`${theme}: price overlaps text`);
 }
});
test('two-line names break at the slash between variants, like the designer',()=>{
 const p=poster('value',10),n=p.nodes[9];
 Object.assign(n,{brand:'Pando',name:'阿膠棗 200g／Pando 特級即食去核紅棗 300g',spec:'200g / 300g',price:'13.9',price2:'22',quantity:1});
 const rows=retailText(n,measure).filter(t=>t.part==='name').map(t=>t.text);
 assert.deepEqual(rows,['Pando','阿膠棗/','特級即食去核紅棗']);
});
import {TEXT_BASELINE,capHeight} from '../src/standard-specs.js';
test('price fonts and alignment follow the designer font sheet (A3 Arial-Bold, A2 URW DIN)',()=>{
 const pick=(theme,index)=>{const p=poster(theme,theme==='a2'?18:10),n=p.nodes[index];Object.assign(n,{price:theme==='a2'?'69.9':'35',quantity:theme==='a2'?3:2});
  const items=retailText(n,measure),texts=items.filter(t=>t.type==='text'&&t.part==='price');
  return {n,items,dollar:texts[0],integer:texts.find(t=>t.primary),decimal:texts.find(t=>t.text.startsWith('.')),label:texts.find(t=>t.text==='平均'),bundle:texts.filter(t=>t.color==='#ffffff'),strip:items.find(t=>t.type==='rect'&&t.part==='price')};};
 const a3=pick('value',0);
 assert.match(a3.integer.family,/^Arial/);assert.match(a3.label.family,/MHeiHK-Xbold/);
 assert.ok(Math.abs(a3.decimal.y+TEXT_BASELINE*a3.decimal.size-(a3.integer.y+TEXT_BASELINE*a3.integer.size))<1e-6,'A3 decimal sits on the baseline');
 assert.equal(a3.dollar.y,a3.integer.y);assert.ok(a3.label.x<=a3.integer.x);
 assert.deepEqual(a3.bundle.map(t=>t.family.split(',')[0]),['"MHeiHK-Xbold"','Arial','"MHeiHK-Xbold"']);
 assert.equal(a3.strip.shape,'rounded');
 const a2=pick('a2',5),cap=capHeight(a2.integer.family);
 assert.match(a2.integer.family,/URW DIN Arabic Cond/);
 assert.ok(Math.abs(a2.decimal.y+(TEXT_BASELINE-cap)*a2.decimal.size-(a2.integer.y+(TEXT_BASELINE-cap)*a2.integer.size))<1e-6,'A2 decimal is top aligned');
 assert.ok(Math.abs(a2.dollar.y+TEXT_BASELINE*a2.dollar.size-(a2.integer.y+TEXT_BASELINE*a2.integer.size))<1e-6,'A2 $ sits on the baseline');
 assert.ok(a2.label.x<a2.dollar.x,'A2 label sits left of $');
 assert.deepEqual(a2.bundle.map(t=>t.family.split(',')[0]),['"URW DIN Arabic Cond"','"URW DIN Arabic Cond"','"MHeiHK-Xbold"']);
 assert.equal(a2.strip.shape,'slant');
});
