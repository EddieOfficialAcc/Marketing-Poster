import {sizeInfo} from './sizing.js';
import {themeOf,termsText,dateRange,SLOGAN_ART,RETAIL_FOOTER_TOP,regionLogo,REGIONS,needsAlcoholWarning,MACAU_ALCOHOL_WARNING,ALCOHOL_STRIP,footerTop} from './poster-themes.js';

// Shared geometry for the Fabric and compatibility renderers.
export function cleanTemplateElements(project){
 if(project.template==='retail')return retailTemplateElements(project);
 const {w,h}=sizeInfo(project),s=Math.min(w/900,h/1100),sx=w/900;
 const footer=h-90*s-39; // Keep campaign details above the export status strip.
 const text=(value,x,y,width,size,color,weight=400,lines=1)=>({type:'text',value,x:x*sx,y,w:width*sx,h:size*s*1.3*lines,font:size*s,color,weight,lines});
 return [
  {type:'rect',x:0,y:0,w,h:154*s,color:'#e72932'},
  text('友好 Buy',40,28*s,430,51,'#fff1cc',800),text('感謝祭',510,25*s,350,69,'#fff',900),
  text(project.campaign.name,42,104*s,816,23,'#fff',600),
  {type:'rect',x:0,y:footer,w,h:90*s,color:'#e72932'},
  text('優品360',35,footer+14*s,300,31,'#fff',800),
  text(`${project.campaign.start||'日期待填'} — ${project.campaign.end||'日期待填'}`,390,footer+12*s,475,16,'#fff'),
  text(project.campaign.stores||'適用門店待確認',390,footer+38*s,475,12,'#fff',400,2),
 ];
}
export function restoreTemplateSnapshot(project){
 if(['membership','promotion'].includes(project.template)&&project.templateImage){
  project.background=project.templateImage;project.template='custom';
 }
 delete project.templateImage;
 return project;
}

// 恒常海報（設計師版式）：頂部橫幅、底色、商品白卡、底部品牌標語＋活動日期＋條款＋正式 Logo＋海報編號。
export function retailTemplateElements(project){
 const {w,h}=sizeInfo(project),theme=themeOf(project),footer=h*RETAIL_FOOTER_TOP,fh=h-footer;
 const out=[{type:'rect',x:0,y:0,w,h,color:theme.bg}];
 // 自訂底圖（市場部上傳整張海報底圖）：取代版式的底色、商品區及頂部橫幅；底部條款、Logo 照常按資料產生。
 const custom=project.retailBackground;
 if(custom)out.push({type:'image',src:custom,x:0,y:0,w,h});
 if(theme.panel&&!custom)out.push({type:'rect',x:w*.023,y:h*.113,w:w*.954,h:footer-h*.113,color:theme.panel});
 if(theme.cards){const pad=w*.006;for(const n of project.nodes.filter(n=>n.type==='product'))out.push({type:'rect',x:n.x-pad,y:n.y-pad,w:n.w+pad*2,h:n.h+pad*2,color:'#ffffff'});}
 if(!custom)out.push({type:'image',src:project.retailHeaderCustom&&project.retailHeader||theme.header,x:0,y:0,w,h:h*.15});
 out.push({type:'rect',x:0,y:footer,w,h:fh,color:'#ed1c24'});
 if(needsAlcoholWarning(project)){const top=h*footerTop(project),sh=h*ALCOHOL_STRIP;out.push({type:'rect',x:0,y:top,w,h:sh,color:'#ffffff'});out.push({type:'text',value:`•${MACAU_ALCOHOL_WARNING}`,x:w*.02,y:top+sh*.1,w:w*.96,h:sh*.85,font:sh*.3,color:'#222222',weight:700,lines:2});}
 const logo=regionLogo(project),place=(item,x,maxW,maxH,y)=>{const lw=Math.min(maxH*item.ratio,maxW),lh=lw/item.ratio;out.push({type:'image',src:item.logo,x,y:y+(maxH-lh)/2,w:lw,h:lh});return lw;};
 // 按設計師底部：左邊品牌賣點圖形（FoodVille 為「優品360 | Foodville」聯合 Logo）；中間小字條款（推廣期已在條款內）；右邊正式 Logo，海報編號直排貼右邊。
 let termsX=w*.527;
 if(logo.coBrand){
  const lh=fh*.6,y=footer+fh*.2,first=place(REGIONS.HK,w*.02,w*.14,lh,y);
  out.push({type:'rect',x:w*.02+first+w*.008,y:y+lh*.15,w:Math.max(1,w*.002),h:lh*.7,color:'#ffffff'});
  termsX=w*.02+first+w*.018+place(logo,w*.02+first+w*.018,w*.14,lh,y)+w*.03;
 }else{
  const sh=fh*SLOGAN_ART.rise,sw=Math.min(sh*SLOGAN_ART.ratio,w*.56);
  out.push({type:'image',src:SLOGAN_ART.src,x:0,y:h-sw/SLOGAN_ART.ratio,w:sw,h:sw/SLOGAN_ART.ratio});
  termsX=Math.max(termsX,sw*.96);
 }
 out.push({type:'text',value:termsText(project),x:termsX,y:footer+fh*.12,w:w*.82-termsX,h:fh*.8,font:fh*.1,color:'#ffffff',weight:400,lines:6});
 // 正式 Logo 自帶白底，按原圖比例放置（FoodVille 的聯合 Logo 已在左邊）。
 if(!logo.coBrand){const lw=Math.min(fh*.7*logo.ratio,w*.135);place(logo,w*.965-lw,lw,fh*.7,footer+fh*.15);}
 if(project.posterCode)out.push({type:'text',value:project.posterCode.includes('_')?project.posterCode:`${project.posterCode}_${theme.paper}`,x:w*.975,y:h-fh*.06,w:fh*.88,h:fh*.12,font:fh*.1,color:'#ffffff',weight:400,lines:1,angle:-90});
 return out;
}
