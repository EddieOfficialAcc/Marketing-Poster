import test from 'node:test';
import assert from 'node:assert/strict';
import {dateRange,balancedRows,autoTerms,termsText,themeIssues,isAlcohol,regionOf,regionLogo,needsAlcoholWarning,footerTop,RETAIL_FOOTER_TOP,SLOGAN_ART} from '../src/poster-themes.js';
import {retailTemplateElements} from '../src/template-layout.js';
import {arrangeRetail,retailText} from '../src/retail.js';

const base=(extra={})=>({template:'retail',retailTheme:'value',campaign:{name:'友好BUY',start:'2026-11-06',end:'2026-11-12',stores:'全港分店'},nodes:[],posterCode:'P2611-001',...extra});
const product=(name='Rice')=>({type:'product',name,spec:'',price:'10',quantity:1,x:0,y:0,w:100,h:100,fontSize:10});

test('campaign dates read as 11月6日至11月12日',()=>{
 assert.equal(dateRange('2026-11-06','2026-11-12'),'11月6日至11月12日');
 assert.equal(dateRange('2026-12-30','2027-01-05'),'2026年12月30日至2027年1月5日');
 assert.equal(dateRange('',''),'日期待填');
});

test('rows are balanced so the last row is never left with one or two products',()=>{
 assert.deepEqual(balancedRows([3,3,4],10),[3,3,4]);
 assert.deepEqual(balancedRows([3,3,4],8),[2,3,3]);
 assert.deepEqual(balancedRows([2,4,4],8),[2,3,3]);    // Hero row kept
 assert.deepEqual(balancedRows([2,4,4],5),[2,3]);      // too few for two rows of 2+
 assert.deepEqual(balancedRows([4,4],5),[2,3]);
 for(const [rows,n] of [[[3,3,4],7],[[3,5,5,5],12],[[2,4,4],9]])assert.equal(balancedRows(rows,n).reduce((a,b)=>a+b,0),n);
});

test('terms follow region and theme with the campaign end date; custom terms win',()=>{
 assert.match(autoTerms(base()),/^優惠期由即日至2026年11月12日。以上優惠只適用於香港地區指定店舖。.*彩鷗國際有限公司保留最終決定權$/);
 assert.match(autoTerms(base({retailTheme:'frozen'})),/冷凍及急凍食品只限香港地區指定店舖有售/);
 assert.match(autoTerms(base({retailTheme:'member'})),/不適用於Fans/);
 assert.equal(termsText(base({retailTerms:'優惠詳情以門店公佈為準。'})),autoTerms(base()));  // 舊預設視為未自訂
 assert.equal(termsText(base({retailTerms:'自訂條款'})),'自訂條款');
});

test('region is inferred from stores (Macau, FoodVille) and can be chosen',()=>{
 const stores=value=>base({campaign:{...base().campaign,stores:value}});
 assert.equal(regionOf(stores('全港分店')),'HK');assert.equal(regionOf(stores('澳門分店')),'MA');assert.equal(regionOf(stores('FoodVille 指定店')),'FV');
 assert.equal(regionOf(base({retailRegion:'FV'})),'FV');
 assert.match(autoTerms(stores('澳門分店')),/澳門地區指定店舖.*優品360澳門有限公司保留最終決定權$/);
 assert.match(autoTerms(stores('FoodVille')),/香港地區FoodVille指定店舖/);
 assert.match(autoTerms(base({retailRegion:'MA',retailTheme:'frozen'})),/澳門地區指定店舖/);  // 澳門沒有急凍專用版本
 assert.equal(regionLogo(base()).logo,'assets/brand/logo-hk.png');
 assert.equal(regionLogo(base({retailRegion:'MA'})).logo,'assets/brand/logo-hk.png');  // 香港與澳門共用
 assert.equal(regionLogo(base({retailRegion:'FV'})).logo,'assets/brand/logo-fv.png');
 // FoodVille：聯合品牌「優品360 | Foodville」，不印優品360的 190 間分店標語。
 const fv=retailTemplateElements(base({retailRegion:'FV'})),hk=retailTemplateElements(base());
 assert.deepEqual(fv.filter(e=>e.type==='image'&&e.src.includes('logo')).map(e=>e.src),['assets/brand/logo-hk.png','assets/brand/logo-fv.png']);
 assert.ok(!fv.some(e=>e.src===SLOGAN_ART.src));assert.ok(hk.some(e=>e.src===SLOGAN_ART.src));
});

test('Macau posters with alcohol get the Law 6/2023 warning automatically',()=>{
 assert.ok(isAlcohol(product('朝日 啤酒大罐裝')));assert.ok(!isAlcohol(product('即食白飯')));
 const macau=base({retailRegion:'MA',nodes:[product('紅酒')]});
 assert.ok(needsAlcoholWarning(macau));assert.ok(footerTop(macau)<footerTop(base()));
 const warning=retailTemplateElements({...macau,page:undefined}).find(e=>e.type==='text'&&e.value.includes('6/2023'));
 assert.match(warning.value,/^•根據第 6\/2023 號法律.*LAW NO\. 6\/2023$/);
 const strip=retailTemplateElements(macau).find(e=>e.type==='rect'&&e.color==='#ffffff'&&e.w===900);
 assert.ok(strip.y>1100&&strip.y+strip.h<=1280*RETAIL_FOOTER_TOP+.01);  // 在商品下方、底部之上
 assert.equal(themeIssues(macau).errors.length,0);
 assert.ok(!needsAlcoholWarning(base({nodes:[product('紅酒')]})));                 // 香港不需要
 assert.ok(!needsAlcoholWarning(base({retailRegion:'MA',nodes:[product('白飯')]})));
});

test('Hero row on frozen/wine posters gets an arch price tag and bigger cards',()=>{
 const p=base({retailTheme:'frozen',retailRows:[2,4,4],retailRowHeights:[1.45,1,1],nodes:Array.from({length:10},()=>product())});
 arrangeRetail(p,900,1280);
 const [a,b,c]=[p.nodes[0],p.nodes[1],p.nodes[2]];
 assert.equal(a.priceShape,'arch');assert.equal(b.priceShape,'arch');assert.equal(c.priceShape,'');
 assert.ok(a.w>c.w*1.8&&a.h>c.h);
 assert.ok(p.nodes.every(n=>n.y+n.h<=1280*RETAIL_FOOTER_TOP));  // 不壓到底部條款
 const measure=(t,size)=>String(t).length*size*.6;
 assert.ok(retailText({...a,cardStyle:'retail'},measure).some(item=>item.shape==='arch'));
});

test('footer follows the designer: slogan artwork, small terms, vertical poster code, no campaign line',()=>{
 const p=base(),items=retailTemplateElements(p),h=1280,fh=h*(1-RETAIL_FOOTER_TOP);
 const slogan=items.find(e=>e.src===SLOGAN_ART.src);
 assert.ok(slogan&&Math.abs(slogan.y+slogan.h-h)<.01&&slogan.y<h*RETAIL_FOOTER_TOP);  // 圖形貼底並略高出紅條
 const terms=items.find(e=>e.type==='text'&&e.value===termsText(p));
 assert.ok(terms.font<=fh*.1+1e-9&&terms.x>=slogan.x+slogan.w*.9);
 const code=items.find(e=>e.type==='text'&&e.value==='P2611-001_A3');assert.equal(code.angle,-90);
 assert.ok(!items.some(e=>e.type==='text'&&String(e.value).startsWith('友好BUY ·')));
});
test('a marketing material module acts as a retail theme and survives a backup round trip',async()=>{
 const {themeOf}=await import('../src/poster-themes.js');const {defaultProject,parseBackup}=await import('../src/model.js');
 const p=defaultProject();p.template='retail';p.retailTheme='module:m1';p.retailModule={id:'m1',name:'棟位紙',rows:[2,3],heights:[1.2,1],bg:'#ff0000',panel:null,cards:false};
 assert.deepEqual([themeOf(p).paper,themeOf(p).rows,themeOf(p).bg],['棟位紙',[2,3],'#ff0000']);
 assert.equal(parseBackup(JSON.stringify(p)).retailModule.name,'棟位紙');
 assert.throws(()=>parseBackup(JSON.stringify({...p,retailModule:{...p.retailModule,bg:'red'}})),/物料模組/);
 assert.throws(()=>parseBackup(JSON.stringify({...p,retailTheme:'module:other'})),/版式無效/);
});

test('explicit POP suffix replaces the default paper mark without duplication',()=>{
 for(const [posterCode,expected] of [['POP-4515','POP-4515_A3'],['POP-4515_A3','POP-4515_A3'],['POP-4515_A4','POP-4515_A4']]){
  assert.equal(retailTemplateElements(base({posterCode})).find(e=>e.angle===-90).value,expected);
 }
});
