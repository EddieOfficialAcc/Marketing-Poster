// 只採用最後一次：同一件事連續發出多次（換檔、重新打開窗口、切換分頁）時，較早而遲到的回應不再套用。
// 兩種用法（全站共用這一個，不再各寫一個序號）：
//   const request=latestOnly();  const {stale,value,error}=await request(fetch(...));  if(stale)return;
//   const run=latestOnly();      const current=run.start();  await 請求;  if(!current())return;
//   run.cancel()：令進行中的請求全部作廢（例如關閉窗口、清空檔案）。
export function latestOnly(){
 let seq=0;
 const request=async promise=>{const mine=++seq;try{const value=await promise;return {stale:mine!==seq,value};}catch(error){return {stale:mine!==seq,error};}};
 request.start=()=>{const mine=++seq;return ()=>mine===seq;};
 request.cancel=()=>{seq++;};
 request.peek=()=>{const mine=seq;return ()=>mine===seq;};   // 不開始新的一次，只記下目前這一次（之後有新請求或作廢即失效）
 return request;
}
