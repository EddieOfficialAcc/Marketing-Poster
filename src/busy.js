// 載入中提示：使用者在等的操作（開啟任務、讀取列表、確認、上傳、生成預覽…）超過 0.3 秒時，
// 畫面上方顯示旋轉圖示「載入中…」，全部完成後消失。背景工作（每 15 秒的狀態更新、自動保存）不顯示，以免一直閃動。
export const BACKGROUND_HEADER='X-Poster-Background';
export const background={[BACKGROUND_HEADER]:'1'};
let pending=0,timer=null,box=null;

function element(){
 if(box||typeof document==='undefined')return box;
 box=document.createElement('div');box.className='busy-indicator';box.setAttribute('role','status');box.setAttribute('aria-live','polite');box.hidden=true;
 box.innerHTML='<span class="busy-spinner" aria-hidden="true"></span><span>載入中…</span>';
 document.body.append(box);return box;
}
function show(){const el=element();if(el){el.hidden=false;document.body.setAttribute('aria-busy','true');}}
function hide(){clearTimeout(timer);timer=null;if(box)box.hidden=true;document.body?.removeAttribute('aria-busy');}

export function busyStart(){pending++;if(pending===1&&!timer)timer=setTimeout(show,300);}
export function busyEnd(){pending=Math.max(0,pending-1);if(!pending)hide();}
export async function withBusy(work){busyStart();try{return await work;}finally{busyEnd();}}

// 背景請求：標記了背景標頭，或自動保存（寫入存檔、上傳／核對圖片，已有存檔狀態文字）。
export function isBackground(input,init={}){
 const request=input instanceof Request?input:null;
 const headers=new Headers(init.headers||request?.headers||{});
 if(headers.get(BACKGROUND_HEADER))return true;
 const method=(init.method||request?.method||'GET').toUpperCase();
 const path=new URL(request?request.url:String(input),globalThis.location?.href||'http://localhost/').pathname;
 return method!=='GET'&&/^\/api\/archive(s|-assets)(\/|$)/.test(path)||path==='/api/auth/me';
}
