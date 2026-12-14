// 恒常海報版式（每星期更換）：頂部橫幅、底色、每行商品數及條款按設計師版本。
export const RETAIL_THEMES={
 value:{label:'A3 至優價 · 3/3/4',paper:'A3',rows:[3,3,4],heights:[1,1,.85],bg:'#40c2e8',panel:'#fff8e6',cards:false,header:'assets/retail/header.png',terms:'general'},
 a2:{label:'A2 海報 · 18 件（3/5/5/5）',paper:'A2',rows:[3,5,5,5],heights:[1.25,1,1,1],bg:'#40c2e8',panel:'#fff8e6',cards:false,header:'assets/retail/header.png',terms:'general'},
 member:{label:'A3 會員 · 4/4',paper:'A3',rows:[4,4],heights:[1,1],bg:'#98bc34',panel:null,cards:true,header:'assets/retail/header-member.png',terms:'member'},
 frozen:{label:'A3 急凍 · 2/4/4',paper:'A3',rows:[2,4,4],heights:[1.45,1,1],bg:'#01a9e8',panel:null,cards:true,header:'assets/retail/header-frozen.png',terms:'frozen',heroBurst:true},
 wine:{label:'A3 美酒 · 2/4/4',paper:'A3',rows:[2,4,4],heights:[1.45,1,1],bg:'#ec6b4c',panel:null,cards:true,header:'assets/retail/header-wine.png',terms:'general',heroBurst:true},
};
// 底部紅條高度按設計師海報（POP-4398／POP-4515）：約頁高 5.2%。
export const RETAIL_FOOTER_TOP=.948;
// 設計師的「優品360集團 全港澳逾190間分店 購物更方便」圖形（由 POP-4398 截取）：2620×370，下方 350 像素為紅條部分。
export const SLOGAN_ART={src:'assets/retail/footer-slogan.png',ratio:2620/370,rise:370/350};
// 市場部設定的物料模組（棟位紙、S架 header、雪櫃 N poster…）：存在項目內，版式值為 module:<id>。
export const moduleTheme=m=>({label:m.name,paper:m.name,rows:m.rows,heights:m.heights,bg:m.bg,panel:m.panel||null,cards:!!m.cards,header:'assets/retail/header.png',terms:'general'});
export const themeOf=project=>project.retailModule&&project.retailTheme===`module:${project.retailModule.id}`?moduleTheme(project.retailModule):RETAIL_THEMES[project.retailTheme]||RETAIL_THEMES.value;
// 舊項目的預設說明，視為未自訂：改用按版式自動產生的條款。
export const LEGACY_TERMS=new Set(['','優惠詳情以門店公佈為準。']);

const parts=value=>/^\d{4}-\d{2}-\d{2}$/.test(value||'')?value.split('-').map(Number):null;
// 「11月6日至11月12日」；跨年時加上年份。
export function dateRange(start,end){
 const a=parts(start),b=parts(end);
 if(!a||!b)return '日期待填';
 const day=(p,year)=>`${year?`${p[0]}年`:''}${p[1]}月${p[2]}日`;
 return `${day(a,a[0]!==b[0])}至${day(b,a[0]!==b[0])}`;
}
const fullDate=value=>{const p=parts(value);return p?`${p[0]}年${p[1]}月${p[2]}日`:'（日期待填）';};

// 地區：香港（HK）、澳門（MA）、FoodVille（FV）各有條款；香港與澳門共用優品360 Logo。
// FoodVille 參考以往物料用聯合品牌「優品360 | Foodville」，不印「全港澳逾190間分店」（那是優品360港澳分店數）。
// ratio＝Logo 原圖寬高比（優品360 1698×599、FoodVille 602×194），按比例放置不拉伸。未選擇地區時按適用門店推斷。
export const REGIONS={
 HK:{label:'香港',logo:'assets/brand/logo-hk.png',ratio:1698/599},
 MA:{label:'澳門',logo:'assets/brand/logo-hk.png',ratio:1698/599},
 FV:{label:'FoodVille',logo:'assets/brand/logo-fv.png',ratio:602/194,coBrand:true},
};
export function regionOf(project){
 if(REGIONS[project.retailRegion])return project.retailRegion;
 const stores=project.campaign?.stores||'';
 return /foodville|\bFV\b/i.test(stores)?'FV':/澳|Macau|Macao/i.test(stores)?'MA':'HK';
}
export const regionLogo=project=>REGIONS[regionOf(project)];

// 條款原文由業務提供（香港／澳門／FoodVille）；會員及急凍的香港版沿用設計師海報（POP-4517、POP-4519）。
const TAIL='部分產品只限個別店舖有售，數量有限，售/換/送完即止。優惠不適用於微信小程序掃碼購。優惠不能與其他優惠同時使用。 以上平均價格為同款產品的平均價格，所有產品價格以店舖為準，如調價格或更改貨品款式、重量或內容，恕不另行通知。圖片只供參考，實際內容請參照實物。須受有關條款及細則約束，詳情請向店內職員或致電服務熱線(852) 2186 5188查詢。';
const REGION_TERMS={
 HK:end=>`優惠期由即日至${end}。以上優惠只適用於香港地區指定店舖。${TAIL}如有任何爭議，彩鷗國際有限公司保留最終決定權`,
 MA:end=>`優惠期由即日至${end}。以上優惠只適用於澳門地區指定店舖。${TAIL}如有任何爭議，優品360澳門有限公司保留最終決定權`,
 FV:end=>`優惠期由即日至${end}。以上優惠只適用於香港地區FoodVille指定店舖。${TAIL}如有任何爭議，彩鷗國際有限公司保留最終決定權`,
};
export const MACAU_ALCOHOL_WARNING='根據第 6/2023 號法律的規定禁止向未滿十八歲人士銷售或提供酒精飲料 •A VENDA OU DISPONIBILIZAÇÃO DE BEBIDAS ALCOÓLICAS A MENORES DE 18 ANOS É PROIBIDA NOS TERMOS DA LEI N.° 6/2023 •THE SALE OR SUPPLY OF ALCOHOLIC BEVERAGES TO ANYONE UNDER THE AGE OF 18 IS PROHIBITED IN ACCORDANCE WITH LAW NO. 6/2023';
const DESIGNER_TAIL='以上平均價格為同款產品的平均價格，所有產品價格以店舖為準，如調整價格或更改產品款式、重量或內容，恕不另行通知•圖片只供參考，實際內容請參照實物•';
export function autoTerms(project){
 const end=fullDate(project.campaign?.end),kind=themeOf(project).terms,region=regionOf(project);
 if(region==='HK'&&kind==='frozen')return `推廣期即日至${end}，冷凍及急凍食品只限香港地區指定店舖有售•產品種類按個別店舖而異，數量有限，售完即止•優惠不適用於微信小程序掃碼購•優惠不能與其他優惠同時使用•${DESIGNER_TAIL}須受有關條款及細則約束，詳情請向店內職員或致電服務熱線 (852) 2186 5188查詢•如有任何爭議，彩鷗國際有限公司保留最終決定權`;
 if(region==='HK'&&kind==='member')return `以上優惠不適用於Fans•推廣期即日至${end}•以上優惠只適用於香港地區店舖•會員須於交易前出示有效的「優品360」實體會員卡/電子會員卡並告知收銀員，方可享有優惠，恕不接受後補消費紀錄•以上優惠只適用於普通會員及金卡會員•優惠不適用於微信小程序掃碼購•優惠不能與其他優惠同時使用•每年1月1日起所獲得積分將於同年12月31日到期•部份產品只限個別店舖有售，數量有限，售/換完即止•${DESIGNER_TAIL}詳情請向店內職員或致電服務熱線(852) 2186 5188查詢•「優品360」手機應用程式及其優惠受條款及細則約束，請於「優品360」手機應用程式內瀏覽•如有任何爭議，彩鷗國際有限公司保留最終決定權`;
 return REGION_TERMS[region](end);
}
export function termsText(project){
 const custom=String(project.retailTerms||'').trim();
 return LEGACY_TERMS.has(custom)?autoTerms(project):custom;
}
// 澳門海報有酒類商品時，按第 6/2023 號法律自動加上警告（中、葡、英），放在底部上方獨立一條，字體不縮小。
export const needsAlcoholWarning=project=>project.template==='retail'&&regionOf(project)==='MA'&&hasAlcohol(project);
export const ALCOHOL_STRIP=.032;
export const footerTop=project=>RETAIL_FOOTER_TOP-(needsAlcoholWarning(project)?ALCOHOL_STRIP:0);
const ALCOHOL=/酒|啤|whisk|wine|beer|sake|soju|vodka|gin\b|rum\b|brandy|cognac|champagne|lager|cider|highball|chuhai|サワー/i;
export const isAlcohol=node=>node.type==='product'&&ALCOHOL.test(`${node.name||''} ${node.spec||''}`);
export const hasAlcohol=project=>project.nodes.some(isAlcohol);

export function themeIssues(project){
 const errors=[],warnings=[];
 if(project.template!=='retail'){warnings.push('此模板沒有條款（TNC）及正式 Logo，建議改用恒常海報版式');return {errors,warnings};}
 if(!LEGACY_TERMS.has(String(project.retailTerms||'').trim()))warnings.push('底部條款已手動修改，請核對內容及推廣期');
 if(!project.posterCode)warnings.push('此海報不屬於採購任務，沒有海報編號');
 return {errors,warnings};
}

// 各行商品數：按版式的行數，商品不足時平均分配到各行（第一行 Hero 保持不變），避免最後一行只剩一兩件。
export function balancedRows(rows,count){
 const capacity=rows.reduce((a,b)=>a+b,0);
 if(count>=capacity||count<1)return [...rows];
 const hero=rows.length>1&&rows[0]<rows[1]?Math.min(rows[0],count):0;
 let rest=rows.slice(hero?1:0),left=count-hero;
 // 每行至少放 2 件：商品太少時減少行數。
 while(rest.length>1&&left<rest.length*2)rest=rest.slice(0,-1);
 const out=rest.map((max,i)=>Math.min(max,Math.floor(left/rest.length)+(i>=rest.length-left%rest.length?1:0)));
 let missing=left-out.reduce((a,b)=>a+b,0);
 for(let i=out.length-1;missing>0&&i>=0;i--){const add=Math.min(missing,rest[i]-out[i]);out[i]+=add;missing-=add;}
 return [...(hero?[hero]:[]),...out].filter(n=>n>0);
}
