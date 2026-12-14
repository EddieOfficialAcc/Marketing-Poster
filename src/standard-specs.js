import {sizeInfo} from './sizing.js';
// 設計師標準規格（由 AI 原稿逐字實測，見 docs/海报参数确认表.xlsx）。
// 所有字號以 438 mm 寬的設計稿 pt 記錄，按頁面寬度等比換算：A3、A4 只是同一設計縮印，字高比例不變。
// 規則按設計師做法：字高固定；文字或價格放不下時只壓窄寬度（橫向縮放），不縮小字號。
export const ARTBOARD_MM=437.9983;
// 字體按設計師字體表（360 字體規範）：商品文字 MHeiHK-Bold；平均每件及組合價「$」「件」MHeiHK-XBold；
// A3 價格 Arial-Bold；A2 價格及組合價數字 URW DIN Arabic Cond-Bold（字體檔在 assets/fonts，未載入時退回相近字體）。
export const FONTS={
 arial:'Arial, "Helvetica Neue", sans-serif',
 din:'"URW DIN Arabic Cond", "DIN Condensed", "Arial Narrow", sans-serif',
 mheiX:'"MHeiHK-Xbold", "PingFang TC", "Microsoft JhengHei", sans-serif',
};
const ARIAL=FONTS.arial,DIN=FONTS.din;
// 數字頂部（cap height，em）：用於上標小數與整數頂部對齊（瀏覽器實測）。
const CAP_HEIGHT={[ARIAL]:.719,[DIN]:.725};
// Fabric 繪字的基線固定在字號 1.13×(1−0.222)=0.879 處（與字體無關）；兩個渲染器都按此對齊。
export const TEXT_BASELINE=1.13*(1-.222);
// A3：「$」頂部對齊、小數貼底、平均每件在「$」下方、紅底標籤左上圓角。
// A2 組合價紅底標籤的「$」與數字同用 URW DIN（A3 的「$」用 MHeiHK-XBold）。
// A2：「平均每件」在「$」左邊、「$」貼底、小數上標（頂部對齊）、紅底標籤左邊斜角。
const A3_PRICE={layout:'a3',dollarAlign:'top',decimalAlign:'bottom',strip:'rounded',bundleDollar:15.2/32.46,bundleUnit:19.56/32.46};
const A2_PRICE={layout:'a2',bundleDollarFont:'price',dollarAlign:'bottom',decimalAlign:'top',strip:'slant',bundleDollar:20.04/34.5,bundleUnit:23.85/34.5};
const tier=(text,lineHeight,price,priceAverage,family,dollar,decimal,averageLabel,style)=>({text,lineHeight,textScaleX:.9,price,priceAverage,family,dollar,decimal,averageLabel,style});
export const STANDARD_SPECS={
 // POP-4515 友好BUY 10 件：設計稿 438×617，按 A3 印刷（A4 由 A3 PDF 縮印）。
 value:{label:'A3 標準（POP-4515）',page:{width:297,height:420,unit:'mm',dpi:300},
  tiers:{normal:tier(17.4,21.75/17.4,83.3,83.3,ARIAL,28.1/83.3,37.2/83.3,18.5/83.3,A3_PRICE)}},
 // POP-4534 18 件：438×617 原尺寸印刷；首行 3 件大格，其餘 5/5/5。
 a2:{label:'A2 標準（POP-4534）',page:{width:438,height:617,unit:'mm',dpi:300},
  tiers:{hero:tier(20.24,22.68/20.24,114.38,91.33,DIN,53.73/114.38,66.68/114.38,20.76/91.33,A2_PRICE),
   normal:tier(17.02,18.43/17.02,73.46,73.46,DIN,34.44/73.46,41.07/73.46,16.7/73.46,A2_PRICE)}},
};
// 長名稱先壓窄至 70% 排成一行（設計稿常見 70–90%），仍放不下才換行；換行後每行仍可再壓至 50%。
export const MIN_TEXT_SCALE_X=.5,MIN_PRICE_SCALE_X=.55,WRAP_SCALE_X=.7;
export function standardSpec(project){return project?.template==='retail'&&project.standardSpec!==false?STANDARD_SPECS[project.retailTheme||'value']||null:null;}
// 設計稿 pt → 畫布單位。
export function specUnit(project){return sizeInfo(project).w/(ARTBOARD_MM*72/25.4);}
export function capHeight(family){return CAP_HEIGHT[family]??.719;}
// 按標準設定每件商品的字號、行距、橫向縮放及價格比例；row 0 在有 hero 規格的版式用大格字號。
export function applyStandardSpec(project){
 const spec=standardSpec(project);if(!spec)return false;
 const unit=specUnit(project),products=project.nodes.filter(n=>n.type==='product'&&!n.locked&&!n.imageOnly);
 const firstRowY=Math.min(...products.map(n=>n.y));
 for(const n of products){
  const t=spec.tiers.hero&&Math.abs(n.y-firstRowY)<1?spec.tiers.hero:spec.tiers.normal;
  // 標準版式由規格決定各區位置：重新排列時清除舊的自訂區域（含「重新整理文字間距」產生的區域）。
  delete n.regions;
  n.textStyles||={};
  for(const key of ['name','spec','original'])n.textStyles[key]={...n.textStyles[key],size:Math.round(t.text*unit*100)/100,lineHeight:Math.round(t.lineHeight*1000)/1000,autoFit:false,bold:true,font:'mhei'};  // 設計稿用 MHeiHK-Bold
  n.textScaleX=t.textScaleX;
  n.priceFontSize=Math.round(t.price*unit*100)/100;
  n.priceStandard={average:Math.round(t.priceAverage*unit*100)/100,family:t.family,dollar:t.dollar,decimal:t.decimal,averageLabel:t.averageLabel,labelFamily:FONTS.mheiX,...t.style};
  n.priceAutoFit=false;
  delete n.priceSizeSet;   // 標準規格的字號不是手動設定
 }
 return true;
}
