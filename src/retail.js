import {splitBrand,productNameText} from './brands.js';
import {capHeight,TEXT_BASELINE,MIN_TEXT_SCALE_X,MIN_PRICE_SCALE_X,WRAP_SCALE_X} from './standard-specs.js';
import {themeOf,balancedRows,footerTop} from './poster-themes.js';
// Price arithmetic uses integer cents; display rounding never changes the offer.
export const retailFonts={sans:'"PingFang TC", "Microsoft JhengHei", sans-serif',mhei:'"MHeiHK-Bold", "PingFang TC", "Microsoft JhengHei", sans-serif',serif:'"Songti TC", serif',price:'Arial, "Helvetica Neue", sans-serif',poster:'Arial, "Helvetica Neue", "PingFang TC", "Microsoft JhengHei", sans-serif'};
export const retailRegions={image:{x:0,y:0,w:1,h:.69},name:{x:0,y:.71,w:.49,h:.13},spec:{x:0,y:.85,w:.49,h:.06},original:{x:0,y:.92,w:.49,h:.06},price:{x:.51,y:.71,w:.49,h:.28}};
export function cents(value){const s=String(value??'').trim();return /^\d{1,7}(\.\d{1,2})?$/.test(s)?Math.round(Number(s)*100):null;}
export function cash(value){return (value/100).toFixed(2).replace(/\.00$/,'').replace(/(\.\d)0$/,'$1');}
export function offer(node){
 const total=cents(node.price),quantity=node.quantity;
 if(!total||!Number.isInteger(quantity)||quantity<1)return {main:'待填',bundle:'',average:false};
 if(node.price2&&cents(node.price2)&&quantity===1){const values=[total,cents(node.price2)].sort((a,b)=>a-b);return {main:values[0]===values[1]?cash(values[0]):values.map(cash).join('–'),bundle:'',average:false};}
 const average=quantity>1,unit={integer:100,tenth:10,cent:1}[node.averageRounding||'tenth'];
 // A positive offer never displays as $0: when the chosen rounding gives 0, show the average to the cent.
 const rounded=average?Math.floor((total+quantity*unit/2)/(quantity*unit))*unit:total;
 const value=rounded||Math.max(1,Math.round(total/quantity));
 return {main:cash(value),bundle:average?`$${cash(total)}/${quantity}件`:'',average};
}
export function originalLabel(node){
 const paired=node.price2&&node.originalPrice2?[cents(node.originalPrice),cents(node.originalPrice2)].sort((a,b)=>a-b):null;
 const min=paired?paired[0]:cents(node.originalPrice),max=paired?paired[1]:cents(node.originalPriceMax);
 return min?`$${cash(min)}${max&&max!==min?`–${cash(max)}`:''}`:'';
}
export function retailErrors(node){
 const errors=[];
 if(node.price2&&(!cents(node.price2)||node.quantity!==1||!Array.isArray(node.pictures)||node.pictures.length!==2||!node.pictures.some(p=>p.productId===node.price2ProductId)))errors.push('獨立售價須為正數，配兩件商品圖片及件數 1');
 if(node.originalPrice2&&(!node.price2||!cents(node.originalPrice2)||!cents(node.originalPrice)))errors.push('第二件原價須為正數，並填第一件原價及第二件售價');
 if(node.averageRounding!==undefined&&!['integer','tenth','cent'].includes(node.averageRounding))errors.push('平均單價取整規則無效');
 for(const key of ['originalPrice','originalPriceMax'])if(node[key] && (!cents(node[key])||cents(node[key])<=0))errors.push('原價須為正數、最多兩位小數');
 if(node.originalPriceMax&&(!node.originalPrice||cents(node.originalPriceMax)<cents(node.originalPrice)))errors.push('原價區間上限不可小於下限');
 if(node.regions){
  if(typeof node.regions!=='object'||Array.isArray(node.regions))errors.push('商品區域格式錯誤');
  else for(const [key,b] of Object.entries(node.regions))if(!retailRegions[key]||!b||!['x','y','w','h'].every(k=>Number.isFinite(b[k]))||b.x<0||b.y<0||b.w<=0||b.h<=0||b.x+b.w>1.00001||b.y+b.h>1.00001)errors.push('商品區域超出組件');
 }
 for(const [key,value] of Object.entries(node.textStyles||{})){
  if(!['name','spec','original'].includes(key)||!value||typeof value!=='object')errors.push('文字樣式格式錯誤');
  else if((value.size!==undefined&&(!Number.isFinite(value.size)||value.size<1||value.size>1000))||(value.color!==undefined&&!/^#[a-f\d]{6}$/i.test(value.color))||(value.font!==undefined&&!retailFonts[value.font])||(value.align!==undefined&&!['left','center','right'].includes(value.align))||(value.lineHeight!==undefined&&(!Number.isFinite(value.lineHeight)||value.lineHeight<1||value.lineHeight>2)))errors.push('文字樣式格式錯誤');
 }
 if(node.priceAutoFit!==undefined&&typeof node.priceAutoFit!=='boolean')errors.push('自動縮字設定無效');
 for(const style of Object.values(node.textStyles||{}))if(style?.autoFit!==undefined&&typeof style.autoFit!=='boolean')errors.push('自動縮字設定無效');
 if(node.badge!==undefined&&!['','新','熱賣','精選'].includes(node.badge))errors.push('促銷角標無效');
 if(node.priceShape!==undefined&&!['','burst','arch'].includes(node.priceShape))errors.push('價牌形狀無效');
 return [...new Set(errors)];
}
// 設計師標準規格：文字欄約佔卡寬 56%，價格（含紅底組合價）由 58% 開始（POP-4515／POP-4534 實測）。
// 價格區高度按價格字號（數字＋組合價紅底標籤約 1.45 倍字號）；卡片較矮時（A2）文字及價格整體上移，圖片區相應縮小。
// 圖片區底部與品牌行之間留約卡高 5%（設計稿約 4–5%），避免圖片貼著文字。
function standardRegions(node){
 const need=(node.priceFontSize||0)*1.45/Math.max(1,node.h),top=Math.max(.45,Math.min(.71,.98-need)),h=1-top;
 return {image:{x:0,y:0,w:1,h:top-.05},name:{x:0,y:top,w:.56,h:h*.45},spec:{x:0,y:top+h*.48,w:.56,h:h*.2},original:{x:0,y:top+h*.72,w:.56,h:h*.27},price:{x:.58,y:top,w:.42,h}};
}
// 標準規格換行：整行壓至 70% 仍放得下就排成一行；否則按預設橫向比例（如 90%）分行，避免只剩一兩個字落到下一行。
function squeezeRows(value,width,size,family,weight,measure,sq){
 const scaled=k=>(t,f,fam,w)=>measure(t,f,fam,w)*k;
 return String(value).split('\n').flatMap(line=>{const tight=wrapLines(line,width,size,family,weight,scaled(Math.min(sq,WRAP_SCALE_X)),true);return tight.length<=1?tight:wrapLines(line,width,size,family,weight,scaled(sq),true);});
}
export {splitBrand} from './brands.js';
// 名稱最多兩行：先試一行（壓至 70%），再按 90%→50% 逐步壓窄直到兩行放得下；名稱內的換行視為指定斷行。
function titleRows(title,width,size,family,weight,measure,sq){
 if(!title)return [];
 const scaled=k=>(t,f,fam,w)=>measure(t,f,fam,w)*k,given=title.split('\n').map(t=>t.trim()).filter(Boolean);
 if(given.length>1)return [given[0],given.slice(1).join(' ')];
 const single=wrapLines(title,width,size,family,weight,scaled(Math.min(sq,WRAP_SCALE_X)),true);if(single.length<=1)return single;
 // 多款名稱（以「/ 」分隔）優先在斜線處斷行，選兩行最平均的位置（設計稿：原味/ 芒果熱情果/｜藍莓乳酪飲品）。
 const pieces=title.split(/(?<=\/)\s+/);
 if(pieces.length>1){
  let best=null;
  for(let i=1;i<pieces.length;i++){const rows=[pieces.slice(0,i).join(' '),pieces.slice(i).join(' ')],widest=Math.max(...rows.map(r=>measure(r,size,family,weight)));if(!best||widest<best.widest)best={rows,widest};}
  if(best.widest*MIN_TEXT_SCALE_X<=width)return best.rows;
 }
 for(let k=sq;k>=MIN_TEXT_SCALE_X-1e-9;k-=.05){const rows=wrapLines(title,width,size,family,weight,scaled(k),true);if(rows.length<=2)return rows;}
 const rows=wrapLines(title,width,size,family,weight,scaled(MIN_TEXT_SCALE_X),true);return [rows[0],rows.slice(1).join('')];
}
export function defaultRegions(node){
 if(node.cardStyle==='retail')return Number.isFinite(node.textScaleX)?standardRegions(node):retailRegions;
 const font=Math.min(node.fontSize,node.h*.052),price=Math.min(node.priceFontSize??42,node.priceFontSize?node.h*.4:node.h*.12),padding=Math.min(8,node.h*.02);
 const originalSpace=node.originalPrice?font*1.25:0;
 const image=Math.max(1,node.h-font*3.7-price*1.15-padding*2-originalSpace),base=(image+padding)/node.h;
 return {image:{x:0,y:0,w:1,h:image/node.h},name:{x:5/node.w,y:base,w:1-10/node.w,h:font*2.6/node.h},spec:{x:5/node.w,y:base+font*2.7/node.h,w:1-10/node.w,h:font/node.h},original:{x:5/node.w,y:base+font*3.95/node.h,w:1-10/node.w,h:font/node.h},price:{x:5/node.w,y:1-price*1.15/node.h,w:1-10/node.w,h:price*1.15/node.h}};
}
export function setRegionBox(node,key,box){
 const w=Math.max(.01,Math.min(1,box.w/node.w)),h=Math.max(.01,Math.min(1,box.h/node.h));
 node.regions||={};node.regions[key]={x:Math.max(0,Math.min(1-w,box.x/node.w)),y:Math.max(0,Math.min(1-h,box.y/node.h)),w,h};
}
export function region(node,key){
 const defaults=defaultRegions(node),b=node.regions?.[key]||defaults[key];
 const box={x:b.x*node.w,y:b.y*node.h,w:b.w*node.w,h:b.h*node.h};
 if(node.originalPrice&&['spec','original'].includes(key)){
  const s=node.regions?.spec||defaults.spec,o=node.regions?.original||defaults.original;
  if(s.x<o.x+o.w&&s.x+s.w>o.x&&s.y<o.y+o.h&&s.y+s.h>o.y){
   const top=Math.min(s.y,o.y)*node.h,bottom=Math.max(s.y+s.h,o.y+o.h)*node.h,gap=Math.min(3,(bottom-top)*.1),height=(bottom-top-gap)/2;
   box.y=key==='spec'?top:top+height+gap;box.h=height;
  }
 }

 if(['name','spec','original'].includes(key)){
  const p=node.regions?.price||defaults.price,price={x:p.x*node.w,y:p.y*node.h,w:p.w*node.w,h:p.h*node.h},gap=Math.max(3,node.w*.02);
  if(box.y<price.y+price.h&&box.y+box.h>price.y&&box.x<price.x+price.w&&box.x+box.w>price.x){
   const left=price.x-gap-box.x,right=box.x+box.w-price.x-price.w-gap;
   if(Math.max(left,right)>=node.w*.1){if(left>=right)box.w=left;else{box.x=price.x+price.w+gap;box.w=right;}}
  }
 }
 return box;
}
export function alignProductText(node){
 const image=region(node,'image'),top=Math.min(.76,(image.y+image.h)/node.h+.02),height=.98-top;
 node.regions||={};
 Object.assign(node.regions,{name:{x:.02,y:top,w:.47,h:height*.4},spec:{x:.02,y:top+height*.43,w:.47,h:height*.22},original:{x:.02,y:top+height*.73,w:.47,h:height*.22},price:{x:.51,y:top,w:.47,h:height}});
}

export function arrangeRetail(project,w,h){
 const nodes=project.nodes.filter(n=>n.type==='product'),theme=themeOf(project),template=project.retailRows||theme.rows;
 if(nodes.length>template.reduce((a,b)=>a+b,0))throw new Error('商品超出模板格數，請增加每行格數');
 // 商品不足時平均分配各行，避免最後一行只剩一兩件；行高按版式（Hero 行較高）。
 const counts=balancedRows(template,nodes.length),allWeights=project.retailRowHeights||theme.heights||template.map(()=>1);
 const weights=counts.map((_,i)=>allWeights[i]??1),sum=weights.reduce((a,b)=>a+b,0);
 const left=w*.035,gap=w*.018,top=h*.162,bottom=h*footerTop(project)-gap,available=bottom-top-gap*(counts.length-1);
 let start=0,y=top;
 counts.forEach((count,row)=>{const cardW=(w-2*left-gap*(count-1))/count,cardH=available*weights[row]/sum;
  for(let col=0;col<count&&start<nodes.length;col++,start++){
   const n=nodes[start];if(n.locked)continue;
   const fontSize=n.cardStyle==='retail'&&n.w?n.fontSize*cardW/n.w:Math.min(cardW*.06,w*.015);
   Object.assign(n,{cardStyle:'retail',fontSize,x:left+col*(cardW+gap),y,w:cardW,h:cardH});
   if(n.priceShape===undefined)n.priceShape=theme.heroBurst&&row===0&&counts.length>1&&count<counts[1]?'arch':'';
  }
  y+=cardH+gap;
 });
}
export function retailPageErrors(project){
 const rows=project.retailRows||themeOf(project).rows,heights=project.retailRowHeights||themeOf(project).heights||rows.map(()=>1);
 if(!Array.isArray(rows)||!rows.length||rows.length>5||rows.some(n=>!Number.isInteger(n)||n<1||n>6)||!Array.isArray(heights)||heights.length!==rows.length||heights.some(n=>!Number.isFinite(n)||n<.2||n>3))return ['每行格數或行高設定無效'];
 return project.template==='retail'&&project.nodes.filter(n=>n.type==='product').length>rows.reduce((a,b)=>a+b,0)?['商品數量超過模板格數']:[];
}
// Line-break units: a number with its unit (260g, 5.75oz, 26s) or a Latin word stays whole; CJK may break
// between any two characters; closing punctuation never starts a line and opening punctuation never ends one
// (also across a space, e.g. "x , y" or "$ 10"); a slash between two parts keeps them together (1/2, 330ml/罐).
const NO_START=/^[)\]}）】」』〉》，。、：；！？,.:;!?%·…\/／]/u,NO_END=/[(\[{（【「『〈《$＄\/／]$/u,NO_END_ACROSS_SPACE=/[(\[{（【「『〈《$＄]$/u;
export function wrapTokens(line){
 const tokens=String(line).match(/[A-Za-z0-9À-ɏ][A-Za-z0-9À-ɏ.,'’&+\-×]*[A-Za-z0-9À-ɏ%]|[A-Za-z0-9À-ɏ]|\s+|./gsu)||[];
 const out=[];
 for(const token of tokens){
  const last=out.at(-1),afterSpace=last!==undefined&&!last.trim()&&out.length>=2;
  if(!token.trim()){out.push(token);continue;}
  if(afterSpace&&(NO_START.test(token)||NO_END_ACROSS_SPACE.test(out.at(-2)))){out.pop();out[out.length-1]+=last+token;continue;}
  if(last!==undefined&&last.trim()&&(NO_START.test(token)||NO_END.test(last))){out[out.length-1]+=token;continue;}
  out.push(token);
 }
 return out;
}
// Rows of text for a box width (shared by both renderers and the auto-replace planner).
export function wrapLines(value,width,font,family,weight,measure,autoFit=true){
 const rows=[];
 for(const line of String(value).split('\n')){let row='';for(const token of wrapTokens(line)){
  if(row&&measure(row+token,font,family,weight)>width){rows.push(row.trimEnd());row='';}  // break here; a space at the break disappears
  if(!row&&!token.trim())continue;  // no leading spaces
  // A word wider than the whole box: autoFit shrinks the font instead; without autoFit split it by character.
  if(!row&&!autoFit&&measure(token,font,family,weight)>width){for(const ch of token){if(row&&measure(row+ch,font,family,weight)>width){rows.push(row);row='';}row+=ch;}continue;}
  row+=token;
 }rows.push(row.trimEnd());}
 return rows;
}
// 價格各部分（$、整數、小數、區間、件數）及總寬；排文字前亦用來預留價格寬度。
// 價格區間的「–」：橫線中心對齊數字高度的中間（en dash 約在基線上 0.27 字高），不貼近底部。
const DASH_AXIS=.27;
const dashTop=(digitSize,dashSize,family)=>(TEXT_BASELINE-capHeight(family)/2)*digitSize-(TEXT_BASELINE-DASH_AXIS)*dashSize;
function priceModel(node,label,boxH,measure){
 const retail=node.cardStyle==='retail',totalCents=cents(node.price);
 const amount=retail||node.price2?label.main:(totalCents?cash(totalCents):'待填');
 const average=retail&&label.average;
 // 標準規格（priceStandard）：各部分比例及字體按設計稿；平均價可用另一字號；只壓窄寬度。
 const std=node.priceStandard||null,priceFamily=std?.family||retailFonts.price,ratio={dollar:std?.dollar??.34,decimal:std?.decimal??.47,label:std?.averageLabel??.21};
 const desired=(std&&average&&std.average)||node.priceFontSize||(retail?boxH*.65:Math.min(42,node.h*.12));
 const big=node.priceAutoFit===false?desired:Math.min(desired,boxH*(average?.69:.85));
 // 價錢強調（按設計師）：整數大字，小數小字貼底（$6.3 的 6 大、.3 小）；價格區間每個數字各自如此。
 // 標準規格對齊（按 Fabric 固定基線計算）：貼底＝與整數同一基線；上標＝數字頂部與整數頂部齊平（A2 小數）。
 const bottom=size=>TEXT_BASELINE*(big-size),topAligned=size=>(TEXT_BASELINE-capHeight(priceFamily))*(big-size);
 const decimalSize=big*ratio.decimal,decimalTop=!std?big*.48:std.decimalAlign==='top'?topAligned(decimalSize):bottom(decimalSize);
 const digits=value=>{const [integer,fraction]=value.split('.');return [{text:integer,size:big,top:0},...(fraction?[{text:'.'+fraction,size:decimalSize,top:decimalTop}]:[])];};
 const dollarSize=big*ratio.dollar;
 const runs=[{text:'$',size:dollarSize,top:std?.dollarAlign==='bottom'?bottom(dollarSize):0},...amount.split('–').flatMap((value,i)=>[...(i?[{text:'–',size:big*.6,top:dashTop(big,big*.6,priceFamily)}]:[]),...digits(value)])];
 if(!retail&&node.quantity>1)runs.push({text:` / ${node.quantity}件`,size:big*.34,top:big*.6,font:retailFonts.sans});
 // 「平均每件」位置：A3 在「$」下方（「$」後留空位）；A2 在「$」左邊（價格前留出兩字寬）。
 const labelBefore=std?.layout==='a2',reserve=average?(labelBefore?big*(ratio.label*2+.06):big*.35):0;
 const total=runs.reduce((sum,r)=>sum+measure(r.text,r.size,r.font||priceFamily,800),0)+reserve;
 return {retail,amount,average,std,priceFamily,ratio,big,runs,reserve,labelBefore,total};
}
// 圓拱平底價牌：細灰／白邊、窄身紅字、小數上標，價格由 offer 保留完整區間。
function archPrice(node,box,label,measure){
 const w=box.w,h=Math.min(box.h,w*.70),x=box.x,y=box.y+box.h-h;
 const edge=Math.min(w,h)*.025;
 const out=[{type:'rect',part:'price',shape:'arch',x,y,w,h,color:'#dedede'},
  {type:'rect',part:'price',shape:'arch',x:x+edge,y:y+edge,w:w-2*edge,h:h-2*edge,color:'#ffffff'},
  {type:'rect',part:'price',shape:'arch',x:x+2*edge,y:y+2*edge,w:w-4*edge,h:h-4*edge,color:'#ffe500'}];
 // 手動設定的字號優先（不超過價牌可容納的高度）；未設定時按價牌高度。
 const family=node.priceStandard?.family||retailFonts.price,fit=h*.82,big=node.priceSizeSet&&node.priceFontSize>0?Math.min(node.priceFontSize,fit):fit;
 const runs=[{text:'$',k:.48,bottom:true},...label.main.split('–').flatMap((value,i)=>{
  const [integer,fraction]=value.split('.');
  return [...(i?[{text:'–',k:.40,dash:true}]:[]),{text:integer,k:1},...(fraction?[{text:'.'+fraction,k:.48}]:[])];
 })];
 const width=runs.reduce((sum,r)=>sum+measure(r.text,big*r.k,family,800),0);
 const sx=Math.min(.62,w*.80/Math.max(1,width)),baseline=y+h*.89;
 let left=x+(w-width*sx)/2;
 for(const r of runs){const size=big*r.k;
  out.push({type:'text',part:'price',primary:r.k===1,text:r.text,x:left,
   y:r.dash?baseline-TEXT_BASELINE*big+dashTop(big,size,family):baseline-TEXT_BASELINE*size-(r.bottom?0:capHeight(family)*(big-size)),
   size,sx,color:node.color||'#f11926',weight:800,family});
  left+=measure(r.text,size,family,800)*sx;
 }
 return out;
}
// Both renderers consume identical measured primitives, including line breaks.
export function retailText(node,measure){
 if(node.imageOnly)return [];
 let part=null,textRight=null;const out=[],add=(value,box,size,color,weight=400,options={})=>{
  const family=options.family||retailFonts[options.font||'sans'],lineHeight=options.lineHeight||1.15;
  let font=size,rows=[];const sq=options.squeeze||null;
  const wrap=()=>{rows=sq?squeezeRows(value,box.w,font,family,weight,measure,sq):wrapLines(value,box.w,font,family,weight,measure,options.autoFit!==false);};
  wrap();while(!sq&&options.autoFit!==false&&(rows.length*font*lineHeight>box.h||rows.some(t=>measure(t,font,family,weight)>box.w))&&font>1){font*=.95;wrap();}
  rows.forEach((line,i)=>{const natural=measure(line,font,family,weight),sx=sq?Math.max(MIN_TEXT_SCALE_X,Math.min(sq,box.w/Math.max(1,natural))):1,width=natural*sx,x=box.x+(options.align==='right'?box.w-width:options.align==='center'?(box.w-width)/2:0);out.push({type:'text',part,clip:options.autoFit===false?null:{...box},text:line,x,y:box.y+i*font*lineHeight,size:font,color,weight,family,strike:options.strike,...(sq?{sx}:{})});});
 };
 // 設計師版式：名稱、規格、原價由上而下緊接排成一段（同一字號、深色），不按固定格位留空。
 // 只用於零售商品卡且三個文字區都未手動拖動時；字太多時三段一起等比縮小。
 const textParts=[['name',productNameText(node)],['spec',node.spec],['original',originalLabel(node)]];
 if(node.cardStyle==='retail'&&!textParts.some(([key])=>node.regions?.[key])){
  let column=region(node,'name');const end=Math.max(...textParts.map(([key])=>{const b=region(node,key);return b.y+b.h;})),height=end-column.y;
  // 標準規格：字高固定、預設橫向縮放（如 90%）；單行仍太寬時只壓窄該行，不縮小字號。
  // 行序固定：品牌 1 行 → 名稱最多 2 行 → 規格 1 行 → 原價 1 行，缺少的行由下面順延。
  const squeeze=Number.isFinite(node.textScaleX)?node.textScaleX:null;textRight=column.x;
  // 先預留價格寬度（按設計稿常見的 86% 橫向比例）：價格較寬時文字欄收窄，名稱改排兩行，不讓價格擠出商品卡。
  if(squeeze&&node.priceStandard&&!node.regions?.price){const need=priceModel(node,offer(node),region(node,'price').h,measure).total*.86;column={...column,w:Math.max(node.w*.36,Math.min(column.w,node.w-need-node.w*.03-column.x))};}
  const named=squeeze?(({brand,title})=>[['name',brand],['name',title,'title'],['spec',node.spec],['original',originalLabel(node)]])(splitBrand(node)):textParts;
  const parts=named.filter(([,value])=>String(value||'').trim()).map(([key,value,role])=>{const style=node.textStyles?.[key]||{};return {key,value:String(value),role,style,size:style.size||node.fontSize||node.w*.047,lineHeight:style.lineHeight||1.25,weight:style.bold?700:400,family:retailFonts[style.font||'sans']};});
  let k=1,laid;
  const lay=()=>{let y=column.y;laid=parts.map(p=>{const fit=p.style.autoFit!==false,size=fit?p.size*k:p.size,rows=squeeze?(p.role==='title'?titleRows(p.value,column.w,size,p.family,p.weight,measure,squeeze):[p.value.replace(/\s*\n\s*/g,' ').trim()]):wrapLines(p.value,column.w,size,p.family,p.weight,measure,fit),top=y;y+=rows.length*size*p.lineHeight;return {...p,size,rows,top};});return y-column.y;};
  while(lay()>height+.01&&k>.3&&parts.some(p=>p.style.autoFit!==false))k*=.95;
  for(const p of laid){
   const strike=p.key==='original'&&node.originalStrike;
   p.rows.forEach((line,i)=>{let size=p.size;while(!squeeze&&p.style.autoFit!==false&&measure(line,size,p.family,p.weight)>column.w&&size>1)size*=.95;
    const natural=measure(line,size,p.family,p.weight),sx=squeeze?Math.max(MIN_TEXT_SCALE_X,Math.min(squeeze,column.w/Math.max(1,natural))):1,width=natural*sx,x=column.x+(p.style.align==='right'?column.w-width:p.style.align==='center'?(column.w-width)/2:0);textRight=Math.max(textRight,x+width);
    out.push({type:'text',part:p.key,clip:{x:column.x,y:column.y,w:column.w,h:height},text:line,x,y:p.top+i*p.size*p.lineHeight,size,color:p.style.color||'#231f20',weight:p.weight,family:p.family,strike,...(squeeze?{sx}:{})});});
  }
 }
 else for(const [key,value] of textParts){
  part=key;const style=node.textStyles?.[key]||{},box=region(node,key);
  if(key==='original'&&node.cardStyle!=='retail'&&!node.originalPrice)continue;
  add(value,box,style.size||(node.cardStyle==='retail'?(node.fontSize||node.w*.047):Math.min(node.fontSize,node.h*.052)*(key==='spec'?.8:1)),style.color||(key==='spec'?'#737769':'#343434'),style.bold?700:node.cardStyle!=='retail'&&key==='name'&&style.bold!==false?500:400,{...style,strike:key==='original'&&node.originalStrike,squeeze:Number.isFinite(node.textScaleX)?node.textScaleX:null});
 }
 part='price';
 let box=region(node,'price');const label=offer(node),color=node.color||'#f11926';
 // 標準規格：價格緊接文字最右端（設計稿做法），限於卡寬 30%–58% 開始；價格區手動拖動過則不變。
 if(node.priceStandard&&textRight!==null&&!node.regions?.price){const x=Math.min(node.w*.58,Math.max(node.w*.3,textRight+node.w*.03));box={...box,x,w:node.w-x};}
 if(node.cardStyle==='retail'&&node.priceShape==='arch'&&!label.average){out.push(...archPrice(node,box,label,measure));if(node.badge){part=null;const s=node.w*.16;out.push({type:'rect',x:0,y:0,w:s,h:s*1.12,color:'#f11926'});add(node.badge,{x:2,y:2,w:s-4,h:s},s*.65,'#fff',800,{align:'center'});}return out;}
 const {retail,average,std,priceFamily,ratio,big,runs,reserve,labelBefore,total}=priceModel(node,label,box.h,measure);
 // 紅底組合價：「$」及「件」小字，「39.9/2」大字，置中並按色帶寬度縮放（設計師版「$39.9/2件」）。
 const bundleRuns=(text,strip)=>{
  // 標準規格字體：「$」「件」MHeiHK-XBold，數字用價格字體（A3 Arial-Bold、A2 URW DIN）；三者同一基線。
  const m=/^\$(.*?)(件)$/.exec(text),size=strip.h*.83,sans=retailFonts.sans,symbol=std?.labelFamily||sans,number=std?priceFamily:sans;
  const parts=m?(std?[{text:'$',k:std.bundleDollar,family:std.bundleDollarFont==='price'?number:symbol},{text:m[1],k:1,family:number},{text:m[2],k:std.bundleUnit,family:symbol}].map(r=>({...r,lift:TEXT_BASELINE*(1-r.k)}))
   :[{text:'$',k:.55,lift:.36,family:sans},{text:m[1],k:1,lift:0,family:sans},{text:m[2],k:.62,lift:.3,family:sans}]):[{text,k:1,lift:0,family:std?number:sans}];
  const width=parts.reduce((sum,r)=>sum+measure(r.text,size*r.k,r.family,800),0),scale=Math.min(1,(strip.w*(std?.strip==='slant'?.86:1)-4)/width);
  let x=strip.x+(strip.w-width*scale)/2+(std?.strip==='slant'?strip.h*.12:0);const y=strip.y+strip.h*.06;
  for(const r of parts){const sz=size*r.k*scale;out.push({type:'text',part:'price',clip:{...strip},text:r.text,x,y:y+size*scale*r.lift,size:sz,color:'#ffffff',weight:800,family:r.family});x+=measure(r.text,sz,r.family,800);}
 };
 // 標準規格：先只壓窄（最窄 55%）；仍放不下才等比縮小，價格永不超出商品卡。
 const fit=box.w/total,scale=std?Math.min(1,fit/MIN_PRICE_SCALE_X):node.priceAutoFit===false?1:Math.min(1,fit),height=big*scale,sx=std?Math.max(MIN_PRICE_SCALE_X,Math.min(1,fit)):1;
 let x=box.x+(labelBefore?reserve*scale*sx:0);
 const texts=runs.map((r,i)=>{const t={type:'text',part:'price',primary:i===1,text:r.text,x,y:box.y+r.top*scale,size:r.size*scale,color,weight:800,family:r.font||priceFamily,...(sx!==1?{sx}:{})};x+=measure(r.text,r.size,r.font||priceFamily,800)*scale*sx;if(i===0&&!labelBefore)x+=reserve*scale*sx;return t;});
 // 價牌形狀：黃色爆炸星以實際價錢為中心（組合價時只包住上方大字，不壓到紅底總價），四周留邊並限在商品卡內。
 if(retail&&['burst','arch'].includes(node.priceShape)){
  const bottom=average?(std?box.y+height*(TEXT_BASELINE+.07):box.y+box.h*.72):box.y+height;
  // 有紅底組合價時，形狀以紅底色帶為中心、與色帶同寬（色帶按整個價格區域畫）；否則以價錢文字為中心。
  // 以前一律按文字寬度置中：文字比價格區域窄時，黃色形狀偏向左邊，與下方紅底色帶對不齊。
  const textW=Math.max(1,x-box.x),cw=average?Math.max(textW,box.w):textW,ch=Math.max(1,bottom-box.y),cx=box.x+(average?box.w:textW)/2,cy=box.y+ch/2;
  if(node.priceShape==='arch'){
   // 圓拱平底：底邊貼着紅底總價（單價時貼着價錢底部），向上留高；價錢落在圓拱下方較闊的部分。
   const w=Math.min(average?cw:cw*1.5,2*Math.min(cx,node.w-cx)),h=Math.min(ch*1.5,bottom);
   out.push({type:'rect',shape:'arch',part:'price',x:cx-w/2,y:bottom-h,w,h,color:'#ffe500'});
  }else{
   const w=Math.min(average?cw*1.1:cw*1.35,2*Math.min(cx,node.w-cx)),h=Math.min(ch*(average?1.35:1.55),2*Math.min(cy,node.h-cy));
   out.push({type:'rect',shape:node.priceShape,part:'price',x:cx-w/2,y:cy-h/2,w,h,color:'#ffe500'});
  }
 }
 out.push(...texts);
 // 標準：紅底標籤緊貼價格基線下方（設計稿約 0.07／0.47 倍字號）。
 if(average){add('平均\n每件',{x:box.x,y:box.y+height*.39,w:big*.52*scale,h:height*.61},big*ratio.label*scale,color,800,std?{family:std.labelFamily}:{});const strip=std?{x:box.x,y:box.y+height*(TEXT_BASELINE+.07),w:box.w,h:height*.47}:{x:box.x,y:box.y+box.h*.72,w:box.w,h:box.h*.28};out.push({type:'rect',part:'price',...strip,color,...(std?.strip?{shape:std.strip}:{})});bundleRuns(label.bundle,strip);}
 if(node.badge){part=null;const s=node.w*.16;out.push({type:'rect',x:0,y:0,w:s,h:s*1.12,color:'#f11926'});add(node.badge,{x:2,y:2,w:s-4,h:s},s*.65,'#fff',800,{align:'center'});}
 return out;
}
// 紅底組合價標籤形狀（相對左上角）：A3 左上圓角、A2 左邊斜角。
export function shapePath(p){
 // 圓拱平底：控制點全在外框內（貝塞爾曲線必落在控制點範圍內），圓拱不會超出價牌及商品卡。
 if(p.shape==='arch')return `M ${p.w*.04} ${p.h} C 0 ${p.h*.42} ${p.w*.12} 0 ${p.w*.5} 0 C ${p.w*.88} 0 ${p.w} ${p.h*.42} ${p.w*.96} ${p.h} Z`;
 // 黃色爆炸星（設計稿 Hero 價牌）：外框內 28 個尖角，尖角深度約 9%。
 if(p.shape==='burst'){const n=28,rx=p.w/2,ry=p.h/2,points=[];
  for(let i=0;i<n*2;i++){const a=Math.PI*i/n-Math.PI/2,k=i%2?.91:1;points.push(`${(rx+Math.cos(a)*rx*k).toFixed(2)} ${(ry+Math.sin(a)*ry*k).toFixed(2)}`);}
  return `M ${points.join(' L ')} Z`;}
 if(p.shape==='rounded'){const r=Math.min(p.h*.3,p.w/4);return `M ${r} 0 L ${p.w} 0 L ${p.w} ${p.h} L 0 ${p.h} L 0 ${r} Q 0 0 ${r} 0 Z`;}
 if(p.shape==='slant'){const s=p.h*.28;return `M 0 0 L ${p.w} 0 L ${p.w} ${p.h} L ${s} ${p.h} Z`;}
 return `M 0 0 L ${p.w} 0 L ${p.w} ${p.h} L 0 ${p.h} Z`;
}
export function canvasPrimitives(ctx,items){
 for(const p of items){ctx.fillStyle=p.color;if(p.type==='rect'){if(p.shape){ctx.save();ctx.translate(p.x,p.y);ctx.fill(new Path2D(shapePath(p)));ctx.restore();}else ctx.fillRect(p.x,p.y,p.w,p.h);continue;}
  if(p.type==='ellipse'){ctx.beginPath();ctx.ellipse(p.x+p.w/2,p.y+p.h/2,p.w/2,p.h/2,0,0,Math.PI*2);ctx.fill();continue;}
  ctx.save();if(p.clip){ctx.beginPath();ctx.rect(p.clip.x,p.clip.y,p.clip.w,p.clip.h);ctx.clip();}
  // 與 Fabric 相同：基線在字號 0.879 處（不按個別字體的 ascent），兩個渲染器位置一致。
  ctx.font=`${p.weight} ${p.size}px ${p.family}`;ctx.textBaseline='alphabetic';ctx.translate(p.x,p.y);if(p.sx)ctx.scale(p.sx,1);ctx.fillText(p.text,0,p.size*TEXT_BASELINE);  // sx：標準規格的橫向縮放
  if(p.strike){ctx.strokeStyle=p.color;ctx.lineWidth=Math.max(.7,p.size*.05);ctx.beginPath();ctx.moveTo(0,p.size*.55);ctx.lineTo(ctx.measureText(p.text).width,p.size*.55);ctx.stroke();}
  ctx.restore();
 }
}
export function canvasMeasure(ctx){return (text,size,family,weight)=>{ctx.font=`${weight} ${size}px ${family}`;return ctx.measureText(text).width;};}
