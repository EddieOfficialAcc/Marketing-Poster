// 商品名稱 → 海報「品牌」行與「名稱」行（按設計師做法）。
// 例：「DOUTOR 極無糖咖啡 260g／DOUTOR 極牛奶咖啡 260g」→ 品牌 DOUTOR，名稱「極無糖咖啡/ 極牛奶咖啡」（容量已在規格行）。
// 已知品牌（中文品牌與名稱之間常無空格，如「瑞士蓮朱古力」）取自設計師海報 POP-4515、POP-4534 及活動表。
export const KNOWN_BRANDS=['Chateau LE TERTRE DE CAUSSAN','MILK LAND Hokkaido','MORITA TOWN','Ritter Sport','Zhen Dian',
 '星巴克','金安記','安慕希','瑞士蓮','費列羅','麥提莎','尊尼獲加','格蘭菲迪','三得利','奔富','松尾','奈雪','香味','獅威','泰象',
 'Kalbarri','PANDO','CIRIO','NOKCHAWON','Indomie','Familie','DOUTOR','luckin','Meiji','Buheisaku','Pringles','Delicious','LAYS'];
const CJK=/[㐀-鿿豈-﫿]/u;
// 名稱尾部的容量／件數（已顯示在規格行），如 260g、300ml、26s、5.75oz、200克、750毫升。
const SIZE=/\s*[（(]?\s*\d+(?:\.\d+)?\s*(?:kg|g|ml|mL|l|L|oz|s|克|公斤|毫升|公升|升)(?:\s*[x×]\s*\d+\s*\S{0,2})?\s*[）)]?\s*$/u;
const escape=t=>t.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
function startsWithBrand(text,brand){return new RegExp(`^${escape(brand)}(?=$|[\\s/／]|${CJK.source})`,'iu').test(text);}
function detectBrand(text){
 const known=[...KNOWN_BRANDS].sort((a,b)=>b.length-a.length).find(b=>startsWithBrand(text,b));
 if(known)return text.slice(0,known.length);
 // 開頭英文（可多字），其後接空格或中文：DOUTOR、Ritter Sport、Chateau LE TERTRE DE CAUSSAN、Nespresso咖啡。
 const latin=/^([A-Za-zÀ-ɏ][A-Za-zÀ-ɏ0-9.'’&+\-]*(?:\s+[A-Za-zÀ-ɏ][A-Za-zÀ-ɏ0-9.'’&+\-]*)*)\s*(?=[㐀-鿿])/u.exec(text);
 if(latin)return latin[1];
 // 開頭 2–6 個中文字後接空格，且後面不是容量數字：金安記 黑胡椒牛肉。
 const cjk=/^([㐀-鿿]{2,6})\s+(?!\d)\S/u.exec(text);
 return cjk?cjk[1]:'';
}
// 自訂版式保留名稱中的換行及規格，只將明確填寫的品牌獨立成行。
export function productNameText(node){
 const name=String(node.name||'').trim(),brand=String(node.brand||'').trim();
 if(!brand)return name;
 const title=startsWithBrand(name,brand)?name.slice(brand.length).trim():name;
 return [brand,title].filter(Boolean).join('\n');
}
export function splitBrand(node){
 const raw=String(node?.name||''),field=String(node?.brand||'').trim();
 const flat=raw.replace(/\s*\n\s*/g,' ').replace(/\s+/g,' ').trim();
 if(!flat)return {brand:field,title:''};
 const variants=flat.split(/\s*[／/]\s*/).filter(Boolean);
 const brand=field||detectBrand(variants[0]);
 const strip=v=>{let t=v;if(brand&&startsWithBrand(t,brand))t=t.slice(brand.length).trim();if(String(node?.spec||'').trim())t=t.replace(SIZE,'').trim();return t;};
 const parts=[...new Set(variants.map(strip).filter(Boolean))];
 // 只有品牌、沒有其他名稱時，不重複顯示。
 return {brand,title:parts.join('/ ')};
}
