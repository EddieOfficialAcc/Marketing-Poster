import {requestSignal} from './request-signal.js';
import {themeOf,isAlcohol} from './poster-themes.js';
import {autoLayoutPictures,layoutPictures,growPictures} from './composition.js';
import {readImage} from './products.js';
import { productNode, arrange, uid } from './model.js';
import {findFlag} from './origin-flag.js';
// 改價表「產地」→ 國旗；國旗庫沒有的國家（例如芬蘭）不加國旗，但保留採購填寫的產地文字，供核對及最終 Excel。
// 產地國旗只有酒類預設顯示；其他商品記下活動表的產地（originSuggested），預設不顯示，市場部可在右側一鍵選用。
export const originOf=row=>{
 const flag=findFlag(row.origin),typed=String(row.origin??'').trim();
 if(!flag)return typed?{originSuggestedName:typed}:{};
 const alcohol=isAlcohol({type:'product',name:`${row.name||''} ${row.category||''}`,spec:row.spec||''});
 return alcohol?{origin:flag.code,originName:flag.name}:{originSuggested:flag.code,originSuggestedName:flag.name};
};

// Rank only candidates already associated with this POS product, never unrelated images.
export function preferredCampaignImages(candidates,row={}){
 const normalized=value=>String(value??'').normalize('NFKC').trim().toLowerCase();
 const rank=asset=>{
  const filename=String(asset.filename||'').split(/[\\/]/).at(-1),stem=filename.replace(/\.[^.]+$/,'');
  const identifiers=[row.code,row.sku,row.productid,asset.sku,asset.externalId,...(asset.aliases||[])].filter(Boolean).map(normalized);
  const exact=identifiers.includes(normalized(stem));
  const category=String(asset.angle||asset.category||'').split(' · ')[0].trim();
  return [/\.png$/i.test(filename)?0:1,category==='街貨'||category==='街货'?0:1,exact?0:1,stem.length];
 };
 return [...candidates].sort((a,b)=>{
  const ar=rank(a),br=rank(b);for(let i=0;i<ar.length;i++)if(ar[i]!==br[i])return ar[i]-br[i];
  const ak=normalized(a.angle||a.filename||a.id),bk=normalized(b.angle||b.filename||b.id);
  return ak<bk?-1:ak>bk?1:String(a.id).localeCompare(String(b.id));
 });
}

export async function matchCampaign(rows, provider) {
  return Promise.all(rows.map(async source=>{
    const row={...source};for(const key of ['companion','companion3','companion4'])if(source[key])row[key]=(await matchCampaign([source[key]],provider))[0];
    // POS 查詢成功時只用 POS 圖片庫的候選（後端一定附上 libraryProducts，可為空）；
    // POS 無法連線時後端不附候選，改按商品編號或名稱匹配本機素材。
    if(row.libraryLookup||Array.isArray(row.libraryProducts)){
      const candidates=preferredCampaignImages(row.libraryProducts||[],row);
      const selected=candidates.find(p=>p.id===row.assetId)||candidates[0];
      return {...row,libraryProducts:candidates,assetId:selected?.id||'',matchStatus:selected?'matched':'missing'};
    }
    const match=await provider.resolve(row.sku||row.code||row.name);
    return {...row, assetId:match.status==='matched'?match.product.id:'', matchStatus:match.status};
  }));
}
// columns：活動表有哪些欄。有此欄而留空＝海報亦留空（與換表核對相同），不從素材補回規格或貨號。
export function applyCampaign(project, rows, filename = '', columns = []) {
  const blank=(row,key)=>columns.includes(key)&&!String(row[key]??'').trim();
  if(!rows.length||rows.length>18)throw new Error('一次支援 1–18 件商品（A2 最多 18 格）');
  if(rows.some(row=>row.code2&&(!row.companion?.assetId||!project.products.some(p=>p.id===row.companion.assetId))))throw new Error('請選擇第二件商品圖片');
  if(rows.some(r=>[3,4].some(i=>r['code'+i]&&!project.products.some(a=>a.id===r['companion'+i]?.assetId))))throw new Error('請選擇第三、第四件商品圖片');
  const assets=rows.map(row=>project.products.find(p=>p.id===row.assetId));
  if(assets.some(p=>!p))throw new Error('請為每一行選擇商品圖片');
  const nodes=rows.map((row,i)=>({...productNode(assets[i],i),...originOf(row),...(row.category?{category:row.category}:{}),name:row.name,...(row.brand?{brand:row.brand}:{}),sku:blank(row,'sku')?'':row.sku||assets[i].sku,spec:blank(row,'spec')?'':row.spec||assets[i].spec,price:row.price,quantity:row.quantity,...Object.fromEntries(['price2','originalPrice2','originalPrice','originalPriceMax','originalStrike','averageRounding','badge'].filter(key=>row[key]!==undefined).map(key=>[key,row[key]])),importedOffer:{filename,row:row.row,price:row.price,price2:row.price2,quantity:row.quantity}}));
  const first=rows[0];
  project.campaign={name:first.campaign,start:first.start,end:first.end,stores:first.stores};
  // 改價表指定「每行商品數」（例如 3、3、4）時按表排列；行數與版式相同則沿用版式行高，否則各行等高。
  if(project.template==='retail'&&first.layoutRows?.length){const heights=project.retailRowHeights||themeOf(project).heights||[];project.retailRows=[...first.layoutRows];project.retailRowHeights=heights.length===first.layoutRows.length&&first.layoutRows[0]>=first.layoutRows[1]?[...heights]
    :first.layoutRows.map((n,i)=>i===0&&first.layoutRows.length>1&&n<first.layoutRows[1]?1.45:1);}   // Hero 行（格數較少）放大
  // 超出版式格數：11–12 件改為每行 4 件；13–18 件用 A2 的 3/5/5/5 分行（市場部開啟任務時會先換 A2 版式）。
  else if(project.template==='retail'&&rows.length>(project.retailRows||themeOf(project).rows).reduce((a,b)=>a+b,0)){
    if(rows.length<=12){project.retailRows=[4,4,4];project.retailRowHeights=[1,1,1];}else{project.retailRows=[3,5,5,5];project.retailRowHeights=[1.25,1,1,1];}}
  project.nodes=nodes;arrange(project);
  nodes.forEach((node,i)=>attachCampaignPictures(node,rows[i],project.products,columns));
  growPictures(nodes,project.products);
}

// Snapshot only the selected server assets; never substitute a local asset by name.
export async function snapshotCampaignImages(project, rows, load = async remote => {
  const response=await fetch(remote.imageUrl,{signal:requestSignal(45000)});
  if(!response.ok)throw new Error('伺服器商品圖片讀取失敗，請檢查圖片掛載');
  return readImage(new File([await response.blob()],remote.filename,{type:'image/png'}));
}, onProgress = () => {}) {
  const products=new Map(project.products.map(p=>[p.id,p]));
  const selected=new Map();
  for(const row of rows.flatMap(row=>[row,...['companion','companion3','companion4'].map(k=>row[k]).filter(Boolean)])){
    const remote=(row.libraryProducts||[]).find(p=>p.id===row.assetId);
    if((row.productid||row.code||row.libraryLookup)&&row.libraryProducts?.length&&!remote)throw new Error(`商品 ${row.code||row.productid}：請選擇對應的伺服器圖片`);
    if(remote)selected.set(remote.id,remote);
  }
  if(new Set([...products.keys(),...selected.keys()]).size>100)throw new Error('素材庫超過 100 張，請刪除不需要的素材後再匯入');
  const queue=[...selected.values()];let cursor=0,completed=0,failure=null;
  onProgress(`正在下載商品圖片（0/${queue.length}）…`);
  await Promise.all(Array.from({length:Math.min(3,queue.length)},async()=>{
    while(!failure&&cursor<queue.length){
      const remote=queue[cursor++];
      try{
        products.set(remote.id,{...remote,imageUrl:await load(remote)});
        if(!failure)onProgress(`正在下載商品圖片（${++completed}/${queue.length}）…`);
      }catch(error){failure ||= new Error(`商品 ${remote.sku||remote.code||remote.name||remote.filename||remote.id} 圖片讀取失敗：${error.message}`,{cause:error});}
    }
  }));
  if(failure)throw failure;
  project.products=[...products.values()];
}

export function attachCampaignPictures(node,row,assets=[],columns=[]){
 if(![row.code2,row.code3,row.code4].some(Boolean)){
  // 單件商品也須把表上的貨號綁定圖片，避免最終 Excel 改用素材貨號。
  const sku=String(row.sku||row.code||'').trim();
  if(sku||(columns.includes('sku')&&!row.productid)){
   node.sku=sku;
   node.pictures=[{id:uid(),productId:node.productId,x:0,y:0,w:1,h:1,code:sku}];
  }
  return;
 }
 const members=[2,3,4].filter(i=>row['code'+i]).map(i=>row[i===2?'companion':'companion'+i]);
 if(members.some(r=>!r?.assetId))throw new Error('請選擇組內每件商品圖片');
 node.groupCodes=[row.code||row.sku,...[2,3,4].map(i=>row['code'+i]).filter(Boolean)];
 // 每張圖記下自己的商品編號：之後調換前後次序，最終 Excel 的編號仍跟着圖片，不會錯配。
 node.pictures=[row.assetId,...members.map(r=>r.assetId)].map((productId,i)=>({id:uid(),productId,x:0,y:0,w:1,h:1,...(node.groupCodes[i]?{code:String(node.groupCodes[i])}:{})}));
 if(row.price2){node.price2ProductId=row.companion.assetId;node.price2PictureId=node.pictures[1].id;}
 // Excel「擺法」欄有填寫就照填寫擺放；否則按商品形狀自動選擇。使用者可再在屬性欄切換。
 if(row.pictureLayout){layoutPictures(node,row.pictureLayout,assets);node.pictureLayoutChosen=true;}
 else autoLayoutPictures(node,assets);
}
