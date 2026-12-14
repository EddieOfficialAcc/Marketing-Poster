import {sizeInfo} from './sizing.js';
export function setFontSize(node,part,value){
 const size=Number(value);if(value===''||!Number.isFinite(size))return false;
 const bounded=Math.max(1,Math.min(1000,size));
 if(part==='price'){node.priceFontSize=bounded;node.priceAutoFit=false;node.priceSizeSet=true;}  // priceSizeSet：手動設定（圓拱價牌按此字號）
 else if(['name','spec','original'].includes(part)){node.textStyles||={};node.textStyles[part]||={};Object.assign(node.textStyles[part],{size:bounded,autoFit:false});}
 else if(part==='text'){node.fontSize=bounded;node.autoFit=false;}
 else return false;
 return true;
}
export function requestedFontSize(node,part){
 if(part==='price')return node.priceFontSize??(node.cardStyle==='retail'?null:Math.min(42,node.h*.12));
 if(['name','spec','original'].includes(part))return node.textStyles?.[part]?.size??(node.cardStyle==='retail'?(node.fontSize||node.w*.047):Math.min(node.fontSize,node.h*.052)*(part==='spec'?.8:1));
 return node.fontSize;
}

// 價格整數以 Arial 粗體繪製：數字「8」實際高度約為字號 0.73 倍（Chrome / Safari 實測）。
// 字號是畫布單位；印刷高度 = 字號 × 0.73 × 畫布→像素倍率 ÷ DPI × 25.4。高清匯出同時放大像素與 DPI，紙上高度不變。
export const PRICE_DIGIT_RATIO=0.73;
export function priceSizeForDigitMm(project,mm){const {scale,dpi}=sizeInfo(project);return mm*dpi/(25.4*PRICE_DIGIT_RATIO*scale);}
export function priceDigitMm(project,size){const {scale,dpi}=sizeInfo(project);return size*PRICE_DIGIT_RATIO*scale*25.4/dpi;}
