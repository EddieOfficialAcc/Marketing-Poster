import {defaultProject,uid} from './model.js';
import {RETAIL_THEMES} from './poster-themes.js';
import {STANDARD_SPECS} from './standard-specs.js';
export function newProject(previous,{name='',template='retail',theme='value',keepAssets=true}={}){
 if(!['clean','retail','membership','promotion'].includes(template))throw new Error('請選擇有效模板');
 const next=defaultProject();next.archiveCampaignId=uid();next.step=1;next.template=template;
 next.campaign.name=name.trim().slice(0,100)||'新建營銷活動';
 if(keepAssets)for(const key of ['products','icons','backgrounds'])next[key]=keptAssets(previous[key]||[]).map(asset=>({...asset,aliases:asset.aliases?[...asset.aliases]:undefined}));
 if(keepAssets)next.deletedSampleIds=[...(previous.deletedSampleIds||[])];
 if(template==='retail'){const t=RETAIL_THEMES[theme]||RETAIL_THEMES.value;next.retailTheme=RETAIL_THEMES[theme]?theme:'value';next.retailRows=[...t.rows];next.retailRowHeights=[...t.heights];next.retailTerms='';const spec=STANDARD_SPECS[next.retailTheme];if(spec)next.page={...spec.page};}
 return next;
}

// 新項目沒有舊畫布：從素材庫移除（libraryHidden，只因舊卡片仍在使用而保留）的圖片不帶過去，
// 否則素材庫看似空白卻已佔滿 100 張名額。可見的透明底圖所需的原圖（originalAssetId）仍保留。
function keptAssets(assets){
 const byId=new Map(assets.map(a=>[a.id,a])),keep=new Set();
 for(const a of assets){if(a.libraryHidden)continue;for(let c=a;c&&!keep.has(c.id);c=byId.get(c.originalAssetId))keep.add(c.id);}
 return assets.filter(a=>keep.has(a.id));
}

export function newProjectFromPoster(previous,asset,{width,height},{name,keepAssets=true}={}){
 if(!asset?.imageUrl||!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0)throw new Error('底圖資料不完整');
 const next=newProject(previous,{name:name||asset.name.replace(/\.[^.]+$/,'').slice(0,60),keepAssets});
 next.backgrounds=uniqueBackgrounds(next.backgrounds);
 const existing=next.backgrounds.find(b=>b.imageUrl===asset.imageUrl);
 if(existing)asset=existing;
 if(!next.backgrounds.some(b=>b.id===asset.id)&&next.backgrounds.length>=20)throw new Error('底圖素材庫已滿，請先移除不用的底圖');
 if(!next.backgrounds.some(b=>b.id===asset.id))next.backgrounds.push({...asset});next.backgroundId=asset.id;
 next.template='custom';next.background=asset.imageUrl;
 next.posterReuse={width,height,masks:[],mode:'replace',prepared:false};
 next.page={width,height,unit:'px',dpi:150};next.flowVersion=2;next.step=1;
 return next;
}

export function uniqueBackgrounds(assets=[]){
 const seen=new Set();return assets.filter(a=>{if(!a.imageUrl||seen.has(a.imageUrl))return false;seen.add(a.imageUrl);return true;});
}
export function backgroundChoices(assets=[]){
 const unique=uniqueBackgrounds(assets),counts=new Map(),indices=new Map();
 for(const a of unique)counts.set(a.name,(counts.get(a.name)||0)+1);
 return unique.map(a=>{const i=(indices.get(a.name)||0)+1;indices.set(a.name,i);return {...a,label:counts.get(a.name)>1?`${a.name}（版本 ${i}）`:a.name};});
}
