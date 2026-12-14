// 工作台的純函數（不碰 DOM，供 workflow.js 及測試使用）。
// 審批截止按香港日期計（香港沒有夏令時間，固定 UTC+8）：不論瀏覽器在哪個時區，顯示及保存都用同一日。
const HK_OFFSET=8*3600e3;
export function hkDate(value){if(!value)return '';const d=new Date(value);if(Number.isNaN(d.getTime()))return '';return new Date(d.getTime()+HK_OFFSET).toISOString().slice(0,10);}
export const hkEndOfDay=day=>day?`${day}T23:59:59+08:00`:'';
// 保存審批設定：日期未改動就不送 lockAt（伺服器保留原時間），避免只改審批人也改變截止時間；清空＝''（清除截止）。
export function lockAtChange(original,day){
 if(day===hkDate(original))return undefined;
 return day?hkEndOfDay(day):'';
}
// 狀態下拉只列目前分頁有的狀態；已不存在的選擇回到「所有狀態」，內部篩選須同步，否則列表被看不見的條件篩空。
export function statusFilter(items,wanted){
 const statuses=[...new Set(items.map(i=>i.status))];
 return {statuses,value:statuses.includes(wanted)?wanted:''};
}
// 活動「全部可印刷」：海報全部批核，且沒有仍待分配／確認的改價表（之後還會建立任務）。
export const activityDone=a=>!!a.done&&!(a.batches||[]).some(b=>b.status!=='confirmed');
// 活動時間篩選：填年份、月份（2027-02 或 2027-2）或日期時，按推廣期是否覆蓋該段時間（跨月進行中的活動亦算）；其他文字按原文比對。
export function periodMatches(item,value){
 const v=String(value).trim(),pad=n=>String(n).padStart(2,'0');let m,lo,hi;
 if((m=/^(\d{4})$/.exec(v)))[lo,hi]=[`${m[1]}-01-01`,`${m[1]}-12-31`];
 else if((m=/^(\d{4})[-/](\d{1,2})$/.exec(v)))[lo,hi]=[`${m[1]}-${pad(m[2])}-01`,`${m[1]}-${pad(m[2])}-31`];
 else if((m=/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(v)))lo=hi=`${m[1]}-${pad(m[2])}-${pad(m[3])}`;
 if(!lo||!item.start||!item.end)return `${item.start} ${item.end}`.includes(v);
 return item.start<=hi&&item.end>=lo;
}
// 按改價表的推廣期建議海報活動：只建議推廣期完全相同的活動。同一週有大周、FoodVille 大周及小周時，大周優先，其次小周；
// 改價表檔名註明 FoodVille／FV（不是「不包括FV」）時 FoodVille 優先。沒有完全相同的不建議（由採購自行選擇）。
export function suggestActivity(activities,start,end,filename=''){
 const name=String(filename||''),fv=/foodville|(^|[^A-Za-z])FV([^A-Za-z]|$)/i.test(name)&&!/(不包括|不含|唔包|excl\w*)\s*FV/i.test(name);
 const rank=a=>({fv:fv?0:3,big:1,small:2}[a.kind]??4);
 return activities.filter(a=>start&&a.start===start&&a.end===end).sort((a,b)=>rank(a)-rank(b))[0]||null;
}

// 上傳底圖為所有活動共用。舊式物料模組繼續按活動篩選。
export function materialOptions(index,activity){
 const modules=index.modules.map(m=>({id:`module:${m.id}`,template:m.kind==='template',
  name:m.kind==='template'?`${m.name}（上傳底圖）`:`${m.name}（${m.width_mm} × ${m.height_mm} mm）`}));
 if(!activity)return [...index.builtin,...modules];
 const choices=new Map(activity.materials.map(m=>[m.id,m]));
 for(const m of modules)if(m.template)choices.set(m.id,m);
 return [...choices.values()];
}
