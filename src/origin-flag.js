// 產地國旗：每件商品可選一個產地（assets/flags 的內置國旗，圖內已含國家名），印在商品圖區右上角。
// 酒類及油類預設須標示產地；改價表「產地」欄可直接帶入（填國家名或代碼）。
import {imageRegion} from './auto-layout.js';
import {FLAG_WIDTH} from './icon-assets.js';
import {sizeInfo} from './sizing.js';
import {isAlcohol} from './poster-themes.js';

export const FLAGS=[['jp','日本'],['kr','韓國'],['th','泰國'],['my','馬來西亞'],['sg','新加坡'],['id','印尼'],['ph','菲律賓'],['vn','越南'],['cn','中國'],
 ['fr','法國'],['it','意大利'],['es','西班牙'],['pt','葡萄牙'],['de','德國'],['gb','英國'],['ie','愛爾蘭'],['nl','荷蘭'],['be','比利時'],['ch','瑞士'],['dk','丹麥'],
 ['pl','波蘭'],['us','美國'],['ca','加拿大'],['mx','墨西哥'],['cl','智利'],['ar','阿根廷'],['au','澳洲'],['nz','紐西蘭']].map(([code,name])=>({code,name}));
const ALIASES={韩国:'kr',南韓:'kr',泰国:'th',马来西亚:'my',印度尼西亞:'id',印度尼西亚:'id',菲律宾:'ph',越南:'vn',中国:'cn',法国:'fr',義大利:'it',意大利:'it',西班牙:'es',葡萄牙:'pt',
 德国:'de',英国:'gb',爱尔兰:'ie',荷兰:'nl',比利时:'be',瑞士:'ch',丹麦:'dk',波兰:'pl',美国:'us',加拿大:'ca',墨西哥:'mx',智利:'cl',阿根廷:'ar',澳大利亞:'au',澳大利亚:'au',澳洲:'au',
 新西蘭:'nz',新西兰:'nz',纽西兰:'nz',japan:'jp',korea:'kr','south korea':'kr',thailand:'th',malaysia:'my',singapore:'sg',indonesia:'id',philippines:'ph',vietnam:'vn',china:'cn',
 france:'fr',italy:'it',spain:'es',portugal:'pt',germany:'de',uk:'gb','united kingdom':'gb',england:'gb',scotland:'gb',ireland:'ie',netherlands:'nl',holland:'nl',belgium:'be',
 switzerland:'ch',denmark:'dk',poland:'pl',usa:'us','united states':'us',canada:'ca',mexico:'mx',chile:'cl',argentina:'ar',australia:'au','new zealand':'nz'};

// 改價表文字 → 國旗；認不出時返回 null（不猜）。
export function findFlag(value){
 const text=String(value||'').trim().toLowerCase();if(!text)return null;
 return FLAGS.find(f=>f.code===text||f.name===text)||FLAGS.find(f=>f.code===ALIASES[text])||null;
}
export const flagByCode=code=>FLAGS.find(f=>f.code===code)||null;
export const flagSrc=code=>`assets/flags/${code}.png`;

// 產地下拉選項。非酒類只在背後記下活動表的產地（originSuggested：不顯示國旗，但寫入最終 Excel 並與活動表比對），
// 「不顯示」不會清掉它；新表把產地清空時要選「不記產地」才真正刪除。
export const NO_ORIGIN='none';
export function originOptions(node){
 const kept=!node.origin&&(flagByCode(node.originSuggested)?.name||node.originSuggestedName);   // 國旗庫沒有的產地只有文字
 const safe=String(kept||'').replace(/[&<>"']/g,'');
 return `<option value="">${kept?`不顯示（仍記產地：${safe}）`:'不顯示'}</option>${kept?`<option value="${NO_ORIGIN}">不記產地（刪除 ${safe}）</option>`:''}`+
  FLAGS.map(f=>`<option value="${f.code}" ${node.origin===f.code?'selected':''}>${f.name}</option>`).join('');
}
// 套用下拉選項：選國旗＝顯示；不顯示＝拿掉國旗；不記產地＝連背後記下的產地一併刪除。
export function setOrigin(node,value){
 const flag=flagByCode(value);
 if(flag){node.origin=flag.code;node.originName=flag.name;return flag;}
 delete node.origin;delete node.originName;
 if(value===NO_ORIGIN){delete node.originSuggested;delete node.originSuggestedName;}
 return null;
}

const OIL=/(橄欖|欖|芥花籽?|粟米|葵花籽?|花生|菜籽|椰子|牛油果|芝麻|麻|食用|植物|玄米|米糠|葡萄籽|亞麻籽|茶籽|調和|山茶)油|\b(olive|canola|sunflower|vegetable|cooking|sesame|avocado|coconut|peanut|rice bran|grapeseed)\s+oil\b/i;
export const isOil=node=>node.type==='product'&&OIL.test(`${node.name||''} ${node.spec||''}`);
export const needsOrigin=node=>isAlcohol(node)||isOil(node);

// 國旗在商品卡內的位置（相對卡片左上角）：圖區右上角，大小按設計師海報（頁寬 3.6%），小卡按卡寬縮小。
export function flagBox(project,node){
 const {w:pageW}=sizeInfo(project),area=imageRegion(node),w=Math.min(pageW*FLAG_WIDTH,node.w*.2),h=w*350/330;
 return {x:area.x+area.w-w,y:area.y,w,h};
}
